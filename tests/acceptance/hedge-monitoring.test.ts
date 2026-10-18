import assert from 'node:assert/strict';
import test from 'node:test';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
for (const mode of ['CONCURRENT', 'CONTRACT_FIRST', 'SPOT_FIRST'] as const)
  test(`monitoring follows real ${mode} execution without adding submissions`, async (t) => {
    const f = monitoringFixture(mode);
    t.after(f.close);
    await f.coordinator.confirmAndExecute(f.strategyId);
    const detail = f.monitoring.detail(f.strategyId);
    assert.equal(detail.state, 'HEDGED');
    assert.equal(detail.integrityVerified, true);
    assert.equal(f.spot.createdRequests.length, 1);
    assert.equal(f.contract.createdRequests.length, 1);
    assert.equal(detail.report?.complete, true);
    assert.equal(detail.quantities.residualBase, '0');
  });
test('independent local scan raises CHECK_STALE while an actual order lookup is still hung', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  f.planConcurrentOrders();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
      enter = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  const lookup = f.spot.findOrderByClientId.bind(f.spot);
  f.spot.findOrderByClientId = async (...args) => {
    enter();
    await gate;
    return lookup(...args);
  };
  const run = f.reconciliation.run(f.strategyId);
  await entered;
  try {
    f.advance(30001);
    f.monitoring.scanOnce();
    assert.ok(
      f.store
        .alerts()
        .some(
          (a) =>
            a.ruleCode === 'CHECK_STALE' &&
            a.active &&
            a.severity === 'CRITICAL'
        )
    );
    assert.equal(f.monitoring.detail(f.strategyId).state, 'EXECUTING');
    assert.ok(
      f.monitoring
        .currentActions(f.strategyId)
        .some((a) => a.step === 'CLIENT_LOOKUP')
    );
  } finally {
    release();
    await run;
  }
});
test('notification retry preserves order submissions and exact waiting GTC quantities', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.executeToWaitingGtc();
  f.advance(300000);
  f.monitoring.scanOnce();
  const before =
    f.spot.createdRequests.length + f.contract.createdRequests.length;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        throw new Error('synthetic lost response after acceptance');
      }
    }
  });
  await d.runOnce();
  f.advance(10000);
  await d.runOnce();
  assert.equal(
    f.spot.createdRequests.length + f.contract.createdRequests.length,
    before
  );
  const detail = f.monitoring.detail(f.strategyId);
  assert.equal(detail.quantities.residualBase, '0.3');
  assert.equal(detail.quantities.matchingPercent, '70.00');
  assert.equal(detail.integrityVerified, false);
  assert.ok(f.store.notifications().some((n) => n.status === 'UNKNOWN'));
});
test('monitoring gap removes a green terminal claim without reopening or submitting the task', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  f.monitoring.observe({
    kind: 'gap',
    strategyId: f.strategyId,
    occurredAt: f.clock(),
    evidence: {
      check: 'late terminal evidence',
      actual: 'conflicting identity'
    }
  });
  f.monitoring.scanOnce();
  assert.equal(f.monitoring.detail(f.strategyId).integrityVerified, false);
  assert.equal(f.repository.getStrategy(f.strategyId).state, 'HEDGED');
  assert.equal(
    f.spot.createdRequests.length + f.contract.createdRequests.length,
    2
  );
  assert.ok(
    f.store.alerts().some((a) => a.ruleCode === 'REPORT_GAP' && a.active)
  );
});
