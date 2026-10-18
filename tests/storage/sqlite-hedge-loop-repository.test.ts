import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { HedgeLoopInput } from '../../src/domain/hedge-loop.js';
import type { OrderSnapshot } from '../../src/domain/types.js';
import { createTradeOpsError, TradeOpsError, type ErrorDetail } from '../../src/errors/trade-ops-error.js';
import type { PreflightResult } from '../../src/strategy/preflight-service.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import type { StrategyRecord, StrategyOrderRecord } from '../../src/storage/strategy-repository.js';
import { SQLITE_ORDER_EVENTS_TABLE, SQLITE_STRATEGY_ORDERS_TABLE, SQLITE_V3_STRATEGIES_TABLE, SQLITE_V3_SCHEMA_METADATA } from '../../src/storage/schema.js';

// Deliberately structural until Task 2 exists, so RED is a behavior assertion.
interface Snapshot {
  readonly loop: { readonly id: string; readonly state: string; readonly input: HedgeLoopInput; readonly initialPreflight: PreflightResult; readonly confirmedAt: string | null; readonly issue: ErrorDetail | null; readonly version: number; readonly createdAt: string; readonly updatedAt: string };
  readonly batches: readonly { readonly loopId: string; readonly batchNumber: number; readonly strategy: StrategyRecord; readonly orders: readonly StrategyOrderRecord[] }[];
}
interface LoopRepository {
  createLoop(input: HedgeLoopInput, preview: PreflightResult): Snapshot;
  getLoop(id: string): Snapshot;
  listRunningLoopIds(): readonly string[];
  getLoopIdForStrategy(id: string): string | null;
  appendLoopBatch(expected: Snapshot, preview: PreflightResult): Snapshot;
  commitLoopConfirmation(expected: Snapshot): void;
  invalidateLoopBatch(expected: Snapshot, failure: ErrorDetail): void;
  stopLoop(expected: Snapshot, failure: ErrorDetail): void;
  completeLoop(expected: Snapshot): void;
  recordLoopBlock(expected: Snapshot, failure: ErrorDetail | null): void;
}
const input: HedgeLoopInput = { spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: 'BTC/USDT', mode: 'CONCURRENT', totalBaseQuantity: '2', batchBaseQuantity: '1' };
const NOW = '2026-10-17T00:00:00.000Z';
function preview(quantity = '1'): PreflightResult {
  const market = { symbol: 'BTC/USDT', base: 'BTC', quote: 'USDT' as const, active: true, amountStep: '0.001', contractSize: '1', minBaseAmount: '0.001', minQuoteNotional: '5', priceStep: '0.1' };
  return { spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: 'BTC/USDT', mode: 'CONCURRENT', requestedBaseQuantity: quantity, effectiveBaseQuantity: quantity,
    spotMarket: { ...market, exchangeId: 'okx', marketId: 'BTCUSDT', kind: 'spot' },
    contractMarket: { ...market, exchangeId: 'bitget', marketId: 'BTCUSDT-SWAP', kind: 'swap', amountStep: '1', contractSize: '0.001' },
    accountSettings: { marginMode: 'isolated', positionMode: 'hedged', leverage: '2' }, spotFreeUsdt: '1000000', contractFreeUsdt: '1000000', spotReferencePrice: '60000', contractReferencePrice: '60000', riskAcknowledgementRequired: true, createdAt: NOW };
}
function setup(t: TestContext, clock: () => Date = () => new Date(NOW)) {
  const database = new Database(':memory:');
  t.after(() => { if (database.open) database.close(); });
  const repository = new SqliteStrategyRepository(database, clock);
  const candidate = repository as unknown as Partial<LoopRepository>;
  assert.equal(typeof candidate.createLoop, 'function', 'Task 2 requires atomic loop persistence');
  return { database, repository, loops: candidate as LoopRepository };
}
const failure = createTradeOpsError({ code: 'BALANCE_INSUFFICIENT', phase: 'confirmation', subject: { type: 'account', exchangeId: 'okx', symbol: 'BTC/USDT', field: 'freeUsdt' }, expected: '60000 USDT', actual: '0 USDT', occurredAt: NOW }).detail;
function rejected(action: () => unknown, field?: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof TradeOpsError);
    assert.match(error.detail.code, /STORAGE_|STRATEGY_LOOP_CONFIRMATION_REQUIRED|HEDGE_LOOP_STATE_MISMATCH/);
    if (field !== undefined) assert.match(JSON.stringify(error.detail), field);
    return true;
  });
}
function fingerprint(database: Database.Database): string {
  return JSON.stringify(['hedge_loops', 'hedge_loop_batches', 'strategies', 'strategy_orders', 'order_events'].map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
}
function running(loops: LoopRepository): Snapshot {
  const created = loops.createLoop(input, preview());
  loops.commitLoopConfirmation(created);
  return loops.getLoop(created.loop.id);
}
function planMarkets(repository: SqliteStrategyRepository, id: string) {
  return (['SPOT_MARKET', 'CONTRACT_MARKET'] as const).map(role => repository.planOrder(id, role, {
    symbol: 'BTC/USDT', kind: role === 'SPOT_MARKET' ? 'spot' : 'swap', type: 'market', side: role === 'SPOT_MARKET' ? 'buy' : 'sell', baseQuantity: '1', clientOrderId: makeClientOrderId(id, role),
    ...(role === 'CONTRACT_MARKET' ? { positionSide: 'SHORT' as const, marginMode: 'isolated' as const } : {})
  }));
}
function closeOrder(repository: SqliteStrategyRepository, order: StrategyOrderRecord, quantity = '1'): void {
  const snapshot: OrderSnapshot = { exchangeId: order.exchangeId, exchangeOrderId: `remote-${order.role}`, clientOrderId: order.clientOrderId, symbol: 'BTC/USDT', kind: order.request.kind, type: 'market', side: order.request.side, requestedBaseQuantity: '1', filledBaseQuantity: quantity, remainingBaseQuantity: quantity === '0' ? '1' : '0', averagePrice: '60000', status: quantity === '0' ? 'canceled' : 'closed', updatedAt: NOW };
  repository.attachOrderSnapshot(order.id, snapshot);
}
function hedge(repository: SqliteStrategyRepository, snapshot: Snapshot, quantity = '1'): void {
  const id = snapshot.batches.at(-1)!.strategy.id;
  for (const order of planMarkets(repository, id)) closeOrder(repository, order, quantity);
  assert.equal(repository.transition(id, ['EXECUTING'], 'HEDGED'), true);
}

test('creates parent, first child and unique association together on the same connection', t => {
  const { database, repository, loops } = setup(t);
  const snapshot = loops.createLoop(input, preview());
  assert.equal(snapshot.loop.state, 'PENDING_CONFIRMATION');
  assert.equal(snapshot.loop.confirmedAt, null);
  assert.equal(snapshot.loop.issue, null);
  assert.equal(snapshot.batches.length, 1);
  assert.equal(snapshot.batches[0]!.batchNumber, 1);
  const child = snapshot.batches[0]!.strategy;
  assert.deepEqual(repository.getStrategy(child.id), child);
  assert.equal(loops.getLoopIdForStrategy(child.id), snapshot.loop.id);
  assert.equal(loops.getLoopIdForStrategy('unlinked'), null);
  assert.throws(() => database.prepare('INSERT INTO hedge_loop_batches(loop_id,batch_no,strategy_id) VALUES(?,?,?)').run(snapshot.loop.id, 1, child.id), /UNIQUE/);
  assert.throws(() => database.prepare('INSERT INTO hedge_loop_batches(loop_id,batch_no,strategy_id) VALUES(?,?,?)').run(snapshot.loop.id, 2, child.id), /UNIQUE/);
  assert.throws(() => database.prepare('INSERT INTO hedge_loop_batches(loop_id,batch_no,strategy_id) VALUES(?,?,?)').run('absent', 2, child.id + '-absent'), /FOREIGN KEY/);
});

for (const operation of ['claim', 'confirm', 'invalidate', 'transition'] as const) test(`linked pending child rejects standalone ${operation}`, t => {
  const { repository, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const child = s.batches[0]!.strategy;
  rejected(() => {
    if (operation === 'claim') repository.claimForExecution(child.id);
    else if (operation === 'confirm') repository.confirmPreflight(child);
    else if (operation === 'invalidate') repository.invalidatePreflight(child, failure);
    else repository.transition(child.id, ['PENDING_CONFIRMATION'], 'EXECUTING');
  }, /loop|循环/);
  assert.equal(repository.getStrategy(child.id).state, 'PENDING_CONFIRMATION');
});

test('combined confirmation authorizes once and preserves child execution recovery', t => {
  const { repository, loops } = setup(t);
  const s = running(loops);
  assert.equal(s.loop.state, 'RUNNING');
  assert.equal(s.loop.confirmedAt, NOW);
  assert.equal(s.batches[0]!.strategy.state, 'EXECUTING');
  assert.deepEqual(loops.listRunningLoopIds(), [s.loop.id]);
  assert.equal(repository.listRecoverable()[0]!.id, s.batches[0]!.strategy.id);
  rejected(() => loops.commitLoopConfirmation(s), /pending|PENDING|state/);
});

for (const corruption of ['version', 'parent-json', 'child-json', 'order', 'forged', 'gap', 'identity'] as const) test(`write rejects ${corruption} changes rather than trusting expected`, t => {
  const { database, repository, loops } = setup(t);
  const s = running(loops);
  if (corruption === 'version') database.prepare('UPDATE hedge_loops SET version=version+1 WHERE id=?').run(s.loop.id);
  if (corruption === 'parent-json') database.prepare('UPDATE hedge_loops SET input_json=? WHERE id=?').run(JSON.stringify(input, null, 2), s.loop.id);
  if (corruption === 'child-json') database.prepare('UPDATE strategies SET preflight_json=? WHERE id=?').run(JSON.stringify(s.batches[0]!.strategy.preflight, null, 2), s.batches[0]!.strategy.id);
  if (corruption === 'order') planMarkets(repository, s.batches[0]!.strategy.id);
  if (corruption === 'gap') database.prepare('UPDATE hedge_loop_batches SET batch_no=2 WHERE loop_id=?').run(s.loop.id);
  if (corruption === 'identity') {
    const changed = preview();
    database.prepare('UPDATE strategies SET mode=?,preflight_json=? WHERE id=?').run('SPOT_FIRST', JSON.stringify({ ...changed, mode: 'SPOT_FIRST' }), s.batches[0]!.strategy.id);
  }
  const before = fingerprint(database);
  rejected(() => loops.recordLoopBlock(corruption === 'forged' ? structuredClone(s) : s, failure));
  assert.equal(fingerprint(database), before);
});

test('returned snapshots are deeply immutable', t => {
  const { loops } = setup(t);
  const s = loops.createLoop(input, preview());
  assert.throws(() => { (s.loop.input as { totalBaseQuantity: string }).totalBaseQuantity = '9'; }, TypeError);
  assert.throws(() => { (s.batches[0]!.strategy.preflight.accountSettings as { leverage: string }).leverage = '9'; }, TypeError);
});

test('append needs all previous reliable HEDGED facts and honors remaining request and fixed baseline', t => {
  const { repository, loops } = setup(t);
  const created = loops.createLoop({ ...input, totalBaseQuantity: '1.75' }, preview());
  loops.commitLoopConfirmation(created);
  const s = loops.getLoop(created.loop.id);
  rejected(() => loops.appendLoopBatch(s, preview()));
  rejected(() => loops.completeLoop(s));
  hedge(repository, s);
  const ready = loops.getLoop(s.loop.id);
  rejected(() => loops.appendLoopBatch(ready, preview('1')));
  rejected(() => loops.appendLoopBatch(ready, { ...preview('0.75'), accountSettings: { ...preview().accountSettings, leverage: '3' } }));
  const next = loops.appendLoopBatch(ready, { ...preview('0.75'), spotFreeUsdt: '900000', spotReferencePrice: '61000' });
  assert.equal(next.batches[1]!.batchNumber, 2);
  assert.equal(next.batches[1]!.strategy.requestedBaseQuantity, '0.75');
  rejected(() => loops.appendLoopBatch(next, preview('0.75')));
  loops.commitLoopConfirmation(next);
  assert.equal(loops.getLoop(s.loop.id).batches[1]!.strategy.state, 'EXECUTING');
});

test('state labels without reliable order proofs cannot append or complete', t => {
  const { database, loops } = setup(t);
  const s = running(loops);
  database.prepare("UPDATE strategies SET state='HEDGED' WHERE id=?").run(s.batches[0]!.strategy.id);
  rejected(() => loops.getLoop(s.loop.id));
});

test('complete requires actual target and terminal parents cannot change', t => {
  const { repository, loops } = setup(t);
  const created = loops.createLoop({ ...input, totalBaseQuantity: '1' }, preview());
  loops.commitLoopConfirmation(created);
  const s = loops.getLoop(created.loop.id);
  hedge(repository, s);
  const ready = loops.getLoop(s.loop.id);
  loops.completeLoop(ready);
  const done = loops.getLoop(s.loop.id);
  assert.equal(done.loop.state, 'COMPLETED');
  assert.equal(done.loop.issue, null);
  assert.deepEqual(loops.listRunningLoopIds(), []);
  for (const action of [() => loops.stopLoop(done, failure), () => loops.recordLoopBlock(done, failure), () => loops.appendLoopBatch(done, preview())]) rejected(action);
});

test('invalidation atomically stops parent and latest order-free pending child', t => {
  const { loops } = setup(t);
  const s = loops.createLoop(input, preview());
  loops.invalidateLoopBatch(s, failure);
  const stopped = loops.getLoop(s.loop.id);
  assert.equal(stopped.loop.state, 'STOPPED');
  assert.equal(stopped.batches[0]!.strategy.state, 'PREFLIGHT_INVALIDATED');
  assert.deepEqual(stopped.loop.issue, failure);
  assert.deepEqual(stopped.batches[0]!.strategy.preflightFailure, failure);
});

test('block is diagnostic, repeated evidence does not rewrite version and clear requires fresh facts', t => {
  const { loops } = setup(t);
  const s = running(loops);
  loops.recordLoopBlock(s, failure);
  const blocked = loops.getLoop(s.loop.id);
  loops.recordLoopBlock(blocked, failure);
  assert.equal(loops.getLoop(s.loop.id).loop.version, blocked.loop.version);
  rejected(() => loops.recordLoopBlock(s, null));
  loops.recordLoopBlock(blocked, null);
  assert.equal(loops.getLoop(s.loop.id).loop.issue, null);
});

for (const disposition of ['uncertain', 'definite', 'remote', 'empty'] as const) test(`stopping failed child requires reconciled ${disposition} evidence`, t => {
  const { database, repository, loops } = setup(t);
  const s = running(loops);
  const id = s.batches[0]!.strategy.id;
  const orders = disposition === 'empty' ? [] : planMarkets(repository, id);
  if (disposition === 'definite') for (const order of orders) repository.markDefinitelyNotSubmitted(order.id, 'ORDER_SUBMISSION_FAILED');
  if (disposition === 'remote') for (const order of orders) closeOrder(repository, order, '0');
  assert.equal(repository.transition(id, ['EXECUTING'], 'FAILED', disposition === 'remote' ? 'NO_FILL' : 'ORDER_SUBMISSION_FAILED'), true);
  if (disposition === 'uncertain' || disposition === 'empty') {
    rejected(() => { const current = loops.getLoop(s.loop.id); loops.stopLoop(current, failure); });
    assert.equal((database.prepare('SELECT state FROM hedge_loops WHERE id=?').get(s.loop.id) as { state: string }).state, 'RUNNING');
  } else {
    loops.stopLoop(loops.getLoop(s.loop.id), failure);
    assert.equal(loops.getLoop(s.loop.id).loop.state, 'STOPPED');
  }
});

test('executing or waiting child prevents parent stop while recoverability remains available', t => {
  const { repository, loops } = setup(t);
  const s = running(loops);
  rejected(() => loops.stopLoop(s, failure));
  assert.equal(repository.listRecoverable().length, 1);
});

test('confirmation clock rollback leaves parent and child intact', t => {
  let now = new Date(NOW);
  const { database, loops } = setup(t, () => now);
  const s = loops.createLoop(input, preview());
  const before = fingerprint(database);
  now = new Date('2026-10-16T23:59:59.000Z');
  rejected(() => loops.commitLoopConfirmation(s), /time|clock|updatedAt/);
  assert.equal(fingerprint(database), before);
});

for (const table of ['hedge_loops', 'strategies', 'hedge_loop_batches']) test(`creation failure at ${table} rolls back all records`, t => {
  const { database, loops } = setup(t);
  const before = fingerprint(database);
  database.exec(`CREATE TRIGGER inject_create_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic ${table} write failed'); END;`);
  rejected(() => loops.createLoop(input, preview()));
  assert.equal(fingerprint(database), before);
  assert.equal(database.inTransaction, false);
});

for (const action of ['confirm', 'invalidate'] as const) test(`${action} parent write failure restores child and all raw rows`, t => {
  const { database, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const before = fingerprint(database);
  database.exec("CREATE TRIGGER inject_parent_update BEFORE UPDATE ON hedge_loops BEGIN SELECT RAISE(ABORT,'synthetic parent update failed'); END;");
  rejected(() => action === 'confirm' ? loops.commitLoopConfirmation(s) : loops.invalidateLoopBatch(s, failure));
  assert.equal(fingerprint(database), before);
  assert.equal(database.inTransaction, false);
});

const PINNED_V3 = `${SQLITE_V3_STRATEGIES_TABLE}${SQLITE_STRATEGY_ORDERS_TABLE}${SQLITE_ORDER_EVENTS_TABLE}
CREATE INDEX strategies_recoverable_idx ON strategies(state,created_at);
CREATE INDEX strategy_orders_strategy_idx ON strategy_orders(strategy_id,created_at);
CREATE INDEX order_events_order_idx ON order_events(strategy_order_id,id);
CREATE TRIGGER order_events_no_update BEFORE UPDATE ON order_events BEGIN SELECT RAISE(ABORT,'order events are immutable'); END;
CREATE TRIGGER order_events_no_delete BEFORE DELETE ON order_events BEGIN SELECT RAISE(ABORT,'order events are immutable'); END;
${SQLITE_V3_SCHEMA_METADATA}`;

test('fresh and pinned v3 databases become strict v6 without rewriting raw records', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); db.exec(PINNED_V3);
  const raw = JSON.stringify(preview(), null, 2);
  db.prepare(`INSERT INTO strategies VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('old', 'PENDING_CONFIRMATION', 'CONCURRENT', 'okx', 'bitget', 'BTC/USDT', '1', '1', raw, null, null, NOW, NOW);
  new SqliteStrategyRepository(db);
  assert.equal(db.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 6);
  assert.equal(db.prepare('SELECT preflight_json FROM strategies WHERE id=?').pluck().get('old'), raw);
  const fresh = new Database(':memory:'); t.after(() => fresh.close()); new SqliteStrategyRepository(fresh);
  assert.equal(fresh.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 6);
});

for (const broken of ['table', 'index', 'unknown']) test(`startup rejects v6 ${broken} structural corruption`, t => {
  const { database } = setup(t);
  if (broken === 'table') database.exec('DROP TABLE hedge_loop_batches');
  if (broken === 'index') database.exec('DROP INDEX hedge_loops_running_idx');
  if (broken === 'unknown') {
    database.pragma('ignore_check_constraints=ON'); database.prepare('UPDATE strategy_schema_metadata SET version=99').run();
  }
  assert.throws(() => new SqliteStrategyRepository(database), (error: unknown) => error instanceof TradeOpsError && error.detail.code === 'DATABASE_SCHEMA_VERSION_MISMATCH');
});

test('last v3 to v4 migration failure rolls back original schema and metadata', t => {
  const database = new Database(':memory:'); t.after(() => database.close()); database.exec(PINNED_V3);
  const before = JSON.stringify(database.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY name").all());
  const original = database.exec.bind(database);
  database.exec = ((sql: string) => {
    if (sql.includes('CREATE TABLE hedge_loops')) {
      original(sql);
      throw new Error('synthetic final migration failure');
    }
    return original(sql);
  }) as typeof database.exec;
  assert.throws(() => new SqliteStrategyRepository(database));
  assert.equal(database.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 3);
  assert.equal(JSON.stringify(database.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY name").all()), before);
  assert.equal(database.inTransaction, false);
  assert.equal(database.pragma('foreign_keys', { simple: true }), 1);
});

test('rollback read failure poisons parent and existing strategy operations together', t => {
  const { database, repository, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const originalPrepare = database.prepare.bind(database);
  let failed = false;
  database.function('inject_read_failure', () => { failed = true; throw new Error('synthetic update failure'); });
  database.exec('CREATE TRIGGER fail_then_poison BEFORE UPDATE ON hedge_loops BEGIN SELECT inject_read_failure(); END;');
  database.prepare = ((sql: string) => {
    if (failed && /SELECT/i.test(sql)) throw new Error('synthetic rollback read unavailable');
    return originalPrepare(sql);
  }) as typeof database.prepare;
  rejected(() => loops.commitLoopConfirmation(s));
  database.prepare = originalPrepare;
  for (const action of [() => loops.getLoop(s.loop.id), () => loops.listRunningLoopIds(), () => repository.getStrategy(s.batches[0]!.strategy.id), () => repository.listRecoverable(), () => repository.createPending(preview()), () => loops.createLoop(input, preview())]) rejected(action, /rollback/);
});

test('loop persistence rejects a fabricated effective quantity that is not the market-normalized request', t => {
  const { loops } = setup(t);
  rejected(() => loops.createLoop(input, { ...preview(), effectiveBaseQuantity: '0.5' }), /effectiveBaseQuantity/);
});

test('unexpected immutable parent change under the write lock rolls back as integrity failure', t => {
  const { database, loops } = setup(t);
  const s = running(loops);
  const before = fingerprint(database);
  database.exec(`CREATE TRIGGER inject_parent_drift AFTER UPDATE ON hedge_loops BEGIN UPDATE hedge_loops SET input_json='${JSON.stringify({ ...input, totalBaseQuantity: '3' })}' WHERE id=NEW.id; END;`);
  rejected(() => loops.recordLoopBlock(s, failure), /immutable|conditional|parent|facts/);
  assert.equal(fingerprint(database), before);
});

test('unexpected child change during combined confirmation rolls back parent and child', t => {
  const { database, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const before = fingerprint(database);
  database.exec("CREATE TRIGGER inject_child_drift AFTER UPDATE ON hedge_loops BEGIN UPDATE strategies SET state='PENDING_CONFIRMATION' WHERE id=(SELECT strategy_id FROM hedge_loop_batches WHERE loop_id=NEW.id ORDER BY batch_no DESC LIMIT 1); END;");
  rejected(() => loops.commitLoopConfirmation(s), /child|state|facts/);
  assert.equal(fingerprint(database), before);
});

test('HEDGE_INCOMPLETE label with no exposure is not a reconciled failure proof (seeded corruption)', t => {
  const { repository, loops } = setup(t);
  const s = running(loops);
  const id = s.batches[0]!.strategy.id;
  for (const order of planMarkets(repository, id)) repository.markDefinitelyNotSubmitted(order.id, 'ORDER_SUBMISSION_FAILED');
  repository.transition(id, ['EXECUTING'], 'HEDGE_INCOMPLETE', 'INCONSISTENT_ORDER_STATE');
  rejected(() => loops.stopLoop(loops.getLoop(s.loop.id), failure), /fill|exposure|quantity/);
});

for (const phase of ['append-child', 'append-link', 'confirm-child', 'invalidate-child'] as const) test(`${phase} write failure completely restores both task families`, t => {
  const { database, repository, loops } = setup(t);
  const s = phase.startsWith('append') ? running(loops) : loops.createLoop(input, preview());
  if (phase.startsWith('append')) hedge(repository, s);
  const expected = loops.getLoop(s.loop.id);
  const before = fingerprint(database);
  const table = phase === 'append-link' ? 'hedge_loop_batches' : 'strategies';
  const event = phase.startsWith('append') ? 'INSERT' : 'UPDATE';
  database.exec(`CREATE TRIGGER inject_stage_failure BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic ${phase} failure'); END;`);
  rejected(() => phase.startsWith('append') ? loops.appendLoopBatch(expected, preview()) : phase === 'confirm-child' ? loops.commitLoopConfirmation(expected) : loops.invalidateLoopBatch(expected, failure));
  assert.equal(fingerprint(database), before);
  assert.equal(database.inTransaction, false);
});

test('active transaction after failed rollback poisons parent and strategy reads and writes', t => {
  const { database, repository, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const original = database.transaction.bind(database);
  database.transaction = ((operation: () => unknown) => Object.assign(() => {
    database.exec('BEGIN');
    operation();
    throw new Error('synthetic driver rollback failure');
  }, { deferred: () => {}, immediate: () => {}, exclusive: () => {} })) as unknown as typeof database.transaction;
  rejected(() => loops.commitLoopConfirmation(s), /rollback/);
  database.transaction = original;
  if (database.inTransaction) database.exec('ROLLBACK');
  for (const action of [() => loops.getLoop(s.loop.id), () => loops.getLoopIdForStrategy(s.batches[0]!.strategy.id), () => repository.listOrders(s.batches[0]!.strategy.id), () => repository.claimForExecution(s.batches[0]!.strategy.id)]) rejected(action, /rollback/);
});

test('normal loop block writes keep timestamps monotonic when the clock moves backward', t => {
  let now = new Date(NOW);
  const { loops } = setup(t, () => now);
  const s = running(loops);
  now = new Date('2026-10-16T23:59:59.000Z');
  loops.recordLoopBlock(s, failure);
  assert.equal(loops.getLoop(s.loop.id).loop.updatedAt, NOW);
});

test('confirmation time cannot move backward between child and parent writes', t => {
  let counter = 0;
  let confirming = false;
  const { database, loops } = setup(t, () => new Date(confirming && counter++ === 0 ? '2026-10-17T00:00:01.000Z' : NOW));
  const s = loops.createLoop(input, preview());
  const before = fingerprint(database);
  confirming = true;
  rejected(() => loops.commitLoopConfirmation(s), /time|clock|updatedAt/);
  assert.equal(fingerprint(database), before);
});

for (const object of ['table', 'index'] as const) test(`v3 with preexisting loop ${object} is rejected as schema drift before migration`, t => {
  const database = new Database(':memory:'); t.after(() => database.close()); database.exec(PINNED_V3);
  database.exec(object === 'table' ? 'CREATE TABLE hedge_loops(broken TEXT)' : 'CREATE INDEX hedge_loops_running_idx ON strategies(state)');
  const before = JSON.stringify(database.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all());
  assert.throws(() => new SqliteStrategyRepository(database), (error: unknown) => error instanceof TradeOpsError && error.detail.code === 'DATABASE_SCHEMA_VERSION_MISMATCH');
  assert.equal(JSON.stringify(database.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()), before);
});

test('mixed reliable no-submit and remote terminal facts allow safe parent stop', t => {
  const { repository, loops } = setup(t);
  const s = running(loops);
  const id = s.batches[0]!.strategy.id;
  const orders = planMarkets(repository, id);
  closeOrder(repository, orders[0]!);
  repository.markDefinitelyNotSubmitted(orders[1]!.id, 'ORDER_SUBMISSION_FAILED');
  repository.transition(id, ['EXECUTING'], 'HEDGE_INCOMPLETE', 'INCONSISTENT_ORDER_STATE');
  loops.stopLoop(loops.getLoop(s.loop.id), failure);
  assert.equal(loops.getLoop(s.loop.id).loop.state, 'STOPPED');
});

test('COMPLETED cannot consume a diagnostic block until explicitly cleared by a reliable check', t => {
  const { repository, loops } = setup(t);
  const created = loops.createLoop({ ...input, totalBaseQuantity: '1' }, preview()); loops.commitLoopConfirmation(created);
  const s = loops.getLoop(created.loop.id); hedge(repository, s);
  loops.recordLoopBlock(loops.getLoop(s.loop.id), failure);
  const blocked = loops.getLoop(s.loop.id);
  rejected(() => loops.completeLoop(blocked), /issue|block/);
  loops.recordLoopBlock(blocked, null);
  loops.completeLoop(loops.getLoop(s.loop.id));
  assert.equal(loops.getLoop(s.loop.id).loop.state, 'COMPLETED');
});

test('loop writes reject external transactions before altering parent or child', t => {
  const { database, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  const before = fingerprint(database);
  database.exec('BEGIN');
  rejected(() => loops.commitLoopConfirmation(s), /external/);
  assert.equal(fingerprint(database), before);
  database.exec('ROLLBACK');
});

test('v6 strict structure rejects unexpected triggers on loop tables', t => {
  const { database } = setup(t);
  database.exec('CREATE TRIGGER unexpected_loop_trigger BEFORE INSERT ON hedge_loops BEGIN SELECT 1; END;');
  assert.throws(() => new SqliteStrategyRepository(database), (error: unknown) => error instanceof TradeOpsError && error.detail.code === 'DATABASE_SCHEMA_VERSION_MISMATCH');
});

test('first child preflight stays bound to the initial loop preview (seeded corruption)', t => {
  const { database, loops } = setup(t);
  const s = loops.createLoop(input, preview());
  database.prepare('UPDATE strategies SET preflight_json=? WHERE id=?').run(JSON.stringify({ ...preview(), spotReferencePrice: '61000' }), s.batches[0]!.strategy.id);
  rejected(() => loops.getLoop(s.loop.id), /initial|first|preflight/);
});

test('unauthorized stopped parent cannot conceal a previously executing child (seeded corruption)', t => {
  const { database, repository, loops } = setup(t);
  const s = running(loops); hedge(repository, s);
  database.prepare("UPDATE hedge_loops SET state='STOPPED',confirmed_at=NULL,issue_json=? WHERE id=?").run(JSON.stringify(failure), s.loop.id);
  rejected(() => loops.getLoop(s.loop.id), /confirmed|authorization/);
});

test('creation verifies the requested immutable parameters after all child writes', t => {
  const { database, loops } = setup(t);
  const before = fingerprint(database);
  database.exec(`CREATE TRIGGER corrupt_created_parent AFTER INSERT ON hedge_loops BEGIN UPDATE hedge_loops SET input_json='${JSON.stringify({ ...input, totalBaseQuantity: '3' })}' WHERE id=NEW.id; END;`);
  rejected(() => loops.createLoop(input, preview()), /creat|input|parent|facts/);
  assert.equal(fingerprint(database), before);
});

test('HEDGE_INCOMPLETE cannot replace reliable equal positive terminal fills (seeded corruption)', t => {
  const { repository, loops } = setup(t);
  const s = running(loops);
  const id = s.batches[0]!.strategy.id;
  for (const order of planMarkets(repository, id)) closeOrder(repository, order);
  repository.transition(id, ['EXECUTING'], 'HEDGE_INCOMPLETE', 'INCONSISTENT_ORDER_STATE');
  rejected(() => loops.stopLoop(loops.getLoop(s.loop.id), failure), /residual|fill|quantity/);
});

test('first-batch invalidation rolls back every raw fact when clock moves backward after the child write', t => {
  let confirming = false;
  let writes = 0;
  const childWrittenAt = '2026-10-17T00:00:01.000Z';
  const { database, loops } = setup(t, () => new Date(confirming && writes++ === 0 ? childWrittenAt : NOW));
  const pending = loops.createLoop(input, preview());
  const before = fingerprint(database);
  confirming = true;

  assert.throws(() => loops.invalidateLoopBatch(pending, failure), (error: unknown) => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'STORAGE_TRANSITION_REJECTED');
    assert.equal(typeof error.detail.expected, 'string');
    assert.match(error.detail.expected as string, /2026-10-17T00:00:01\.000Z/);
    assert.equal(error.detail.actual, NOW);
    return true;
  });

  assert.equal(writes, 2);
  assert.equal(fingerprint(database), before);
  assert.equal(database.inTransaction, false);
  assert.deepEqual(loops.getLoop(pending.loop.id), pending);
});

test('later-batch confirmation rolls back every raw fact when clock moves backward after the child write', t => {
  let confirming = false;
  let writes = 0;
  const childWrittenAt = '2026-10-17T00:00:01.000Z';
  const { database, repository, loops } = setup(t, () => new Date(confirming && writes++ === 0 ? childWrittenAt : NOW));
  const first = running(loops);
  hedge(repository, first);
  const pending = loops.appendLoopBatch(loops.getLoop(first.loop.id), preview());
  assert.equal(pending.loop.confirmedAt, NOW);
  assert.equal(pending.batches[1]!.strategy.state, 'PENDING_CONFIRMATION');
  const before = fingerprint(database);
  confirming = true;

  assert.throws(() => loops.commitLoopConfirmation(pending), (error: unknown) => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'STORAGE_TRANSITION_REJECTED');
    assert.equal(typeof error.detail.expected, 'string');
    assert.match(error.detail.expected as string, /2026-10-17T00:00:01\.000Z/);
    assert.equal(error.detail.actual, NOW);
    return true;
  });

  assert.equal(writes, 2);
  assert.equal(fingerprint(database), before);
  assert.equal(database.inTransaction, false);
  assert.deepEqual(loops.getLoop(pending.loop.id), pending);
});
