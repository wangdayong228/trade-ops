import type { HedgeObserver, ReconciliationCheck } from '../monitoring/hedge-monitoring-types.js';
import { observeAction, observeSyncAction, startAction } from '../monitoring/hedge-observation.js';
import { projectErrorEvidence } from '../errors/trade-ops-error.js';
import type { ErrorEvidence } from '../errors/error-evidence.js';
import { Decimal } from 'decimal.js';
import type { ExecutionMode, OrderSnapshot } from '../domain/types.js';
import type { ExchangeRegistry } from '../exchanges/exchange-registry.js';
import {
  NOOP_TRADE_EVENT_SINK,
  nonThrowingTradeEventSink,
  orderEvent,
  type TradeEventSink
} from '../logging/trade-events.js';
import {
  OrderSnapshotValidationError,
  OrderSnapshotWriteConflictError,
  type StrategyOrderRecord,
  type StrategyOrderStatus,
  type StrategyRecord,
  type StrategyRepository
} from '../storage/strategy-repository.js';

export type EvidencePendingReason =
  | 'INVALID_LOCAL_TOPOLOGY'
  | 'ORDER_LOOKUP_FAILED'
  | 'ORDER_NOT_FOUND'
  | 'SUBMISSION_UNCERTAIN'
  | 'ORDER_SNAPSHOT_INVALID'
  | 'ORDER_EVIDENCE_MISMATCH'
  | 'SNAPSHOT_WRITE_CONFLICT';

export interface EvidencePending {
  readonly kind: 'pending';
  readonly reason: EvidencePendingReason;
  readonly exposureKnown: boolean;
  readonly strategyOrderId?: string;
  readonly clientOrderId?: string;
  readonly exchangeId?: string;
  readonly check?: string;
  readonly evidence?: ErrorEvidence;
  readonly expected?: string;
  readonly actual?: string;
}

export type LocalTopologyResult =
  | { readonly kind: 'empty' }
  | { readonly kind: 'valid'; readonly orders: readonly StrategyOrderRecord[] }
  | EvidencePending;

export type EvidenceCollectionResult =
  | {
      readonly kind: 'ready';
      readonly orders: readonly StrategyOrderRecord[];
    }
  | EvidencePending;

interface PendingContext {
  readonly reason: EvidencePendingReason;
  readonly strategyOrderId?: string;
  readonly clientOrderId?: string;
  readonly exchangeId?: string;
  readonly check?: string;
  readonly evidence?: ErrorEvidence;
  readonly expected?: string;
  readonly actual?: string;
}

interface MismatchContext {
  readonly check: string;
  readonly expected: string;
  readonly actual: string;
}

const LEGAL_ROLE_SETS: Readonly<Record<
  ExecutionMode,
  ReadonlySet<string>
>> = {
  CONTRACT_FIRST: new Set([
    'CONTRACT_MARKET',
    'CONTRACT_MARKET|SPOT_HEDGE_GTC'
  ]),
  SPOT_FIRST: new Set([
    'SPOT_MARKET',
    'CONTRACT_HEDGE_GTC|SPOT_MARKET'
  ]),
  CONCURRENT: new Set([
    'CONTRACT_MARKET|SPOT_MARKET',
    'CONTRACT_HEDGE_GTC|CONTRACT_MARKET|SPOT_MARKET',
    'CONTRACT_MARKET|SPOT_HEDGE_GTC|SPOT_MARKET'
  ])
};

const REQUIRED_MARKET_ROLES: Readonly<Record<
  ExecutionMode,
  ReadonlySet<string>
>> = {
  CONTRACT_FIRST: new Set(['CONTRACT_MARKET']),
  SPOT_FIRST: new Set(['SPOT_MARKET']),
  CONCURRENT: new Set(['SPOT_MARKET', 'CONTRACT_MARKET'])
};

const TERMINAL_ORDER_STATUSES = new Set<OrderSnapshot['status']>([
  'closed',
  'canceled',
  'rejected'
]);

const SNAPSHOT_STATUSES = new Set<OrderSnapshot['status']>([
  'open',
  'closed',
  'canceled',
  'rejected',
  'unknown'
]);

const STATUS_TRANSITIONS: Readonly<Record<
  StrategyOrderStatus,
  ReadonlySet<OrderSnapshot['status']>
>> = {
  planned: SNAPSHOT_STATUSES,
  unknown: new Set(['unknown', 'open', 'closed', 'canceled', 'rejected']),
  open: new Set(['open', 'closed', 'canceled', 'rejected']),
  closed: new Set(['closed']),
  canceled: new Set(['canceled']),
  rejected: new Set(['rejected'])
};

const ReconciliationDecimal = Decimal.clone({
  precision: 1_000_000,
  rounding: Decimal.ROUND_DOWN,
  minE: -9_000_000_000_000_000,
  maxE: 9_000_000_000_000_000,
  toExpNeg: -7,
  toExpPos: 21
});
const DECIMAL_STRING_PATTERN =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function parsedDecimal(value: unknown): Decimal | null {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 10_000
    || !DECIMAL_STRING_PATTERN.test(value)
  ) {
    return null;
  }
  try {
    const parsed = new ReconciliationDecimal(value);
    const coefficient = value.split(/[eE]/, 1)[0] ?? '';
    const lexicalValueIsZero = !/[1-9]/.test(coefficient);
    return parsed.isFinite() && (!parsed.isZero() || lexicalValueIsZero)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function decimalEquals(left: unknown, right: unknown): boolean {
  const parsedLeft = parsedDecimal(left);
  const parsedRight = parsedDecimal(right);
  return parsedLeft !== null
    && parsedRight !== null
    && parsedLeft.eq(parsedRight);
}

function positiveFillKnown(
  order: Readonly<StrategyOrderRecord>
): boolean {
  const filled = parsedDecimal(order.snapshot?.filledBaseQuantity);
  return filled !== null && filled.gt(0);
}

function exposureKnown(
  orders: readonly Readonly<StrategyOrderRecord>[]
): boolean {
  return orders.some(positiveFillKnown);
}

function invalidTopology(
  orders: readonly Readonly<StrategyOrderRecord>[],
  mismatch: MismatchContext
): EvidencePending {
  return {
    kind: 'pending',
    reason: 'INVALID_LOCAL_TOPOLOGY',
    ...mismatch,
    exposureKnown: exposureKnown(orders)
  };
}

function gtcFollowsRequiredMarkets(
  strategy: Readonly<StrategyRecord>,
  orders: readonly Readonly<StrategyOrderRecord>[]
): boolean {
  const requiredRoles = REQUIRED_MARKET_ROLES[strategy.mode];
  let lastRequiredMarketIndex = -1;
  for (const [index, order] of orders.entries()) {
    if (requiredRoles.has(order.role)) {
      lastRequiredMarketIndex = index;
    }
  }
  return orders.every((order, index) => (
    !order.role.endsWith('_HEDGE_GTC')
    || index > lastRequiredMarketIndex
  ));
}

function orderPending(
  order: Readonly<StrategyOrderRecord>,
  reason: EvidencePendingReason,
  mismatch?: Readonly<Partial<MismatchContext> & { evidence?: ErrorEvidence }>
): PendingContext {
  const context: PendingContext = {
    reason,
    strategyOrderId: order.id,
    clientOrderId: order.clientOrderId,
    exchangeId: order.exchangeId
  };
  return mismatch === undefined
    ? context
    : { ...context, ...mismatch };
}

function withExposure(
  context: Readonly<PendingContext>,
  known: boolean
): EvidencePending {
  return {
    kind: 'pending',
    ...context,
    exposureKnown: known
  };
}

function terminalOrderStatus(
  status: OrderSnapshot['status'] | undefined
): boolean {
  return status !== undefined && TERMINAL_ORDER_STATUSES.has(status);
}

function scalarMismatch(
  check: string,
  expected: string,
  actual: string
): MismatchContext {
  return { check, expected, actual };
}

function remoteEvidenceMismatch(
  order: Readonly<StrategyOrderRecord>,
  snapshot: Readonly<OrderSnapshot>
): MismatchContext | null {
  if (snapshot.exchangeId !== order.exchangeId) {
    return scalarMismatch('exchangeId', order.exchangeId, snapshot.exchangeId);
  }
  if (snapshot.clientOrderId !== order.clientOrderId) {
    return scalarMismatch('clientOrderId', order.clientOrderId, snapshot.clientOrderId);
  }
  if (snapshot.symbol !== order.request.symbol) {
    return scalarMismatch('symbol', order.request.symbol, snapshot.symbol);
  }
  if (snapshot.kind !== order.request.kind) {
    return scalarMismatch('kind', order.request.kind, snapshot.kind);
  }
  if (snapshot.type !== order.request.type) {
    return scalarMismatch('type', order.request.type, snapshot.type);
  }
  if (snapshot.side !== order.request.side) {
    return scalarMismatch('side', order.request.side, snapshot.side);
  }

  if (snapshot.quantityBasis === 'quote') {
    if (order.exchangeId !== 'bitget' || order.request.kind !== 'spot' || order.request.type !== 'market' || order.request.side !== 'buy') {
      return scalarMismatch('quantityBasis', 'base', 'quote');
    }
    if (order.request.quoteBudget !== undefined && !decimalEquals(snapshot.requestedQuoteQuantity, order.request.quoteBudget)) {
      return scalarMismatch('requestedQuoteQuantity', order.request.quoteBudget, snapshot.requestedQuoteQuantity);
    }
  } else if (order.request.quoteBudget !== undefined) {
    return scalarMismatch('quantityBasis', 'quote', 'base');
  }
  const requested = parsedDecimal(snapshot.requestedBaseQuantity);
  if (
    snapshot.quantityBasis !== 'quote' && requested !== null
    && !decimalEquals(
      snapshot.requestedBaseQuantity,
      order.request.baseQuantity
    )
  ) {
    return scalarMismatch(
      'requestedBaseQuantity',
      order.request.baseQuantity,
      snapshot.requestedBaseQuantity
    );
  }
  if (
    order.exchangeOrderId !== null
    && snapshot.exchangeOrderId !== order.exchangeOrderId
  ) {
    return scalarMismatch('exchangeOrderId', order.exchangeOrderId, snapshot.exchangeOrderId);
  }
  if (
    SNAPSHOT_STATUSES.has(snapshot.status)
    && !STATUS_TRANSITIONS[order.status].has(snapshot.status)
  ) {
    return scalarMismatch('status', order.status, snapshot.status);
  }
  return null;
}

export function inspectLocalTopology(
  strategy: Readonly<StrategyRecord>,
  orders: readonly StrategyOrderRecord[]
): LocalTopologyResult {
  if (orders.length === 0 && strategy.state === 'EXECUTING') {
    return { kind: 'empty' };
  }

  const roles = orders.map(({ role }) => role).sort().join('|');
  const legalRoleSet = LEGAL_ROLE_SETS[strategy.mode];
  const waitingWithoutGtc = strategy.state === 'WAITING_HEDGE'
    && !orders.some(({ role }) => role.endsWith('_HEDGE_GTC'));
  const marketQuantitiesMatch = orders.every((order) => (
    !order.role.endsWith('_MARKET')
    || decimalEquals(
      order.request.baseQuantity,
      strategy.effectiveBaseQuantity
    )
  ));
  if (!legalRoleSet.has(roles)) {
    return invalidTopology(orders, scalarMismatch('roles', [...legalRoleSet].join(' or '), roles));
  }
  if (waitingWithoutGtc) {
    return invalidTopology(orders, scalarMismatch('WAITING_HEDGE.gtc', 'at least one hedge GTC', roles));
  }
  if (!marketQuantitiesMatch) {
    const invalid = orders.find((order) => order.role.endsWith('_MARKET')
      && !decimalEquals(order.request.baseQuantity, strategy.effectiveBaseQuantity));
    return invalidTopology(orders, scalarMismatch('market.baseQuantity', strategy.effectiveBaseQuantity, `${invalid?.role}:${invalid?.request.baseQuantity}`));
  }
  if (!gtcFollowsRequiredMarkets(strategy, orders)) {
    return invalidTopology(orders, scalarMismatch('orderSequence', 'GTC after all required markets', orders.map(({ role }, index) => `${index}:${role}`).join(',')));
  }
  return { kind: 'valid', orders };
}

export class HedgeOrderEvidenceCollector {
  private readonly tradeEvents: TradeEventSink;

  constructor(
    private readonly registry: ExchangeRegistry,
    private readonly repository: StrategyRepository,
    tradeEvents: TradeEventSink = NOOP_TRADE_EVENT_SINK,
    private readonly observer?: HedgeObserver
  ) {
    this.tradeEvents = nonThrowingTradeEventSink(tradeEvents);
  }

  async collect(
    strategy: Readonly<StrategyRecord>,
    orders: readonly StrategyOrderRecord[],
    checks: ReconciliationCheck[] = []
  ): Promise<EvidenceCollectionResult> {
    let firstPending: PendingContext | null = null;
    let validatedUnpersistedExposure = false;

    for (const lookupOrder of orders) {
      let orderIssue:PendingContext|null=null;
      let validated=false;
      let identityVerified=false;
      const finish=startAction(this.observer,strategy.id,'VERIFYING_ORDER',lookupOrder.role);
      try {
      let snapshot: OrderSnapshot | null;
      try {
        snapshot = await this.lookup(lookupOrder);
      } catch (error) {
        orderIssue ??= orderPending(lookupOrder, 'ORDER_LOOKUP_FAILED', { check: 'orderLookup', evidence: projectErrorEvidence(error) });
        continue;
      }

      const order = this.repository.listOrders(strategy.id)
        .find(({ id }) => id === lookupOrder.id);
      if (order === undefined) {
        orderIssue ??= orderPending(
          lookupOrder,
          'ORDER_EVIDENCE_MISMATCH',
          scalarMismatch('strategyOrderId', lookupOrder.id, 'missing')
        );
        continue;
      }

      if (snapshot === null) {
        const reason = this.missingOrderReason(order);
        if (reason !== null) {
          orderIssue ??= orderPending(order, reason);
        }
        validated=reason===null;
        continue;
      }

      const mismatch = remoteEvidenceMismatch(order, snapshot);
      if (mismatch !== null) {
        orderIssue ??= orderPending(
          order,
          'ORDER_EVIDENCE_MISMATCH',
          mismatch
        );
        continue;
      }

      identityVerified=true;
      const originalDisposition = order.submissionDisposition;
      let attachment: 'attached' | 'unchanged';
      try {
        attachment = observeSyncAction(this.observer, strategy.id, 'SNAPSHOT_PERSISTENCE', order.role,
          () => this.repository.attachOrderSnapshot(order.id, snapshot));
      } catch (error) {
        if (error instanceof OrderSnapshotValidationError) {
          orderIssue ??= orderPending(order, 'ORDER_SNAPSHOT_INVALID', { check: 'attachOrderSnapshot', evidence: projectErrorEvidence(error) });
        } else if (error instanceof OrderSnapshotWriteConflictError) {
          const filled = parsedDecimal(snapshot.filledBaseQuantity);
          validatedUnpersistedExposure ||= filled !== null && filled.gt(0);
          orderIssue ??= orderPending(order, 'SNAPSHOT_WRITE_CONFLICT', { check: 'attachOrderSnapshot', evidence: projectErrorEvidence(error) });
        } else {
          throw error;
        }
        continue;
      }

      validated=true;
      if (attachment === 'attached') {
        this.recordAttachedEvents(strategy, order, snapshot);
      }
      if (originalDisposition === 'DEFINITELY_NOT_SUBMITTED') {
        orderIssue ??= orderPending(
          order,
          'ORDER_EVIDENCE_MISMATCH',
          scalarMismatch('submissionDisposition', 'DEFINITELY_NOT_SUBMITTED', 'REMOTE_OBSERVED')
        );
      }
      } finally {
        if(orderIssue!==null) firstPending ??=orderIssue;
        const issue=orderIssue as PendingContext|null;
        const status=issue!==null?'FAILED':validated?'PASSED':'NOT_RUN';
        for(const check of ['orderIdentity','snapshotPersistence','quantityConservation','orderStatus']) checks.push({
          check,role:lookupOrder.role,status:check==='orderIdentity'?(identityVerified||validated?'PASSED':status):validated&&!identityVerified?'NOT_APPLICABLE':
            check==='snapshotPersistence'&&identityVerified?status:validated?'PASSED':'NOT_RUN',expected:'validated original order and persisted snapshot, or proven absence for definitely-not-submitted intent',
          actual:issue?.reason ?? (validated?'verified':'not completed'),evidence:issue ?? {strategyOrderId:lookupOrder.id}
        });
        finish(status==='PASSED'?'SUCCEEDED':'WAITING',issue);
      }
    }

    const persistedOrders = this.repository.listOrders(strategy.id);
    if (firstPending !== null) {
      return withExposure(
        firstPending,
        validatedUnpersistedExposure || exposureKnown(persistedOrders)
      );
    }
    return { kind: 'ready', orders: persistedOrders };
  }

  private async lookup(
    order: Readonly<StrategyOrderRecord>
  ): Promise<OrderSnapshot | null> {
    const gateway = this.registry.get(order.exchangeId);
    if (order.exchangeOrderId === null) {
      return observeAction(this.observer,order.strategyId,'CLIENT_LOOKUP',order.role,()=>gateway.findOrderByClientId(
        order.clientOrderId,
        order.request.symbol,
        order.request.kind
      ));
    }
    try {
      return await observeAction(this.observer,order.strategyId,'EXCHANGE_LOOKUP',order.role,()=>gateway.fetchOrder(
        order.exchangeOrderId!,
        order.request.symbol,
        order.request.kind
      ));
    } catch (fetchError) {
      try {
        return await observeAction(this.observer,order.strategyId,'CLIENT_LOOKUP',order.role,()=>gateway.findOrderByClientId(
          order.clientOrderId, order.request.symbol, order.request.kind
        ));
      } catch (findError) {
        throw new AggregateError([fetchError, findError], 'order lookup failed by exchange ID and client ID');
      }
    }
  }

  private missingOrderReason(
    order: Readonly<StrategyOrderRecord>
  ): EvidencePendingReason | null {
    switch (order.submissionDisposition) {
      case 'DEFINITELY_NOT_SUBMITTED':
        return null;
      case 'SUBMISSION_UNCERTAIN':
        return 'SUBMISSION_UNCERTAIN';
      case 'REMOTE_OBSERVED':
        return 'ORDER_NOT_FOUND';
    }
  }

  private recordAttachedEvents(
    strategy: Readonly<StrategyRecord>,
    order: Readonly<StrategyOrderRecord>,
    snapshot: Readonly<OrderSnapshot>
  ): void {
    const details = {
      mode: strategy.mode,
      strategyState: strategy.state
    } as const;
    this.tradeEvents.record(orderEvent(
      'order_status_changed',
      order,
      snapshot,
      details
    ));
    if (
      !terminalOrderStatus(order.snapshot?.status)
      && terminalOrderStatus(snapshot.status)
    ) {
      this.tradeEvents.record(orderEvent(
        'order_terminal',
        order,
        snapshot,
        details
      ));
    }
  }
}
