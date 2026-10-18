import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqliteHedgeMonitoringRepository } from '../../src/storage/sqlite-hedge-monitoring-repository.js';
import { migrateMonitoringSchema } from '../../src/storage/hedge-monitoring-schema.js';
import { SQLITE_HEDGE_LOOP_SCHEMA } from '../../src/storage/hedge-loop-schema.js';
import { SQLITE_STRATEGY_SCHEMA, SQLITE_V3_SCHEMA_METADATA, SQLITE_V4_SCHEMA_METADATA } from '../../src/storage/schema.js';

// Pinned structural seeds represent the independently shipped monitoring v4 and loop v4.
const v3 = SQLITE_STRATEGY_SCHEMA.replace(SQLITE_HEDGE_LOOP_SCHEMA, '')
  .replace(SQLITE_V4_SCHEMA_METADATA, SQLITE_V3_SCHEMA_METADATA);
function source(kind: 'v3' | 'monitoring-v4' | 'loop-v4'): Database.Database {
  const db = new Database(':memory:');
  db.exec(kind === 'loop-v4' ? SQLITE_STRATEGY_SCHEMA : v3);
  if (kind === 'monitoring-v4') {
    migrateMonitoringSchema(db);
    db.prepare('INSERT INTO hedge_monitoring_events(strategy_id,occurred_at,kind,evidence_json) VALUES(NULL,?,?,?)')
      .run('2026-10-17T00:00:00.000Z', 'seed', '{ "message": "synthetic immutable history" }');
  }
  return db;
}
function facts(db: Database.Database) {
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  return { schema, rows: tables.map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]) };
}

for (const kind of ['v3', 'monitoring-v4', 'loop-v4'] as const) test(`integration migrates pinned ${kind} atomically to both modules in v6`, t => {
  const db = source(kind); t.after(() => db.close());
  const prior = kind === 'monitoring-v4' ? db.prepare('SELECT id,strategy_id,occurred_at,kind,evidence_json FROM hedge_monitoring_events').all() : null;
  new SqliteStrategyRepository(db);
  assert.equal(db.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 6);
  for (const table of ['hedge_loops', 'hedge_loop_batches', 'hedge_monitoring_snapshots', 'hedge_monitoring_events', 'hedge_alerts', 'hedge_notification_outbox']) {
    assert.ok(db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(table), table);
  }
  new SqliteHedgeMonitoringRepository(db);
  if (prior !== null) assert.deepEqual(db.prepare('SELECT id,strategy_id,occurred_at,kind,evidence_json FROM hedge_monitoring_events').all(), prior);
  const complete = facts(db);
  const changes = db.prepare('SELECT total_changes()').pluck().get();
  new SqliteStrategyRepository(db);
  assert.deepEqual(facts(db), complete);
  assert.equal(db.prepare('SELECT total_changes()').pluck().get(), changes, 'reopen validates without rewriting records');
});

for (const kind of ['v3', 'monitoring-v4', 'loop-v4'] as const) test(`integration failure restores complete pinned ${kind} schema and raw history`, t => {
  const db = source(kind); t.after(() => db.close());
  const before = facts(db);
  const exec = db.exec.bind(db);
  db.exec = sql => {
    const result = exec(sql);
    const lastTable = kind === 'monitoring-v4' ? 'CREATE TABLE hedge_loops' : 'CREATE TABLE hedge_alerts';
    if (sql.includes(lastTable)) throw new Error(`synthetic ${kind} final-stage failure`);
    return result;
  };
  assert.throws(() => new SqliteStrategyRepository(db));
  assert.deepEqual(facts(db), before);
  assert.equal(db.inTransaction, false);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
});

for (const kind of ['monitoring-v4', 'loop-v4'] as const) test(`integration refuses to repair damaged pinned ${kind}`, t => {
  const db = source(kind); t.after(() => db.close());
  db.exec(kind === 'monitoring-v4' ? 'DROP INDEX hedge_notification_due_idx' : 'DROP INDEX hedge_loops_running_idx');
  const before = facts(db);
  assert.throws(() => new SqliteStrategyRepository(db));
  assert.deepEqual(facts(db), before);
});
