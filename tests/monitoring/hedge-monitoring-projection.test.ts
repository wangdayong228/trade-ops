import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import {
  projectQuantities,
  evidenceRevision,
  reportApplies
} from '../../src/monitoring/hedge-monitoring-projection.js';
import type {
  StrategyRecord,
  StrategyOrderRecord
} from '../../src/storage/strategy-repository.js';
import type { ReconciliationReport } from '../../src/monitoring/hedge-monitoring-types.js';

test('1 / (0.6 + 0.1) leaves 0.3 base and 70% matching, unknown is not zero', () => {
  assert.deepEqual(projectQuantities('1', '0.7', true), {
    spotBase: '1',
    contractBase: '0.7',
    matchedBase: '0.7',
    residualBase: '0.3',
    matchingPercent: '70.00',
    direction: 'SPOT_EXCESS'
  });
  assert.equal(projectQuantities('1', null, false).residualBase, null);
  assert.equal(projectQuantities('1', '0.7', false).matchingPercent, null);
});

test('zero is not success and matching can differ from target', () => {
  assert.equal(projectQuantities('0', '0', true).matchingPercent, null);
  assert.equal(projectQuantities('0', '0', true).residualBase, '0');
  assert.equal(projectQuantities('0.9', '0.9', true).matchingPercent, '100.00');
  assert.equal(projectQuantities('1.1', '1.2', true).contractBase, '1.2');
  assert.equal(
    projectQuantities('1', '0.999999999999999999999999999999999999999999', true)
      .matchingPercent,
    '99.99'
  );
});

test('long exact quantities do not change trading Decimal precision', () => {
  const precision = Decimal.precision;
  assert.equal(
    projectQuantities('1.000000000000000000000000000000000000000001', '1', true)
      .residualBase,
    '0.000000000000000000000000000000000000000001'
  );
  assert.equal(Decimal.precision, precision);
  assert.throws(() => projectQuantities('-1', '1', true), /non-negative/);
});

test('report binds actual values, not just timestamps; observed state proves nothing new', () => {
  const strategy = {
    id: 'fake-1',
    state: 'HEDGED',
    mode: 'CONCURRENT',
    preflight: {},
    failureCode: null,
    updatedAt: 'same'
  } as StrategyRecord;
  const orders = [
    {
      id: 'o',
      role: 'SPOT_MARKET',
      request: { baseQuantity: '1' },
      snapshot: { filledBaseQuantity: '0.9' },
      status: 'closed',
      updatedAt: 'same'
    }
  ] as StrategyOrderRecord[];
  const report = {
    strategyId: 'fake-1',
    strategyState: 'HEDGED',
    complete: true,
    result: { kind: 'written', state: 'HEDGED' },
    evidenceRevision: evidenceRevision(strategy, orders)
  } as ReconciliationReport;
  assert.equal(reportApplies(report, strategy, orders), true);
  assert.equal(
    reportApplies(report, strategy, [
      { ...orders[0]!, request: { ...orders[0]!.request, baseQuantity: '2' } }
    ]),
    false
  );
  assert.equal(
    reportApplies(report, { ...strategy, state: 'EXECUTING' }, orders),
    false
  );
  assert.equal(
    reportApplies(
      { ...report, result: { kind: 'observed_state', state: 'HEDGED' } },
      strategy,
      orders
    ),
    false
  );
  assert.equal(reportApplies(report, strategy, []), false);
});
