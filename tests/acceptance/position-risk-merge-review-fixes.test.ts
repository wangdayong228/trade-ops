import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { PositionRiskMonitor } from '../../src/position-risk/position-risk-monitor.js';
import type { PositionRiskSource } from '../../src/position-risk/position-risk-source.js';
import type { RawRiskRead } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import { DingtalkClient } from '../../src/notifications/dingtalk-client.js';
import type { FrozenNotificationPayload } from '../../src/monitoring/hedge-monitoring-types.js';
import { validateRiskAlert } from '../../src/monitoring/monitoring-records.js';
import { buildServer } from '../../src/http/server.js';
import { bitgetRawReads, okxRawReads } from '../support/position-risk-fixtures.js';
import { FakeRiskClock } from '../support/fake-risk-clock.js';

function fixture(t: TestContext, initial: RawRiskRead[]) {
  const clock = new FakeRiskClock(), db = new Database(':memory:');
  new SqliteStrategyRepository(db);
  const exchangeId = initial[0]!.exchangeId;
  const repo = new SqlitePositionRiskRepository(db, clock.wallMs, [exchangeId], policy, true, true);
  let reads = initial;
  const source: PositionRiskSource = { exchangeId, accountAlias: exchangeId, read: async (part, ctx) => ({
    ...reads.find(r => r.part === part)!, generation: ctx.generation,
    startedAtMs: clock.wallMs(), finishedAtMs: clock.wallMs()
  }) };
  const monitor = new PositionRiskMonitor({ sources: [source], repository: repo, policy, clock });
  const calls: FrozenNotificationPayload[] = [];
  const options = { store: repo.shared, nowMs: clock.wallMs, monotonicMs: clock.monoMs, random: () => 0,
    atAllOnCritical: true, currentMonitoringTrusted: (_id: string | null, alert: Parameters<typeof repo.isAlertTrusted>[0]) => repo.isAlertTrusted(alert) };
  const dispatcher = new NotificationDispatcher({ ...options, sender: { send: async p => {
    calls.push(p); return { kind: 'ACCEPTED', evidence: 'synthetic acceptance' };
  } } });
  t.after(async () => { await dispatcher.stop(); await monitor.stop(); db.close(); });
  return { db, clock, repo, monitor, dispatcher, calls, options,
    setReads: (next: RawRiskRead[]) => { reads = next; },
    sample: async () => { await monitor.runOnce(exchangeId); monitor.scanCoverage(); },
    liquidation: () => repo.shared.alerts('POSITION_RISK').find(a => a.ruleCode === 'LIQUIDATION')!
  };
}
const partialOkx = () => okxRawReads({ adl: '', markPx: '98', liqPx: '100' });

test('fresh OKX liquidation remains trusted through monitor, coverage scan and critical notification when ADL is missing', async t => {
  const f = fixture(t, partialOkx());
  await f.sample();
  for (let i = 0; i < 4; i++) { await f.dispatcher.runOnce(); await f.clock.advance(6100); }
  const message = f.calls.find(p => p.title.includes('LIQUIDATION'));
  assert.ok(message, 'real dispatcher must reach the fake sender');
  assert.equal(message.atAll, true, '98/100 is critical; unrelated missing ADL must not suppress configured @all');
  assert.doesNotMatch(message.title, /当前无法核实/);
});

test('repeated partial responses retain current liquidation while the incomplete source still escalates its coverage gap', async t => {
  const f = fixture(t, partialOkx());
  for (let i = 0; i <= 12; i++) {
    if (i) await f.clock.advance(10000);
    await f.sample();
    const alert = f.repo.readAlerts({ limit: 100 }).items.find(a => a.ruleId === 'LIQUIDATION')!;
    assert.equal(alert.evidence.currentValidity, 'CURRENT', `fresh sample at ${i * 10}s must remain current`);
    assert.equal(f.repo.isAlertTrusted(f.liquidation()), true);
  }
  const gap = f.repo.shared.alerts('POSITION_RISK').find(a => a.ruleCode === 'COVERAGE' && validateRiskAlert(a.evidence).subjectKey === 'positions')!;
  assert.equal(gap.active, true);
  assert.equal(gap.severity, 'CRITICAL', 'partial responses must not conceal the 120-second completeness gap');
});

test('Bitget isolated liquidation stays trusted when margin ratio in the same response is invalid', async t => {
  const f = fixture(t, bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '98' }, { rank: '0' }));
  await f.sample();
  assert.equal(f.repo.isAlertTrusted(f.liquidation()), true);
  await f.clock.advance(30000); await f.sample();
  assert.equal(f.repo.readAlerts({ limit: 100 }).items.find(a => a.ruleId === 'LIQUIDATION')!.evidence.currentValidity, 'CURRENT');
});

test('fresh Bitget no-estimate samples end liquidation despite an aged independent isolated-margin gap', async t => {
  const f = fixture(t, bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '98' }, { rank: '0' }));
  for (let i = 0; i <= 3; i++) {
    if (i) await f.clock.advance(10000);
    await f.sample();
  }
  f.setReads(bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '0' }, { rank: '0' }));
  for (let i = 0; i < 2; i++) { await f.clock.advance(10000); await f.sample(); }
  assert.equal(f.liquidation().active, false, 'coverage scan must preserve both fresh NOT_APPLICABLE recovery samples');
  assert.equal(validateRiskAlert(f.liquidation().evidence).endReason, 'NO_ESTIMATED_LIQUIDATION');
  assert.equal(f.repo.isAlertTrusted(f.liquidation()), true);
  for (let i = 0; i < 4; i++) { await f.dispatcher.runOnce(); await f.clock.advance(6100); }
  const message = f.calls.find(p => p.title.includes('LIQUIDATION'))!;
  assert.ok(message); assert.match(message.title, /已结束/);
  assert.match(message.text, /交易所当前无估计强平价/); assert.equal(message.atAll, false);
  assert.ok(f.repo.shared.alerts('POSITION_RISK').some(a => a.ruleCode === 'COVERAGE' && a.active));
});

test('complete position-absence samples end an old risk despite an aged independent field gap on another position', async t => {
  const f = fixture(t, bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '98' }, { rank: '0' }));
  for (let i = 0; i <= 3; i++) {
    if (i) await f.clock.advance(10000);
    await f.sample();
  }
  const oldId = f.liquidation().id;
  f.setReads(bitgetRawReads({ symbol: 'ETHUSDT', marginMode: 'isolated', marginRatio: '' }, { symbol: 'ETHUSDT', rank: '0' }));
  for (let i = 0; i < 2; i++) { await f.clock.advance(10000); await f.sample(); }
  const ended = f.repo.shared.alert(oldId)!;
  assert.equal(ended.active, false, 'coverage scan must preserve both complete position-absence samples');
  assert.equal(validateRiskAlert(ended.evidence).endReason, 'POSITION_ABSENT');
  assert.equal(f.repo.isAlertTrusted(ended), true);
  assert.ok(f.repo.shared.alerts('POSITION_RISK').some(a => a.ruleCode === 'COVERAGE' && a.active));
});

for (const ending of ['POSITION_ABSENT', 'NO_ESTIMATED_LIQUIDATION'] as const) {
  test(`an actually expired ${ending} sample cannot bridge two recovery rounds during a completeness gap`, async t => {
    const f = fixture(t, bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '98' }, { rank: '0' }));
    await f.sample(); await f.clock.advance(30000); await f.sample();
    f.setReads(ending === 'NO_ESTIMATED_LIQUIDATION'
      ? bitgetRawReads({ marginMode: 'isolated', marginRatio: '', liquidationPrice: '0' }, { rank: '0' })
      : bitgetRawReads({ symbol: 'ETHUSDT', marginMode: 'isolated', marginRatio: '' }, { symbol: 'ETHUSDT', rank: '0' }));
    await f.clock.advance(10000); await f.sample();
    const id = f.liquidation().id;
    assert.equal(validateRiskAlert(f.repo.shared.alert(id)!.evidence).recoveryCount, 1);
    await f.clock.advance(30000); f.monitor.scanCoverage();
    assert.equal(validateRiskAlert(f.repo.shared.alert(id)!.evidence).recoveryCount, 0, 'real response expiry must still reset recovery');
    await f.sample();
    assert.equal(f.repo.shared.alert(id)!.active, true, 'only one fresh sample follows the expired evidence');
    await f.clock.advance(10000); await f.sample();
    assert.equal(f.repo.shared.alert(id)!.active, false);
  });
}

for (const failure of ['expired', 'failed response', 'invalid account mode', 'clock rollback', 'restart'] as const) {
  test(`partial-response liquidation remains fail closed after ${failure}`, async t => {
    const f = fixture(t, partialOkx()); await f.sample();
    if (failure === 'expired') await f.clock.advance(30000);
    if (failure === 'failed response') {
      f.setReads(partialOkx().map(r => r.part === 'positions' ? { ...r, response: null, failure: 'synthetic unavailable positions' } : r));
      await f.sample();
    }
    if (failure === 'invalid account mode') { f.setReads(okxRawReads({}, '1')); await f.sample(); }
    if (failure === 'clock rollback') f.clock.rollbackWall(1);
    if (failure === 'restart') f.repo.resetForProcess();
    f.monitor.scanCoverage();
    assert.equal(f.repo.isAlertTrusted(f.liquidation()), false);
    if (failure === 'expired') assert.equal(f.repo.readAlerts({ limit: 100 }).items.find(a => a.ruleId === 'LIQUIDATION')!.evidence.currentValidity, 'STALE');
  });
}

function endingReads(ending: 'POSITION_ABSENT' | 'NO_ESTIMATED_LIQUIDATION') {
  return ending === 'POSITION_ABSENT'
    ? bitgetRawReads().map(r => r.part === 'positions' || r.part === 'adl' ? { ...r, response: { code: '00000', data: [] } } : r)
    : bitgetRawReads({ liquidationPrice: '0' }, { rank: '0' });
}
async function endedFixture(t: TestContext, ending: 'POSITION_ABSENT' | 'NO_ESTIMATED_LIQUIDATION') {
  const f = fixture(t, bitgetRawReads({ liquidationPrice: '98' }, { rank: '0' }));
  await f.sample(); f.setReads(endingReads(ending));
  for (let i = 0; i < 2; i++) { await f.clock.advance(10000); await f.sample(); }
  assert.equal(f.liquidation().active, false);
  assert.equal(validateRiskAlert(f.liquidation().evidence).endReason, ending);
  return f;
}
for (const ending of ['POSITION_ABSENT', 'NO_ESTIMATED_LIQUIDATION'] as const) {
  test(`fresh ${ending} evidence produces an explicit ended notification without @all`, async t => {
    const f = await endedFixture(t, ending);
    await f.dispatcher.runOnce();
    const message = f.calls.find(p => p.title.includes('LIQUIDATION'))!;
    assert.ok(message);
    assert.match(message.title, /已结束/);
    assert.doesNotMatch(message.text, /当前无法核实/);
    assert.match(message.text, ending === 'POSITION_ABSENT' ? /连续两轮完整清单中持仓不再可见/ : /交易所当前无估计强平价/);
    assert.equal(message.atAll, false);
  });
  for (const failure of ['disabled', 'restart', 'expired', 'failed response', 'account mode changed', 'contradictory positions', 'position returned', 'clock rollback'] as const) {
    test(`${ending} does not trust historical ending evidence after ${failure}`, async t => {
      const f = await endedFixture(t, ending);
      if (failure === 'disabled') {
        const disabled = new SqlitePositionRiskRepository(f.db, f.clock.wallMs, ['bitget'], policy, false, true);
        assert.equal(disabled.isAlertTrusted(f.liquidation()), false); return;
      }
      if (failure === 'restart') f.repo.resetForProcess();
      if (failure === 'expired') await f.clock.advance(30000);
      if (failure === 'clock rollback') f.clock.rollbackWall(1);
      if (failure === 'failed response') {
        f.setReads(endingReads(ending).map(r => r.part === 'positions' ? { ...r, response: null, failure: 'synthetic unavailable positions' } : r));
        await f.sample();
      }
      if (failure === 'account mode changed') {
        f.setReads(bitgetRawReads({ liquidationPrice: '0', posMode: 'one_way_mode' }, { rank: '0' })); await f.sample();
      }
      if (failure === 'contradictory positions') {
        f.setReads(endingReads(ending).map(r => r.part === 'positions' ? { ...r, response: { code: '00000', data: [{ symbol: 'BTCUSDT' }] } } : r));
        await f.sample();
      }
      if (failure === 'position returned') {
        f.setReads(bitgetRawReads({ liquidationPrice: '98' }, { rank: '0' })); await f.sample();
      }
      f.monitor.scanCoverage();
      assert.equal(f.repo.isAlertTrusted(f.liquidation()), false);
    });
  }
}

test('risk HTTP views remove internal repair tags recursively while preserving persisted channel repair evidence', async t => {
  const f = fixture(t, okxRawReads()); await f.sample();
  let outbound = 0;
  const sender = new DingtalkClient({ config: { status: 'READY', accessToken: 'synthetic-test-token', secret: 'synthetic-test-secret', atAllOnCritical: true },
    nowMs: f.clock.wallMs, fetch: async () => {
      outbound++; return new Response(JSON.stringify({ errcode: 400101, errmsg: 'synthetic auth rejection' }), { status: 200 });
    } });
  const tag = sender.configurationTag()!;
  const dispatcher = new NotificationDispatcher({ ...f.options, sender, configurationTag: tag });
  t.after(() => dispatcher.stop());
  await dispatcher.runOnce();
  const item = f.repo.shared.notifications().find(n => n.diagnostic?.repairTag === tag)!;
  assert.ok(item, 'real dispatcher must persist fake authentication refusal');
  assert.equal(item.status, 'BLOCKED');
  const syntheticDiagnosticSecret = 'synthetic-private-diagnostic-value';
  f.repo.setModuleHealth(() => ({ status: 'DEGRADED', evidence: { message: syntheticDiagnosticSecret, nested: { repairTag: tag, stack: 'synthetic private stack' } } }));
  const server = buildServer(Object.assign({ registry: { ids: () => [] }, repository: new SqliteStrategyRepository(f.db),
    preflightService: { run: async () => { throw new Error('forbidden'); } },
    confirmationService: { confirm: async () => { throw new Error('forbidden'); } },
    coordinator: { confirmAndExecute: async () => { throw new Error('forbidden'); } }, logger: false as const },
  { monitoringRepository: f.repo, monitoringNowMs: f.clock.wallMs, secretProvider: () => [syntheticDiagnosticSecret] }));
  t.after(() => server.close());
  const before = outbound;
  for (const url of ['/api/position-risk', '/api/position-risk/alerts', `/api/position-risk/alerts/${item.alertId}`]) {
    const response = await server.inject({ url, headers: { host: '127.0.0.1:3000' } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.includes(tag), false, `${url} must not expose internal signing configuration equality tags`);
    assert.equal(response.body.includes('repairTag'), false);
    assert.equal(response.body.includes('synthetic private stack'), false);
    assert.equal(response.body.includes(syntheticDiagnosticSecret), false, 'existing secretProvider must reach risk routes');
    if (url.includes(item.alertId)) assert.match(response.body, /400101/, 'public diagnostics keep useful protocol failure evidence');
  }
  assert.equal(outbound, before, 'GET requests must not cause outbound calls');
  assert.equal(f.repo.shared.notification(item.id)!.diagnostic?.repairTag, tag, 'public projection must preserve internal repair evidence');
  assert.equal(f.repo.shared.notificationState().lastFailure?.repairTag, tag);
});
