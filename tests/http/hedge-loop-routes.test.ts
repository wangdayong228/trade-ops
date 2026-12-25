import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { OrderRequest, OrderSnapshot } from '../../src/domain/types.js';
import { createTradeOpsError, parseErrorDetail, type ErrorCode } from '../../src/errors/trade-ops-error.js';
import { buildServer } from '../../src/http/server.js';
import { createAppLogger } from '../../src/logging/logger.js';
import { ConfirmationService } from '../../src/strategy/confirmation-service.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeLoopService } from '../../src/strategy/hedge-loop-service.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { deferred, hedgeLoopFixture, installLoopOrderLedger, LOOP_INPUT, partialLoopFill } from '../support/hedge-loop-fixture.js';
import { planLegacySpotOrder } from '../support/legacy-quote-order.js';

const HEADERS = { host: 'localhost:80', origin: 'http://localhost:80' } as const;

function fixture(t: TestContext, options: { logging?: boolean; secrets?: readonly string[]; loops?: boolean } = {}) {
  const f = hedgeLoopFixture(t);
  const ledger = installLoopOrderLedger(f);
  const coordinator = new HedgeCoordinator(f.registry, f.repository,
    new HedgeReconciliation(f.registry, f.repository));
  const service = new HedgeLoopService({ repository: f.repository, preflight: f.preflight, coordinator });
  const lines: string[] = [];
  const logger = createAppLogger(new Writable({ write(chunk, _encoding, callback) {
    lines.push(String(chunk)); callback();
  } }));
  const backgroundFailures: Array<{ event: string; error: unknown }> = [];
  const dependencies = {
    registry: f.registry, repository: f.repository, preflightService: f.preflight,
    confirmationService: new ConfirmationService(f.repository, f.preflight), coordinator,
    ...(options.loops === false ? {} : { hedgeLoops: { service, repository: f.repository } }),
    secretProvider: () => options.secrets ?? [],
    ...(options.logging === true ? { loggerInstance: logger } : { logger: false as const }),
    operationalLog: { info() {}, warn() {}, fatal() {}, error(event: string, error: unknown) {
      backgroundFailures.push({ event, error });
    } }
  };
  const server = buildServer(dependencies);
  t.after(() => server.close());
  const create = () => server.inject({ method: 'POST', url: '/api/hedge-loops/preflight', headers: HEADERS, payload: LOOP_INPUT });
  return { ...f, ledger, coordinator, service, server, create, backgroundFailures,
    logs: () => lines.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) };
}

function assertError(response: { statusCode: number; headers: Record<string, unknown>; json(): unknown }, status: number, code: ErrorCode) {
  assert.equal(response.statusCode, status);
  const body = response.json() as { requestId: string; error: unknown };
  assert.deepEqual(Object.keys(body).sort(), ['error', 'requestId']);
  assert.equal(typeof body.requestId, 'string');
  assert.equal(parseErrorDetail(body.error).code, code);
  assert.match(String(response.headers['cache-control']), /no-store/u);
  assert.match(String(response.headers['content-security-policy']), /default-src 'self'/u);
  return parseErrorDetail(body.error);
}

function forbidGateways(f: ReturnType<typeof fixture>): () => number {
  let calls = 0;
  for (const gateway of [f.spot, f.contract]) {
    const methods = new Set([...Object.getOwnPropertyNames(Object.getPrototypeOf(gateway)), ...Object.keys(gateway)]);
    for (const key of methods) {
      if (key === 'constructor' || typeof Reflect.get(gateway, key) !== 'function') continue;
      Reflect.set(gateway, key, async () => { calls += 1; throw new Error(`GET unexpectedly called ${key}`); });
    }
  }
  return () => calls;
}

test('loop HTTP creates a preview, accepts authorization and exposes only the latest local batch', async t => {
  const f = fixture(t);
  const advanceGate = deferred<void>();
  const advanceStarted = deferred<string>();
  f.service.advance = async id => { advanceStarted.resolve(id); await advanceGate.promise; };
  const created = await f.create();
  assert.equal(created.statusCode, 201);
  const preview = created.json();
  assert.deepEqual(Object.keys(preview).sort(), ['id', 'input', 'preflight', 'state']);
  assert.equal(preview.state, 'PENDING_CONFIRMATION');
  assert.deepEqual(preview.input, LOOP_INPUT);
  assert.equal(preview.preflight.requestedBaseQuantity, '1');
  assert.match(String(created.headers['cache-control']), /no-store/u);
  const response = await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${preview.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } });
  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.json(), { accepted: true });
  assert.equal(await advanceStarted.promise, preview.id);
  advanceGate.resolve();
  const calls = forbidGateways(f);
  const status = await f.server.inject({ url: `/api/hedge-loops/${preview.id}`, headers: HEADERS });
  assert.equal(status.statusCode, 200);
  const body = status.json();
  assert.deepEqual(Object.keys(body).sort(), ['latestBatch', 'loop', 'progress']);
  assert.deepEqual(Object.keys(body.loop).sort(), ['confirmedAt', 'createdAt', 'id', 'input', 'issue', 'state', 'updatedAt']);
  assert.equal(body.loop.state, 'RUNNING');
  assert.equal(typeof body.loop.confirmedAt, 'string');
  assert.deepEqual(body.progress, { completedBaseQuantity: '0', remainingBaseQuantity: '2', excessBaseQuantity: '0', completedBatches: 0, nextRequestedBaseQuantity: '1' });
  assert.deepEqual(Object.keys(body.latestBatch).sort(), ['actualFills', 'batchNumber', 'orders', 'preflight', 'strategy']);
  assert.equal(body.latestBatch.batchNumber, 1);
  assert.equal(body.latestBatch.strategy.state, 'EXECUTING');
  assert.deepEqual(body.latestBatch.orders, []);
  assert.equal(calls(), 0);
});

test('loop input fields, types and identifiers are strict before preflight I/O', async t => {
  const f = fixture(t);
  const calls = forbidGateways(f);
  const invalid = [null, [], {}, { ...LOOP_INPUT, extra: true }, { ...LOOP_INPUT, totalBaseQuantity: 2 },
    { ...LOOP_INPUT, batchBaseQuantity: '0' }, { ...LOOP_INPUT, totalBaseQuantity: '01' },
    { ...LOOP_INPUT, mode: 'concurrent' }, { ...LOOP_INPUT, symbol: 'btc/USDT' },
    { ...LOOP_INPUT, spotExchangeId: true }];
  for (const payload of invalid) {
    const response = await f.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight', headers: { ...HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    parseErrorDetail(response.json().error);
  }
  const invalidId = await f.server.inject({ url: '/api/hedge-loops/invalid.id', headers: HEADERS });
  assertError(invalidId, 400, 'REQUEST_FIELD_INVALID');
  assert.equal(calls(), 0);
});

test('RUNNING repeat confirmation still requires exactly boolean riskAcknowledged true', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create(LOOP_INPUT);
  await f.service.confirm(snapshot.loop.id);
  let confirmations = 0;
  const confirm = f.service.confirm.bind(f.service);
  f.service.confirm = async id => { confirmations += 1; await confirm(id); };
  f.service.advance = async () => {};
  for (const payload of [{}, { riskAcknowledged: false }, { riskAcknowledged: 'true' }, { riskAcknowledged: 1 }, { riskAcknowledged: true, extra: true }]) {
    const response = await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${snapshot.loop.id}/confirm`, headers: HEADERS, payload });
    assertError(response, 400, 'REQUEST_FIELD_INVALID');
  }
  assert.equal(confirmations, 0);
  const repeat = await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${snapshot.loop.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } });
  assert.equal(repeat.statusCode, 202);
  assert.equal(confirmations, 1);
});

test('missing loop IDs and a held loop lock map to 404 and 409', async t => {
  const f = fixture(t);
  assertError(await f.server.inject({ url: '/api/hedge-loops/missing', headers: HEADERS }), 404, 'HEDGE_LOOP_NOT_FOUND');
  assertError(await f.server.inject({ method: 'POST', url: '/api/hedge-loops/missing/confirm', headers: HEADERS, payload: { riskAcknowledged: true } }), 404, 'HEDGE_LOOP_NOT_FOUND');
  const snapshot = await f.service.create(LOOP_INPUT);
  const entered = deferred<void>();
  const release = deferred<void>();
  const run = f.preflight.run.bind(f.preflight);
  f.preflight.run = async (...args) => { entered.resolve(); await release.promise; return run(...args); };
  const confirming = f.service.confirm(snapshot.loop.id);
  await entered.promise;
  const busy = await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${snapshot.loop.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } });
  release.resolve();
  await confirming;
  assertError(busy, 409, 'HEDGE_LOOP_OPERATION_BUSY');
});

test('single child detail declares loopId and standalone confirmation is rejected without sending orders', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create(LOOP_INPUT);
  const child = snapshot.batches[0]!.strategy;
  const childStatus = await f.server.inject({ url: `/api/hedges/${child.id}`, headers: HEADERS });
  assert.equal(childStatus.statusCode, 200);
  assert.equal(childStatus.json().loopId, snapshot.loop.id);
  const standalone = f.repository.createPending(child.preflight);
  const singleStatus = await f.server.inject({ url: `/api/hedges/${standalone.id}`, headers: HEADERS });
  assert.equal(singleStatus.statusCode, 200);
  assert.equal(Object.hasOwn(singleStatus.json(), 'loopId'), false);
  assertError(await f.server.inject({ method: 'POST', url: `/api/hedges/${child.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } }), 409, 'STRATEGY_LOOP_CONFIRMATION_REQUIRED');
  assert.equal(f.repository.getStrategy(child.id).state, 'PENDING_CONFIRMATION');
  assert.equal(f.spot.createdRequests.length + f.contract.createdRequests.length, 0);
});

test('loop GET uses one local snapshot and counts only reliably completed rounds', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create({ ...LOOP_INPUT, totalBaseQuantity: '1.2' });
  const baseSnapshot = f.ledger.controls.snapshot;
  f.ledger.controls.snapshot = (request, exchangeId) => partialLoopFill(baseSnapshot(request, exchangeId), '0.8');
  await f.service.confirm(snapshot.loop.id);
  await f.service.advance(snapshot.loop.id);
  f.ledger.controls.snapshot = (request, exchangeId) => request.type === 'limit'
    ? partialLoopFill(baseSnapshot(request, exchangeId), '0', 'open')
    : partialLoopFill(baseSnapshot(request, exchangeId), request.kind === 'spot' ? '0.4' : '0.2');
  await f.service.advance(snapshot.loop.id);
  const expected = f.repository.getLoop(snapshot.loop.id);
  assert.equal(expected.batches.length, 2);
  assert.equal(expected.batches[1]!.strategy.state, 'WAITING_HEDGE');
  const calls = forbidGateways(f);
  let reads = 0;
  let readingSnapshot = false;
  const getLoop = f.repository.getLoop.bind(f.repository);
  const getStrategy = f.repository.getStrategy.bind(f.repository);
  const listOrders = f.repository.listOrders.bind(f.repository);
  f.repository.getLoop = id => {
    reads += 1;
    readingSnapshot = true;
    try { return getLoop(id); } finally { readingSnapshot = false; }
  };
  f.repository.getStrategy = id => { assert.ok(readingSnapshot, 'child reads must belong to the consistent snapshot'); return getStrategy(id); };
  f.repository.listOrders = id => { assert.ok(readingSnapshot, 'order reads must belong to the consistent snapshot'); return listOrders(id); };
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(body.progress, { completedBaseQuantity: '0.8', remainingBaseQuantity: '0.4', excessBaseQuantity: '0', completedBatches: 1, nextRequestedBaseQuantity: '0.4' });
  assert.equal(body.latestBatch.batchNumber, 2);
  assert.equal(body.latestBatch.strategy.id, expected.batches[1]!.strategy.id);
  assert.equal(body.latestBatch.actualFills.spotBuyBaseQuantity, '0.4');
  assert.equal(Object.hasOwn(body.latestBatch, 'loopId'), false);
  assert.equal(reads, 1);
  assert.equal(calls(), 0);
});

test('completed loop GET verifies existing results without exchange traffic or reauthorization', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create({ ...LOOP_INPUT, totalBaseQuantity: '1' });
  await f.service.confirm(snapshot.loop.id);
  await f.service.advance(snapshot.loop.id);
  await f.service.advance(snapshot.loop.id);
  const calls = forbidGateways(f);
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().loop.state, 'COMPLETED');
  assert.equal(response.json().progress.completedBaseQuantity, '1');
  assert.equal(response.json().progress.nextRequestedBaseQuantity, null);
  assertError(await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${snapshot.loop.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } }), 409, 'HEDGE_LOOP_STATE_MISMATCH');
  assert.equal(calls(), 0);
});

test('between-batch failure preserves the completed latest batch and projects the next round evidence', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create(LOOP_INPUT);
  await f.service.confirm(snapshot.loop.id);
  await f.service.advance(snapshot.loop.id);
  f.spot.freeUsdt = '0';
  await assert.rejects(f.service.advance(snapshot.loop.id));
  const stored = f.repository.getLoop(snapshot.loop.id);
  assert.equal(stored.loop.state, 'STOPPED');
  const calls = forbidGateways(f);
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.latestBatch.batchNumber, 1);
  assert.equal(body.latestBatch.strategy.state, 'HEDGED');
  assert.equal(body.progress.completedBaseQuantity, '1');
  const issue = parseErrorDetail(body.loop.issue);
  assert.equal(issue.code, 'BALANCE_INSUFFICIENT');
  assert.deepEqual(issue.subject, stored.loop.issue!.subject);
  assert.equal(issue.expected, stored.loop.issue!.expected);
  assert.equal(issue.actual, stored.loop.issue!.actual);
  const evidence = JSON.stringify(issue.evidence);
  assert.match(evidence, /HedgeLoopFailureContext/u);
  assert.match(evidence, /batchNumber=2/u);
  assert.match(evidence, /T=2; C=1; R=1; Q=1/u);
  assert.equal(calls(), 0);
});

test('loop detail preserves unknown base quantities in a persisted quote order', async t => {
  const f = fixture(t);
  const initial = await f.service.create(LOOP_INPUT);
  const original = initial.loop.initialPreflight;
  const input = { ...LOOP_INPUT, spotExchangeId: 'bitget', contractExchangeId: 'okx' };
  const snapshot = f.repository.createLoop(input, { ...original,
    spotExchangeId: 'bitget', contractExchangeId: 'okx',
    spotMarket: { ...original.spotMarket, exchangeId: 'bitget' },
    contractMarket: { ...original.contractMarket, exchangeId: 'okx' } });
  f.repository.commitLoopConfirmation(snapshot);
  const child = snapshot.batches[0]!.strategy;
  const request = { symbol: child.symbol, baseQuantity: '1', quoteBudget: '100',
    clientOrderId: makeClientOrderId(child.id, 'SPOT_MARKET'),
    kind: 'spot' as const, type: 'market' as const, side: 'buy' as const };
  const order = planLegacySpotOrder(f.database, f.repository, child.id, request);
  f.repository.attachOrderSnapshot(order.id, { exchangeId: 'bitget', exchangeOrderId: 'synthetic-quote-order',
    clientOrderId: request.clientOrderId, symbol: child.symbol, kind: 'spot', type: 'market', side: 'buy',
    quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null,
    filledBaseQuantity: '0.5', requestedQuoteQuantity: '100', filledQuoteQuantity: '50', remainingQuoteQuantity: '50',
    averagePrice: '100', status: 'open', updatedAt: child.updatedAt });
  const calls = forbidGateways(f);
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.latestBatch.orders[0].snapshot.requestedBaseQuantity, null);
  assert.equal(body.latestBatch.orders[0].snapshot.remainingBaseQuantity, null);
  assert.equal(body.latestBatch.orders[0].snapshot.quantityBasis, 'quote');
  assert.equal(body.latestBatch.orders[0].snapshot.remainingQuoteQuantity, '50');
  assert.equal(body.latestBatch.actualFills.spotBuyBaseQuantity, '0.5');
  assert.equal(body.progress.completedBaseQuantity, '0');
  const single = await f.server.inject({ url: `/api/hedges/${child.id}`, headers: HEADERS });
  for (const key of ['strategy', 'preflight', 'orders', 'actualFills']) {
    assert.deepEqual(body.latestBatch[key], single.json()[key]);
  }
  assert.equal(calls(), 0);
});

test('loop progress preserves a decimal tail beyond Number precision', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create({ ...LOOP_INPUT, totalBaseQuantity: '1.0000000000000000000000000000000000000001' });
  await f.service.confirm(snapshot.loop.id);
  await f.service.advance(snapshot.loop.id);
  const calls = forbidGateways(f);
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  const progress = response.json().progress;
  assert.equal(progress.completedBaseQuantity, '1');
  assert.equal(progress.remainingBaseQuantity, '0.0000000000000000000000000000000000000001');
  assert.equal(progress.excessBaseQuantity, '0');
  assert.equal(calls(), 0);
});

test('loop GET reports actual excess after recovering a legacy quote fill and its balancing GTC', async t => {
  const f = fixture(t);
  const initial = await f.service.create(LOOP_INPUT);
  const preview = initial.loop.initialPreflight;
  f.contract.markets.set(`spot:${LOOP_INPUT.symbol}`, { ...preview.spotMarket, exchangeId: 'bitget' });
  f.spot.markets.set(`swap:${LOOP_INPUT.symbol}`, { ...preview.contractMarket, exchangeId: 'okx' });
  f.contract.lastPrices.set(`spot:${LOOP_INPUT.symbol}`, '100');
  f.spot.lastPrices.set(`swap:${LOOP_INPUT.symbol}`, '120');
  const remote = new Map<string, OrderSnapshot>();
  const fill = (exchangeId: string, request: OrderRequest) => {
      const common = { exchangeId, exchangeOrderId: `quote-excess-${request.clientOrderId}`,
        clientOrderId: request.clientOrderId, symbol: request.symbol, kind: request.kind,
        type: request.type, side: request.side, status: 'closed' as const, updatedAt: preview.createdAt };
      const snapshot: OrderSnapshot = request.quoteBudget === undefined
        ? { ...common, requestedBaseQuantity: request.baseQuantity, filledBaseQuantity: request.baseQuantity,
            remainingBaseQuantity: '0', averagePrice: '80' }
        : { ...common, quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null,
            filledBaseQuantity: '1.25', requestedQuoteQuantity: '100', filledQuoteQuantity: '100', remainingQuoteQuantity: '0', averagePrice: '80' };
      remote.set(request.clientOrderId, snapshot);
      return snapshot;
  };
  for (const gateway of [f.spot, f.contract]) {
    gateway.createOrder = async request => {
      gateway.createdRequests.push(request);
      return fill(gateway.exchangeId, request);
    };
    gateway.findOrderByClientId = async clientId => remote.get(clientId) ?? null;
    gateway.fetchOrder = async id => {
      const order = [...remote.values()].find(snapshot => snapshot.exchangeOrderId === id);
      assert.ok(order, 'synthetic remote ledger must contain the queried order');
      return order;
    };
  }
  const snapshot = await f.service.create({ ...LOOP_INPUT, spotExchangeId: 'bitget', contractExchangeId: 'okx', totalBaseQuantity: '1' });
  await f.service.confirm(snapshot.loop.id);
  const child = f.repository.getLoop(snapshot.loop.id).batches[0]!.strategy;
  const spotRequest: OrderRequest = { symbol: child.symbol, kind: 'spot', type: 'market', side: 'buy', baseQuantity: '1',
    quoteBudget: '100', clientOrderId: makeClientOrderId(child.id, 'SPOT_MARKET') };
  const { marginMode } = child.preflight.accountSettings;
  assert.ok(marginMode !== 'unknown');
  const contractRequest: OrderRequest = { symbol: child.symbol, kind: 'swap', type: 'market', side: 'sell', baseQuantity: '1',
    positionSide: 'SHORT', marginMode, clientOrderId: makeClientOrderId(child.id, 'CONTRACT_MARKET') };
  planLegacySpotOrder(f.database, f.repository, child.id, spotRequest);
  f.repository.planOrder(child.id, 'CONTRACT_MARKET', contractRequest);
  fill('bitget', spotRequest);
  fill('okx', contractRequest);
  await f.service.advance(snapshot.loop.id);
  const stored = f.repository.getLoop(snapshot.loop.id);
  assert.equal(stored.batches[0]!.strategy.state, 'HEDGED');
  assert.deepEqual([...f.spot.createdRequests, ...f.contract.createdRequests].map(request => [request.kind, request.type, request.baseQuantity]),
    [['swap', 'limit', '0.25']], 'saved legacy orders are looked up, never resent');
  const calls = forbidGateways(f);
  const response = await f.server.inject({ url: `/api/hedge-loops/${snapshot.loop.id}`, headers: HEADERS });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().progress.completedBaseQuantity, '1.25');
  assert.equal(response.json().progress.remainingBaseQuantity, '0');
  assert.equal(response.json().progress.excessBaseQuantity, '0.25');
  assert.equal(calls(), 0);
});

test('loop errors reuse safe request completion logging, Host/Origin and security headers', async t => {
  const secret = 'synthetic-loop-secret';
  const f = fixture(t, { logging: true, secrets: [secret] });
  const failure = createTradeOpsError({ code: 'BALANCE_INSUFFICIENT', phase: 'preflight',
    subject: { type: 'request', field: 'spotFreeUsdt' }, expected: '100', actual: `5 ${secret}` }, undefined, { cause: new Error(`exchange response ${secret}`) });
  f.service.create = async () => { throw failure; };
  const response = await f.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight?source=loop&token=synthetic-url-token', headers: HEADERS, payload: LOOP_INPUT });
  assertError(response, 422, 'BALANCE_INSUFFICIENT');
  assert.doesNotMatch(response.body, new RegExp(secret, 'u'));
  const completion = f.logs().find(line => (line.httpRequest as { url?: string } | undefined)?.url?.includes('source=loop'));
  assert.ok(completion);
  const request = completion.httpRequest as { method: string; url: string; body: unknown };
  assert.equal(request.method, 'POST');
  assert.match(request.url, /\/api\/hedge-loops\/preflight\?source=loop/u);
  assert.doesNotMatch(request.url, /synthetic-url-token/u);
  assert.deepEqual(request.body, LOOP_INPUT);
  assert.doesNotMatch(JSON.stringify(f.logs()), new RegExp(secret, 'u'));
  const forbiddenHost = await f.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight', headers: { ...HEADERS, host: 'evil.example' }, payload: LOOP_INPUT });
  assertError(forbiddenHost, 403, 'REQUEST_FORBIDDEN');
  const forbiddenOrigin = await f.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight', headers: { ...HEADERS, origin: 'https://evil.example' }, payload: LOOP_INPUT });
  assertError(forbiddenOrigin, 403, 'REQUEST_FORBIDDEN');
});

test('untrusted and storage loop errors retain evidence and return 500 while shutdown returns 503', async t => {
  const f = fixture(t);
  f.service.create = async () => { throw new Error('synthetic loop preflight unavailable'); };
  const untrusted = await f.create();
  assertError(untrusted, 500, 'REQUEST_OPERATION_FAILED');
  assert.match(untrusted.body, /synthetic loop preflight unavailable/u);
  const storage = createTradeOpsError({ code: 'STORAGE_RECORD_INVALID', phase: 'storage', subject: { type: 'hedge-loop', loopId: 'damaged', field: 'batches' }, expected: 'one initial batch', actual: 'none' });
  f.repository.getLoop = () => { throw storage; };
  assertError(await f.server.inject({ url: '/api/hedge-loops/damaged', headers: HEADERS }), 500, 'STORAGE_RECORD_INVALID');
  const g = fixture(t);
  const existing = await g.service.create(LOOP_INPUT);
  g.service.beginShutdown();
  assertError(await g.create(), 503, 'HEDGE_LOOP_SHUTTING_DOWN');
  assertError(await g.server.inject({ method: 'POST', url: '/api/hedge-loops/missing/confirm', headers: HEADERS, payload: { riskAcknowledged: true } }), 503, 'HEDGE_LOOP_SHUTTING_DOWN');
  const reading = await g.server.inject({ url: `/api/hedge-loops/${existing.loop.id}`, headers: HEADERS });
  assert.equal(reading.statusCode, 200);
});

test('loop schema failure logs include exact request context and identify the loop quantity field', async t => {
  const f = fixture(t, { logging: true });
  const payload = { ...LOOP_INPUT, totalBaseQuantity: 2 };
  const response = await f.server.inject({ method: 'POST', url: '/api/hedge-loops/preflight?source=schema', headers: HEADERS, payload });
  const detail = assertError(response, 400, 'REQUEST_FIELD_INVALID');
  assert.deepEqual(detail.subject, { type: 'request', field: 'totalBaseQuantity' });
  assert.equal(detail.expected, 'string');
  assert.equal(detail.actual, 'number');
  const completed = f.logs().filter(line => line.msg === 'request completed');
  assert.equal(completed.length, 1);
  const request = completed[0]!.httpRequest as Record<string, unknown>;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/api/hedge-loops/preflight?source=schema');
  assert.deepEqual(request.body, payload);
});

test('server close joins loop advancement and reports background failures through the existing log boundary', async t => {
  const f = fixture(t);
  const snapshot = await f.service.create(LOOP_INPUT);
  const entered = deferred<void>();
  const release = deferred<void>();
  f.service.advance = async () => { entered.resolve(); await release.promise; throw new Error('synthetic background loop failure'); };
  const confirmed = await f.server.inject({ method: 'POST', url: `/api/hedge-loops/${snapshot.loop.id}/confirm`, headers: HEADERS, payload: { riskAcknowledged: true } });
  assert.equal(confirmed.statusCode, 202);
  await entered.promise;
  let closed = false;
  const closing = f.server.close().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  release.resolve();
  await closing;
  assert.equal(closed, true);
  assert.equal(f.backgroundFailures.length, 1);
  assert.match(String(f.backgroundFailures[0]!.error), /synthetic background loop failure/u);
});

test('legacy dependency sets do not register loop routes', async t => {
  const f = fixture(t, { loops: false });
  assertError(await f.create(), 404, 'REQUEST_ROUTE_NOT_FOUND');
});
