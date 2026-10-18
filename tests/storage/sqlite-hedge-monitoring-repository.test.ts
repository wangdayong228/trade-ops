import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqliteFundingRateRepository } from '../../src/storage/sqlite-funding-rate-repository.js';
import { SqliteHedgeMonitoringRepository } from '../../src/storage/sqlite-hedge-monitoring-repository.js';
import { SQLITE_STRATEGY_SCHEMA, SQLITE_V3_SCHEMA_METADATA, SQLITE_V4_SCHEMA_METADATA } from '../../src/storage/schema.js';
import { SQLITE_HEDGE_LOOP_SCHEMA } from '../../src/storage/hedge-loop-schema.js';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
import { projectQuantities } from '../../src/monitoring/hedge-monitoring-projection.js';
import { projectErrorEvidence } from '../../src/errors/trade-ops-error.js';

// Pinned historical schema includes the original indexes and immutable-event triggers.
const PINNED_V3_SCHEMA = SQLITE_STRATEGY_SCHEMA.replace(SQLITE_HEDGE_LOOP_SCHEMA, '')
  .replace(SQLITE_V4_SCHEMA_METADATA, SQLITE_V3_SCHEMA_METADATA);

test('fresh schema has four monitoring tables and version 6', () => {
  const db = new Database(':memory:');
  try {
    new SqliteStrategyRepository(db);
    for (const table of [
      'hedge_monitoring_snapshots',
      'hedge_monitoring_events',
      'hedge_alerts',
      'hedge_notification_outbox'
    ])
      assert.ok(
        db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(table),
        table
      );
    assert.equal(
      (
        db.prepare('SELECT version FROM strategy_schema_metadata').get() as {
          version: number;
        }
      ).version,
      6
    );
  } finally {
    db.close();
  }
});

test('monitoring event transaction rolls back all rows on the second event failure', () => {
  const db = new Database(':memory:');
  try {
    new SqliteStrategyRepository(db);
    const store = new SqliteHedgeMonitoringRepository(db);
    db.exec(
      "CREATE TEMP TRIGGER fail_event BEFORE INSERT ON hedge_monitoring_events WHEN NEW.kind='FAIL' BEGIN SELECT RAISE(ABORT,'synthetic event disk failure'); END;"
    );
    const event = {
      strategyId: null,
      occurredAt: '2026-10-17T00:00:00.000Z',
      kind: 'OK',
      evidence: { check: 'fixture' }
    };
    assert.throws(
      () =>
        store.commitObservation({
          events: [event, { ...event, kind: 'FAIL' }]
        }),
      /synthetic event disk failure/
    );
    assert.deepEqual(
      db.prepare('SELECT id FROM hedge_monitoring_events').all(),
      []
    );
  } finally {
    db.close();
  }
});

test('funding and monitoring schema initialization order is compatible and event history immutable', () => {
  for (const fundingFirst of [true, false]) {
    const db = new Database(':memory:');
    try {
      // Funding repository requires the strategy schema; both can be reopened in either order.
      new SqliteStrategyRepository(db);
      if (fundingFirst) new SqliteFundingRateRepository(db);
      const store = new SqliteHedgeMonitoringRepository(db);
      if (!fundingFirst) new SqliteFundingRateRepository(db);
      store.commitObservation({
        events: [
          {
            strategyId: null,
            occurredAt: '2026-10-17T00:00:00.000Z',
            kind: 'gap',
            evidence: { detail: 'synthetic' }
          }
        ]
      });
      new SqliteStrategyRepository(db);
      new SqliteFundingRateRepository(db);
      assert.equal(
        db.prepare('SELECT id FROM hedge_monitoring_events').all().length,
        1
      );
      assert.throws(
        () => db.exec("UPDATE hedge_monitoring_events SET kind='changed'"),
        /immutable/
      );
      assert.throws(
        () => db.exec('DELETE FROM hedge_monitoring_events'),
        /immutable/
      );
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    } finally {
      db.close();
    }
  }
});
test('a structurally valid but semantically corrupt projection cannot masquerade as healthy', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  f.database
    .prepare(
      'UPDATE hedge_monitoring_snapshots SET data_json=? WHERE strategy_id=?'
    )
    .run(
      JSON.stringify({ strategyId: f.strategyId, report: null, actions: [] }),
      f.strategyId
    );
  assert.throws(
    () => f.monitoring.list(),
    /snapshot.*(missing|expected|invalid)/i
  );
  assert.equal(f.monitoring.health().status, 'DEGRADED');
});
test('v3 migration marks preexisting terminal tasks as historical without a success report', () => {
  const db = new Database(':memory:');
  try {
    db.exec(PINNED_V3_SCHEMA);
    // Seed a pinned v3 row with a valid normalized preflight from the fake fixture.
    const f = monitoringFixture();
    const row = f.database
      .prepare('SELECT * FROM strategies WHERE id=?')
      .get(f.strategyId) as Record<string, unknown>;
    const columns = Object.keys(row);
    const values = Object.values(row);
    values[columns.indexOf('state')] = 'HEDGED';
    db.prepare(
      `INSERT INTO strategies(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`
    ).run(...values);
    f.database.close();
    new SqliteStrategyRepository(db);
    const snapshot = new SqliteHedgeMonitoringRepository(db).snapshot(
      String(row.id)
    );
    assert.equal(snapshot?.coverage, 'PRE_MONITORING');
    assert.equal(snapshot?.report, null);
  } finally {
    db.close();
  }
});
test('a report with self-consistent quantities that contradict its bound orders is rejected', async (t) => {
  const f = monitoringFixture();
  t.after(f.close);
  await f.coordinator.confirmAndExecute(f.strategyId);
  const snap = f.store.snapshot(f.strategyId)!;
  snap.report!.quantities = projectQuantities('2', '2', true);
  f.database
    .prepare(
      'UPDATE hedge_monitoring_snapshots SET data_json=? WHERE strategy_id=?'
    )
    .run(JSON.stringify(snap), f.strategyId);
  assert.throws(
    () => f.monitoring.detail(f.strategyId),
    /quantit.*(order|evidence)/i
  );
});
test('v3 to v6 failure rolls back new objects and metadata while retaining all original rows', () => {
  const db = new Database(':memory:');
  try {
    db.exec(PINNED_V3_SCHEMA);
    const before = db
      .prepare('SELECT name,sql FROM sqlite_schema ORDER BY name')
      .all();
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (sql.includes('CREATE TABLE hedge_alerts'))
        throw new Error('synthetic v6 migration failure');
      return exec(sql);
    };
    assert.throws(
      () => new SqliteStrategyRepository(db),
      (error) =>
        /synthetic v6 migration failure/.test(
          JSON.stringify(projectErrorEvidence(error))
        )
    );
    assert.deepEqual(
      db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(),
      before
    );
    assert.equal(
      (
        db.prepare('SELECT version FROM strategy_schema_metadata').get() as {
          version: number;
        }
      ).version,
      3
    );
  } finally {
    db.close();
  }
});
