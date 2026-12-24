import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { HedgeLoopInput } from '../../src/domain/hedge-loop.js';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { ExecutionMode, OrderRequest } from '../../src/domain/types.js';
import { projectTradeOpsError, TradeOpsError } from '../../src/errors/trade-ops-error.js';
import { composeService } from '../../src/main.js';
import { SQLITE_V3_SCHEMA_METADATA, SQLITE_V3_STRATEGIES_TABLE, SQLITE_STRATEGY_ORDERS_TABLE, SQLITE_ORDER_EVENTS_TABLE } from '../../src/storage/schema.js';
import { deferred, installLoopOrderLedger, loopGateways, LOOP_INPUT, LOOP_NOW, partialLoopFill } from '../support/hedge-loop-fixture.js';
import { planLegacySpotOrder } from '../support/legacy-quote-order.js';

const HEADERS = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } as const;
// Only these synthetic values reach composeService; no process.env or .env is read.
const ENV = {
  TRADING_EXCHANGES: 'bitget,okx', HOST: '127.0.0.1', PORT: '3000',
  TRADING_BITGET_API_KEY: 'fake-bitget-key', TRADING_BITGET_SECRET: 'fake-bitget-secret',
  TRADING_BITGET_PASSWORD: 'fake-bitget-password', TRADING_OKX_API_KEY: 'fake-okx-key',
  TRADING_OKX_SECRET: 'fake-okx-secret', TRADING_OKX_PASSWORD: 'fake-okx-password'
} as const;

async function fixture(t: TestContext, spotExchangeId: 'okx' | 'bitget' = 'okx') {
  const directory = await mkdtemp(join(tmpdir(), 'trade-ops-loop-acceptance-'));
  const databasePath = join(directory, 'synthetic.sqlite');
  const gateways = loopGateways(spotExchangeId);
  const ledger = installLoopOrderLedger(gateways);
  const failures: Array<{ event: string; error: unknown }> = [];
  const compose = () => composeService({
    env: { ...ENV, TRADING_DATABASE_PATH: databasePath },
    gatewayFactory: id => id === gateways.spot.exchangeId ? gateways.spot : gateways.contract,
    clock: () => new Date(LOOP_NOW), logger: false,
    operationalLog: { info() {}, warn() {}, fatal() {}, error(event, error) { failures.push({ event, error }); } }
  });
  let current = compose();
  async function close() {
    current.hedgeLoopService.beginShutdown();
    await current.hedgeLoopService.stop();
    await current.monitor.stop();
    await current.server.close();
    if (current.database.open) current.database.close();
  }
  t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  const input = { ...LOOP_INPUT, spotExchangeId, contractExchangeId: gateways.contract.exchangeId };
  return {
    ...gateways, ...ledger, failures, databasePath, input,
    get current() { return current; },
    async restart() { await close(); current = compose(); },
    async create(overrides: Partial<HedgeLoopInput> = {}) {
      const response = await current.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight', headers: HEADERS, payload: { ...input, ...overrides } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<{ id: string }>().id;
    },
    async status(id: string) {
      const response = await current.server.inject({ url: `/api/hedge-loops/${id}`, headers: HEADERS });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    },
    async confirm(id: string) { await current.hedgeLoopService.confirm(id); },
    async advance(id: string) { await current.hedgeLoopService.advance(id); },
    requests() { return [...gateways.spot.createdRequests, ...gateways.contract.createdRequests]; }
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function finish(f: Fixture, id: string, maximumScans = 20) {
  for (let scan = 0; scan < maximumScans; scan++) {
    if (f.current.repository.getLoop(id).loop.state !== 'RUNNING') return;
    await f.current.monitor.recover();
  }
  assert.fail(`synthetic loop ${id} remained RUNNING after ${maximumScans} recovery scans`);
}

function rawFacts(f: Fixture) {
  return ['hedge_loops', 'hedge_loop_batches', 'strategies', 'strategy_orders', 'order_events']
    .map(table => f.current.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

function assertIds(f: Fixture, id: string, expectedBatches: number, expectedOrders: number) {
  const batches = f.current.repository.getLoop(id).batches;
  assert.deepEqual(batches.map(batch => batch.batchNumber), Array.from({ length: expectedBatches }, (_, index) => index + 1));
  assert.equal(new Set(batches.map(batch => batch.strategy.id)).size, expectedBatches);
  const local = batches.flatMap(batch => batch.orders);
  const requests = f.requests();
  assert.equal(requests.length, expectedOrders);
  assert.equal(new Set(requests.map(request => request.clientOrderId)).size, expectedOrders, 'each original client ID is submitted once');
  assert.deepEqual(local.map(order => order.clientOrderId).sort(), requests.map(request => request.clientOrderId).sort());
  assert.deepEqual(local.map(order => order.exchangeOrderId).sort(), [...f.orders.values()].map(order => order.exchangeOrderId).sort());
  for (const batch of batches) assert.equal(f.current.repository.getLoopIdForStrategy(batch.strategy.id), id);
}

test('one HTTP authorization executes ten serial rounds and GET never advances the loop', async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: '10' });
  const append = f.current.repository.appendLoopBatch.bind(f.current.repository);
  f.current.repository.appendLoopBatch = (snapshot, preview) => {
    assert.equal(snapshot.batches.every(batch => batch.strategy.state === 'HEDGED'), true);
    assert.equal(f.requests().length, snapshot.batches.length * 2, 'no next-round sends before reliable completion of all earlier rounds');
    return append(snapshot, preview);
  };
  const confirm = await f.current.server.inject({ method: 'POST', url: `/api/hedge-loops/${id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } });
  assert.equal(confirm.statusCode, 202);
  for (let attempt = 0; attempt < 100 && f.current.repository.getLoop(id).batches[0]!.strategy.state !== 'HEDGED'; attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(f.current.repository.getLoop(id).batches[0]!.strategy.state, 'HEDGED');
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '1');
  assert.equal(f.requests().length, 2);
  await finish(f, id);
  const body = await f.status(id);
  assert.equal(body.loop.state, 'COMPLETED');
  // Hand calculation: 10 rounds * 1 BTC = 10 BTC; no residual or excess.
  assert.deepEqual(body.progress, { completedBaseQuantity: '10', remainingBaseQuantity: '0', excessBaseQuantity: '0', completedBatches: 10, nextRequestedBaseQuantity: null });
  assertIds(f, id, 10, 20);
  assert.ok(f.spot.marketLoadRequests.length >= 20, 'each round has a fresh market check');
  const before = f.queries.length;
  await f.status(id);
  assert.equal(f.queries.length, before);
});

for (const scenario of [
  { name: '0.8 actual fill requires an additional tail round', total: '2', fills: ['0.8', '1', '0.2'], requests: ['1', '1', '0.2'] },
  { name: '2.5 total with cap 1 requests 1, 1, 0.5', total: '2.5', fills: ['1', '1', '0.5'], requests: ['1', '1', '0.5'] }
]) test(scenario.name, async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: scenario.total });
  const make = f.controls.snapshot;
  f.controls.snapshot = (request, exchangeId) => partialLoopFill(make(request, exchangeId), scenario.fills[f.current.repository.getLoop(id).batches.length - 1]!);
  await f.confirm(id);
  await finish(f, id);
  const snapshot = f.current.repository.getLoop(id);
  assert.deepEqual(snapshot.batches.map(batch => batch.strategy.requestedBaseQuantity), scenario.requests);
  assert.equal((await f.status(id)).progress.completedBaseQuantity, scenario.total);
  assert.equal((await f.status(id)).progress.remainingBaseQuantity, '0');
  assertIds(f, id, 3, 6);
});

for (const spotExchangeId of ['okx', 'bitget'] as const) {
  for (const mode of ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'] as const satisfies readonly ExecutionMode[]) {
    test(`${mode} completes with ${spotExchangeId} spot and the other exchange as contract`, async t => {
      const f = await fixture(t, spotExchangeId);
      const id = await f.create({ mode });
      await f.confirm(id);
      await finish(f, id);
      assert.equal((await f.status(id)).progress.completedBaseQuantity, '2');
      assertIds(f, id, 2, 4);
      const contractMarket = f.contract.markets.get('swap:BTC/USDT')!;
      assert.equal(contractMarket.contractSize, '0.001');
      assert.equal(f.contract.createdRequests[0]!.baseQuantity, '1', '1000 contracts of 0.001 BTC are 1 BTC');
      if (spotExchangeId === 'bitget') {
        for (const request of f.spot.createdRequests.filter(request => request.timeInForce !== 'GTC')) {
          assert.deepEqual([request.type, request.timeInForce, request.price, request.baseQuantity, request.quoteBudget],
            ['limit', 'FOK', '100.5', '1', undefined]);
        }
      }
    });
  }
}

for (const mode of ['CONCURRENT', 'SPOT_FIRST'] as const) test(`${mode} counts legacy quote-budget excess from actual base fills without resending`, async t => {
  const f = await fixture(t, 'bitget');
  const id = await f.create({ totalBaseQuantity: '1', mode });
  await f.confirm(id);
  const child = f.current.repository.getLoop(id).batches[0]!.strategy;
  const spotRequest: OrderRequest = { symbol: child.symbol, kind: 'spot', type: 'market', side: 'buy', baseQuantity: '1',
    quoteBudget: '100', clientOrderId: makeClientOrderId(child.id, 'SPOT_MARKET') };
  planLegacySpotOrder(f.current.database, f.current.repository, child.id, spotRequest);
  const { requestedBaseQuantity: _requested, remainingBaseQuantity: _remaining, ...fill } = f.controls.snapshot(spotRequest, 'bitget');
  // Independent budget: 1 BTC * reference 100 USDT = 100 USDT;
  // actual 1.1 BTC * execution 90 = 99 USDT, leaving 1 USDT unspent.
  f.orders.set(spotRequest.clientOrderId, { ...fill, quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null,
    filledBaseQuantity: '1.1', averagePrice: '90', requestedQuoteQuantity: '100', filledQuoteQuantity: '99', remainingQuoteQuantity: '1' });
  if (mode === 'CONCURRENT') {
    const { marginMode } = child.preflight.accountSettings;
    assert.ok(marginMode !== 'unknown');
    const contractRequest: OrderRequest = { symbol: child.symbol, kind: 'swap', type: 'market', side: 'sell', baseQuantity: '1',
      positionSide: 'SHORT', marginMode, clientOrderId: makeClientOrderId(child.id, 'CONTRACT_MARKET') };
    f.current.repository.planOrder(child.id, 'CONTRACT_MARKET', contractRequest);
    f.orders.set(contractRequest.clientOrderId, f.controls.snapshot(contractRequest, 'okx'));
  }
  await finish(f, id);
  const body = await f.status(id);
  assert.equal(body.loop.state, 'COMPLETED');
  assert.equal(body.progress.completedBaseQuantity, '1.1');
  assert.equal(body.progress.excessBaseQuantity, '0.1');
  assert.equal(body.progress.remainingBaseQuantity, '0');
  assert.deepEqual(f.requests().map(request => [request.kind, request.baseQuantity]), [['swap', mode === 'CONCURRENT' ? '0.1' : '1.1']]);
  const [batch, ...others] = f.current.repository.getLoop(id).batches;
  assert.equal(others.length, 0);
  assert.equal(batch!.orders.length, mode === 'CONCURRENT' ? 3 : 2);
});

test('untradeable residual stops below the goal without inventing a completed round', async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: '1.01' });
  await f.confirm(id);
  await f.advance(id);
  await assert.rejects(f.advance(id));
  const body = await f.status(id);
  assert.equal(body.loop.state, 'STOPPED');
  assert.equal(body.progress.completedBaseQuantity, '1');
  assert.equal(body.progress.remainingBaseQuantity, '0.01');
  assert.equal(body.progress.completedBatches, 1);
  assert.ok(body.loop.issue, '0.01 BTC * 100 USDT = 1 USDT is below the 5 USDT minimum');
  assertIds(f, id, 1, 2);
});

for (const failure of ['FAILED', 'HEDGE_INCOMPLETE'] as const) test(`${failure} child stops the loop after full reconciliation and never reactivates`, async t => {
  const f = await fixture(t);
  const make = f.controls.snapshot;
  f.controls.snapshot = (request, exchangeId) => failure === 'FAILED'
    ? partialLoopFill(make(request, exchangeId), '0', 'canceled')
    : request.type === 'limit' ? partialLoopFill(make(request, exchangeId), '0', 'canceled')
      : request.kind === 'swap' ? partialLoopFill(make(request, exchangeId), '0.6') : make(request, exchangeId);
  const id = await f.create();
  await f.confirm(id);
  await finish(f, id);
  assert.equal(f.current.repository.getLoop(id).batches[0]!.strategy.state, failure);
  assert.equal((await f.status(id)).loop.state, 'STOPPED');
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '0');
  const expectedOrders = failure === 'FAILED' ? 2 : 3;
  assertIds(f, id, 1, expectedOrders);
  const orders = f.current.repository.getLoop(id).batches[0]!.orders;
  if (failure === 'HEDGE_INCOMPLETE') {
    const gtc = orders.find(order => order.role === 'CONTRACT_HEDGE_GTC');
    assert.ok(gtc, '1 BTC spot minus 0.6 BTC contract requires a 0.4 BTC contract GTC');
    assert.deepEqual([gtc.request.kind, gtc.request.type, gtc.request.side, gtc.request.baseQuantity, gtc.request.timeInForce], ['swap', 'limit', 'sell', '0.4', 'GTC']);
    assert.ok(gtc.snapshot);
    assert.deepEqual([gtc.snapshot.status, gtc.snapshot.requestedBaseQuantity, gtc.snapshot.filledBaseQuantity, gtc.snapshot.remainingBaseQuantity], ['canceled', '0.4', '0', '0.4']);
  }
  const clientIds = f.requests().map(request => request.clientOrderId).sort();
  const exchangeIds = orders.map(order => order.exchangeOrderId).sort();
  await f.restart();
  await f.current.monitor.recover();
  await assert.rejects(f.confirm(id));
  assert.equal((await f.status(id)).loop.state, 'STOPPED');
  assertIds(f, id, 1, expectedOrders);
  assert.deepEqual(f.requests().map(request => request.clientOrderId).sort(), clientIds);
  assert.deepEqual(f.current.repository.getLoop(id).batches[0]!.orders.map(order => order.exchangeOrderId).sort(), exchangeIds);
});

test('remote acceptance with lost response and temporarily invisible planned orders recovers only original IDs after process replacement', async t => {
  const f = await fixture(t);
  f.controls.loseCreateResponse = true;
  f.controls.hidden = true;
  const id = await f.create();
  await f.confirm(id);
  await f.advance(id);
  const pending = f.current.repository.getLoop(id);
  assert.equal(pending.batches[0]!.strategy.state, 'EXECUTING');
  assert.deepEqual(pending.batches[0]!.orders.map(order => order.status), ['planned', 'planned']);
  const clientIds = f.requests().map(request => request.clientOrderId).sort();
  assert.equal(f.orders.size, 2, 'remote ledger accepts orders before throwing response loss');
  await f.restart();
  await f.current.monitor.recover();
  assert.equal(f.current.repository.getLoop(id).batches.length, 1);
  assert.deepEqual(f.requests().map(request => request.clientOrderId).sort(), clientIds);
  assert.ok(clientIds.every(id => f.queries.includes(id)));
  f.controls.hidden = false;
  f.controls.loseCreateResponse = false;
  await finish(f, id);
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '2');
  assert.deepEqual(f.requests().filter(request => clientIds.includes(request.clientOrderId)).map(request => request.clientOrderId).sort(), clientIds);
  assertIds(f, id, 2, 4);
});

test('remote success followed by local snapshot persistence failure queries the same orders after replacement', async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: '1' });
  await f.confirm(id);
  const attach = f.current.repository.attachOrderSnapshot.bind(f.current.repository);
  f.current.repository.attachOrderSnapshot = () => { throw new Error('synthetic snapshot storage unavailable after remote acceptance'); };
  await assert.rejects(f.advance(id));
  assert.equal(f.orders.size, 2);
  assert.equal(f.current.repository.getLoop(id).batches[0]!.orders.every(order => order.snapshot === null), true);
  const ids = f.requests().map(request => request.clientOrderId).sort();
  f.current.repository.attachOrderSnapshot = attach;
  await f.restart();
  await finish(f, id);
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '1');
  assert.deepEqual(f.requests().map(request => request.clientOrderId).sort(), ids);
  assert.ok(ids.every(id => f.queries.includes(id)));
  assertIds(f, id, 1, 2);
});

for (const checkpoint of ['parent-pending', 'child-executing-without-orders', 'hedged-child-before-parent-advance', 'parent-completed'] as const) {
  test(`file database process replacement preserves ${checkpoint}`, async t => {
    const f = await fixture(t);
    const id = await f.create({ totalBaseQuantity: checkpoint === 'parent-completed' ? '1' : '2' });
    const firstId = f.current.repository.getLoop(id).batches[0]!.strategy.id;
    if (checkpoint !== 'parent-pending') await f.confirm(id);
    if (checkpoint === 'hedged-child-before-parent-advance' || checkpoint === 'parent-completed') await f.advance(id);
    if (checkpoint === 'parent-completed') await f.advance(id);
    const before = f.current.repository.getLoop(id);
    await f.restart();
    assert.deepEqual(f.current.repository.getLoop(id), before);
    await f.current.monitor.recover();
    if (checkpoint === 'parent-pending') {
      assert.equal(f.requests().length, 0, 'restart never grants pending authorization');
      await f.confirm(id);
    }
    await finish(f, id);
    assert.equal(f.current.repository.getLoop(id).batches[0]!.strategy.id, firstId);
    assert.equal((await f.status(id)).loop.state, 'COMPLETED');
    assert.equal((await f.status(id)).progress.completedBaseQuantity, checkpoint === 'parent-completed' ? '1' : '2');
    assertIds(f, id, checkpoint === 'parent-completed' ? 1 : 2, checkpoint === 'parent-completed' ? 2 : 4);
    assert.equal(f.current.database.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 6);
  });
}

for (const step of ['append', 'confirm'] as const) test(`second-batch ${step} raw JSON drift remains blocked through repeated scans and file replacement`, async t => {
  const f = await fixture(t);
  const id = await f.create();
  await f.confirm(id);
  await f.advance(id);
  let original: TradeOpsError | undefined;
  const drift = (snapshot: ReturnType<typeof f.current.repository.getLoop>) => {
    const child = snapshot.batches.at(-1)!.strategy;
    const previous = f.current.database.prepare('SELECT preflight_json FROM strategies WHERE id=?').pluck().get(child.id);
    const changed = JSON.stringify(child.preflight, null, 2);
    assert.equal(typeof previous, 'string');
    assert.deepEqual(JSON.parse(changed), JSON.parse(previous as string));
    assert.notEqual(changed, previous, 'inject different bytes with exactly the same decoded preview');
    f.current.database.prepare('UPDATE strategies SET preflight_json=? WHERE id=?').run(changed, child.id);
  };
  const append = f.current.repository.appendLoopBatch.bind(f.current.repository);
  const confirm = f.current.repository.commitLoopConfirmation.bind(f.current.repository);
  if (step === 'append') f.current.repository.appendLoopBatch = (snapshot, preview) => {
    drift(snapshot);
    try { return append(snapshot, preview); }
    catch (error) { assert.ok(error instanceof TradeOpsError); original = error; throw error; }
  };
  else f.current.repository.commitLoopConfirmation = snapshot => {
    drift(snapshot);
    try { confirm(snapshot); }
    catch (error) { assert.ok(error instanceof TradeOpsError); original = error; throw error; }
  };
  await assert.rejects(f.advance(id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.ok(original);
    assert.equal(error.detail.code, 'STORAGE_TRANSITION_REJECTED');
    assert.deepEqual(error.detail.subject, original.detail.subject);
    assert.equal(error.detail.expected, original.detail.expected);
    assert.equal(error.detail.actual, original.detail.actual);
    assert.equal(error.cause, original);
    const evidence = JSON.stringify(projectTradeOpsError(error));
    assert.match(evidence, /facts changed since snapshot/u);
    assert.match(evidence, /batchNumber=2/u);
    assert.match(evidence, /T=2; C=1; R=1; Q=1/u);
    return true;
  });
  const blocked = f.current.repository.getLoop(id);
  assert.equal(blocked.loop.issue?.code, 'STORAGE_TRANSITION_REJECTED');
  assert.equal(blocked.batches.length, step === 'append' ? 1 : 2);
  assert.equal(blocked.batches.at(-1)!.strategy.state, step === 'append' ? 'HEDGED' : 'PENDING_CONFIRMATION');
  f.current.repository.appendLoopBatch = append;
  f.current.repository.commitLoopConfirmation = confirm;
  for (const restart of [false, true]) {
    if (restart) await f.restart();
    for (let scan = 0; scan < 3; scan++) await f.current.monitor.recover();
    assert.deepEqual(f.current.repository.getLoop(id), blocked, 'integrity evidence is durable and cannot be cleared by later scans');
    assertIds(f, id, step === 'append' ? 1 : 2, 2);
  }
});

for (const committed of [false, true]) test(`next child ${committed ? 'committed with lost authorization response' : 'pending after rejected authorization transaction'} survives file replacement`, async t => {
  const f = await fixture(t);
  const id = await f.create();
  await f.confirm(id);
  await f.advance(id);
  const commit = f.current.repository.commitLoopConfirmation.bind(f.current.repository);
  let beforeAuthorizationRaw: ReturnType<typeof rawFacts> | undefined;
  f.current.repository.commitLoopConfirmation = snapshot => {
    beforeAuthorizationRaw = rawFacts(f);
    if (!committed) f.current.database.exec(`CREATE TRIGGER synthetic_confirmation_failure BEFORE UPDATE ON hedge_loops
      WHEN EXISTS (SELECT 1 FROM hedge_loop_batches b JOIN strategies s ON s.id=b.strategy_id
        WHERE b.loop_id=OLD.id AND b.batch_no=2 AND s.state='EXECUTING')
      BEGIN SELECT RAISE(ABORT,'synthetic second-batch combined confirmation aborted'); END;`);
    commit(snapshot);
    throw new Error('synthetic authorization commit response lost');
  };
  await assert.rejects(f.advance(id), error => {
    const evidence = JSON.stringify(projectTradeOpsError(error as Parameters<typeof projectTradeOpsError>[0]));
    assert.match(evidence, committed ? /synthetic authorization commit response lost/u : /synthetic second-batch combined confirmation aborted/u);
    if (!committed) assert.match(evidence, /rollback verified/u);
    return true;
  });
  const before = f.current.repository.getLoop(id);
  assert.equal(before.batches.length, 2);
  assert.equal(before.batches[1]!.strategy.state, committed ? 'EXECUTING' : 'PENDING_CONFIRMATION');
  assert.equal(before.batches[1]!.orders.length, 0);
  assert.equal(f.requests().length, 2);
  if (!committed) {
    assert.ok(beforeAuthorizationRaw);
    assert.deepEqual(rawFacts(f).slice(1), beforeAuthorizationRaw.slice(1), 'failed combined authorization restores child, association, orders and events; only parent diagnostic is added later');
    f.current.database.exec('DROP TRIGGER synthetic_confirmation_failure');
  }
  await f.restart();
  await finish(f, id);
  assert.equal(f.current.repository.getLoop(id).batches[1]!.strategy.id, before.batches[1]!.strategy.id);
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '2');
  assertIds(f, id, 2, 4);
});

test('rollback verification failure poisons the one shared connection and replacement validates intact rows', async t => {
  const f = await fixture(t);
  const id = await f.create();
  await f.confirm(id);
  await f.advance(id);
  const before = f.current.repository.getLoop(id);
  const beforeRaw = rawFacts(f);
  let failed = false;
  const prepare = f.current.database.prepare.bind(f.current.database);
  f.current.database.function('synthetic_loop_link_failure', () => { failed = true; throw new Error('synthetic batch association insert failed'); });
  f.current.database.exec('CREATE TRIGGER synthetic_poison BEFORE INSERT ON hedge_loop_batches BEGIN SELECT synthetic_loop_link_failure(); END;');
  f.current.database.prepare = ((sql: string) => {
    if (failed && /SELECT/iu.test(sql)) throw new Error('synthetic rollback verification read unavailable');
    return prepare(sql);
  }) as typeof f.current.database.prepare;
  await assert.rejects(f.advance(id), error => {
    const evidence = JSON.stringify(projectTradeOpsError(error as Parameters<typeof projectTradeOpsError>[0]));
    assert.match(evidence, /synthetic batch association insert failed/u);
    assert.match(evidence, /synthetic rollback verification read unavailable/u);
    return true;
  });
  f.current.database.prepare = prepare;
  await assert.rejects(f.current.monitor.recover(), /rollback/iu);
  await assert.rejects(f.advance(id), /rollback/iu);
  assert.equal(f.requests().length, 2);
  f.current.database.exec('DROP TRIGGER synthetic_poison');
  await f.restart();
  assert.deepEqual(f.current.repository.getLoop(id), before, 'failed append rolled back parent, child, association, order and event facts');
  assert.deepEqual(rawFacts(f), beforeRaw, 'all original persisted bytes, including events, survive rollback and replacement');
  await finish(f, id);
  assertIds(f, id, 2, 4);
});

test('failed parent diagnostic persistence does not interrupt original child recovery', async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: '1' });
  await f.confirm(id);
  const attach = f.current.repository.attachOrderSnapshot.bind(f.current.repository);
  const block = f.current.repository.recordLoopBlock.bind(f.current.repository);
  f.current.repository.attachOrderSnapshot = () => { throw new Error('synthetic child snapshot unavailable'); };
  f.current.repository.recordLoopBlock = () => { throw new Error('synthetic parent diagnostic unavailable'); };
  await assert.rejects(f.advance(id));
  f.current.repository.attachOrderSnapshot = attach;
  const childId = f.current.repository.getLoop(id).batches[0]!.strategy.id;
  await Promise.all([f.current.monitor.recover(), f.current.hedgeLoopService.recover()]);
  assert.equal(f.current.repository.getStrategy(childId).state, 'HEDGED');
  f.current.repository.recordLoopBlock = block;
  await finish(f, id);
  assert.equal((await f.status(id)).progress.completedBaseQuantity, '1');
  assertIds(f, id, 1, 2);
});

test('shutdown drains a suspended real preflight and never claims the next child after it returns', async t => {
  const f = await fixture(t);
  const id = await f.create();
  await f.confirm(id);
  await f.advance(id);
  const before = f.current.repository.getLoop(id);
  const entered = deferred<void>();
  const release = deferred<void>();
  const fetch = f.spot.fetchFreeBalance.bind(f.spot);
  f.spot.fetchFreeBalance = async (...args) => { entered.resolve(); await release.promise; return fetch(...args); };
  const advancing = f.advance(id);
  const rejected = assert.rejects(advancing, error => {
    assert.match(JSON.stringify(projectTradeOpsError(error as Parameters<typeof projectTradeOpsError>[0])), /HEDGE_LOOP_SHUTTING_DOWN/);
    return true;
  });
  await entered.promise;
  f.current.hedgeLoopService.beginShutdown();
  let stopped = false;
  const stopping = f.current.hedgeLoopService.stop().then(() => { stopped = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  release.resolve();
  await rejected;
  await stopping;
  assert.deepEqual(f.current.repository.getLoop(id), before);
  assertIds(f, id, 1, 2);
  await f.restart();
  await finish(f, id);
  assertIds(f, id, 2, 4);
});

// Explicit seed: a pinned v3 schema receives a genuinely executed synthetic
// single-strategy row and its orders/events. This is a migration test, not a crash.
test('seeded v3 file migrates atomically with original executed order and event bytes intact', async t => {
  const f = await fixture(t);
  const id = await f.create({ totalBaseQuantity: '1' });
  await f.confirm(id);
  await finish(f, id);
  const legacyPath = `${f.databasePath}.v3`;
  const legacy = new Database(legacyPath);
  legacy.exec(`${SQLITE_V3_STRATEGIES_TABLE}${SQLITE_STRATEGY_ORDERS_TABLE}${SQLITE_ORDER_EVENTS_TABLE}
    CREATE INDEX strategies_recoverable_idx ON strategies(state,created_at);
    CREATE INDEX strategy_orders_strategy_idx ON strategy_orders(strategy_id,created_at);
    CREATE INDEX order_events_order_idx ON order_events(strategy_order_id,id);
    CREATE TRIGGER order_events_no_update BEFORE UPDATE ON order_events BEGIN SELECT RAISE(ABORT,'order events are immutable'); END;
    CREATE TRIGGER order_events_no_delete BEFORE DELETE ON order_events BEGIN SELECT RAISE(ABORT,'order events are immutable'); END;
    ${SQLITE_V3_SCHEMA_METADATA}`);
  const tables = ['strategies', 'strategy_orders', 'order_events'] as const;
  const rows = tables.map(table => f.current.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[]);
  for (const [index, table] of tables.entries()) for (const row of rows[index]!) {
    const columns = Object.keys(row);
    legacy.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
  }
  const schema = legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
  legacy.close();
  const options = {
    env: { ...ENV, TRADING_DATABASE_PATH: legacyPath }, logger: false as const,
    gatewayFactory: (exchangeId: string) => exchangeId === f.spot.exchangeId ? f.spot : f.contract,
    clock: () => new Date(LOOP_NOW)
  };
  assert.throws(() => composeService({ ...options, databaseFactory(path) {
    const database = new Database(path);
    const exec = database.exec.bind(database);
    database.exec = ((sql: string) => {
      const result = exec(sql);
      if (sql.includes('CREATE TABLE hedge_loops')) throw new Error('synthetic v4 migration response failed before transaction commit');
      return result;
    }) as typeof database.exec;
    return database;
  } }));
  const unchanged = new Database(legacyPath);
  assert.equal(unchanged.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 3);
  assert.deepEqual(unchanged.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all(), schema);
  for (const [index, table] of tables.entries()) assert.deepEqual(unchanged.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), rows[index]);
  unchanged.close();
  const upgraded = composeService(options);
  try {
    assert.equal(upgraded.database.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(), 6);
    for (const [index, table] of tables.entries()) assert.deepEqual(upgraded.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), rows[index]);
    assert.equal(upgraded.repository.getStrategy(rows[0]![0]!.id as string).state, 'HEDGED');
    assert.equal(upgraded.database.prepare('SELECT count(*) FROM hedge_loops').pluck().get(), 0);
  } finally { await upgraded.server.close(); upgraded.database.close(); }
  assertIds(f, id, 1, 2);
});

for (const batchNumber of [1, 2]) {
  test(`composed monitoring observes the suspended confirmation recheck for loop batch ${batchNumber}`, async t => {
    const f = await fixture(t);
    const id = await f.create();
    if (batchNumber === 2) { await f.confirm(id); await f.advance(id); }
    const entered = deferred<void>();
    const release = deferred<void>();
    const balance = f.spot.fetchFreeBalance.bind(f.spot);
    let calls = 0;
    f.spot.fetchFreeBalance = async (...args) => {
      // Round 2 first creates its preview, then rechecks its own persisted child.
      if (++calls === batchNumber) { entered.resolve(); await release.promise; }
      return balance(...args);
    };
    const operation = batchNumber === 1 ? f.confirm(id) : f.advance(id);
    await entered.promise;
    const childId = f.current.repository.getLoop(id).batches.at(-1)!.strategy.id;
    try {
      const detail = f.current.hedgeMonitoring.detail(childId);
      assert.equal(detail.currentActions.some(action => action.step === 'CONFIRMATION_RECHECK'), true);
      assert.equal(f.requests().length, (batchNumber - 1) * 2);
    } finally { release.resolve(); await operation; }
    await finish(f, id);
    for (const batch of f.current.repository.getLoop(id).batches) {
      const detail = f.current.hedgeMonitoring.detail(batch.strategy.id);
      assert.equal(detail.integrityVerified, true);
      assert.deepEqual(detail.currentActions, []);
    }
    assertIds(f, id, 2, 4);
  });
}
