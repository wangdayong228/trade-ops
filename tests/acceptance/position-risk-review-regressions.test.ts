import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { normalizeRiskReads, type RawRiskRead } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { PositionRiskMonitor } from '../../src/position-risk/position-risk-monitor.js';
import type { PositionRiskSource } from '../../src/position-risk/position-risk-source.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import type { FrozenNotificationPayload } from '../../src/monitoring/hedge-monitoring-types.js';
import { bitgetRawReads } from '../support/position-risk-fixtures.js';
import { FakeRiskClock } from '../support/fake-risk-clock.js';
function fixture(t: TestContext, clock = new FakeRiskClock()) {
  const db = new Database(':memory:');
  new SqliteStrategyRepository(db);
  t.after(() => db.close());
  const repo = new SqlitePositionRiskRepository(db, clock.wallMs, ['bitget'], policy, true, true);
  const calls: FrozenNotificationPayload[] = [];
  const dispatcher = new NotificationDispatcher({ store: repo.shared, sender: { send: async p => {
    calls.push(p); return {kind: 'ACCEPTED', evidence: 'synthetic acceptance'};
  } }, nowMs: clock.wallMs, monotonicMs: clock.monoMs, random: () => 0,
  atAllOnCritical: true, currentMonitoringTrusted: (_id, alert) => repo.isAlertTrusted(alert) });
  const observe = (reads: RawRiskRead[], generation: number) => repo.applyObservation(normalizeRiskReads(reads.map(r => ({
    ...r, generation, startedAtMs: clock.wallMs(), finishedAtMs: clock.wallMs()
  }))), policy);
  return { db, repo, clock, calls, dispatcher, observe };
}
test('a failed ADL endpoint must not make a fresh critical liquidation alert untrusted', async t => {
  const f = fixture(t);
  f.observe(bitgetRawReads({liquidationPrice: '98'}, {rank: '0'}).map(r =>
    r.part === 'adl' ? {...r, response: null, failure: 'synthetic ADL unavailable'} : r), 1);
  const alert = f.repo.readAlerts({limit: 100}).items.find(a => a.ruleId === 'LIQUIDATION')!;
  assert.equal(alert.evidence.currentValidity, 'CURRENT');
  await f.dispatcher.runOnce();
  const message = f.calls.find(p => p.title.includes('LIQUIDATION'))!;
  assert.equal(message.atAll, true, 'fresh critical liquidation should remain eligible for its configured @all');
});
test('a position missing for one round must not be sent as a trusted critical @all', async t => {
  const f = fixture(t);
  f.observe(bitgetRawReads({liquidationPrice: '98'}, {rank: '0'}), 1);
  const empty = bitgetRawReads({liquidationPrice: '98'}, {rank: '0'}).map(r =>
    r.part === 'positions' || r.part === 'adl' ? {...r, response: {code: '00000', data: []}} : r);
  f.observe(empty, 2);
  const alert = f.repo.readAlerts({limit: 100}).items.find(a => a.ruleId === 'LIQUIDATION')!;
  assert.equal(alert.evidence.currentValidity, 'UNVERIFIED');
  await f.dispatcher.runOnce();
  const message = f.calls.find(p => p.title.includes('LIQUIDATION'))!;
  assert.equal(message.atAll, false, 'unknown current risk must not @all');
});
test('disabled or restarted risk collection cannot treat an old coverage alarm as currently verified', t => {
  const f=fixture(t);
  f.repo.applyCoverageTick(f.clock.wallMs(),[{exchangeId:'bitget',accountAlias:'bitget',part:'positions',ageMs:120000,awaitingRefresh:true}]);
  const alert=f.repo.shared.alerts('POSITION_RISK').find(a=>a.ruleCode==='COVERAGE')!;
  assert.equal(f.repo.isAlertTrusted(alert),true,'a locally observed coverage failure is current evidence');
  const disabled=new SqlitePositionRiskRepository(f.db,f.clock.wallMs,['bitget'],policy,false,true);
  assert.equal(disabled.isAlertTrusted(alert),false,'disabled collection does not verify the old failure');
  f.repo.resetForProcess();
  assert.equal(f.repo.isAlertTrusted(f.repo.shared.alert(alert.id)!),false,'restart requires new local coverage evidence');
});
test('source freshness must begin when that source finishes, not when the whole round finishes', async t => {
  const f = fixture(t);
  const source: PositionRiskSource = {exchangeId: 'bitget', accountAlias: 'bitget', read: async (part, ctx) => {
    const startedAtMs = f.clock.wallMs();
    if (part !== 'positions') await f.clock.sleep(4000, ctx.signal);
    return {...bitgetRawReads().find(r => r.part === part)!, generation: ctx.generation, startedAtMs, finishedAtMs: f.clock.wallMs()};
  }};
  const monitor = new PositionRiskMonitor({sources: [source], repository: f.repo, policy, clock: f.clock});
  const round = monitor.runOnce('bitget');
  await f.clock.advance(4000); await round;
  await f.clock.advance(26000); monitor.scanCoverage();
  const expired = f.repo.readAlerts({limit: 100}).items.filter(a => a.ruleId === 'COVERAGE' && a.subjectKey === 'positions');
  await monitor.stop();
  assert.equal(expired.length, 1, 'positions have reached the specified 30-second stale boundary');
});
test('contradictory Bitget account position modes must never provide recovery samples', t => {
  const f = fixture(t);
  f.observe(bitgetRawReads({liquidationPrice: '98'}, {rank: '0'}), 1);
  const id = f.repo.readAlerts({limit: 100}).items.find(a => a.ruleId === 'LIQUIDATION')!.id;
  const mixed = bitgetRawReads({liquidationPrice: '50'}, {rank: '0'}).map(r => {
    if (r.part === 'positions') return {...r, response: {code: '00000', data: [
      ...(r.response as {data: Record<string, unknown>[]}).data, {...(r.response as {data: Record<string, unknown>[]}).data[0], symbol: 'ETHUSDT', posMode: 'one_way_mode'}
    ]}};
    if (r.part === 'adl') return {...r, response: {code: '00000', data: [
      ...(r.response as {data: Record<string, unknown>[]}).data, {...(r.response as {data: Record<string, unknown>[]}).data[0], symbol: 'ETHUSDT'}
    ]}};
    return r;
  });
  for (let generation = 2; generation <= 4; generation++) {
    const observation = normalizeRiskReads(mixed.map(r => ({...r, generation})));
    assert.equal(observation.sourceStates.find(s => s.part === 'positions')!.state, 'INVALID');
    assert.equal(observation.accountMode, null);
    f.repo.applyObservation(observation, policy);
  }
  const result = f.repo.readAlert(id, {limit: 100})!.alert;
  assert.equal(result.active, true, 'INVALID account mode observations cannot prove threshold recovery');
  f.observe(bitgetRawReads({liquidationPrice: '50'}, {rank: '0'}), 5);
  f.observe(bitgetRawReads({liquidationPrice: '50'}, {rank: '0'}), 6);
  assert.equal(f.repo.readAlert(id, {limit: 100})!.alert.active, false, 'two trustworthy samples after the conflict prove recovery');
});
