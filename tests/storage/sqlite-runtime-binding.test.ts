import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRuntimeBinding, bindFreshDemoDatabase } from '../../src/storage/sqlite-runtime-binding.js';
import { readRuntimeIdentity } from '../../src/config/exchange-environment.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';

const demo = readRuntimeIdentity(SYNTHETIC_DEMO_ENV);
const production = readRuntimeIdentity({});

test('fresh demo initializes the unchanged v6 repository then binds for restart', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  assert.equal(checkRuntimeBinding(db, demo), 'fresh-demo');
  new SqliteStrategyRepository(db);
  bindFreshDemoDatabase(db, demo);
  assert.equal(checkRuntimeBinding(db, demo), 'matched-demo');
  new SqliteStrategyRepository(db);
  assert.throws(() => checkRuntimeBinding(db, production), /demo/);
  assert.throws(() => checkRuntimeBinding(db, { ...demo, accountAliases: { ...demo.accountAliases, okx: 'another-account' } }), /another-account/);
});

test('unbound nonempty v6 database is rejected without touching its contents', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); new SqliteStrategyRepository(db);
  const before = db.serialize();
  assert.throws(() => checkRuntimeBinding(db, demo), /unbound/);
  assert.deepEqual(db.serialize(), before);
  assert.equal(checkRuntimeBinding(db, production), 'unbound-production');
  new SqliteStrategyRepository(db);
});

for (const sql of [
  'CREATE VIEW trade_ops_runtime_binding AS SELECT 1',
  'CREATE TABLE trade_ops_runtime_binding(x TEXT)',
  'CREATE TABLE trade_ops_runtime_binding(singleton INTEGER, version INTEGER, environment TEXT, bitget_alias TEXT, okx_alias TEXT)',
  'CREATE TABLE unrelated(x); CREATE TRIGGER trade_ops_runtime_binding AFTER INSERT ON unrelated BEGIN SELECT 1; END'
]) test(`malformed binding object is rejected: ${sql.split(' ').slice(0,3).join(' ')}`, t => {
  const db = new Database(':memory:'); t.after(() => db.close()); db.exec(sql);
  for (const identity of [demo, production]) assert.throws(() => checkRuntimeBinding(db, identity));
});

test('missing rows and corrupt version, environment or aliases never auto-rebind', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); bindFreshDemoDatabase(db, demo);
  const row = db.prepare('SELECT * FROM trade_ops_runtime_binding').get();
  for (const change of ["version=2", "environment='production'", "bitget_alias='wrong'", "okx_alias='' "]) {
    db.pragma('ignore_check_constraints = ON'); db.exec(`UPDATE trade_ops_runtime_binding SET ${change}`);
    assert.throws(() => checkRuntimeBinding(db, demo));
    db.prepare('DELETE FROM trade_ops_runtime_binding').run();
    const values = Object.values(row as object);
    db.prepare('INSERT INTO trade_ops_runtime_binding VALUES(?,?,?,?,?)').run(...values);
  }
  db.exec('DELETE FROM trade_ops_runtime_binding');
  assert.throws(() => checkRuntimeBinding(db, demo), /row/);
});

test('read failure and failed binding transaction retain storage evidence', t => {
  const db = new Database(':memory:'); db.close();
  assert.throws(() => checkRuntimeBinding(db, demo), /not open/);
  const readonly = new Database(':memory:'); t.after(() => readonly.close());
  readonly.pragma('query_only = ON');
  assert.throws(() => bindFreshDemoDatabase(readonly, demo), /readonly/);
  assert.equal(readonly.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='trade_ops_runtime_binding'").get() && checkRuntimeBinding(readonly, demo), 'fresh-demo');
});

test('multiple binding rows and triggers on the binding table are rejected', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); bindFreshDemoDatabase(db, demo);
  db.pragma('ignore_check_constraints = ON');
  db.prepare("INSERT INTO trade_ops_runtime_binding VALUES(2,1,'demo',?,?)").run('demo-bitget', 'demo-okx');
  assert.throws(() => checkRuntimeBinding(db, demo), /row count=2/);
  db.exec('DELETE FROM trade_ops_runtime_binding WHERE singleton=2; CREATE TRIGGER unexpected AFTER INSERT ON trade_ops_runtime_binding BEGIN SELECT 1; END');
  assert.throws(() => checkRuntimeBinding(db, demo), /schema invalid/);
});

test('file-backed binding survives close and reopen with original aliases', t => {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-binding-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'demo.sqlite'); const first = new Database(path);
  assert.equal(checkRuntimeBinding(first, demo), 'fresh-demo'); new SqliteStrategyRepository(first); bindFreshDemoDatabase(first, demo); first.close();
  const reopened = new Database(path); t.after(() => reopened.close());
  assert.equal(checkRuntimeBinding(reopened, demo), 'matched-demo'); new SqliteStrategyRepository(reopened);
});
