import type {
  StrategyOrderRecord,
  StrategyRecord
} from '../storage/strategy-repository.js';
import type {
  QuantityView,
  ReconciliationReport
} from './hedge-monitoring-types.js';
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';

// Independent constructor: trading arithmetic must keep its existing precision.
const Exact = Decimal.clone({
  precision: 100_000,
  rounding: Decimal.ROUND_DOWN
});

export function monitoringDecimal(value: string): Decimal {
  if (
    value.length > 10_000 ||
    !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)
  ) {
    throw new Error(
      `monitoring quantity: expected non-negative decimal string; actual ${value.slice(0, 100)}`
    );
  }
  const parsed = new Exact(value);
  if (!parsed.isFinite() || Math.abs(parsed.e) > 40_000) {
    throw new Error(
      `monitoring quantity exponent: expected finite within 40000; actual ${parsed.e}`
    );
  }
  return parsed;
}

export function projectQuantities(
  spotBase: string | null,
  contractBase: string | null,
  complete: boolean
): QuantityView {
  const view: QuantityView = {
    spotBase,
    contractBase,
    matchedBase: null,
    residualBase: null,
    matchingPercent: null,
    direction: null
  };
  const spot = spotBase === null ? null : monitoringDecimal(spotBase);
  const contract =
    contractBase === null ? null : monitoringDecimal(contractBase);
  if (!complete || spot === null || contract === null) return view;
  const minimum = Exact.min(spot, contract);
  const maximum = Exact.max(spot, contract);
  return {
    ...view,
    matchedBase: minimum.toFixed(),
    residualBase: spot.minus(contract).abs().toFixed(),
    matchingPercent: maximum.isZero()
      ? null
      : minimum.div(maximum).mul(100).toFixed(2, Decimal.ROUND_DOWN),
    direction: spot.eq(contract)
      ? 'BALANCED'
      : spot.gt(contract)
        ? 'SPOT_EXCESS'
        : 'CONTRACT_EXCESS'
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'updatedAt' && key !== 'createdAt')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)])
    );
  }
  return value;
}

export function evidenceRevision(
  strategy: StrategyRecord,
  orders: readonly StrategyOrderRecord[]
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          strategy,
          orders: [...orders].sort((a, b) => a.id.localeCompare(b.id))
        })
      )
    )
    .digest('hex');
}

export function reportApplies(
  report: ReconciliationReport,
  strategy: StrategyRecord,
  orders: readonly StrategyOrderRecord[]
): boolean {
  return (
    report.strategyId === strategy.id &&
    report.strategyState === strategy.state &&
    report.result.kind !== 'observed_state' &&
    report.evidenceRevision === evidenceRevision(strategy, orders)
  );
}

export function assertApplicableReportEvidence(
  report: ReconciliationReport,
  strategy: StrategyRecord,
  orders: readonly StrategyOrderRecord[]
): void {
  const quantityProof = report.complete || report.quantitiesVerified === true;
  const expected = orderQuantities(orders, quantityProof);
  if (JSON.stringify(expected) !== JSON.stringify(report.quantities))
    throw new Error(
      `report ${report.id} quantities contradict bound order evidence: expected ${JSON.stringify(expected)}; actual ${JSON.stringify(report.quantities)}`
    );
  if (quantityProof)
    for (const order of orders)
      for (const check of [
        'orderIdentity',
        'snapshotPersistence',
        'quantityConservation',
        'orderStatus'
      ]) {
        if (
          !report.checks.some(
            (c) =>
              c.role === order.role &&
              c.check === check &&
              (c.status === 'PASSED' || c.status === 'NOT_APPLICABLE')
          )
        )
          throw new Error(
            `report ${report.id} order ${order.role}.${check}: expected passed or applicable absence proof; actual missing or unverified check`
          );
      }
  if (
    report.result.kind === 'written' &&
    report.result.state !== strategy.state
  )
    throw new Error(
      `report ${report.id} state write: expected ${strategy.state}; actual ${report.result.state}`
    );
  if (
    report.complete &&
    strategy.state === 'HEDGED' &&
    (report.result.kind !== 'written' ||
      report.result.state !== 'HEDGED' ||
      expected.matchingPercent !== '100.00' ||
      expected.residualBase !== '0')
  )
    throw new Error(
      `report ${report.id} HEDGED integrity: expected written HEDGED with positive balanced fills; actual ${JSON.stringify(report.result)}, residual=${expected.residualBase}, matching=${expected.matchingPercent}`
    );
}

export function orderQuantities(
  orders: readonly StrategyOrderRecord[],
  complete: boolean
): QuantityView {
  const sum = (spot: boolean): string | null => {
    const leg = orders.filter((o) =>
      o.role.startsWith(spot ? 'SPOT_' : 'CONTRACT_')
    );
    if (
      leg.some(
        (o) =>
          o.snapshot === null &&
          o.submissionDisposition !== 'DEFINITELY_NOT_SUBMITTED'
      )
    )
      return null;
    return leg
      .reduce(
        (total, o) =>
          total.plus(monitoringDecimal(o.snapshot?.filledBaseQuantity ?? '0')),
        new Exact(0)
      )
      .toFixed();
  };
  return projectQuantities(
    sum(true),
    sum(false),
    complete && orders.length > 0
  );
}

export const STATE_LABELS = {
  PENDING_CONFIRMATION: '待确认',
  PREFLIGHT_INVALIDATED: '预检已失效',
  EXECUTING: '对冲中',
  WAITING_HEDGE: '对冲中 · 等待 GTC 成交',
  HEDGED: '已对冲',
  HEDGE_INCOMPLETE: '对冲不完整 · 需处理',
  FAILED: '对冲失败'
} as const;
