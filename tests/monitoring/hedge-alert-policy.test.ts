import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateAlerts,
  DEFAULT_MONITORING_POLICY
} from '../../src/monitoring/hedge-alert-policy.js';
import type { AlertFacts } from '../../src/monitoring/hedge-alert-policy.js';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';

test('GTC waiting alerts at 5/15 minutes while completion remains unverified', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  const s = f.repository.getStrategy(f.strategyId);
  const base: AlertFacts = {
    strategy: { ...s, state: 'WAITING_HEDGE' },
    snapshot: {
      strategyId: s.id,
      observedAt: f.clock(),
      report: null,
      lastCompleteCheckAt: f.clock(),
      lastProgressAt: f.clock(),
      progressRevision: 'same',
      blockedSince: null,
      waitingSince: f.clock(),
      coverage: 'CURRENT',
      actions: [],
      guard: null
    },
    reportApplicable: true,
    now: f.clock()
  };
  // Rule timing uses the first valid GTC observation, not each polling timestamp.
  for (const [ms, severity] of [
    [299999, null],
    [300000, 'WARNING'],
    [300001, 'WARNING'],
    [899999, 'WARNING'],
    [900000, 'CRITICAL'],
    [900001, 'CRITICAL']
  ] as const) {
    const facts = {
      ...base,
      now: new Date(Date.parse(base.now) + ms).toISOString()
    };
    assert.equal(
      evaluateAlerts(facts, [], DEFAULT_MONITORING_POLICY).find(
        (a) => a.ruleCode === 'GTC_WAIT'
      )?.severity ?? null,
      severity
    );
  }
});

test('unconfirmed at 30s; no progress and stale checks use strictly greater boundaries', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  f.failLookup('SPOT_MARKET');
  await f.reconciliation.run(f.strategyId);
  const snapshot = f.store.snapshot(f.strategyId)!;
  const facts: AlertFacts = {
    strategy: f.repository.getStrategy(f.strategyId),
    snapshot,
    reportApplicable: true,
    now: f.clock()
  };
  for (const [ms, unconfirmed, stale, stalled] of [
    [29999, false, false, false],
    [30000, true, false, false],
    [30001, true, true, false],
    [59999, true, true, false],
    [60000, true, true, false],
    [60001, true, true, true]
  ] as const) {
    const rules = evaluateAlerts(
      { ...facts, now: new Date(Date.parse(facts.now) + ms).toISOString() },
      [],
      DEFAULT_MONITORING_POLICY
    ).map((a) => a.ruleCode);
    assert.equal(rules.includes('INTEGRITY_UNCONFIRMED'), unconfirmed);
    assert.equal(rules.includes('CHECK_STALE'), stale);
    assert.equal(rules.includes('EXECUTION_STALLED'), stalled);
  }
});

test('an execution guard without known fills warns at exactly 30 seconds', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  f.monitoring.observe({
    kind: 'action_started',
    strategyId: f.strategyId,
    occurredAt: f.clock(),
    actionId: 'synthetic-guard',
    role: null,
    step: 'ACCOUNT_GUARD'
  });
  const snapshot = {
    ...f.store.snapshot(f.strategyId)!,
    guard: {
      step: 'ACCOUNT_GUARD',
      since: f.clock(),
      evidence: 'synthetic account drift'
    }
  };
  for (const [ms, expected] of [
    [29999, false],
    [30000, true],
    [30001, true]
  ] as const) {
    const rules = evaluateAlerts(
      {
        strategy: f.repository.getStrategy(f.strategyId),
        snapshot,
        reportApplicable: false,
        now: new Date(Date.parse(f.clock()) + ms).toISOString()
      },
      [],
      DEFAULT_MONITORING_POLICY
    );
    assert.equal(
      rules.some(
        (rule) =>
          rule.ruleCode === 'EXECUTION_BLOCKED' && rule.severity === 'WARNING'
      ),
      expected
    );
  }
});
