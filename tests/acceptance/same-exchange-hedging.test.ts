import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HedgeLoopInput } from '../../src/domain/hedge-loop.js';
import type { ExecutionMode, MarketKind } from '../../src/domain/types.js';
import { composeService } from '../../src/main.js';
import type { StrategyOrderRecord } from '../../src/storage/strategy-repository.js';
import { ConfirmationService } from '../../src/strategy/confirmation-service.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';
import { installLoopOrderLedger, LOOP_NOW, LOOP_SYMBOL, partialLoopFill } from '../support/hedge-loop-fixture.js';

const HEADERS = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } as const;
// Explicit synthetic configuration prevents composeService from loading .env.
const ENV = {
  TRADING_EXCHANGES: 'bitget,okx', HOST: '127.0.0.1', PORT: '3000',
  TRADING_BITGET_API_KEY: 'fake-bitget-key', TRADING_BITGET_SECRET: 'fake-bitget-secret',
  TRADING_BITGET_PASSWORD: 'fake-bitget-password', TRADING_OKX_API_KEY: 'fake-okx-key',
  TRADING_OKX_SECRET: 'fake-okx-secret', TRADING_OKX_PASSWORD: 'fake-okx-password'
} as const;
const EXCHANGES = ['bitget', 'okx'] as const;
const MODES = ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'] as const satisfies readonly ExecutionMode[];

async function fixture(t: TestContext, exchangeId: typeof EXCHANGES[number], mode: ExecutionMode = 'CONCURRENT') {
  const directory = await mkdtemp(join(tmpdir(), 'trade-ops-same-exchange-'));
  const databasePath = join(directory, 'synthetic.sqlite');
  const gateway = new FakeExchangeGateway(exchangeId);
  for (const kind of ['spot', 'swap'] as const) {
    gateway.markets.set(`${kind}:${LOOP_SYMBOL}`, {
      exchangeId, symbol: LOOP_SYMBOL, marketId: kind === 'spot' ? 'BTCUSDT' : 'BTC-USDT-SWAP',
      kind, base: 'BTC', quote: 'USDT', active: true,
      amountStep: kind === 'spot' ? '0.001' : '1', contractSize: kind === 'spot' ? '1' : '0.001',
      minBaseAmount: '0.001', minQuoteNotional: '5', priceStep: '0.1'
    });
    gateway.lastPrices.set(`${kind}:${LOOP_SYMBOL}`, kind === 'spot' ? '100' : '120');
  }
  // Both legs intentionally share this exact instance and its remote ledger.
  const ledger = installLoopOrderLedger({ spot: gateway, contract: gateway });
  const lookups: Array<{ method: 'client' | 'remote'; id: string; kind: MarketKind }> = [];
  gateway.findOrderByClientId = async (id, symbol, kind) => {
    lookups.push({ method: 'client', id, kind });
    const order = ledger.orders.get(id);
    return ledger.controls.hidden || order?.symbol !== symbol || order.kind !== kind ? null : order;
  };
  gateway.fetchOrder = async (id, symbol, kind) => {
    lookups.push({ method: 'remote', id, kind });
    const order = [...ledger.orders.values()].find(candidate =>
      candidate.exchangeOrderId === id && candidate.symbol === symbol && candidate.kind === kind);
    assert.ok(!ledger.controls.hidden && order, `synthetic ${kind} order unavailable: ${id}`);
    return order;
  };
  // Startup still requires both configured exchanges; this unused gateway never serves a leg.
  const other = new FakeExchangeGateway(exchangeId === 'okx' ? 'bitget' : 'okx');
  const compose = () => composeService({
    env: { ...ENV, TRADING_DATABASE_PATH: databasePath },
    gatewayFactory: id => id === exchangeId ? gateway : other,
    clock: () => new Date(LOOP_NOW), logger: false,
    operationalLog: { info() {}, warn() {}, fatal() {}, error() {} }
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
  const input = { spotExchangeId: exchangeId, contractExchangeId: exchangeId, symbol: LOOP_SYMBOL, mode };
  return {
    gateway, other, ...ledger, lookups, input,
    get current() { return current; },
    async restart() { await close(); current = compose(); },
    async createSingle() {
      const response = await current.server.inject({ method: 'POST', url: '/api/hedges/preflight',
        headers: HEADERS, payload: { ...input, requestedBaseQuantity: '1' } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<{ id: string }>().id;
    },
    async createLoop(overrides: Partial<HedgeLoopInput> = {}) {
      const response = await current.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight',
        headers: HEADERS, payload: { ...input, totalBaseQuantity: '2', batchBaseQuantity: '1', ...overrides } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<{ id: string }>().id;
    },
    async executeSingle(id: string) {
      await new ConfirmationService(current.repository, current.preflightService).confirm(id);
      await current.coordinator.confirmAndExecute(id);
    },
    async executeLoop(id: string) {
      await current.hedgeLoopService.confirm(id);
      await current.hedgeLoopService.advance(id);
    }
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function finishLoop(f: Fixture, id: string) {
  for (let scan = 0; scan < 20; scan++) {
    if (f.current.repository.getLoop(id).loop.state !== 'RUNNING') return;
    await f.current.monitor.recover();
  }
  assert.fail(`synthetic same-exchange loop ${id} remained RUNNING after 20 recovery scans`);
}

function assertReconciled(f: Fixture, id: string, expectedBase = '1') {
  assert.equal(f.current.repository.getStrategy(id).state, 'HEDGED');
  const orders = f.current.repository.listOrders(id);
  for (const order of orders) {
    const remote = f.orders.get(order.clientOrderId);
    assert.ok(remote);
    assert.equal(order.exchangeId, f.gateway.exchangeId);
    assert.equal(order.request.kind, order.role.startsWith('SPOT_') ? 'spot' : 'swap');
    assert.equal(order.request.side, order.request.kind === 'spot' ? 'buy' : 'sell');
    assert.deepEqual(order.snapshot, remote, 'SQLite contains the exact remote evidence for this role and market');
    assert.equal(order.status, 'closed');
    assert.ok(f.current.repository.listOrderEvents(order.id).length > 0);
  }
  const report = f.current.hedgeMonitoring.store.snapshot(id)?.report;
  assert.ok(report?.complete, 'HEDGED has a complete real reconciliation report');
  assert.deepEqual([report.quantities.spotBase, report.quantities.contractBase, report.quantities.residualBase],
    [expectedBase, expectedBase, '0']);
  assert.equal(new Set(f.gateway.createdRequests.map(request => request.clientOrderId)).size,
    f.gateway.createdRequests.length, 'no client ID is ever submitted twice');
  assert.equal(f.other.createdRequests.length, 0);
  assert.equal(f.other.marketLoadRequests.length, 0);
}

function assertQuoteEvidence(f: Fixture, orders: readonly StrategyOrderRecord[]) {
  if (f.gateway.exchangeId !== 'bitget') return;
  for (const order of orders.filter(order => order.request.kind === 'spot' && order.request.type === 'market')) {
    assert.equal(order.request.quoteBudget, '100');
    const snapshot = order.snapshot;
    assert.equal(snapshot?.quantityBasis, 'quote');
    if (snapshot?.quantityBasis !== 'quote') assert.fail('Bitget spot market evidence must use quote units');
    assert.deepEqual([snapshot.requestedBaseQuantity, snapshot.remainingBaseQuantity], [null, null]);
    assert.deepEqual([snapshot.requestedQuoteQuantity, snapshot.filledQuoteQuantity, snapshot.remainingQuoteQuantity], ['100', '100', '0']);
  }
}

for (const exchangeId of EXCHANGES) for (const mode of MODES) {
  test(`${exchangeId}/${exchangeId} ${mode} single hedges and reloads both distinct markets`, async t => {
    const f = await fixture(t, exchangeId, mode);
    const id = await f.createSingle();
    assert.deepEqual(f.gateway.balanceRequests.map(request => request.kind), ['spot', 'swap']);
    await f.executeSingle(id);
    assertReconciled(f, id);
    assertQuoteEvidence(f, f.current.repository.listOrders(id));
    assert.equal(f.gateway.createdRequests.length, 2);
    assert.deepEqual(f.gateway.createdRequests.map(request => request.kind),
      mode === 'CONTRACT_FIRST' ? ['swap', 'spot'] : ['spot', 'swap']);
    const before = f.current.repository.listOrders(id);
    await f.restart();
    const response = await f.current.server.inject({ url: `/api/hedges/${id}`, headers: HEADERS });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().actualFills,
      { spotBuyBaseQuantity: '1', contractShortBaseQuantity: '1', unmatchedBaseQuantity: '0' });
    assert.deepEqual(f.current.repository.listOrders(id), before);
    await f.current.monitor.recover();
    assertReconciled(f, id);
    assert.equal(f.gateway.createdRequests.length, 2);
  });

  test(`${exchangeId}/${exchangeId} ${mode} loop completes two fully reconciled rounds`, async t => {
    const f = await fixture(t, exchangeId, mode);
    const id = await f.createLoop();
    await f.executeLoop(id);
    await finishLoop(f, id);
    const snapshot = f.current.repository.getLoop(id);
    assert.equal(snapshot.loop.state, 'COMPLETED');
    assert.deepEqual(snapshot.batches.map(batch => batch.batchNumber), [1, 2]);
    for (const batch of snapshot.batches) {
      assertReconciled(f, batch.strategy.id);
      assertQuoteEvidence(f, batch.orders);
      assert.equal(f.current.repository.getLoopIdForStrategy(batch.strategy.id), id);
    }
    assert.equal(f.gateway.createdRequests.length, 4);
    assert.ok(f.gateway.balanceRequests.filter(request => request.kind === 'spot').length >= 4,
      'initial preflight, confirmation and the next round all read current funds');
    const response = await f.current.server.inject({ url: `/api/hedge-loops/${id}`, headers: HEADERS });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().progress, { completedBaseQuantity: '2', remainingBaseQuantity: '0',
      excessBaseQuantity: '0', completedBatches: 2, nextRequestedBaseQuantity: null });
    const before = f.current.repository.getLoop(id);
    await f.restart();
    await f.current.monitor.recover();
    assert.deepEqual(f.current.repository.getLoop(id), before);
    assert.equal(f.gateway.createdRequests.length, 4);
  });
}

for (const exchangeId of EXCHANGES) for (const deficitKind of ['spot', 'swap'] as const) {
  test(`${exchangeId}/${exchangeId} concurrent 0.4 BTC deficit creates GTC only on ${deficitKind}`, async t => {
    const f = await fixture(t, exchangeId);
    const make = f.controls.snapshot;
    f.controls.snapshot = (request, id) => request.type === 'market' && request.kind === deficitKind
      ? partialLoopFill(make(request, id), '0.6') : make(request, id);
    const id = await f.createSingle();
    await f.executeSingle(id);
    assertReconciled(f, id);
    const [gtc] = f.gateway.createdRequests.filter(request => request.type === 'limit');
    assert.ok(gtc);
    assert.deepEqual([gtc.kind, gtc.side, gtc.baseQuantity, gtc.timeInForce],
      [deficitKind, deficitKind === 'spot' ? 'buy' : 'sell', '0.4', 'GTC']);
    assert.equal(f.gateway.createdRequests.length, 3);
  });
}

for (const exchangeId of EXCHANGES) {
  test(`${exchangeId}/${exchangeId} identical remote IDs resolve separately by market kind`, async t => {
    const f = await fixture(t, exchangeId);
    const make = f.controls.snapshot;
    f.controls.snapshot = (request, id) => ({ ...partialLoopFill(make(request, id), '0.5', 'open'), exchangeOrderId: 'shared-remote-1' });
    const id = await f.createSingle();
    await f.executeSingle(id);
    assert.equal(f.current.repository.getStrategy(id).state, 'EXECUTING');
    assert.deepEqual(f.current.repository.listOrders(id).map(order => order.exchangeOrderId),
      ['shared-remote-1', 'shared-remote-1']);
    for (const [clientId, order] of f.orders) {
      f.orders.set(clientId, order.quantityBasis === 'quote'
        ? { ...order, status: 'closed', filledBaseQuantity: '1', filledQuoteQuantity: '100', remainingQuoteQuantity: '0' }
        : { ...order, status: 'closed', filledBaseQuantity: '1', remainingBaseQuantity: '0' });
    }
    await f.restart();
    await f.current.monitor.recover();
    assertReconciled(f, id);
    assert.deepEqual([...new Set(f.lookups.filter(query => query.method === 'remote').map(query => query.kind))].sort(),
      ['spot', 'swap']);
  });

  for (const mode of MODES) test(`${exchangeId}/${exchangeId} ${mode} unknown submissions survive SQLite reopen without duplicate IDs`, async t => {
    const f = await fixture(t, exchangeId, mode);
    f.controls.loseCreateResponse = true;
    f.controls.hidden = true;
    const id = await f.createSingle();
    await f.executeSingle(id);
    const originalIds = f.gateway.createdRequests.map(request => request.clientOrderId);
    assert.equal(originalIds.length, mode === 'CONCURRENT' ? 2 : 1);
    assert.equal(f.current.repository.getStrategy(id).state, 'EXECUTING');
    await f.restart();
    await f.current.monitor.recover();
    assert.deepEqual(f.gateway.createdRequests.map(request => request.clientOrderId), originalIds);
    assert.equal(f.current.repository.getStrategy(id).state, 'EXECUTING');
    assert.ok(originalIds.every(id => f.lookups.some(query => query.method === 'client' && query.id === id)));
    f.controls.hidden = false;
    f.controls.loseCreateResponse = false;
    await f.current.monitor.recover();
    assertReconciled(f, id);
    assert.equal(f.gateway.createdRequests.length, 2);
    assert.ok(originalIds.every(id => f.gateway.createdRequests.filter(request => request.clientOrderId === id).length === 1));
  });

  test(`${exchangeId}/${exchangeId} loop never advances while accepted orders are hidden across restart`, async t => {
    const f = await fixture(t, exchangeId);
    f.controls.loseCreateResponse = true;
    f.controls.hidden = true;
    const id = await f.createLoop();
    await f.executeLoop(id);
    const originalIds = f.gateway.createdRequests.map(request => request.clientOrderId);
    assert.equal(originalIds.length, 2);
    await f.restart();
    await f.current.monitor.recover();
    assert.equal(f.current.repository.getLoop(id).batches.length, 1);
    assert.deepEqual(f.gateway.createdRequests.map(request => request.clientOrderId), originalIds);
    f.controls.hidden = false;
    f.controls.loseCreateResponse = false;
    await finishLoop(f, id);
    assert.equal(f.current.repository.getLoop(id).loop.state, 'COMPLETED');
    for (const batch of f.current.repository.getLoop(id).batches) assertReconciled(f, batch.strategy.id);
    assert.equal(f.gateway.createdRequests.length, 4);
  });
}

for (const failure of ['shared-funds', 'account-mode'] as const) for (const path of ['hedges', 'hedge-loops'] as const) {
  test(`OKX same-exchange ${path} ${failure} preflight writes no task, loop or order`, async t => {
    const f = await fixture(t, 'okx');
    // 100 passes each old leg check, but 100 spot + 120 / 2 margin needs 160 USDT.
    if (failure === 'shared-funds') f.gateway.freeUsdt = '100';
    else f.gateway.accountSettings = { ...f.gateway.accountSettings, positionMode: 'one-way' };
    const response = await f.current.server.inject({ method: 'POST', url: `/api/${path}/preflight`, headers: HEADERS,
      payload: { ...f.input, ...(path === 'hedges' ? { requestedBaseQuantity: '1' } : { totalBaseQuantity: '2', batchBaseQuantity: '1' }) } });
    assert.equal(response.statusCode, 422, response.body);
    const detail = response.json().error;
    assert.equal(detail.code, failure === 'shared-funds' ? 'BALANCE_INSUFFICIENT' : 'ACCOUNT_POSITION_MODE_MISMATCH');
    if (failure === 'shared-funds') assert.match(detail.message, /100.*120|120.*100/);
    for (const table of ['strategies', 'hedge_loops', 'hedge_loop_batches', 'strategy_orders']) {
      assert.equal((f.current.database.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count, 0, table);
    }
    assert.equal(f.gateway.createdRequests.length, 0);
  });
}

test('OKX same-exchange later loop preflight stops before appending when shared funds fall below 160 USDT', async t => {
  const f = await fixture(t, 'okx');
  f.gateway.freeUsdt = '160';
  const id = await f.createLoop();
  await f.executeLoop(id);
  assertReconciled(f, f.current.repository.getLoop(id).batches[0]!.strategy.id);
  f.gateway.freeUsdt = '159.99';
  await assert.rejects(f.current.hedgeLoopService.advance(id), /159.99/);
  const stopped = f.current.repository.getLoop(id);
  assert.equal(stopped.loop.state, 'STOPPED');
  assert.equal(stopped.loop.issue?.code, 'BALANCE_INSUFFICIENT');
  assert.equal(stopped.batches.length, 1);
  assert.equal(f.gateway.createdRequests.length, 2);
  await f.restart();
  await f.current.monitor.recover();
  assert.equal(f.current.repository.getLoop(id).loop.state, 'STOPPED');
  assert.equal(f.gateway.createdRequests.length, 2);
});

for (const exchangeId of EXCHANGES) test(`${exchangeId}/${exchangeId} open deficit GTC blocks the next loop round`, async t => {
  const f = await fixture(t, exchangeId);
  const make = f.controls.snapshot;
  f.controls.snapshot = (request, id) => request.type === 'limit'
    ? partialLoopFill(make(request, id), '0', 'open')
    : request.kind === 'swap' ? partialLoopFill(make(request, id), '0.6') : make(request, id);
  const id = await f.createLoop();
  await f.executeLoop(id);
  for (let scan = 0; scan < 3; scan++) await f.current.monitor.recover();
  const pending = f.current.repository.getLoop(id);
  assert.equal(pending.loop.state, 'RUNNING');
  assert.equal(pending.batches.length, 1);
  assert.equal(pending.batches[0]!.strategy.state, 'WAITING_HEDGE');
  assert.equal(f.gateway.createdRequests.length, 3);
  const gtc = pending.batches[0]!.orders.find(order => order.role === 'CONTRACT_HEDGE_GTC');
  assert.equal(gtc?.request.kind, 'swap');
  assert.equal(gtc?.request.baseQuantity, '0.4');
});
