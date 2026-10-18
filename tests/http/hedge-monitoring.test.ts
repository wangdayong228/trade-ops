import assert from 'node:assert/strict';
import test from 'node:test';
import { buildServer } from '../../src/http/server.js';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
const headers = { host: '127.0.0.1:3000' };
test('list summary reads current notification projections without materializing frozen notification history', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  f.store.notifications = () => {
    throw new Error(
      'forbidden full frozen-notification history load in list summary'
    );
  };
  assert.equal(
    (await server.inject({ url: '/api/hedges/monitoring', headers }))
      .statusCode,
    200
  );
});
function serverFor(
  f: ReturnType<typeof monitoringFixture>,
  monitoring: typeof f.monitoring | null = f.monitoring
) {
  const deps = {
    registry: { ids: () => ['okx', 'bitget'] },
    preflightService: {
      run: async () => {
        throw new Error('forbidden monitoring preflight');
      }
    },
    confirmationService: {
      confirm: async () => {
        throw new Error('forbidden monitoring confirm');
      }
    },
    repository: f.repository,
    coordinator: f.coordinator,
    logger: false as const,
    ...(monitoring ? { monitoring } : {})
  };
  return buildServer(deps);
}
test('all four monitoring GET routes are read-only and the static route wins over :id', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  f.spot.findOrderByClientId = async () => {
    throw new Error('forbidden gateway access from GET');
  };
  const before = f.database.prepare('SELECT total_changes() AS n').get();
  for (const url of [
    '/api/hedges/monitoring',
    `/api/hedges/${f.strategyId}/monitoring`,
    `/api/hedges/${f.strategyId}/events`,
    '/api/hedges/alerts'
  ]) {
    const r = await server.inject({ url, headers });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.headers['cache-control'] ?? '', /no-store/);
  }
  assert.deepEqual(
    f.database.prepare('SELECT total_changes() AS n').get(),
    before
  );
  assert.equal(f.spot.createdRequests.length, 0);
  assert.equal(f.contract.createdRequests.length, 0);
});
test('strict parameters and missing monitoring fail visibly rather than showing healthy empty data', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  for (const suffix of [
    '?limit=0',
    '?limit=101',
    '?state=BROKEN',
    '?hasAlert=yes',
    '?cursor=bogus',
    '?unknown=yes'
  ])
    assert.equal(
      (await server.inject({ url: '/api/hedges/monitoring' + suffix, headers }))
        .statusCode,
      400,
      suffix
    );
  assert.equal(
    f.monitoring.health().status,
    'READY',
    'invalid client query does not mean broken monitoring storage'
  );
  const unavailable = serverFor(f, null);
  t.after(() => unavailable.close());
  assert.equal(
    (await unavailable.inject({ url: '/api/hedges/monitoring', headers }))
      .statusCode,
    503
  );
});
test('detail shows EXECUTING during submission and report applicability gates green integrity', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  const gate = f.pauseSubmission('SPOT_MARKET'),
    run = f.coordinator.confirmAndExecute(f.strategyId);
  await gate.entered;
  try {
    const data = (
      await server.inject({
        url: `/api/hedges/${f.strategyId}/monitoring`,
        headers
      })
    ).json();
    assert.equal(data.state, 'EXECUTING');
    assert.equal(data.stateLabel, '对冲中');
    assert.ok(
      data.currentActions.some((a: { step: string }) => a.step === 'SUBMITTING')
    );
    assert.equal(data.integrityVerified, false);
  } finally {
    gate.release();
    await run;
  }
  const data = (
    await server.inject({
      url: `/api/hedges/${f.strategyId}/monitoring`,
      headers
    })
  ).json();
  assert.equal(data.state, 'HEDGED');
  assert.equal(data.integrityVerified, true);
  assert.equal(data.report.complete, true);
});
test('keyset cursors bind filters and upper bound, while summary counts all tasks', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  const original = f.repository.getStrategy(f.strategyId);
  f.repository.createPending(original.preflight);
  f.repository.createPending(original.preflight);
  const first = (
    await server.inject({ url: '/api/hedges/monitoring?limit=1', headers })
  ).json();
  assert.equal(first.items.length, 1);
  assert.equal(first.summary.total, 3);
  assert.ok(first.nextCursor);
  const next = (
    await server.inject({
      url: `/api/hedges/monitoring?limit=1&cursor=${first.nextCursor}`,
      headers
    })
  ).json();
  assert.notEqual(next.items[0].strategyId, first.items[0].strategyId);
  assert.equal(
    (
      await server.inject({
        url: `/api/hedges/monitoring?state=EXECUTING&cursor=${first.nextCursor}`,
        headers
      })
    ).statusCode,
    400
  );
});
test('cursor tuple types and indexed JSON identity cannot produce a healthy empty page', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  const server = serverFor(f);
  t.after(() => server.close());
  const encode = (scope: string, upper: unknown, after: unknown) =>
    Buffer.from(
      JSON.stringify({ version: 1, scope, filter: '{}', upper, after })
    ).toString('base64url');
  for (const [route, scope, upper, after] of [
    ['/api/hedges/monitoring', 'tasks', [1, 'id'], [1, 'id']],
    ['/api/hedges/alerts', 'alerts', ['bad-time', 'id'], ['bad-time', 'id']],
    [
      `/api/hedges/${f.strategyId}/events`,
      `events:${f.strategyId}`,
      [-1, 0],
      [f.clock(), 'invalid-source', 0]
    ]
  ] as const)
    assert.equal(
      (
        await server.inject({
          url: `${route}?cursor=${encode(scope, upper, after)}`,
          headers
        })
      ).statusCode,
      400
    );
  await f.coordinator.confirmAndExecute(f.strategyId);
  f.database
    .prepare(
      'UPDATE hedge_monitoring_snapshots SET observed_at=? WHERE strategy_id=?'
    )
    .run('2000-01-01T00:00:00.000Z', f.strategyId);
  const before = f.database.prepare('SELECT total_changes() AS n').get();
  assert.notEqual(
    (await server.inject({ url: '/api/hedges/monitoring', headers }))
      .statusCode,
    200
  );
  assert.deepEqual(
    f.database.prepare('SELECT total_changes() AS n').get(),
    before,
    'a failed GET must remain read-only, including monitoring tables'
  );
  assert.equal(f.monitoring.health().status, 'DEGRADED');
  f.monitoring.scanOnce();
  assert.ok(
    f.store.alerts().some((alert) => alert.ruleCode === 'MONITORING_FAULT')
  );
});
