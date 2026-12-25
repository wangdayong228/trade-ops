import { projectErrorEvidence } from '../errors/trade-ops-error.js';
import type { ErrorEvidence } from '../errors/error-evidence.js';
import type { Logger } from 'pino';
import type {
  ExecutionMode,
  MarketKind,
  OrderRole,
  OrderSide,
  OrderSnapshot,
  OrderSubmissionReceipt,
  OrderType,
  StrategyState
} from '../domain/types.js';
import type {
  StrategyFailureCode,
  StrategyOrderRecord,
  StrategyOrderStatus
} from '../storage/strategy-repository.js';

export type OrderLifecycleEventName =
  | 'order_planned'
  | 'order_submit_started'
  | 'order_submit_succeeded'
  | 'order_submit_uncertain'
  | 'order_rejected_before_submit'
  | 'order_rejected_by_exchange'
  | 'order_status_changed'
  | 'order_terminal';

export interface TradeEvent {
  readonly event: OrderLifecycleEventName;
  readonly strategyId: string;
  readonly mode?: ExecutionMode;
  readonly strategyState?: StrategyState;
  readonly role: OrderRole;
  readonly exchangeId: string;
  readonly symbol: string;
  readonly kind: MarketKind;
  readonly type: OrderType;
  readonly side: OrderSide;
  readonly clientOrderId: string;
  readonly exchangeOrderId?: string;
  readonly requestedBaseQuantity: string;
  readonly filledBaseQuantity?: string;
  readonly remainingBaseQuantity?: string;
  readonly quantityBasis?: 'quote';
  readonly quoteBudget?: string;
  readonly filledQuoteQuantity?: string;
  readonly remainingQuoteQuantity?: string;
  readonly price?: string;
  readonly averagePrice?: string | null;
  readonly timeInForce?: 'GTC' | 'FOK';
  readonly positionSide?: 'SHORT';
  readonly marginMode?: 'isolated' | 'cross';
  readonly status: StrategyOrderStatus;
  readonly failureCode?: StrategyFailureCode;
  readonly evidence?: ErrorEvidence;
  readonly errorType?: string;
  readonly errorCode?: string;
}

export interface OrderEventDetails {
  readonly receipt?: Readonly<OrderSubmissionReceipt>;
  readonly mode?: ExecutionMode;
  readonly strategyState?: StrategyState;
  readonly failureCode?: StrategyFailureCode;
  readonly evidence?: ErrorEvidence;
  readonly errorType?: string;
  readonly errorCode?: string;
}

export interface TradeEventSink {
  record(event: Readonly<TradeEvent>): void;
}

export const NOOP_TRADE_EVENT_SINK: TradeEventSink = Object.freeze({
  record(_event: Readonly<TradeEvent>): void {}
});

const NON_THROWING_TRADE_EVENT_SINKS = new WeakMap<
  TradeEventSink,
  TradeEventSink
>();

export function nonThrowingTradeEventSink(
  sink: TradeEventSink
): TradeEventSink {
  const existing = NON_THROWING_TRADE_EVENT_SINKS.get(sink);
  if (existing !== undefined) {
    return existing;
  }
  const wrapped: TradeEventSink = {
    record(event): void {
      try {
        const result: unknown = sink.record(event);
        void Promise.resolve(result).catch(() => {});
      } catch {
        // Injected logging is never allowed to change order behavior.
      }
    }
  };
  NON_THROWING_TRADE_EVENT_SINKS.set(sink, wrapped);
  return wrapped;
}

type MutableTradeEvent = {
  -readonly [Field in keyof TradeEvent]: TradeEvent[Field];
};

function optionalField<Field extends keyof MutableTradeEvent>(
  output: MutableTradeEvent,
  field: Field,
  value: MutableTradeEvent[Field] | undefined
): void {
  if (value !== undefined) {
    output[field] = value;
  }
}

export function orderEvent(
  name: OrderLifecycleEventName,
  order: Readonly<StrategyOrderRecord>,
  snapshot?: Readonly<OrderSnapshot> | null,
  details: Readonly<OrderEventDetails> = {}
): TradeEvent {
  const effectiveSnapshot = snapshot === undefined
    ? order.snapshot
    : snapshot;
  const output = {
    event: name,
    strategyId: order.strategyId,
    role: order.role,
    exchangeId: order.exchangeId,
    symbol: order.request.symbol,
    kind: order.request.kind,
    type: order.request.type,
    side: order.request.side,
    clientOrderId: order.clientOrderId,
    requestedBaseQuantity: effectiveSnapshot?.requestedBaseQuantity
      ?? order.request.baseQuantity,
    status: effectiveSnapshot?.status ?? order.status
  } as MutableTradeEvent;
  optionalField(output, 'mode', details.mode);
  optionalField(output, 'strategyState', details.strategyState);
  optionalField(
    output,
    'exchangeOrderId',
    details.receipt?.exchangeOrderId ?? effectiveSnapshot?.exchangeOrderId ?? order.exchangeOrderId ?? undefined
  );
  optionalField(
    output,
    'filledBaseQuantity',
    effectiveSnapshot?.filledBaseQuantity
  );
  optionalField(
    output,
    'remainingBaseQuantity',
    effectiveSnapshot?.remainingBaseQuantity ?? undefined
  );
  optionalField(output, 'quoteBudget', order.request.quoteBudget);
  if (effectiveSnapshot?.quantityBasis === 'quote') {
    output.quantityBasis = 'quote';
    output.quoteBudget = effectiveSnapshot.requestedQuoteQuantity;
    output.filledQuoteQuantity = effectiveSnapshot.filledQuoteQuantity;
    output.remainingQuoteQuantity = effectiveSnapshot.remainingQuoteQuantity;
  }
  optionalField(output, 'price', order.request.price);
  if (effectiveSnapshot !== null && effectiveSnapshot !== undefined) {
    output.averagePrice = effectiveSnapshot.averagePrice;
  }
  optionalField(output, 'timeInForce', order.request.timeInForce);
  optionalField(output, 'positionSide', order.request.positionSide);
  optionalField(output, 'marginMode', order.request.marginMode);
  optionalField(output, 'failureCode', details.failureCode);
  if (details.evidence !== undefined) output.evidence = projectErrorEvidence(details.evidence);
  optionalField(output, 'errorType', details.errorType);
  optionalField(output, 'errorCode', details.errorCode);
  return output;
}

function redactText(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret.length !== 0) {
      redacted = redacted.replaceAll(secret, '[Redacted]');
    }
  }
  return redacted;
}

function allowlistedEvent(
  event: Readonly<TradeEvent>,
  secrets: readonly string[]
): Record<string, unknown> {
  const output: Record<string, unknown> = {
    event: event.event,
    strategyId: event.strategyId,
    role: event.role,
    exchangeId: event.exchangeId,
    symbol: event.symbol,
    kind: event.kind,
    type: event.type,
    side: event.side,
    clientOrderId: event.clientOrderId,
    requestedBaseQuantity: event.requestedBaseQuantity,
    status: event.status
  };
  if (event.mode !== undefined) output.mode = event.mode;
  if (event.strategyState !== undefined) {
    output.strategyState = event.strategyState;
  }
  if (event.exchangeOrderId !== undefined) {
    output.exchangeOrderId = event.exchangeOrderId;
  }
  if (event.filledBaseQuantity !== undefined) {
    output.filledBaseQuantity = event.filledBaseQuantity;
  }
  if (event.remainingBaseQuantity !== undefined) {
    output.remainingBaseQuantity = event.remainingBaseQuantity;
  }
  if (event.quantityBasis !== undefined) output.quantityBasis = event.quantityBasis;
  if (event.quoteBudget !== undefined) output.quoteBudget = event.quoteBudget;
  if (event.filledQuoteQuantity !== undefined) output.filledQuoteQuantity = event.filledQuoteQuantity;
  if (event.remainingQuoteQuantity !== undefined) output.remainingQuoteQuantity = event.remainingQuoteQuantity;
  if (event.price !== undefined) output.price = event.price;
  if (event.averagePrice !== undefined) {
    output.averagePrice = event.averagePrice;
  }
  if (event.timeInForce !== undefined) {
    output.timeInForce = event.timeInForce;
  }
  if (event.positionSide !== undefined) {
    output.positionSide = event.positionSide;
  }
  if (event.marginMode !== undefined) {
    output.marginMode = event.marginMode;
  }
  if (event.failureCode !== undefined) {
    output.failureCode = event.failureCode;
  }
  if (event.evidence !== undefined) output.evidence = projectErrorEvidence(event.evidence, secrets);
  if (event.errorType !== undefined) {
    output.errorType = redactText(event.errorType, secrets);
  }
  if (event.errorCode !== undefined) {
    output.errorCode = event.errorCode;
  }
  for (const [field, value] of Object.entries(output)) {
    if (typeof value === 'string') {
      output[field] = redactText(value, secrets);
    }
  }
  return output;
}

export class PinoTradeEventSink implements TradeEventSink {
  readonly #logger: Pick<Logger, 'info'>;
  readonly #secretProvider: () => readonly string[];

  constructor(
    logger: Pick<Logger, 'info'>,
    secretProvider: () => readonly string[] = () => []
  ) {
    this.#logger = logger;
    this.#secretProvider = secretProvider;
  }

  record(event: Readonly<TradeEvent>): void {
    try {
      const output = allowlistedEvent(event, this.#secretProvider());
      const result: unknown = this.#logger.info(
        output,
        String(output.event)
      );
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Logging is never allowed to change order execution behavior.
    }
  }
}
