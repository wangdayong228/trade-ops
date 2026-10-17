import assert from 'node:assert/strict';
import test from 'node:test';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
import { HedgeMonitoring } from '../../src/monitoring/hedge-monitoring.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import type { HedgeObserver } from '../../src/monitoring/hedge-monitoring-types.js';

for (const step of [
  'ACCOUNT_SETTINGS',
  'PREPARING',
  'GTC_RULES',
  'GTC_PRICE'
]) {
  test(`${step} remains readable while its actual fake gateway operation is pending`, async (t) => {
    const f = monitoringFixture(
      step.startsWith('GTC') ? 'SPOT_FIRST' : 'CONCURRENT'
    );
    t.after(f.close);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pause =
      <Args extends unknown[], Result>(
        operation: (...args: Args) => Promise<Result>
      ) =>
      async (...args: Args): Promise<Result> => {
        enter();
        await gate;
        return operation(...args);
      };
    if (step === 'ACCOUNT_SETTINGS')
      f.contract.fetchAccountSettings = pause(
        f.contract.fetchAccountSettings.bind(f.contract)
      );
    if (step === 'PREPARING')
      f.spot.prepareOrder = pause(f.spot.prepareOrder.bind(f.spot));
    if (step === 'GTC_RULES')
      f.contract.loadMarket = pause(f.contract.loadMarket.bind(f.contract));
    if (step === 'GTC_PRICE')
      f.contract.quantizePrice = pause(
        f.contract.quantizePrice.bind(f.contract)
      );
    const running = f.coordinator.confirmAndExecute(f.strategyId);
    await entered;
    try {
      assert.ok(
        f.monitoring
          .detail(f.strategyId)
          .currentActions.some((action) => action.step === step)
      );
      assert.equal(f.monitoring.detail(f.strategyId).integrityVerified, false);
    } finally {
      release();
      await running;
    }
    assert.equal(f.monitoring.currentActions(f.strategyId).length, 0);
    assert.equal(f.spot.createdRequests.length, 1);
    assert.equal(f.contract.createdRequests.length, 1);
  });
}

test('submillisecond monotonic progress is not mistaken for a backward millisecond wall clock', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  let monotonic = 100.2;
  const m = new HedgeMonitoring(f.repository, f.store, f.clock, undefined, {
    monotonicMs: () => monotonic
  });
  for (let i = 0; i < 2; i++) {
    monotonic += 0.2;
    m.observe({
      kind: 'monitor_cycle',
      phase: 'finished',
      strategyId: null,
      occurredAt: f.clock()
    });
  }
  assert.equal(m.health().status, 'READY');
});

test('submission action is visible before the fake network returns and independent for each leg', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const spot = f.pauseSubmission('SPOT_MARKET'),
    contract = f.pauseSubmission('CONTRACT_MARKET');
  const running = f.coordinator.confirmAndExecute(f.strategyId);
  await Promise.all([spot.entered, contract.entered]);
  try {
    assert.equal(
      f.monitoring
        .currentActions(f.strategyId)
        .filter((a) => a.step === 'SUBMITTING').length,
      2
    );
    spot.release();
    await new Promise((r) => setImmediate(r));
    assert.ok(
      f.monitoring
        .currentActions(f.strategyId)
        .some((a) => a.role === 'CONTRACT_MARKET' && a.step === 'SUBMITTING')
    );
    const detail = f.monitoring.detail(f.strategyId);
    assert.equal(
      detail.orders.find((o) => o.role === 'SPOT_MARKET')?.progress,
      'ACCEPTED'
    );
    assert.equal(
      detail.orders.find((o) => o.role === 'CONTRACT_MARKET')?.progress,
      'SUBMITTING'
    );
    assert.equal(
      detail.stages.find((s) => s.key === 'INITIAL')?.status,
      'RUNNING'
    );
  } finally {
    spot.release();
    contract.release();
    await running;
  }
  assert.equal(f.monitoring.currentActions(f.strategyId).length, 0);
  assert.ok(
    f.database
      .prepare(
        "SELECT id FROM hedge_monitoring_events WHERE kind='action_started'"
      )
      .all().length > 0
  );
  assert.equal(f.spot.createdRequests.length, 1);
  assert.equal(f.contract.createdRequests.length, 1);
});

test('stage facts distinguish waiting GTC from completed final reconciliation', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.executeToWaitingGtc();
  const detail = f.monitoring.detail(f.strategyId);
  assert.equal(
    detail.stages.find((s) => s.key === 'INITIAL')?.status,
    'COMPLETED'
  );
  assert.equal(detail.stages.find((s) => s.key === 'GTC')?.status, 'WAITING');
  assert.equal(detail.stages.find((s) => s.key === 'FINAL')?.status, 'WAITING');
  assert.equal(
    detail.orders.find((o) => o.role === 'CONTRACT_HEDGE_GTC')?.progress,
    'PARTIALLY_FILLED'
  );
});
test('alert quantities retain their actual report time without making unchanged checks create new summaries', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.executeToWaitingGtc();
  f.advance(300000);
  f.monitoring.scanOnce();
  const alert = f.store.alerts().find((a) => a.ruleCode === 'GTC_WAIT')!;
  assert.ok(alert);
  const context = (alert.evidence as { context: { quantitiesAt: string } })
    .context;
  assert.equal(
    context.quantitiesAt,
    f.store.snapshot(f.strategyId)!.report!.completedAt
  );
  const before = f.store.notifications(alert.id).length;
  f.advance(1000);
  await f.reconciliation.run(f.strategyId);
  assert.equal(
    f.store.alerts().find((a) => a.id === alert.id)!.revision,
    alert.revision
  );
  assert.equal(f.store.notifications(alert.id).length, before);
});

test('monitoring write failure is visible and cannot cause duplicate orders', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.database.exec(
    "CREATE TEMP TRIGGER fail_monitor BEFORE INSERT ON hedge_monitoring_snapshots BEGIN SELECT RAISE(ABORT,'synthetic monitoring disk failure'); END;"
  );
  await f.coordinator.confirmAndExecute(f.strategyId);
  assert.equal(f.monitoring.health().status, 'DEGRADED');
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'HEDGED');
  assert.equal(f.spot.createdRequests.length, 1);
  assert.equal(f.contract.createdRequests.length, 1);
});

test('lookup failure on one leg preserves checks of the other leg and leaves residual unknown', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  f.failLookup('SPOT_MARKET');
  await f.reconciliation.run(f.strategyId);
  const report = f.store.snapshot(f.strategyId)?.report;
  assert.ok(report);
  assert.equal(report.complete, false);
  assert.ok(
    report.checks.some(
      (c) => c.role === 'CONTRACT_MARKET' && c.status === 'PASSED'
    )
  );
  assert.ok(
    report.checks.some((c) => c.role === 'SPOT_MARKET' && c.status === 'FAILED')
  );
  assert.equal(
    report.checks.find(
      (c) => c.role === 'SPOT_MARKET' && c.check === 'snapshotPersistence'
    )?.status,
    'NOT_RUN'
  );
  assert.equal(report.quantities.residualBase, null);
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'EXECUTING');
});

test('real complete reconciliation proves HEDGED; observed_state does not renew its report', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  const report = f.store.snapshot(f.strategyId)?.report;
  assert.ok(report?.complete);
  assert.equal(report.result.kind, 'written');
  assert.equal(report.quantities.matchingPercent, '100.00');
  f.advance(60000);
  await f.reconciliation.run(f.strategyId);
  assert.equal(f.store.snapshot(f.strategyId)?.report?.id, report.id);
  assert.equal(
    f.store.snapshot(f.strategyId)?.lastCompleteCheckAt,
    report.completedAt
  );
});

test('snapshot persistence and final state write publish their steps before the actual writes', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  const observed: string[] = [];
  const attach = f.repository.attachOrderSnapshot.bind(f.repository);
  f.repository.attachOrderSnapshot = (id, snapshot) => {
    if (
      f.monitoring
        .currentActions(f.strategyId)
        .some((a) => a.step === 'SNAPSHOT_PERSISTENCE')
    )
      observed.push('snapshot');
    return attach(id, snapshot);
  };
  const transition = f.repository.transition.bind(f.repository);
  f.repository.transition = (...args) => {
    if (
      f.monitoring
        .currentActions(f.strategyId)
        .some((a) => a.step === 'STATE_WRITE')
    )
      observed.push('state');
    return transition(...args);
  };
  await f.reconciliation.run(f.strategyId);
  assert.deepEqual(observed, ['snapshot', 'snapshot', 'state']);
  assert.equal(f.monitoring.currentActions(f.strategyId).length, 0);
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'HEDGED');
});
test('outbox failure atomically rolls back alert changes and exposes a monitoring fault', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  f.failLookup('SPOT_MARKET');
  await f.reconciliation.run(f.strategyId);
  f.advance(30000);
  f.database.exec(
    "CREATE TEMP TRIGGER fail_outbox BEFORE INSERT ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT,'synthetic outbox disk failure'); END;"
  );
  f.monitoring.scanOnce();
  assert.deepEqual(f.store.alerts(), []);
  assert.equal(f.monitoring.health().status, 'DEGRADED');
});
test('normal polling cannot clear a degraded coverage gap without a new complete report', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.database.exec(
    "CREATE TEMP TRIGGER fail_monitor_once BEFORE INSERT ON hedge_monitoring_snapshots BEGIN SELECT RAISE(ABORT,'synthetic missing observations'); END;"
  );
  await f.coordinator.confirmAndExecute(f.strategyId);
  f.database.exec('DROP TRIGGER fail_monitor_once');
  await f.reconciliation.run(f.strategyId);
  assert.equal(f.monitoring.detail(f.strategyId).integrityVerified, false);
  assert.equal(f.store.snapshot(f.strategyId)?.coverage, 'GAP');
});
test('a persisted monitoring fault is visible in alerts and unrelated observations cannot clear corrupt storage', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  f.database
    .prepare(
      'UPDATE hedge_monitoring_snapshots SET data_json=? WHERE strategy_id=?'
    )
    .run('{}', f.strategyId);
  assert.throws(() => f.monitoring.detail(f.strategyId));
  assert.equal(f.monitoring.health().status, 'DEGRADED');
  f.monitoring.scanOnce();
  assert.ok(
    f.store.alerts().some((a) => a.ruleCode === 'MONITORING_FAULT' && a.active)
  );
  f.monitoring.observe({
    kind: 'monitor_cycle',
    strategyId: null,
    phase: 'finished',
    occurredAt: f.clock()
  });
  assert.equal(f.monitoring.health().status, 'DEGRADED');
});
test('restart with a backward clock preserves upgraded alerts and reports timing degradation', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.executeToWaitingGtc();
  f.advance(900000);
  f.monitoring.scanOnce();
  assert.equal(
    f.store.alerts().find((a) => a.ruleCode === 'GTC_WAIT')?.severity,
    'CRITICAL'
  );
  f.advance(-3600000);
  const restarted = new HedgeMonitoring(f.repository, f.store, f.clock);
  restarted.scanOnce();
  assert.equal(restarted.health().status, 'DEGRADED');
  assert.equal(
    f.store.alerts().find((a) => a.ruleCode === 'GTC_WAIT' && a.active)
      ?.severity,
    'CRITICAL'
  );
});
test('verified positive residual blocked by GTC pricing alerts immediately with its exact reason', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.contract.quantizePrice = async () => {
    throw new Error('synthetic GTC precision unavailable');
  };
  await f.executeToWaitingGtc();
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'EXECUTING');
  assert.ok(
    f.store
      .alerts()
      .some(
        (a) =>
          a.active &&
          a.ruleCode === 'EXPOSURE_BLOCKED' &&
          a.severity === 'CRITICAL'
      )
  );
});
test('definitely-not-submitted intents checked absent can form a complete NO_FILL failure report', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  for (const o of f.repository.listOrders(f.strategyId))
    f.repository.markDefinitelyNotSubmitted(o.id, 'ORDER_SUBMISSION_FAILED');
  f.spot.findOrderByClientId = async () => null;
  f.contract.findOrderByClientId = async () => null;
  await f.reconciliation.run(f.strategyId);
  const detail = f.monitoring.detail(f.strategyId);
  assert.equal(detail.state, 'FAILED');
  assert.equal(detail.report?.complete, true);
  assert.equal(detail.quantities.residualBase, '0');
  assert.equal(detail.quantities.matchingPercent, null);
  assert.equal(detail.integrityVerified, false);
  assert.equal(
    detail.report?.checks.find((c) => c.check === 'snapshotPersistence')
      ?.status,
    'NOT_APPLICABLE'
  );
});
test('even a broken observation clock cannot stop or repeat the authorized trading operation', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const observer: HedgeObserver = () => {
    throw new Error('synthetic observer failure');
  };
  observer.now = () => {
    throw new Error('synthetic observation clock failure');
  };
  const registry = new ExchangeRegistry(
    new Map([
      ['okx', f.spot],
      ['bitget', f.contract]
    ])
  );
  const reconciliation = new HedgeReconciliation(
    registry,
    f.repository,
    undefined,
    undefined,
    observer
  );
  await new HedgeCoordinator(
    registry,
    f.repository,
    reconciliation,
    undefined,
    undefined,
    observer
  ).confirmAndExecute(f.strategyId);
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'HEDGED');
  assert.equal(
    f.spot.createdRequests.length + f.contract.createdRequests.length,
    2
  );
});
test('failed atomic planning ends its current action and retains the concrete failure without sending either leg', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.database.exec(
    "CREATE TEMP TRIGGER fail_plan BEFORE INSERT ON strategy_orders BEGIN SELECT RAISE(ABORT,'synthetic planning storage failure'); END;"
  );
  await assert.rejects(f.coordinator.confirmAndExecute(f.strategyId));
  assert.equal(f.monitoring.currentActions(f.strategyId).length, 0);
  assert.equal(
    f.spot.createdRequests.length + f.contract.createdRequests.length,
    0
  );
  assert.match(
    JSON.stringify(f.store.snapshot(f.strategyId)?.guard),
    /synthetic planning storage failure/
  );
});
test('a failed coordinator price result retains its original diagnostic evidence', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const quantize = f.contract.quantizePrice.bind(f.contract);
  let calls = 0;
  f.contract.quantizePrice = async (...args) => {
    if (++calls >= 2)
      throw new Error('synthetic second GTC price guard failure');
    return quantize(...args);
  };
  await f.executeToWaitingGtc();
  assert.match(
    JSON.stringify(f.store.snapshot(f.strategyId)?.guard),
    /synthetic second GTC price guard failure/
  );
});
test('equal fills with a failed state CAS cannot become a complete report', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  f.repository.transition = () => false;
  await f.reconciliation.run(f.strategyId);
  const detail = f.monitoring.detail(f.strategyId);
  assert.equal(detail.state, 'EXECUTING');
  assert.equal(detail.report?.complete, false);
  assert.equal(detail.integrityVerified, false);
  assert.equal(
    detail.report?.checks.find((c) => c.check === 'stateWrite')?.status,
    'FAILED'
  );
  f.advance(30000);
  f.monitoring.scanOnce();
  assert.ok(
    f.store
      .alerts()
      .some((a) => a.active && a.ruleCode === 'INTEGRITY_UNCONFIRMED')
  );
});
