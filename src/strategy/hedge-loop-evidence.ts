import { Decimal } from 'decimal.js';
import { isProtectedSpotOrder } from '../domain/protected-spot-order.js';
import { diagnosticValue } from '../errors/error-evidence.js';
import { createTradeOpsError } from '../errors/trade-ops-error.js';
import type { StrategyOrderRecord, StrategyRecord } from '../storage/strategy-repository.js';
import { inspectLocalTopology } from './hedge-reconciliation-evidence.js';

const MAX_PRECISION = 1_000_000;
const EvidenceDecimal = Decimal.clone({
  precision: 80, rounding: Decimal.ROUND_DOWN,
  minE: -9_000_000_000_000_000, maxE: 9_000_000_000_000_000
});
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;

function invalid(strategy: Readonly<StrategyRecord>, field: string, expected: string, actual: unknown): never {
  const observed = diagnosticValue(actual);
  const needsEvidence = expected.length > 2000 || observed.length > 2000;
  throw createTradeOpsError({
    code: 'STORAGE_RECORD_INVALID', phase: 'storage',
    subject: { type: 'strategy', strategyId: strategy.id, field },
    expected: expected.length <= 2000 ? expected : `diagnostic length ${expected.length}; full expected value in evidence`,
    actual: observed.length <= 2000 ? observed : `diagnostic length ${observed.length}; full value in evidence`,
    ...(needsEvidence ? { evidence: { type: 'HedgeLoopCompletionEvidence', message: `expected=${expected}; actual=${observed}` } } : {})
  });
}

function quantity(strategy: Readonly<StrategyRecord>, field: string, value: unknown): Decimal {
  if (typeof value !== 'string' || value.length === 0 || value.length > 10_000 || !DECIMAL_PATTERN.test(value)) {
    return invalid(strategy, field, 'supported non-negative decimal string up to 10000 characters', value);
  }
  const parsed = new EvidenceDecimal(value);
  const coefficient = value.split(/[eE]/u, 1)[0] ?? '';
  if (!parsed.isFinite() || parsed.isNegative() || (parsed.isZero() && /[1-9]/u.test(coefficient))) {
    return invalid(strategy, field, 'finite non-negative decimal without underflow', value);
  }
  return parsed;
}

function exactConstructor(strategy: Readonly<StrategyRecord>, values: readonly Decimal[]): Decimal.Constructor {
  let highest = -Infinity;
  let lowest = Infinity;
  for (const value of values) {
    if (value.isZero()) continue;
    highest = Math.max(highest, value.e);
    lowest = Math.min(lowest, value.e - value.sd() + 1);
  }
  const precision = highest - lowest + Math.ceil(Math.log10(values.length + 1)) + 4;
  if (!Number.isSafeInteger(precision) || precision > MAX_PRECISION) {
    return invalid(strategy, 'quantities.precision', `required exact precision at most ${MAX_PRECISION}`, precision);
  }
  return EvidenceDecimal.clone({ precision });
}

/** Reads repository-validated local facts; it never queries exchanges or changes state. */
export function hedgedBaseQuantity(strategy: Readonly<StrategyRecord>, orders: readonly StrategyOrderRecord[]): string {
  if (strategy.state !== 'HEDGED') {
    return invalid(strategy, 'state', 'HEDGED', strategy.state);
  }
  if (strategy.failureCode !== null) {
    return invalid(strategy, 'failureCode', 'no execution failure in HEDGED', strategy.failureCode);
  }
  if (strategy.preflightFailure !== null) {
    return invalid(strategy, 'preflightFailure', 'no preflight failure in HEDGED', strategy.preflightFailure.code);
  }
  const topology = inspectLocalTopology(strategy, orders);
  if (topology.kind !== 'valid') {
    return invalid(strategy, topology.kind === 'pending' ? topology.check ?? 'roles' : 'roles',
      topology.kind === 'pending' ? topology.expected ?? 'valid HEDGED order topology' : 'valid HEDGED order topology',
      topology.kind === 'pending' ? topology.actual ?? topology.reason : 'empty');
  }
  const fills = new Map<StrategyOrderRecord, Decimal>();
  const remaining = new Map<StrategyOrderRecord, Decimal>();
  const requests = new Map<StrategyOrderRecord, Decimal>();
  for (const order of topology.orders) {
    const field = `orders.${order.role}`;
    if (order.strategyId !== strategy.id) {
      return invalid(strategy, `${field}.strategyId`, strategy.id, order.strategyId);
    }
    if (order.submissionDisposition !== 'REMOTE_OBSERVED') {
      return invalid(strategy, `${field}.submissionDisposition`, 'REMOTE_OBSERVED', order.submissionDisposition);
    }
    if (order.submissionFailureCode !== null) {
      return invalid(strategy, `${field}.submissionFailureCode`, 'no submission failure', order.submissionFailureCode);
    }
    const snapshot = order.snapshot;
    if (snapshot === null) {
      return invalid(strategy, `${field}.snapshot`, 'persisted terminal order snapshot', null);
    }
    if (order.status !== snapshot.status || (snapshot.status !== 'closed' && snapshot.status !== 'canceled')) {
      return invalid(strategy, `${field}.status`, 'matching closed or canceled order and snapshot statuses',
        `order=${order.status}; snapshot=${snapshot.status}`);
    }
    const spot = order.role.startsWith('SPOT_');
    const market = order.role.endsWith('_MARKET');
    const expectedExchange = spot ? strategy.spotExchangeId : strategy.contractExchangeId;
    if (order.exchangeId !== expectedExchange) {
      return invalid(strategy, `${field}.role.exchangeId`, expectedExchange, order.exchangeId);
    }
    const protectedSpot = order.role === 'SPOT_MARKET'
      && order.exchangeId === 'bitget' && isProtectedSpotOrder(order.request);
    const roleIdentity = {
      symbol: strategy.symbol, kind: spot ? 'spot' : 'swap',
      type: market && !protectedSpot ? 'market' : 'limit', side: spot ? 'buy' : 'sell'
    };
    for (const key of ['symbol', 'kind', 'type', 'side'] as const) {
      if (order.request[key] !== roleIdentity[key]) {
        return invalid(strategy, `${field}.role.${key}`, roleIdentity[key], order.request[key]);
      }
    }
    if (!market && order.request.timeInForce !== 'GTC') {
      return invalid(strategy, `${field}.role.timeInForce`, 'GTC', order.request.timeInForce);
    }
    for (const key of ['exchangeId', 'clientOrderId', 'symbol', 'kind', 'type', 'side'] as const) {
      const expected = key === 'exchangeId' || key === 'clientOrderId' ? order[key] : order.request[key];
      if (snapshot[key] !== expected) {
        return invalid(strategy, `${field}.snapshot.${key}`, expected, snapshot[key]);
      }
    }
    if (snapshot.exchangeOrderId !== order.exchangeOrderId) {
      return invalid(strategy, `${field}.snapshot.exchangeOrderId`, String(order.exchangeOrderId), snapshot.exchangeOrderId);
    }
    fills.set(order, quantity(strategy, `${field}.filledBaseQuantity`, snapshot.filledBaseQuantity));
    requests.set(order, quantity(strategy, `${field}.request.baseQuantity`, order.request.baseQuantity));
    if (snapshot.quantityBasis !== 'quote') {
      remaining.set(order, quantity(strategy, `${field}.remainingBaseQuantity`, snapshot.remainingBaseQuantity));
    } else if (!market || !spot || order.exchangeId !== 'bitget') {
      return invalid(strategy, `${field}.quantityBasis`, 'quote basis only for Bitget spot market buy', snapshot.quantityBasis);
    }
  }
  const Exact = exactConstructor(strategy, [...fills.values(), ...remaining.values(), ...requests.values()]);
  const sum = (role: StrategyOrderRecord['role']): Decimal => {
    let result = new Exact(0);
    for (const order of orders) if (order.role === role) result = result.plus(fills.get(order)!);
    return result;
  };
  const marketSpot = sum('SPOT_MARKET');
  const marketContract = sum('CONTRACT_MARKET');
  const delta = marketSpot.minus(marketContract);
  const gtc = orders.find(({ role }) => role.endsWith('_HEDGE_GTC'));
  if (gtc !== undefined) {
    const expectedRole = delta.gt(0) ? 'CONTRACT_HEDGE_GTC' : delta.lt(0) ? 'SPOT_HEDGE_GTC' : null;
    if (gtc.role !== expectedRole) {
      return invalid(strategy, 'gtc.role', expectedRole ?? 'no GTC when market legs are equal', gtc.role);
    }
    const request = requests.get(gtc)!;
    if (!request.gt(0) || !request.eq(delta.abs())) {
      return invalid(strategy, 'gtc.request.baseQuantity', delta.abs().toString(), gtc.request.baseQuantity);
    }
    const filled = fills.get(gtc)!;
    const rest = remaining.get(gtc);
    if (rest === undefined || !filled.eq(request) || !rest.isZero() || !new Exact(filled).plus(rest).eq(request)) {
      return invalid(strategy, 'gtc.quantities', `filled=${request.toString()}; remaining=0; filled+remaining=request`,
        `filled=${filled.toString()}; remaining=${rest?.toString() ?? 'missing'}`);
    }
  }
  const totalSpot = marketSpot.plus(sum('SPOT_HEDGE_GTC'));
  const totalContract = marketContract.plus(sum('CONTRACT_HEDGE_GTC'));
  if (!totalSpot.gt(0) || !totalContract.gt(0) || !totalSpot.eq(totalContract)) {
    return invalid(strategy, 'totalBaseQuantity', 'positive equal spot and contract base fills',
      `spot=${totalSpot.toString()}; contract=${totalContract.toString()}`);
  }
  const fractionalDigits = totalSpot.decimalPlaces();
  const canonicalWidth = Math.max(1, totalSpot.e + 1) + fractionalDigits + (fractionalDigits > 0 ? 1 : 0);
  if (canonicalWidth > MAX_PRECISION) {
    return invalid(strategy, 'totalBaseQuantity.width', `canonical decimal width at most ${MAX_PRECISION}`, totalSpot.toString());
  }
  return totalSpot.toFixed();
}
