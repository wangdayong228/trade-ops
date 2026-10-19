import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import { createTradeOpsError } from '../../src/errors/trade-ops-error.js';
import { buildServer } from '../../src/http/server.js';
import { ConfirmationService } from '../../src/strategy/confirmation-service.js';
import { HedgeLoopService } from '../../src/strategy/hedge-loop-service.js';
import { hedgeLoopFixture } from '../support/hedge-loop-fixture.js';

type Json = Record<string, any>;
const LOOP_ID = '123e4567-e89b-42d3-a456-426614174001';
const OTHER_ID = '123e4567-e89b-42d3-a456-426614174002';
const CHILD_ID = '123e4567-e89b-42d3-a456-426614174003';
const TIME = '2026-10-17T00:00:00.000Z';
const INPUT = { spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: 'BTC/USDT', mode: 'SPOT_FIRST', totalBaseQuantity: '10', batchBaseQuantity: '1' };

class Element {
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  required = false;
  dataset: Record<string, string> = {};
  children: Element[] = [];
  listeners = new Map<string, Array<(event: { preventDefault(): void }) => unknown>>();
  private text = '';
  constructor(readonly tagName = 'div') {}
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.text = ''; this.children = children; }
  reportValidity() { return true; }
  addEventListener(event: string, listener: (event: { preventDefault(): void }) => unknown) {
    const listeners = this.listeners.get(event) ?? []; listeners.push(listener); this.listeners.set(event, listeners);
  }
  async emit(event: string) { for (const listener of this.listeners.get(event) ?? []) await listener({ preventDefault() {} }); }
}
interface Response { status: number; ok: boolean; json(): Promise<unknown> }
type Fetcher = (url: string, init?: Json) => Promise<Response>;
function response(data: unknown, status = 200): Response { return { status, ok: status < 400, json: async () => data }; }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function preview(quantity = '1'): Json {
  const market = { symbol: 'BTC/USDT', base: 'BTC', quote: 'USDT', active: true, minBaseAmount: '0.001', minQuoteNotional: '5', priceStep: '0.1' };
  return { spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: 'BTC/USDT', mode: 'SPOT_FIRST', requestedBaseQuantity: quantity, effectiveBaseQuantity: quantity,
    spotReferencePrice: '60000', contractReferencePrice: '60010', spotFreeUsdt: '1000000', contractFreeUsdt: '1000000', riskAcknowledgementRequired: true,
    accountSettings: { marginMode: 'isolated', positionMode: 'hedged', leverage: '2' },
    spotMarket: { ...market, exchangeId: 'bitget', marketId: 'BTCUSDT', kind: 'spot', amountStep: '0.001', contractSize: '1' },
    contractMarket: { ...market, exchangeId: 'okx', marketId: 'BTC-USDT-SWAP', kind: 'swap', amountStep: '1', contractSize: '0.001' }, createdAt: TIME };
}
function order(role: 'SPOT_MARKET' | 'CONTRACT_HEDGE_GTC', target: string, fill: string, remaining: string, status = 'closed'): Json {
  const spot = role === 'SPOT_MARKET';
  const clientOrderId = makeClientOrderId(CHILD_ID, role);
  const request = { symbol: 'BTC/USDT', kind: spot ? 'spot' : 'swap', type: spot ? 'market' : 'limit', side: spot ? 'buy' : 'sell', baseQuantity: target, clientOrderId,
    ...(spot ? { quoteBudget: '60000' } : { price: '60000', timeInForce: 'GTC', positionSide: 'SHORT', marginMode: 'isolated' }) };
  const snapshot = { exchangeId: spot ? 'bitget' : 'okx', exchangeOrderId: spot ? 'spot-order' : 'hedge-order', clientOrderId, symbol: request.symbol, kind: request.kind, type: request.type, side: request.side,
    requestedBaseQuantity: spot ? null : target, filledBaseQuantity: fill, remainingBaseQuantity: spot ? null : remaining,
    ...(spot ? { quantityBasis: 'quote', requestedQuoteQuantity: '60000', filledQuoteQuantity: '60000', remainingQuoteQuantity: '0' } : {}), averagePrice: '60000', status, updatedAt: TIME };
  return { id: spot ? '223e4567-e89b-42d3-a456-426614174001' : '223e4567-e89b-42d3-a456-426614174002', strategyId: CHILD_ID, role,
    exchangeId: snapshot.exchangeId, clientOrderId, exchangeOrderId: snapshot.exchangeOrderId, request, snapshot, status, createdAt: TIME, updatedAt: TIME };
}
function child(state = 'EXECUTING', quantity = '1', fill?: string, hedgeFill?: string, hedgeRemaining = '0'): Json {
  const preflight = preview(quantity);
  return { strategy: { id: CHILD_ID, state, spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: 'BTC/USDT', mode: 'SPOT_FIRST', requestedBaseQuantity: quantity, effectiveBaseQuantity: quantity,
    failureCode: state === 'FAILED' ? 'HEDGE_ORDER_REJECTED' : null, preflightFailure: null, createdAt: TIME, updatedAt: TIME }, preflight,
    orders: fill === undefined ? [] : [order('SPOT_MARKET', quantity, fill, '0'), ...(hedgeFill === undefined ? [] : [order('CONTRACT_HEDGE_GTC', fill, hedgeFill, hedgeRemaining, hedgeRemaining === '0' ? 'closed' : 'open')])],
    actualFills: { spotBuyBaseQuantity: fill ?? '0', contractShortBaseQuantity: hedgeFill ?? '0', unmatchedBaseQuantity: hedgeRemaining === '0' && hedgeFill !== undefined ? '0' : fill === undefined ? '0' : hedgeRemaining === '0' ? fill : hedgeRemaining } };
}
function issue(code: 'HEDGE_LOOP_CHILD_FAILED' | 'QUANTITY_OUT_OF_RANGE' = 'HEDGE_LOOP_CHILD_FAILED'): Json {
  return createTradeOpsError({ code, phase: 'confirmation', subject: { type: 'hedge-loop', loopId: LOOP_ID, strategyId: CHILD_ID, field: 'batch' },
    expected: 'reliable HEDGED child', actual: 'FAILED', occurredAt: TIME,
    evidence: { type: 'AggregateError', message: 'stored and runtime evidence', errors: [{ type: 'BatchContext', message: 'batchNumber=5 T=10 C=3.8 R=6.2 Q=1 <img src=x onerror=alert(1)> ' + 'e'.repeat(14000) }] } }).detail;
}
function snapshot(state = 'RUNNING'): Json {
  return { loop: { id: LOOP_ID, state, input: { ...INPUT }, confirmedAt: state === 'PENDING_CONFIRMATION' ? null : TIME, createdAt: TIME, updatedAt: TIME, issue: null },
    progress: { completedBaseQuantity: state === 'PENDING_CONFIRMATION' ? '0' : '3.8', remainingBaseQuantity: state === 'PENDING_CONFIRMATION' ? '10' : '6.2', excessBaseQuantity: '0', completedBatches: state === 'PENDING_CONFIRMATION' ? 0 : 4, nextRequestedBaseQuantity: '1' },
    latestBatch: { batchNumber: state === 'PENDING_CONFIRMATION' ? 1 : 5, ...child(state === 'PENDING_CONFIRMATION' ? state : 'EXECUTING') } };
}

async function browser() {
  const html = await readFile('public/index.html', 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1]!, new Element()]));
  for (const match of html.matchAll(/<([a-z]+)\b[^>]*id="([^"]+)"[^>]*>([^<>]*)<\/\1>/gi)) {
    const target = elements.get(match[2]!);
    if (target !== undefined) target.textContent = match[3]!;
  }
  const timers = new Map<number, { callback: () => unknown; ms: number }>();
  const events = new Map<string, () => unknown>();
  const calls: Array<{ url: string; init?: Json }> = [];
  const monitored: string[] = [];
  let nextTimer = 0;
  let fetcher: Fetcher = async url => { assert.equal(url, '/api/exchanges'); return response({ exchanges: ['bitget', 'okx'] }); };
  const element = (id: string) => { assert.ok(elements.has(id), `index.html must provide #${id}`); return elements.get(id)!; };
  const context = createContext({ document: { querySelector: (selector: string) => element(selector.slice(1)), createElement: (tag: string) => new Element(tag) },
    window: { tradeOpsMonitoring: { select: (id: string) => { monitored.push(id); } }, addEventListener: (event: string, callback: () => unknown) => events.set(event, callback) },
    fetch: (url: string, init?: Json) => { calls.push({ url, ...(init === undefined ? {} : { init }) }); return fetcher(url, init); },
    setTimeout: (callback: () => unknown, ms: number) => { const id = ++nextTimer; timers.set(id, { callback, ms }); return id; }, clearTimeout: (id: number) => timers.delete(id),
    AbortController, TextEncoder, crypto: webcrypto });
  for (const match of html.matchAll(/<script src="\/((?:hedge-loops|app)\.js)" defer><\/script>/g)) runInContext(await readFile(`public/${match[1]}`, 'utf8'), context, { filename: match[1]! });
  await settle();
  for (const [id, value] of Object.entries({ 'spot-exchange': 'bitget', 'contract-exchange': 'okx', symbol: 'BTC/USDT', 'base-quantity': '1', mode: 'SPOT_FIRST' })) element(id).value = value;
  return { html, elements, element, timers, events, calls, monitored, text: (id: string) => element(id).textContent,
    setFetch: (next: Fetcher) => { fetcher = next; },
    loop: async () => { element('task-type').value = 'LOOP'; await element('task-type').emit('change'); element('total-quantity').value = '10'; element('batch-quantity').value = '1'; },
    load: async (data: Json) => { element('resume-type').value = 'LOOP'; await element('resume-type').emit('change'); element('resume-strategy-id').value = data.loop.id; fetcher = async url => { assert.equal(url, `/api/hedge-loops/${data.loop.id}`); return response(data); }; await element('resume-form').emit('submit'); },
    tick: async () => { const timer = [...timers.entries()][0]; assert.ok(timer, 'expected a poll timer'); timers.delete(timer[0]); await timer[1].callback(); await settle(); } };
}
async function pendingPage() {
  const page = await browser(); await page.loop();
  page.setFetch(async url => { assert.equal(url, '/api/hedge-loops/preflight'); return response({ id: LOOP_ID, state: 'PENDING_CONFIRMATION', input: { ...INPUT }, preflight: preview() }, 201); });
  await page.element('preflight-form').emit('submit');
  return page;
}

function loopHttp(t: TestContext) {
  const f = hedgeLoopFixture(t);
  const coordinator = { async confirmAndExecute() {} };
  const service = new HedgeLoopService({ ...f, coordinator });
  const server = buildServer({ registry: f.registry, repository: f.repository, preflightService: f.preflight,
    confirmationService: new ConfirmationService(f.repository, f.preflight), coordinator,
    hedgeLoops: { service, repository: f.repository }, logger: false });
  t.after(async () => { await service.stop(); await server.close(); });
  const fetch: Fetcher = async (url, init) => {
    const result = await server.inject({ method: init?.method === 'POST' ? 'POST' : 'GET', url,
      headers: { host: 'localhost:80', origin: 'http://localhost:80', ...init?.headers },
      ...(init?.body === undefined ? {} : { payload: init.body }) });
    return response(result.json(), result.statusCode);
  };
  return { ...f, fetch };
}

for (const [total, batch, quantity] of [
  ['2', '1.000', '1'],
  ['0.300', '1', '0.3'],
  ['2.000000000000000003000', '1.000000000000000001000', '1.000000000000000001']
] as const) test(`real loop HTTP preview preserves parent ${total}/${batch} and normalized child ${quantity} through confirmation and reload`, async t => {
  const f = loopHttp(t);
  const page = await browser();
  await page.loop();
  for (const [field, value] of Object.entries({ 'spot-exchange': 'okx', 'contract-exchange': 'bitget', mode: 'CONCURRENT', 'total-quantity': total, 'batch-quantity': batch })) page.element(field).value = value;
  let created: Json | undefined;
  page.setFetch(async (url, init) => {
    const result = await f.fetch(url, init);
    if (url.endsWith('/preflight')) created = await result.json() as Json;
    return result;
  });
  await page.element('preflight-form').emit('submit');
  assert.ok(created);
  assert.equal(created.input.totalBaseQuantity, total);
  assert.equal(created.input.batchBaseQuantity, batch);
  assert.equal(created.preflight.requestedBaseQuantity, quantity);
  assert.equal(page.text('loop-id'), created.id, page.text('operator-message'));
  assert.equal(page.text('requested-quantity'), quantity);
  assert.equal(page.element('total-quantity').value, total);
  assert.equal(page.element('batch-quantity').value, batch);
  page.element('risk-ack').checked = true;
  await page.element('risk-ack').emit('change');
  assert.equal(page.element('confirm-button').disabled, false);
  const pending = await (await f.fetch(`/api/hedge-loops/${created.id}`)).json() as Json;
  const resumed = await browser();
  await resumed.load(pending);
  assert.equal(resumed.text('loop-id'), created.id);
  assert.equal(resumed.text('requested-quantity'), quantity);
  assert.equal(resumed.element('total-quantity').value, total);
  assert.equal(resumed.element('batch-quantity').value, batch);
  assert.equal(resumed.element('confirm-button').disabled, true);
  resumed.setFetch(f.fetch);
  resumed.element('risk-ack').checked = true;
  await resumed.element('risk-ack').emit('change');
  await resumed.element('confirm-button').emit('click');
  await settle();
  assert.equal(resumed.text('loop-state'), 'RUNNING', resumed.text('operator-message'));
  assert.equal(resumed.text('loop-id'), created.id);
  assert.equal(resumed.calls.filter(call => call.url.endsWith('/confirm')).length, 1);
  assert.equal(resumed.calls.filter(call => call.url.endsWith('/preflight')).length, 0);
  const current = f.repository.getLoop(created.id);
  assert.equal(current.loop.input.totalBaseQuantity, total);
  assert.equal(current.loop.input.batchBaseQuantity, batch);
  assert.equal(current.batches[0]!.strategy.requestedBaseQuantity, quantity);
  assert.equal(current.batches[0]!.strategy.state, 'EXECUTING');
  const reloaded = await browser();
  await reloaded.load(await (await f.fetch(`/api/hedge-loops/${created.id}`)).json() as Json);
  assert.equal(reloaded.text('loop-id'), created.id);
  assert.equal(reloaded.text('loop-state'), 'RUNNING');
  assert.equal(reloaded.element('batch-quantity').value, batch);
  assert.equal(reloaded.text('requested-quantity'), quantity);
  assert.equal(reloaded.element('confirm-button').disabled, true);
  assert.equal(f.spot.createdRequests.length + f.contract.createdRequests.length, 0, 'UI fixture only authorizes; no orders are sent');
});

for (const mismatch of ['child quantity', 'parent lexeme'] as const) test(`normalizing the first loop quantity still rejects ${mismatch} drift`, async t => {
  const f = loopHttp(t);
  const page = await browser();
  await page.loop();
  for (const [field, value] of Object.entries({ 'spot-exchange': 'okx', 'contract-exchange': 'bitget', mode: 'CONCURRENT', 'total-quantity': '2', 'batch-quantity': '1.000000000000000001000' })) page.element(field).value = value;
  page.setFetch(async (url, init) => {
    const result = await f.fetch(url, init);
    const body = await result.json() as Json;
    if (mismatch === 'child quantity') body.preflight.requestedBaseQuantity = '1.000000000000000002';
    else body.input.batchBaseQuantity = '1.000000000000000001';
    return response(body, result.status);
  });
  await page.element('preflight-form').emit('submit');
  assert.equal(page.text('loop-id'), '—');
  assert.equal(page.element('confirm-button').disabled, true);
  assert.match(page.text('operator-message'), mismatch === 'child quantity' ? /preflight.requestedBaseQuantity.*检查失败/u : /loop.input.batchBaseQuantity.*检查失败/u);
});

for (const exchangeId of ['bitget', 'okx']) {
  test(`same-exchange ${exchangeId} loop preflight and reload preserve explicit confirmation`, async () => {
    const page = await browser();
    await page.loop();
    page.element('spot-exchange').value = exchangeId;
    page.element('contract-exchange').value = exchangeId;
    const data = snapshot('PENDING_CONFIRMATION');
    data.loop.input.spotExchangeId = exchangeId;
    data.loop.input.contractExchangeId = exchangeId;
    for (const record of [data.latestBatch.strategy, data.latestBatch.preflight]) {
      record.spotExchangeId = exchangeId;
      record.contractExchangeId = exchangeId;
    }
    data.latestBatch.preflight.spotMarket.exchangeId = exchangeId;
    data.latestBatch.preflight.contractMarket.exchangeId = exchangeId;
    page.setFetch(async (url, init) => {
      assert.equal(url, '/api/hedge-loops/preflight');
      const input = JSON.parse(init!.body);
      assert.equal(input.spotExchangeId, exchangeId);
      assert.equal(input.contractExchangeId, exchangeId);
      return response({ id: LOOP_ID, state: 'PENDING_CONFIRMATION', input: data.loop.input,
        preflight: data.latestBatch.preflight }, 201);
    });
    await page.element('preflight-form').emit('submit');
    assert.equal(page.text('loop-id'), LOOP_ID);
    assert.equal(page.element('confirm-button').disabled, true);
    const restored = await browser();
    await restored.load(data);
    assert.equal(restored.text('loop-id'), LOOP_ID);
    assert.equal(restored.element('spot-exchange').value, exchangeId);
    assert.equal(restored.element('contract-exchange').value, exchangeId);
    assert.equal(restored.element('confirm-button').disabled, true);
    restored.element('risk-ack').checked = true;
    await restored.element('risk-ack').emit('change');
    assert.equal(restored.element('confirm-button').disabled, false);
  });
}

test('home defaults to one task and loads the isolated controller before app with actual defer tags', async () => {
  const page = await browser();
  assert.match(page.html, /<option value="SINGLE" selected>单次/);
  assert.match(page.html, /<script src="\/hedge-loops.js" defer><\/script>\s*<script src="\/app.js" defer><\/script>/);
  assert.equal(page.element('loop-parameters').hidden, true);
  await page.loop();
  assert.equal(page.element('loop-parameters').hidden, false);
  assert.equal(page.element('base-quantity').required, false);
  assert.match(page.text('confirm-button'), /循环/);
  assert.match(page.text('loop-authorization'), /关闭页面.*授权/);
});

test('loop preflight sends six frozen fields and every parameter or task-type change clears confirmation', async () => {
  const page = await pendingPage();
  const call = page.calls.at(-1)!;
  assert.deepEqual(JSON.parse(call.init!.body), INPUT);
  assert.equal(page.text('loop-id'), LOOP_ID);
  for (const id of ['spot-exchange', 'contract-exchange', 'symbol', 'mode', 'total-quantity', 'batch-quantity', 'task-type']) {
    const current = await pendingPage(); current.element('risk-ack').checked = true; await current.element('risk-ack').emit('change'); assert.equal(current.element('confirm-button').disabled, false);
    await current.element(id).emit('input');
    assert.equal(current.element('risk-ack').checked, false, id); assert.equal(current.element('confirm-button').disabled, true, id); assert.equal(current.text('loop-id'), '—', id);
  }
});

test('loading a loop only restores display, server cumulative progress and latest round residual', async () => {
  const page = await browser(); const data = snapshot(); data.latestBatch = { batchNumber: 5, ...child('WAITING_HEDGE', '1', '0.8', '0.3', '0.5') };
  await page.load(data);
  assert.equal(page.text('loop-completed'), '3.8 / 10'); assert.equal(page.text('loop-batch'), '第 5 轮'); assert.equal(page.text('unmatched-quantity'), '0.5');
  assert.equal(page.element('risk-ack').checked, false); assert.equal(page.element('confirm-button').disabled, true);
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
  assert.equal([...page.timers.values()][0]?.ms, 5000);
});

test('final child uses its own 0.2 target and displays actual 0.205 with precise total excess', async () => {
  const page = await browser(); const data = snapshot('COMPLETED');
  data.progress = { completedBaseQuantity: '10.005', remainingBaseQuantity: '0', excessBaseQuantity: '0.005', completedBatches: 11, nextRequestedBaseQuantity: null };
  data.latestBatch = { batchNumber: 11, ...child('HEDGED', '0.2', '0.205', '0.205') };
  await page.load(data);
  assert.equal(page.text('loop-completed'), '10.005 / 10'); assert.equal(page.text('loop-excess'), '0.005');
  assert.equal(page.text('requested-quantity'), '0.2'); assert.equal(page.text('spot-actual-fill'), '0.205'); assert.equal(page.text('contract-actual-fill'), '0.205');
  assert.match(page.text('loop-state'), /COMPLETED/); assert.doesNotMatch(page.text('loop-completed'), /100%/);
});

test('large exact progress strings are preserved without Number conversion or local child aggregation', async () => {
  const page = await browser(); const data = snapshot(); data.loop.input.totalBaseQuantity = '9007199254740993.000000000000000003';
  data.progress.completedBaseQuantity = '9007199254740992.000000000000000001'; data.progress.remainingBaseQuantity = '1.000000000000000002';
  await page.load(data);
  assert.equal(page.text('loop-completed'), '9007199254740992.000000000000000001 / 9007199254740993.000000000000000003');
  assert.equal(page.text('loop-remaining'), '1.000000000000000002');
});

for (const tail of [false, true]) test(`stopped ${tail ? 'untradable tail' : 'failed child'} keeps exact progress and complete plain-text loop evidence`, async () => {
  const page = await browser(); const data = snapshot('STOPPED'); data.loop.issue = issue(tail ? 'QUANTITY_OUT_OF_RANGE' : 'HEDGE_LOOP_CHILD_FAILED');
  if (tail) { data.progress = { completedBaseQuantity: '9.8', remainingBaseQuantity: '0.2', excessBaseQuantity: '0', completedBatches: 10, nextRequestedBaseQuantity: '0.2' }; data.latestBatch = { batchNumber: 10, ...child('HEDGED', '0.8', '0.8', '0.8') }; }
  else data.latestBatch = { batchNumber: 5, ...child('FAILED', '1', '0.4') };
  await page.load(data);
  assert.match(page.text('loop-state'), /STOPPED/); assert.match(page.text('loop-issue'), /hedge-loop.*loopId=/); assert.match(page.text('loop-issue'), /batchNumber=5 T=10 C=3.8 R=6.2 Q=1/);
  assert.ok(page.text('loop-issue').includes('e'.repeat(14000))); assert.match(page.text('loop-issue'), /<img src=x onerror=alert\(1\)>/);
  assert.equal(page.element('loop-issue').children.length, 0); assert.equal(page.element('confirm-button').disabled, true);
  assert.equal(page.text('loop-remaining'), tail ? '0.2' : '6.2'); assert.equal(page.text('strategy-state'), tail ? 'HEDGED' : 'FAILED');
});

test('loop confirmation double click sends once and a lost response only queries the same persisted ID', async () => {
  const page = await pendingPage(); const gate = deferred<Response>();
  page.setFetch(async (url, init) => { if (init?.method === 'POST') { assert.equal(url, `/api/hedge-loops/${LOOP_ID}/confirm`); assert.deepEqual(JSON.parse(init.body), { riskAcknowledged: true }); return gate.promise; } assert.equal(url, `/api/hedge-loops/${LOOP_ID}`); return response(snapshot()); });
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  const first = page.element('confirm-button').emit('click'); await page.element('confirm-button').emit('click');
  assert.equal(page.calls.filter(call => call.url.endsWith('/confirm')).length, 1); gate.reject(new Error('synthetic confirmation response lost')); await first; await settle();
  assert.equal(page.calls.filter(call => call.url.endsWith('/confirm')).length, 1); assert.equal(page.calls.filter(call => call.url === `/api/hedge-loops/${LOOP_ID}`).length, 1);
  assert.equal(page.text('loop-id'), LOOP_ID); assert.equal(page.element('risk-ack').checked, false); assert.match(page.text('operator-message'), /synthetic confirmation response lost/);
  assert.equal(page.calls.filter(call => call.url.endsWith('/preflight')).length, 1);
});

test('accepted confirmation starts only read polling and explains authorization survives closing', async () => {
  const page = await pendingPage(); page.setFetch(async (_url, init) => init?.method === 'POST' ? response({ accepted: true }, 202) : response(snapshot()));
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change'); await page.element('confirm-button').emit('click'); await settle();
  assert.match(page.text('loop-state'), /RUNNING/); assert.equal(page.element('confirm-button').disabled, true); assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 2);
});

test('late old-ID load cannot replace a newer loop', async () => {
  const page = await browser(); page.element('resume-type').value = 'LOOP'; await page.element('resume-type').emit('change'); page.element('resume-strategy-id').value = LOOP_ID;
  const gate = deferred<Response>(); page.setFetch(async () => gate.promise); const old = page.element('resume-form').emit('submit');
  page.element('resume-strategy-id').value = OTHER_ID; await page.element('resume-strategy-id').emit('input'); const next = snapshot(); next.loop.id = OTHER_ID;
  page.setFetch(async () => response(next)); await page.element('resume-form').emit('submit'); gate.resolve(response(snapshot())); await old;
  assert.equal(page.text('loop-id'), OTHER_ID);
});

test('late old-parameter preflight cannot restore cleared preview or risk acknowledgement', async () => {
  const page = await browser(); await page.loop(); const gate = deferred<Response>(); page.setFetch(async () => gate.promise);
  const pending = page.element('preflight-form').emit('submit'); page.element('total-quantity').value = '11'; await page.element('total-quantity').emit('input');
  gate.resolve(response({ id: LOOP_ID, state: 'PENDING_CONFIRMATION', input: { ...INPUT }, preflight: preview() }, 201)); await pending;
  assert.equal(page.text('loop-id'), '—'); assert.equal(page.element('confirm-button').disabled, true); assert.equal(page.element('risk-ack').checked, false);
});

test('polling never overlaps and failures retain a stale snapshot until validated recovery', async () => {
  const page = await browser(); await page.load(snapshot()); const gate = deferred<Response>(); page.setFetch(async () => gate.promise);
  const pending = page.tick(); await page.element('refresh-button').emit('click'); assert.equal(page.calls.length, 3); assert.equal(page.timers.size, 0);
  gate.reject(new Error('synthetic read unavailable')); await pending;
  assert.equal(page.text('loop-completed'), '3.8 / 10'); assert.equal(page.element('loop-progress').dataset.stale, 'true'); assert.match(page.text('loop-snapshot-age'), /过期/);
  assert.match(page.text('operator-message'), /synthetic read unavailable/); page.setFetch(async () => response(snapshot())); await page.tick();
  assert.equal(page.element('loop-progress').dataset.stale, 'false'); assert.doesNotMatch(page.text('loop-snapshot-age'), /过期/);
});

test('leaving the page clears polling and aborts the active read without sending trading writes', async () => {
  const page = await browser(); await page.load(snapshot()); let signal!: AbortSignal;
  page.setFetch(async (_url, init) => new Promise((_resolve, reject) => { signal = init!.signal; signal.addEventListener('abort', () => reject(new Error('synthetic aborted'))); }));
  const pending = page.tick(); page.events.get('pagehide')?.(); await pending;
  assert.equal(signal.aborted, true); assert.equal(page.timers.size, 0); assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
});

test('pending loop loading requires a fresh risk check and never confirms automatically', async () => {
  const page = await browser(); await page.load(snapshot('PENDING_CONFIRMATION'));
  assert.equal(page.element('task-type').value, 'LOOP'); assert.equal(page.element('confirm-button').disabled, true);
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change'); assert.equal(page.element('confirm-button').disabled, false);
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
});

const invalidSnapshots: Array<[string, (value: Json) => void]> = [
  ['unknown state', value => { value.loop.state = 'PAUSED'; }],
  ['numeric quantity', value => { value.progress.completedBaseQuantity = 3.8; }],
  ['noncanonical timestamp', value => { value.loop.updatedAt = '2026-10-17'; }],
  ['missing issue', value => { delete value.loop.issue; }],
  ['unknown issue code', value => { value.loop.issue = { ...issue(), code: 'UNKNOWN' }; }],
  ['contradictory remaining', value => { value.progress.remainingBaseQuantity = '5'; }],
  ['fractional batch count', value => { value.progress.completedBatches = 4.1; }],
  ['unexpected latest loopId', value => { value.latestBatch.loopId = LOOP_ID; }],
  ['child identity differs', value => { value.latestBatch.strategy.mode = 'CONCURRENT'; value.latestBatch.preflight.mode = 'CONCURRENT'; }],
  ['changed frozen input', value => { value.loop.input.totalBaseQuantity = '11'; value.progress.remainingBaseQuantity = '7.2'; }],
  ['completed with remaining', value => { value.loop.state = 'COMPLETED'; }],
  ['stopped without evidence', value => { value.loop.state = 'STOPPED'; }]
];
for (const [name, mutate] of invalidSnapshots) test(`invalid loop snapshot (${name}) fails closed and retains the trusted snapshot`, async () => {
  const page = await browser(); await page.load(snapshot()); const invalid = snapshot(); mutate(invalid); page.setFetch(async () => response(invalid));
  await page.element('refresh-button').emit('click');
  assert.equal(page.text('loop-completed'), '3.8 / 10'); assert.equal(page.element('loop-progress').dataset.stale, 'true'); assert.equal(page.element('confirm-button').disabled, true);
  assert.match(page.text('operator-message'), /检查失败|响应校验失败/);
});

test('standalone child load validates optional loopId, displays ownership and forbids independent confirmation', async () => {
  const page = await browser(); page.element('resume-type').value = 'SINGLE'; page.element('resume-strategy-id').value = CHILD_ID;
  page.setFetch(async () => response({ ...child('PENDING_CONFIRMATION'), loopId: LOOP_ID })); await page.element('resume-form').emit('submit');
  assert.equal(page.text('strategy-id'), CHILD_ID); assert.match(page.text('strategy-loop'), new RegExp(LOOP_ID));
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change'); await page.element('confirm-button').emit('click');
  assert.equal(page.element('confirm-button').disabled, true); assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
  await page.element('symbol').emit('input'); assert.equal(page.text('strategy-loop'), '—');
});

test('resuming a cached page ignores the aborted old read while the new read remains in flight', async () => {
  const page = await browser(); await page.load(snapshot());
  const old = deferred<Response>(); const fresh = deferred<Response>(); let reads = 0;
  page.setFetch(async () => ++reads === 1 ? old.promise : fresh.promise);
  const pending = page.element('refresh-button').emit('click');
  page.events.get('pagehide')?.(); page.events.get('pageshow')?.();
  assert.equal(reads, 2);
  old.reject(new Error('synthetic old aborted read')); await pending;
  assert.equal(page.element('loop-progress').dataset.stale, 'false');
  assert.equal(page.timers.size, 0, 'the new read still owns the poll slot');
  await page.element('refresh-button').emit('click'); assert.equal(reads, 2);
  fresh.resolve(response(snapshot())); await settle(); assert.equal(page.timers.size, 1);
});

test('late confirmation cannot change a new parameter preview or start an old-ID read', async () => {
  const page = await pendingPage(); const gate = deferred<Response>(); page.setFetch(async () => gate.promise);
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change'); const confirming = page.element('confirm-button').emit('click');
  page.element('total-quantity').value = '11'; await page.element('total-quantity').emit('input');
  page.setFetch(async () => response({ id: OTHER_ID, state: 'PENDING_CONFIRMATION', input: { ...INPUT, totalBaseQuantity: '11' }, preflight: preview() }, 201));
  await page.element('preflight-form').emit('submit'); gate.resolve(response({ accepted: true }, 202)); await confirming;
  assert.equal(page.text('loop-id'), OTHER_ID); assert.equal(page.text('loop-completed'), '0 / 11');
  assert.equal(page.calls.filter(call => call.url === `/api/hedge-loops/${LOOP_ID}`).length, 0); assert.equal(page.element('risk-ack').checked, false);
});

for (const code of ['HEDGE_LOOP_NOT_FOUND', 'HEDGE_LOOP_STATE_MISMATCH', 'HEDGE_LOOP_OPERATION_BUSY', 'HEDGE_LOOP_CHILD_FAILED', 'HEDGE_LOOP_SHUTTING_DOWN']) test(`loop HTTP error ${code} keeps subject and nested long evidence`, async () => {
  const page = await browser(); await page.loop(); page.setFetch(async () => response({ requestId: 'synthetic-loop-request', error: { ...issue(), code } }, 503));
  await page.element('preflight-form').emit('submit');
  assert.match(page.text('operator-message'), new RegExp(code)); assert.match(page.text('operator-message'), /HTTP 503/); assert.match(page.text('operator-message'), new RegExp(LOOP_ID));
  assert.ok(page.text('operator-message').includes('e'.repeat(14000))); assert.equal(page.element('operator-message').children.length, 0);
});

for (const [name, mutate] of [
  ['returned input drift', (data: Json) => { data.input.totalBaseQuantity = '11'; }],
  ['preview uses total instead of first target', (data: Json) => { data.preflight.requestedBaseQuantity = '10'; data.preflight.effectiveBaseQuantity = '10'; }],
  ['nonpending preflight', (data: Json) => { data.state = 'RUNNING'; }]
] as const) test(`loop preflight ${name} cannot become confirmable`, async () => {
  const page = await browser(); await page.loop(); const data = { id: LOOP_ID, state: 'PENDING_CONFIRMATION', input: { ...INPUT }, preflight: preview() }; mutate(data);
  page.setFetch(async () => response(data, 201)); await page.element('preflight-form').emit('submit');
  assert.equal(page.text('loop-id'), '—'); assert.equal(page.element('confirm-button').disabled, true); assert.match(page.text('operator-message'), /检查失败/);
});

test('single child owner cannot disappear on refresh and authorize it independently', async () => {
  const page = await browser(); page.element('resume-strategy-id').value = CHILD_ID;
  page.setFetch(async () => response({ ...child('PENDING_CONFIRMATION'), loopId: LOOP_ID })); await page.element('resume-form').emit('submit');
  page.setFetch(async () => response(child('PENDING_CONFIRMATION'))); await page.element('refresh-button').emit('click');
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  assert.equal(page.element('confirm-button').disabled, true); assert.match(page.text('operator-message'), /loopId.*检查失败/);
});

for (const loopId of ['wrong', null, 7]) test(`optional standalone loopId ${String(loopId)} fails with actual field evidence`, async () => {
  const page = await browser(); page.element('resume-strategy-id').value = CHILD_ID; page.setFetch(async () => response({ ...child('PENDING_CONFIRMATION'), loopId }));
  await page.element('resume-form').emit('submit');
  assert.equal(page.text('strategy-id'), '—'); assert.equal(page.element('confirm-button').disabled, true); assert.match(page.text('operator-message'), /status.loopId.*检查失败.*实际/s);
});

for (const initial of ['RUNNING', 'STOPPED', 'COMPLETED']) test(`refresh cannot regress ${initial} authorization or terminal state`, async () => {
  const page = await browser(); const data = snapshot(initial);
  if (initial === 'STOPPED') { data.loop.issue = issue(); data.latestBatch = { batchNumber: 5, ...child('FAILED', '1', '0.4') }; }
  if (initial === 'COMPLETED') { data.progress = { completedBaseQuantity: '10.005', remainingBaseQuantity: '0', excessBaseQuantity: '0.005', completedBatches: 11, nextRequestedBaseQuantity: null }; data.latestBatch = { batchNumber: 11, ...child('HEDGED', '0.2', '0.205', '0.205') }; }
  await page.load(data); page.setFetch(async () => response(snapshot(initial === 'RUNNING' ? 'PENDING_CONFIRMATION' : 'RUNNING'))); await page.element('refresh-button').emit('click');
  assert.equal(page.text('loop-state'), initial); assert.equal(page.element('loop-progress').dataset.stale, 'true'); assert.equal(page.element('confirm-button').disabled, true); assert.match(page.text('operator-message'), /loop.state.*检查失败/);
});

test('a stopped parent cannot present an unresolved child as a valid terminal snapshot', async () => {
  const page = await browser(); await page.load(snapshot()); const data = snapshot('STOPPED'); data.loop.issue = issue(); page.setFetch(async () => response(data));
  await page.element('refresh-button').emit('click');
  assert.equal(page.text('loop-state'), 'RUNNING'); assert.equal(page.element('loop-progress').dataset.stale, 'true'); assert.match(page.text('operator-message'), /latestBatch.*检查失败/);
});

test('server cumulative progress can exceed the existing individual fill length without losing decimal digits', async () => {
  const page = await browser(); const data = snapshot('COMPLETED');
  // First completed round contributed 1; the final quote buy contributed 10^10000 - 1.
  const actual = '9'.repeat(10000);
  const cumulative = '1' + '0'.repeat(10000);
  data.progress = { completedBaseQuantity: cumulative, remainingBaseQuantity: '0', excessBaseQuantity: '9'.repeat(9998) + '90', completedBatches: 2, nextRequestedBaseQuantity: null };
  data.latestBatch = { batchNumber: 2, ...child('HEDGED', '1', actual, actual) };
  await page.load(data);
  assert.match(page.text('operator-message'), /^循环已加载。/);
  assert.equal(page.text('loop-completed'), `${cumulative} / 10`); assert.equal(page.text('loop-excess'), data.progress.excessBaseQuantity);
});

for (const operation of ['load', 'preflight']) test(`cached-page return releases controls during the first loop ${operation} before an ID exists`, async () => {
  const page = await browser();
  if (operation === 'load') {
    page.element('resume-type').value = 'LOOP'; await page.element('resume-type').emit('change'); page.element('resume-strategy-id').value = LOOP_ID;
  } else await page.loop();
  const old = deferred<Response>(); const fresh = deferred<Response>(); let signal: AbortSignal | undefined;
  page.setFetch(async (_url, init) => { signal = init?.signal; return old.promise; });
  const form = operation === 'load' ? 'resume-form' : 'preflight-form';
  const first = page.element(form).emit('submit');
  assert.equal(page.element('preflight-button').disabled, true); assert.equal(page.element('load-strategy-button').disabled, true);
  page.events.get('pagehide')?.();
  if (operation === 'load') assert.equal(signal?.aborted, true);
  else assert.equal(signal, undefined, 'leaving does not abort or reverse the preflight write');
  page.events.get('pageshow')?.();
  assert.equal(page.element('preflight-button').disabled, false, 'pageshow must release preflight without a current ID');
  assert.equal(page.element('load-strategy-button').disabled, false, 'pageshow must release loading without a current ID');
  assert.equal(page.element('confirm-button').disabled, true); assert.equal(page.element('refresh-button').disabled, true);
  assert.equal(page.text('loop-id'), '—'); assert.equal(page.calls.length, 2, 'returning with no ID sends no automatic request');
  page.setFetch(async () => fresh.promise); const retry = page.element(form).emit('submit');
  const result = operation === 'load' ? response(snapshot('PENDING_CONFIRMATION')) : response({ id: LOOP_ID, state: 'PENDING_CONFIRMATION', input: { ...INPUT }, preflight: preview() }, 201);
  old.resolve(result); await first;
  assert.equal(page.element('preflight-button').disabled, true, 'old finally cannot release the fresh pending operation');
  assert.equal(page.text('loop-id'), '—', 'old success cannot restore its discarded preview');
  fresh.resolve(result); await retry;
  assert.equal(page.text('loop-id'), LOOP_ID); assert.equal(page.element('preflight-button').disabled, false); assert.equal(page.element('load-strategy-button').disabled, false);
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, operation === 'load' ? 0 : 2, 'only the two explicit preflight submissions may write');
});

for (const childId of ['not-a-child-uuid', undefined]) test(`invalid latest child ID (${String(childId)}) exposes the field and actual value`, async () => {
  const page = await browser(); const data = snapshot();
  if (childId === undefined) delete data.latestBatch.strategy.id;
  else data.latestBatch.strategy.id = childId;
  await page.load(data);
  assert.equal(page.text('loop-id'), '—'); assert.equal(page.element('confirm-button').disabled, true);
  assert.match(page.text('operator-message'), /latestBatch\.strategy\.id检查失败.*期望.*UUID v4.*实际/s);
  assert.ok(page.text('operator-message').includes(String(childId)), 'the rejection must include the observed child ID');
});


test('loop monitoring entry follows the latest child only on explicit request and keeps parent authorization distinct', async () => {
  const page = await browser(); await page.load(snapshot());
  assert.equal(page.monitored.length, 0, 'loading and polling do not force monitoring selection');
  await page.element('loop-monitor-child').emit('click');
  assert.deepEqual(page.monitored, [CHILD_ID]);
  assert.equal(page.text('loop-id'), LOOP_ID);
  assert.equal(page.text('strategy-loop'), LOOP_ID);
  assert.equal(page.element('confirm-button').disabled, true);
  assert.equal(page.calls.filter(call => call.init?.method === 'POST').length, 0);
});

test('accepted loop confirmation locates the refreshed child without a second write', async () => {
  const page = await pendingPage();
  page.setFetch(async url => url.endsWith('/confirm') ? response({ accepted: true }, 202) : response(snapshot()));
  page.element('risk-ack').checked = true; await page.element('risk-ack').emit('change');
  await page.element('confirm-button').emit('click');
  assert.deepEqual(page.monitored, [CHILD_ID]);
  assert.equal(page.text('loop-id'), LOOP_ID);
  assert.equal(page.calls.filter(call => call.url.endsWith('/confirm')).length, 1);
});
