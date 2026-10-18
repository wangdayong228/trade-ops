import { Decimal } from './decimal.js';
import type { MarketRules, StrategyState } from '../domain/types.js';
import type { StrategyOrderRecord } from '../storage/strategy-repository.js';
import type { ExchangeId, SubmissionFact } from './evidence.js';
import { check } from './config.js';

export class IncompleteEvidenceError extends Error {}
function requireEvidence(condition: unknown, field: string, expected: string, actual: unknown): asserts condition {
  if (!condition) throw new IncompleteEvidenceError(`${field} check failed: expected ${expected}; actual ${String(actual)}`);
}
export interface FillFact {
  id: string; exchangeId: ExchangeId; kind: 'spot' | 'swap'; orderId: string;
  baseCurrency: string; base: string; quote: string; fees: { currency: string; delta: string }[];
}
export interface RemoteOrderFact {
  exchangeId: ExchangeId; exchangeOrderId: string; clientOrderId: string; marketId: string;
  kind: 'spot' | 'swap'; side: string; type: string; status: string; filledBase: string; fills: FillFact[]; positionSide?: string;
}
export interface LocalCase {
  id: string; state: StrategyState; completedAt?: string; spotMarket: MarketRules; contractMarket: MarketRules;
  orders: StrategyOrderRecord[];
}
export interface AccountFact {
  wallets: Record<string, Record<string, string>>;
  positions: Record<ExchangeId, { short: string; long: string }>;
  openOrders: string[];
  funding: { id: string; exchangeId: ExchangeId; currency: string; delta: string }[];
  valuation?: Record<string, { equity: string; unrealizedPnl: string }>;
}
export function equalDecimal(actual: string, expected: string, field: string): void {
  check(new Decimal(actual).eq(expected), field, expected, actual);
}
export function auditCase(local: LocalCase, remote: RemoteOrderFact[], submissions: SubmissionFact[]) {
  check(local.state === 'HEDGED', 'local state', 'HEDGED', local.state);
  check(local.orders.length >= 2 && local.orders.length <= 3, 'local orders', 'two market legs and at most one GTC', local.orders.length);
  check(local.orders.filter(o => o.role.endsWith('HEDGE_GTC')).length <= 1, 'GTC count', '<=1', local.orders.length);
  requireEvidence(remote.length >= local.orders.length, 'remote orders', String(local.orders.length), remote.length);
  check(remote.length === local.orders.length, 'remote orders', String(local.orders.length), remote.length);
  let spot = new Decimal(0), contract = new Decimal(0);
  const fillIds = new Set<string>(), orderIds = new Set<string>();
  for (const order of local.orders) {
    const key = `${order.exchangeId}:${order.clientOrderId}`;
    check(!orderIds.has(key), 'order identity', 'unique original ID', key); orderIds.add(key);
    const observed = remote.find(o => o.exchangeId === order.exchangeId && o.clientOrderId === order.clientOrderId);
    check(observed && observed.exchangeOrderId === order.exchangeOrderId, 'remote identity', `original ${key}/${order.exchangeOrderId}`, observed?.exchangeOrderId ?? 'missing');
    const market = order.request.kind === 'spot' ? local.spotMarket : local.contractMarket;
    check(observed.marketId === market.marketId && observed.kind === order.request.kind && observed.side === order.request.side && observed.type === order.request.type, 'remote identity fields', `${market.marketId}/${order.request.kind}/${order.request.side}/${order.request.type}`, `${observed.marketId}/${observed.kind}/${observed.side}/${observed.type}`);
    check(['closed', 'canceled'].includes(observed.status) && order.snapshot?.status === observed.status, 'order status', 'consistent terminal', observed.status);
    equalDecimal(observed.filledBase, order.snapshot!.filledBaseQuantity, `local/remote filled ${key}`);
    const attempts = submissions.filter(s => s.exchangeId === order.exchangeId && s.clientOrderId === order.clientOrderId);
    check(attempts.length === 1, 'submission count', `one final POST for ${key}`, attempts.length);
    const sent = attempts[0]!;
    if (order.request.kind === 'swap') {
      check(sent.positionSide === (order.exchangeId === 'okx' ? 'short' : 'open'), 'submission position side', 'opening short', sent.positionSide);
      check(observed.positionSide === 'short', 'remote position side', 'opening short', observed.positionSide ?? 'missing');
    }
    check(sent.marketId === market.marketId && sent.side === order.request.side && sent.type === order.request.type, 'submission identity fields', `${market.marketId}/${order.request.side}/${order.request.type}`, `${sent.marketId}/${sent.side}/${sent.type}`);
    const expectedQuantity = order.exchangeId === 'bitget' && order.request.kind === 'spot' && order.request.type === 'market'
      ? order.request.quoteBudget!
      : order.exchangeId === 'okx' && order.request.kind === 'swap'
        ? new Decimal(order.request.baseQuantity).div(market.contractSize).toString() : order.request.baseQuantity;
    check(expectedQuantity !== undefined, 'submission quantity basis', 'persisted quote budget or base amount', 'missing');
    equalDecimal(sent.quantity, expectedQuantity, `submission quantity ${key}`);
    if (order.request.type === 'limit') {
      check(sent.price !== null, 'submission price', 'limit price', 'missing');
      equalDecimal(sent.price, order.request.price!, 'submission price');
    }
    let filled = new Decimal(0);
    for (const fill of observed.fills) {
      const fillKey = `${fill.exchangeId}:${observed.marketId}:${fill.id}`;
      check(!fillIds.has(fillKey), 'fill identity', 'unique trade', fillKey); fillIds.add(fillKey);
      check(fill.orderId === order.exchangeOrderId && fill.exchangeId === order.exchangeId && fill.kind === order.request.kind, 'fill identity', 'original order and kind', fill.orderId);
      requireEvidence(fill.fees.length > 0, 'fill fees', 'explicit currency and signed fee', 'missing');
      filled = filled.plus(fill.base);
    }
    requireEvidence(filled.gte(observed.filledBase), `fill total ${key}`, observed.filledBase, `${filled.toString()} (incomplete pages or delayed fills)`);
    equalDecimal(filled.toString(), observed.filledBase, `fill total ${key}`);
    if (order.request.kind === 'spot') spot = spot.plus(filled); else contract = contract.plus(filled);
  }
  check(spot.gt(0), 'spot fill', '>0', spot.toString());
  equalDecimal(spot.minus(contract).toString(), '0', 'residual base');
  return { totals: { spotBase: spot.toString(), contractBase: contract.toString(), residualBase: '0' }, fills: remote.flatMap(o => o.fills) };
}

export function auditAccount(baseline: AccountFact, final: AccountFact, fills: FillFact[]): void {
  check(baseline.openOrders.length === 0 && final.openOrders.length === 0, 'open orders', 'zero at baseline and finish', `${baseline.openOrders.length}/${final.openOrders.length}`);
  const expected = structuredClone(baseline.wallets);
  const positions = structuredClone(baseline.positions);
  const add = (wallet: string, currency: string, delta: string) => {
    check(expected[wallet] !== undefined, 'cash wallet', 'observed baseline wallet', wallet);
    expected[wallet]![currency] = new Decimal(expected[wallet]![currency] ?? '0').plus(delta).toString();
  };
  for (const fill of fills) {
    const wallet = fill.exchangeId === 'okx' ? 'okx:cash' : `bitget:${fill.kind}`;
    if (fill.kind === 'spot') { add(wallet, fill.baseCurrency, fill.base); add(wallet, 'USDT', new Decimal(fill.quote).neg().toString()); }
    else positions[fill.exchangeId].short = new Decimal(positions[fill.exchangeId].short).plus(fill.base).toString();
    for (const fee of fill.fees) add(wallet, fee.currency, fee.delta);
  }
  const fundingIds = new Set<string>();
  for (const funding of final.funding) {
    const key = `${funding.exchangeId}:${funding.id}`;
    check(!fundingIds.has(key), 'funding ID', 'unique', key); fundingIds.add(key);
    add(funding.exchangeId === 'okx' ? 'okx:cash' : 'bitget:swap', funding.currency, funding.delta);
  }
  for (const wallet of new Set([...Object.keys(expected), ...Object.keys(final.wallets)])) {
    for (const currency of new Set([...Object.keys(expected[wallet] ?? {}), ...Object.keys(final.wallets[wallet] ?? {})])) {
      equalDecimal(final.wallets[wallet]?.[currency] ?? '0', expected[wallet]?.[currency] ?? '0', `cash ${wallet}/${currency}`);
    }
  }
  for (const id of ['bitget', 'okx'] as const) for (const side of ['long', 'short'] as const) equalDecimal(final.positions[id][side], positions[id][side], `position ${id}/${side}`);
}
