import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { bitget, functions } from 'ccxt';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { ExecutionMode, MarketRules, OrderRequest, OrderSnapshot } from '../../src/domain/types.js';
import { CcxtExchangeGateway, type CcxtExchangeLike, type CcxtMarket, type CcxtOrder } from '../../src/exchanges/ccxt-exchange-gateway.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import type { ExchangeGateway } from '../../src/exchanges/exchange-gateway.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';
import {SqliteHedgeMonitoringRepository} from '../../src/storage/sqlite-hedge-monitoring-repository.js';
import {HedgeMonitoring} from '../../src/monitoring/hedge-monitoring.js';

const SYMBOL = 'BTC/USDT';
const clock = () => new Date('2026-10-15T00:00:00.000Z');
const ccxtMarket: CcxtMarket = {
  id: 'BTCUSDT', symbol: SYMBOL, base: 'BTC', quote: 'USDT', settle: undefined,
  type: 'spot', spot: true, margin: false, swap: false, future: false,
  option: false, contract: false, linear: undefined, inverse: undefined,
  active: true, contractSize: undefined, precision: { amount: 0.000001, price: 0.01 },
  limits: { amount: { min: 0.000001, max: undefined }, price: { min: undefined, max: undefined }, cost: { min: 1, max: undefined } },
  info: { minTradeAmount: '0.000001' }
};

function setup(mode: ExecutionMode, actualBase = '0.012') {
  const adapter = new bitget();
  adapter.setMarkets([ccxtMarket as never]);
  adapter.precisionMode = functions.TICK_SIZE;
  const transport = adapter as unknown as CcxtExchangeLike;
  transport.loadMarkets = async () => ({ [SYMBOL]: ccxtMarket });
  transport.fetchTicker = async () => ({ ask: '60000', last: '60000' });
  let clientId = '';
  const submissions: Record<string, unknown>[] = [];
  transport.createOrder = async (symbol, type, side, amount, price, params) => {
    clientId = String(params.clientOrderId);
    submissions.push(adapter.createOrderRequest(symbol, type, side, amount, price, params));
    return adapter.parseOrder({ orderId: 'spot-1', clientOid: clientId }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  };
  const raw: Record<string, unknown> = {
    symbol: 'BTCUSDT', orderId: 'spot-1',
    size: '600', price: '0', orderType: 'market', side: 'buy', status: 'filled',
    priceAvg: '50000', baseVolume: actualBase, quoteVolume: '600',
    cTime: String(clock().getTime()), uTime: String(clock().getTime())
  };
  transport.fetchOrder = async () => adapter.parseOrder({ ...raw, clientOid: clientId || 'offline-client' }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  const spot = new CcxtExchangeGateway('bitget', transport);
  const contract = new FakeExchangeGateway('okx');
  contract.accountSettings = { marginMode: 'cross', positionMode: 'hedged', leverage: '2' };
  const contractMarket: MarketRules = {
    exchangeId: 'okx', symbol: SYMBOL, marketId: 'BTC-USDT-SWAP', kind: 'swap',
    base: 'BTC', quote: 'USDT', active: true, amountStep: '1', contractSize: '0.001',
    minBaseAmount: '0.001', minQuoteNotional: '1', priceStep: '0.1'
  };
  contract.markets.set(`swap:${SYMBOL}`, contractMarket);
  const database = new Database(':memory:');
  const repository = new SqliteStrategyRepository(database, clock);
  const pending = repository.createPending({
    spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: SYMBOL,
    requestedBaseQuantity: '0.01', effectiveBaseQuantity: '0.01', mode,
    spotMarket: { ...contractMarket, exchangeId: 'bitget', marketId: 'BTCUSDT', kind: 'spot', contractSize: '1', amountStep: '0.000001', minBaseAmount: '0.000001', priceStep: '0.01' },
    contractMarket, accountSettings: contract.accountSettings,
    spotFreeUsdt: '1000', contractFreeUsdt: '1000', spotReferencePrice: '60000', contractReferencePrice: '60000',
    riskAcknowledgementRequired: true, createdAt: clock().toISOString()
  });
  repository.confirmPreflight(pending);
  const registry = new ExchangeRegistry(new Map<string, ExchangeGateway>([['bitget', spot], ['okx', contract]]));
  const monitoring=new HedgeMonitoring(repository,new SqliteHedgeMonitoringRepository(database,()=>clock().toISOString()),()=>clock().toISOString());
  const reconciliation = new HedgeReconciliation(registry, repository,undefined,undefined,monitoring.observe);
  const coordinator = new HedgeCoordinator(registry, repository, reconciliation,undefined,undefined,monitoring.observe);
  function contractFill(role: 'CONTRACT_MARKET' | 'CONTRACT_HEDGE_GTC', quantity: string): OrderSnapshot {
    return {
      exchangeId: 'okx', exchangeOrderId: role, clientOrderId: makeClientOrderId(pending.id, role),
      symbol: SYMBOL, kind: 'swap', type: role === 'CONTRACT_MARKET' ? 'market' : 'limit', side: 'sell',
      requestedBaseQuantity: quantity, filledBaseQuantity: quantity, remainingBaseQuantity: '0',
      averagePrice: '50000', status: 'closed', updatedAt: clock().toISOString()
    };
  }
  return { database, repository, pending, coordinator, reconciliation, contract, contractFill, submissions, spot, transport, raw,monitoring };
}

test('quote preparation persists the exact budget and submission returns identifiers without invented fills', async (t) => {
  const context = setup('SPOT_FIRST');
  t.after(() => context.database.close());
  const request: OrderRequest = { symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', baseQuantity: '0.01', clientOrderId: 'offline-client' };
  const preparer = context.spot as unknown as { prepareOrder(request: OrderRequest): Promise<OrderRequest> };
  const prepared = await preparer.prepareOrder(request);
  assert.equal((prepared as unknown as Record<string, unknown>).quoteBudget, '600');
  context.transport.fetchTicker = async () => { throw new Error('submission must use the persisted budget'); };
  const receipt = await context.spot.createOrder(prepared);
  assert.equal(receipt.exchangeOrderId, 'spot-1');
  assert.equal('filledBaseQuantity' in receipt, false);
  assert.equal('remainingBaseQuantity' in receipt, false);
  assert.equal(context.submissions[0]?.size, '600');
});

for (const [status, base, spent] of [['live', '0', '0'], ['partially_filled', '0.006', '300'], ['canceled', '0.006', '300'], ['filled', '0.008', '600']] as const) {
  test(`quote snapshot keeps independent base and quote amounts for ${status} ${base}`, async (t) => {
    const context = setup('SPOT_FIRST');
    t.after(() => context.database.close());
    Object.assign(context.raw, { status, baseVolume: base, quoteVolume: spent });
    const snapshot = await context.spot.fetchOrder('spot-1', SYMBOL, 'spot');
    const fields = snapshot as unknown as Record<string, unknown>;
    assert.equal(fields.quantityBasis, 'quote');
    assert.equal(snapshot.requestedBaseQuantity, null);
    assert.equal(snapshot.remainingBaseQuantity, null);
    assert.equal(snapshot.filledBaseQuantity, base);
    assert.equal(fields.requestedQuoteQuantity, '600');
    assert.equal(fields.filledQuoteQuantity, spent);
    assert.equal(fields.remainingQuoteQuantity, spent === '600' ? '0' : spent === '300' ? '300' : '600');
  });
}

for (const invalid of [
  { size: undefined }, { size: 'bad-budget' }, { baseVolume: undefined },
  { quoteVolume: undefined }, { quoteVolume: '601' }, { baseVolume: '0', quoteVolume: '600' },
  { symbol: 'ETHUSDT' }
]) {
  test(`quote snapshot rejects malformed raw evidence ${JSON.stringify(invalid)}`, async (t) => {
    const context = setup('SPOT_FIRST');
    t.after(() => context.database.close());
    Object.assign(context.raw, invalid);
    await assert.rejects(context.spot.fetchOrder('spot-1', SYMBOL, 'spot'));
  });
}

for (const mode of ['SPOT_FIRST', 'CONCURRENT'] as const) {
  test(`${mode} hedges actual Bitget base fills above the estimated target using a persisted quote budget`, async (t) => {
    const context = setup(mode);
    t.after(() => context.database.close());
    if (mode === 'CONCURRENT') context.contract.createResults.push(context.contractFill('CONTRACT_MARKET', '0.01'));
    const residual = mode === 'SPOT_FIRST' ? '0.012' : '0.002';
    context.contract.createResults.push(context.contractFill('CONTRACT_HEDGE_GTC', residual));
    await context.coordinator.confirmAndExecute(context.pending.id);
    assert.equal(context.repository.getStrategy(context.pending.id).state, 'HEDGED');
    assert.equal(context.submissions.length, 1);
    assert.equal(context.submissions[0]?.size, '600');
    const saved = context.repository.listOrders(context.pending.id);
    const spot = saved.find(({ role }) => role === 'SPOT_MARKET')!;
    assert.equal((spot.request as unknown as Record<string, unknown>).quoteBudget, '600');
    assert.equal(spot.snapshot?.filledBaseQuantity, '0.012');
    assert.equal(context.contract.createdRequests.at(-1)?.baseQuantity, residual);
    await context.coordinator.confirmAndExecute(context.pending.id);
    assert.equal(context.submissions.length, 1);
    assert.equal(context.contract.createdRequests.length, mode === 'SPOT_FIRST' ? 1 : 2);
    const detail=context.monitoring.detail(context.pending.id);
    assert.equal(detail.integrityVerified,true);assert.equal(detail.quantities.spotBase,'0.012');assert.equal(detail.quantities.contractBase,'0.012');
    assert.equal(detail.units.contractSize,'0.001');assert.equal(detail.targetBase,'0.01');
    assert.equal(detail.orders.find(o=>o.role==='SPOT_MARKET')?.snapshot?.remainingBaseQuantity,null);
  });
}

test('monitoring preserves exact below-target quote fills and validates completeness independently of the target',async t=>{
  const c=setup('SPOT_FIRST','0.008');t.after(()=>c.database.close());
  c.raw.priceAvg='75000';c.contract.createResults.push(c.contractFill('CONTRACT_HEDGE_GTC','0.008'));
  await c.coordinator.confirmAndExecute(c.pending.id);
  const detail=c.monitoring.detail(c.pending.id);
  assert.equal(detail.integrityVerified,true);assert.equal(detail.targetBase,'0.01');assert.equal(detail.quantities.spotBase,'0.008');assert.equal(detail.quantities.matchingPercent,'100.00');
});

function spotRequest(strategyId: string, quoteBudget: string | undefined = '600'): OrderRequest {
  return { symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', baseQuantity: '0.01', clientOrderId: makeClientOrderId(strategyId, 'SPOT_MARKET'), ...(quoteBudget === undefined ? {} : { quoteBudget }) };
}
function quoteFill(strategyId: string, overrides: Partial<import('../../src/domain/types.js').QuoteOrderSnapshot> = {}): import('../../src/domain/types.js').QuoteOrderSnapshot {
  return { exchangeId: 'bitget', exchangeOrderId: 'spot-1', clientOrderId: makeClientOrderId(strategyId, 'SPOT_MARKET'), symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null, filledBaseQuantity: '0.012', requestedQuoteQuantity: '600', filledQuoteQuantity: '600', remainingQuoteQuantity: '0', averagePrice: '50000', status: 'closed', updatedAt: clock().toISOString(), ...overrides };
}
function hedgeRequest(strategyId: string, baseQuantity = '0.012'): OrderRequest {
  return { symbol: SYMBOL, kind: 'swap', type: 'limit', side: 'sell', baseQuantity, clientOrderId: makeClientOrderId(strategyId, 'CONTRACT_HEDGE_GTC'), price: '50000', timeInForce: 'GTC', positionSide: 'SHORT', marginMode: 'cross' };
}

test('new Bitget market plans require a prepared budget', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const request = spotRequest(c.pending.id); delete request.quoteBudget;
  assert.throws(() => c.repository.planOrder(c.pending.id, 'SPOT_MARKET', request), /quote.*budget/i);
  assert.equal(c.repository.listOrders(c.pending.id).length, 0);
});

test('quote snapshots round trip and reject budget changes, base reversion and fill regression', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const partial = quoteFill(c.pending.id, { status: 'open', filledBaseQuantity: '0.006', filledQuoteQuantity: '300', remainingQuoteQuantity: '300' });
  assert.equal(c.repository.attachOrderSnapshot(order.id, partial), 'attached');
  assert.equal(c.repository.attachOrderSnapshot(order.id, partial), 'unchanged');
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, { ...partial, requestedQuoteQuantity: '601', remainingQuoteQuantity: '301' }), /budget|quote/i);
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, { ...partial, filledBaseQuantity: '0.005', filledQuoteQuantity: '299', remainingQuoteQuantity: '301' }), /regress/i);
  const base: OrderSnapshot = { exchangeId: 'bitget', exchangeOrderId: 'spot-1', clientOrderId: order.clientOrderId, symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', requestedBaseQuantity: '0.01', filledBaseQuantity: '0.006', remainingBaseQuantity: '0.004', averagePrice: '50000', status: 'open', updatedAt: clock().toISOString() };
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, base), /quote/i);
  assert.equal(c.repository.attachOrderSnapshot(order.id, quoteFill(c.pending.id)), 'attached');
  assert.deepEqual(c.repository.listOrders(c.pending.id)[0]?.snapshot, quoteFill(c.pending.id));
  assert.equal(c.repository.listOrderEvents(order.id).length, 2);
});

test('legacy request and base events can promote once to remote quote evidence without rewriting history', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const request = { ...order.request }; delete request.quoteBudget;
  c.database.prepare('UPDATE strategy_orders SET request_json = ? WHERE id = ?').run(JSON.stringify(request), order.id);
  const old: OrderSnapshot = { exchangeId: 'bitget', exchangeOrderId: 'spot-1', clientOrderId: order.clientOrderId, symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', requestedBaseQuantity: '0.01', filledBaseQuantity: '0.006', remainingBaseQuantity: '0.004', averagePrice: '50000', status: 'open', updatedAt: clock().toISOString() };
  // Preserve the exact JSON order written before quote snapshots existed.
  const oldJson = JSON.stringify(old);
  c.database.prepare('INSERT INTO order_events (strategy_order_id, snapshot_json, recorded_at) VALUES (?, ?, ?)').run(order.id, oldJson, order.updatedAt);
  c.database.prepare("UPDATE strategy_orders SET exchange_order_id = ?, snapshot_json = ?, status = 'open', submission_disposition = 'REMOTE_OBSERVED' WHERE id = ?").run(old.exchangeOrderId, oldJson, order.id);
  assert.deepEqual(c.repository.listOrderEvents(order.id), [old]);
  assert.equal(c.repository.attachOrderSnapshot(order.id, quoteFill(c.pending.id)), 'attached');
  assert.equal(c.repository.attachOrderSnapshot(order.id, quoteFill(c.pending.id)), 'unchanged');
  const reopened = new SqliteStrategyRepository(c.database, clock);
  const events = reopened.listOrderEvents(order.id);
  assert.equal(events[0]?.quantityBasis, undefined);
  assert.equal(events[1]?.quantityBasis, 'quote');
  assert.equal(c.repository.listOrders(c.pending.id)[0]?.request.quoteBudget, undefined);
  const firstEvent = c.database.prepare('SELECT snapshot_json FROM order_events WHERE strategy_order_id = ? ORDER BY id LIMIT 1').get(order.id) as { snapshot_json: string };
  assert.equal(firstEvent.snapshot_json, oldJson);
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, { ...quoteFill(c.pending.id), requestedQuoteQuantity: '601', remainingQuoteQuantity: '1' }), /budget|quote/i);
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, { ...old, status: 'closed', filledBaseQuantity: '0.01', remainingBaseQuantity: '0' }), /quote|basis/i);
});

for (const bad of [
  { requestedBaseQuantity: '0.01' }, { remainingBaseQuantity: '0' },
  { requestedQuoteQuantity: '601' }, { filledQuoteQuantity: '601' },
  { filledBaseQuantity: '0', filledQuoteQuantity: '600' },
  { filledQuoteQuantity: '0', remainingQuoteQuantity: '600' },
  { exchangeId: 'okx' }, { type: 'limit' }, { kind: 'swap' },
]) {
  test(`storage rejects inconsistent quote evidence ${JSON.stringify(bad)}`, (t) => {
    const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
    const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
    assert.throws(() => c.repository.attachOrderSnapshot(order.id, { ...quoteFill(c.pending.id), ...bad } as OrderSnapshot));
    assert.equal(c.repository.listOrderEvents(order.id).length, 0);
  });
}

for (const proof of ['missing', 'open', 'wrong-quantity', 'duplicate', 'valid'] as const) {
  test(`GTC quantity above preflight target requires exact terminal market proof: ${proof}`, (t) => {
    const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
    if (proof !== 'missing') {
      const spot = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
      c.repository.attachOrderSnapshot(spot.id, quoteFill(c.pending.id, proof === 'open' ? { status: 'open' } : {}));
    }
    const plan = () => c.repository.planOrder(c.pending.id, 'CONTRACT_HEDGE_GTC', hedgeRequest(c.pending.id, proof === 'wrong-quantity' ? '0.013' : '0.012'));
    if (proof === 'valid' || proof === 'duplicate') {
      assert.equal(plan().request.baseQuantity, '0.012');
      if (proof === 'duplicate') assert.throws(plan);
    } else assert.throws(plan);
  });
}

for (const uTime of [undefined, 'NaN', '-1', '1.5', '9007199254740992', '9999999999999999']) {
  test(`quote evidence requires a valid raw exchange update time: ${uTime}`, async (t) => {
    const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
    c.raw.uTime = uTime;
    await assert.rejects(c.spot.fetchOrder('spot-1', SYMBOL, 'spot'), /uTime/);
  });
}

test('concurrent preparation failure persists no partial plans and submits neither leg', async (t) => {
  const c = setup('CONCURRENT'); t.after(() => c.database.close());
  c.transport.fetchTicker = async () => ({ ask: '0' });
  await assert.rejects(c.coordinator.confirmAndExecute(c.pending.id));
  assert.equal(c.repository.listOrders(c.pending.id).length, 0);
  assert.equal(c.submissions.length, 0);
  assert.equal(c.contract.createdRequests.length, 0);
});

for (const amount of ['0.008', '0.01']) {
  test(`spot first hedges actual quote base fill ${amount} below or equal to target`, async (t) => {
    const c = setup('SPOT_FIRST', amount); t.after(() => c.database.close());
    c.contract.createResults.push(c.contractFill('CONTRACT_HEDGE_GTC', amount));
    await c.coordinator.confirmAndExecute(c.pending.id);
    assert.equal(c.repository.getStrategy(c.pending.id).state, 'HEDGED');
    assert.equal(c.contract.createdRequests[0]?.baseQuantity, amount);
  });
}

test('untradable actual quote residual terminates without rounding away exposure', async (t) => {
  const c = setup('SPOT_FIRST', '0.0125'); t.after(() => c.database.close());
  await c.coordinator.confirmAndExecute(c.pending.id);
  const strategy = c.repository.getStrategy(c.pending.id);
  assert.equal(strategy.state, 'HEDGE_INCOMPLETE');
  assert.equal(strategy.failureCode, 'HEDGE_RESIDUAL_NOT_TRADABLE');
  assert.equal(c.contract.createdRequests.length, 0);
});

test('persisted prepared plan with unknown submission recovers by query without preparing or resending', async (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  c.transport.fetchOrder = async () => {
    const adapter = new bitget(); adapter.setMarkets([ccxtMarket as never]);
    return adapter.parseOrder({ ...c.raw, clientOid: makeClientOrderId(c.pending.id, 'SPOT_MARKET') }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  };
  c.transport.fetchTicker = async () => { throw new Error('recovery must not prepare'); };
  c.contract.createResults.push(c.contractFill('CONTRACT_HEDGE_GTC', '0.012'));
  await c.coordinator.confirmAndExecute(c.pending.id);
  assert.equal(c.repository.getStrategy(c.pending.id).state, 'HEDGED');
  assert.equal(c.submissions.length, 0);
});

for (const formatted of ['0', '-1', 'NaN', '601', '0.5']) {
  test(`quote budget preparation rejects invalid or untradable quantization ${formatted} before saving`, async (t) => {
    const c = setup('CONCURRENT'); t.after(() => c.database.close());
    c.transport.costToPrecision = () => formatted;
    await assert.rejects(c.coordinator.confirmAndExecute(c.pending.id));
    assert.equal(c.repository.listOrders(c.pending.id).length, 0);
    assert.equal(c.submissions.length + c.contract.createdRequests.length, 0);
  });
}

test('unsafe pinned tick formatting cannot increase a quote budget beyond Number precision', async (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const budget = '9007199254740993.01';
  await assert.rejects(c.spot.prepareOrder({ ...spotRequest(c.pending.id), quoteBudget: budget }), /precision increased/);
  assert.equal(c.submissions.length, 0);
});

test('raw quote base fill strings retain digits lost by the pinned unified parser', async (t) => {
  const amount = '0.012000000000000000000001';
  const c = setup('SPOT_FIRST', amount); t.after(() => c.database.close());
  assert.equal((await c.spot.fetchOrder('spot-1', SYMBOL, 'spot')).filledBaseQuantity, amount);
});

test('a tiny partial quote fill preserves the exact unspent budget through storage replay', async (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  c.raw.status = 'partially_filled';
  c.raw.baseVolume = `0.${'0'.repeat(54)}2`;
  c.raw.quoteVolume = '0.00000000000000000000000000000000000000000000000001';
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const parser = new bitget();
  parser.setMarkets([ccxtMarket as never]);
  c.transport.fetchOrder = async () => parser.parseOrder(
    { ...c.raw, clientOid: order.clientOrderId }, parser.market(SYMBOL)
  ) as unknown as CcxtOrder;
  const snapshot = await c.spot.fetchOrder('spot-1', SYMBOL, 'spot');
  assert.equal(snapshot.quantityBasis, 'quote');
  if (snapshot.quantityBasis !== 'quote') assert.fail('expected a quote snapshot');
  assert.equal(snapshot.remainingQuoteQuantity, `599.${'9'.repeat(50)}`);
  assert.equal(snapshot.averagePrice, '50000');
  assert.equal(c.repository.attachOrderSnapshot(order.id, snapshot), 'attached');
  assert.deepEqual(c.repository.listOrderEvents(order.id), [snapshot]);
  assert.equal(c.repository.listOrders(c.pending.id)[0]?.snapshot?.filledBaseQuantity, c.raw.baseVolume);
  assert.equal(c.submissions.length, 0);
});

test('quote-only amount changes remain distinct evidence and replay in order', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const partial = quoteFill(c.pending.id, { status: 'open', filledBaseQuantity: '0.006', filledQuoteQuantity: '300', remainingQuoteQuantity: '300' });
  c.repository.attachOrderSnapshot(order.id, partial);
  c.repository.attachOrderSnapshot(order.id, { ...partial, filledQuoteQuantity: '301', remainingQuoteQuantity: '299' });
  assert.equal(c.repository.listOrderEvents(order.id).length, 2);
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, partial), /quote fill regresses/);
});

for (const failure of ['budget-mismatch', 'query-failure'] as const) {
  test(`successful receipt with ${failure} remains pending across retries without another submission`, async (t) => {
    const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
    if (failure === 'budget-mismatch') c.raw.size = '601';
    else c.transport.fetchOrder = async () => { throw new Error('synthetic lookup unavailable'); };
    await c.coordinator.confirmAndExecute(c.pending.id);
    await c.coordinator.confirmAndExecute(c.pending.id);
    assert.equal(c.submissions.length, 1);
    assert.equal(c.repository.getStrategy(c.pending.id).state, 'EXECUTING');
    assert.equal(c.repository.listOrders(c.pending.id)[0]?.snapshot, null);
    assert.equal(c.contract.createdRequests.length, 0);
  });
}

test('legacy request recovers through the pinned parser using remote budget without resending', async (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const request = { ...order.request }; delete request.quoteBudget;
  c.database.prepare('UPDATE strategy_orders SET request_json = ? WHERE id = ?').run(JSON.stringify(request), order.id);
  const adapter = new bitget(); adapter.setMarkets([ccxtMarket as never]);
  c.transport.fetchOrder = async () => adapter.parseOrder({ ...c.raw, clientOid: request.clientOrderId }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  c.transport.fetchTicker = async () => { throw new Error('legacy recovery cannot prepare'); };
  c.contract.createResults.push(c.contractFill('CONTRACT_HEDGE_GTC', '0.012'));
  await c.coordinator.confirmAndExecute(c.pending.id);
  assert.equal(c.repository.getStrategy(c.pending.id).state, 'HEDGED');
  assert.equal(c.repository.listOrders(c.pending.id)[0]?.request.quoteBudget, undefined);
  assert.equal(c.repository.listOrders(c.pending.id)[0]?.snapshot?.quantityBasis, 'quote');
  assert.equal(c.submissions.length, 0);
});

test('GTC proof rejects a hedge in the surplus direction even below preflight target', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const spot = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  c.repository.attachOrderSnapshot(spot.id, quoteFill(c.pending.id));
  assert.throws(() => c.repository.planOrder(c.pending.id, 'SPOT_HEDGE_GTC', {
    symbol: SYMBOL, kind: 'spot', type: 'limit', side: 'buy', baseQuantity: '0.001', price: '50000', timeInForce: 'GTC', clientOrderId: makeClientOrderId(c.pending.id, 'SPOT_HEDGE_GTC')
  }), /deficit direction/);
});

test('terminal zero quote fills fail with NO_FILL and leave the unspent budget visible', async (t) => {
  const c = setup('SPOT_FIRST', '0'); t.after(() => c.database.close());
  c.raw.quoteVolume = '0';
  await c.coordinator.confirmAndExecute(c.pending.id);
  const strategy = c.repository.getStrategy(c.pending.id);
  assert.equal(strategy.state, 'FAILED');
  assert.equal(strategy.failureCode, 'NO_FILL');
  const snapshot = c.repository.listOrders(c.pending.id)[0]?.snapshot;
  assert.equal(snapshot?.quantityBasis, 'quote');
  if (snapshot?.quantityBasis === 'quote') assert.equal(snapshot.remainingQuoteQuantity, '600');
  assert.equal(c.contract.createdRequests.length, 0);
});

test('canceled quote order hedges its actual partial fill while retaining unspent quote', async (t) => {
  const c = setup('SPOT_FIRST', '0.006'); t.after(() => c.database.close());
  Object.assign(c.raw, { status: 'canceled', quoteVolume: '300' });
  c.contract.createResults.push(c.contractFill('CONTRACT_HEDGE_GTC', '0.006'));
  await c.coordinator.confirmAndExecute(c.pending.id);
  assert.equal(c.repository.getStrategy(c.pending.id).state, 'HEDGED');
  const snapshot = c.repository.listOrders(c.pending.id)[0]?.snapshot;
  if (snapshot?.quantityBasis !== 'quote') assert.fail('expected quote snapshot');
  assert.equal(snapshot.remainingQuoteQuantity, '300');
  assert.equal(c.contract.createdRequests[0]?.baseQuantity, '0.006');
});

test('persisted GTC requests cannot bypass the market residual check on read', (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const spot = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  c.repository.attachOrderSnapshot(spot.id, quoteFill(c.pending.id));
  const hedge = c.repository.planOrder(c.pending.id, 'CONTRACT_HEDGE_GTC', hedgeRequest(c.pending.id));
  c.database.prepare('UPDATE strategy_orders SET request_json = ? WHERE id = ?').run(JSON.stringify({ ...hedge.request, baseQuantity: '0.013' }), hedge.id);
  assert.throws(() => c.repository.listOrders(c.pending.id), /GTC must equal terminal market residual/);
});

test('quote timestamp-only advances prevent a later stale terminal fill from authorizing a hedge', async (t) => {
  const c = setup('SPOT_FIRST'); t.after(() => c.database.close());
  const order = c.repository.planOrder(c.pending.id, 'SPOT_MARKET', spotRequest(c.pending.id));
  const first = quoteFill(c.pending.id, { status: 'open', filledBaseQuantity: '0', filledQuoteQuantity: '0', remainingQuoteQuantity: '600' });
  c.repository.attachOrderSnapshot(order.id, first);
  const newer = { ...first, updatedAt: '2026-10-15T00:02:00.000Z' };
  assert.equal(c.repository.attachOrderSnapshot(order.id, newer), 'attached');
  assert.equal(c.repository.listOrderEvents(order.id).length, 2);
  const staleTerminal = quoteFill(c.pending.id, { updatedAt: '2026-10-15T00:01:00.000Z' });
  assert.throws(() => c.repository.attachOrderSnapshot(order.id, staleTerminal), /snapshot time regresses/);
  const adapter = new bitget(); adapter.setMarkets([ccxtMarket as never]);
  c.transport.fetchOrder = async () => adapter.parseOrder({
    ...c.raw, clientOid: order.clientOrderId, uTime: String(Date.parse(staleTerminal.updatedAt))
  }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  await c.coordinator.confirmAndExecute(c.pending.id);
  assert.equal(c.repository.getStrategy(c.pending.id).state, 'EXECUTING');
  assert.equal(c.repository.listOrders(c.pending.id)[0]?.snapshot?.status, 'open');
  assert.equal(c.contract.createdRequests.length + c.submissions.length, 0);
});
