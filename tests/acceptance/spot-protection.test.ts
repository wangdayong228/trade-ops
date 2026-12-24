import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { bitget, functions } from 'ccxt';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { ExecutionMode, MarketRules, OrderRequest, OrderSnapshot } from '../../src/domain/types.js';
import { withErrorPhase, type TradeOpsError } from '../../src/errors/trade-ops-error.js';
import { CcxtExchangeGateway, type CcxtExchangeLike, type CcxtMarket, type CcxtOrder } from '../../src/exchanges/ccxt-exchange-gateway.js';
import type { ExchangeGateway } from '../../src/exchanges/exchange-gateway.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { composeService } from '../../src/main.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { PreflightService } from '../../src/strategy/preflight-service.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';
import { LOOP_SYMBOL, loopGateways } from '../support/hedge-loop-fixture.js';
import { planLegacySpotOrder, protectedSpotRequest } from '../support/legacy-quote-order.js';

const SYMBOL = 'BTC/USDT';
const PERCENT = 'TRADING_BITGET_SPOT_PROTECTION_PERCENT';
const clock = () => new Date('2026-12-24T00:00:00.000Z');
const spotMarket: CcxtMarket = {
  id: 'BTCUSDT', symbol: SYMBOL, base: 'BTC', quote: 'USDT', settle: undefined,
  type: 'spot', spot: true, margin: false, swap: false, future: false,
  option: false, contract: false, linear: undefined, inverse: undefined,
  active: true, contractSize: undefined, precision: { amount: 0.000001, price: 0.01 },
  limits: { amount: { min: 0.000001, max: undefined }, price: { min: undefined, max: undefined }, cost: { min: 1, max: undefined } },
  info: { minTradeAmount: '0.000001' }
};

/** Real CCXT request builder and order parser; the remote order is a local ledger. */
function bitgetSpot(env: NodeJS.ProcessEnv, fill: 'full' | 'none') {
  const adapter = new bitget();
  adapter.setMarkets([spotMarket as never]);
  adapter.precisionMode = functions.TICK_SIZE;
  const transport = adapter as unknown as CcxtExchangeLike;
  const submissions: Record<string, unknown>[] = [];
  let ticker: Record<string, unknown> = { ask: '60000', last: '59000' };
  transport.loadMarkets = async () => ({ [SYMBOL]: spotMarket });
  transport.fetchTicker = async () => ticker;
  transport.createOrder = async (symbol, type, side, amount, price, params) => {
    submissions.push(adapter.createOrderRequest(symbol, type, side, amount, price, params));
    return adapter.parseOrder({ orderId: `spot-${submissions.length}`, clientOid: params.clientOrderId }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  };
  const lookup = (index: number): CcxtOrder => {
    const sent = submissions[index]!;
    const gtc = String(sent.force).toUpperCase() !== 'FOK';
    const filled = fill === 'full' && !gtc;
    return adapter.parseOrder({
      symbol: 'BTCUSDT', orderId: `spot-${index + 1}`, clientOid: sent.clientOid, side: sent.side,
      orderType: sent.orderType, force: sent.force, size: sent.size, price: sent.price,
      status: gtc ? 'live' : filled ? 'filled' : 'cancelled', priceAvg: filled ? '60010' : '0',
      baseVolume: filled ? sent.size : '0', quoteVolume: filled ? '600.1' : '0',
      cTime: String(clock().getTime()), uTime: String(clock().getTime())
    }, adapter.market(SYMBOL)) as unknown as CcxtOrder;
  };
  transport.fetchOrder = async (id, _symbol, params) => {
    const clientId = params?.clientOrderId ?? params?.clientOid;
    const index = submissions.findIndex((sent, i) => sent.clientOid === clientId || `spot-${i + 1}` === id);
    assert.notEqual(index, -1, `synthetic order ${id} exists`);
    return lookup(index);
  };
  return {
    gateway: new CcxtExchangeGateway('bitget', transport, env), exchange: transport, submissions,
    setTicker(value: Record<string, unknown>) { ticker = value; }
  };
}

function setup(t: TestContext, mode: ExecutionMode, fill: 'full' | 'none' = 'full', env: NodeJS.ProcessEnv = {}) {
  const spot = bitgetSpot(env, fill);
  const contract = new FakeExchangeGateway('okx');
  contract.accountSettings = { marginMode: 'cross', positionMode: 'hedged', leverage: '2' };
  const contractMarket: MarketRules = {
    exchangeId: 'okx', symbol: SYMBOL, marketId: 'BTC-USDT-SWAP', kind: 'swap', base: 'BTC', quote: 'USDT',
    active: true, amountStep: '1', contractSize: '0.001', minBaseAmount: '0.001', minQuoteNotional: '1', priceStep: '0.1'
  };
  contract.markets.set(`swap:${SYMBOL}`, contractMarket);
  const database = new Database(':memory:');
  t.after(() => { database.close(); });
  const repository = new SqliteStrategyRepository(database, clock);
  const pending = repository.createPending({
    spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: SYMBOL, mode,
    requestedBaseQuantity: '0.01', effectiveBaseQuantity: '0.01',
    spotMarket: { ...contractMarket, exchangeId: 'bitget', marketId: 'BTCUSDT', kind: 'spot', contractSize: '1', amountStep: '0.000001', minBaseAmount: '0.000001', priceStep: '0.01' },
    contractMarket, accountSettings: contract.accountSettings,
    spotFreeUsdt: '1000', contractFreeUsdt: '1000', spotReferencePrice: '60000', contractReferencePrice: '60000',
    riskAcknowledgementRequired: true, createdAt: clock().toISOString()
  });
  repository.confirmPreflight(pending);
  const registry = new ExchangeRegistry(new Map<string, ExchangeGateway>([['bitget', spot.gateway], ['okx', contract]]));
  const coordinator = new HedgeCoordinator(registry, repository, new HedgeReconciliation(registry, repository));
  const contractFill = (role: 'CONTRACT_MARKET' | 'CONTRACT_HEDGE_GTC'): OrderSnapshot => ({
    exchangeId: 'okx', exchangeOrderId: role, clientOrderId: makeClientOrderId(pending.id, role), symbol: SYMBOL,
    kind: 'swap', type: role === 'CONTRACT_MARKET' ? 'market' : 'limit', side: 'sell',
    requestedBaseQuantity: '0.01', filledBaseQuantity: '0.01', remainingBaseQuantity: '0',
    averagePrice: '60020', status: 'closed', updatedAt: clock().toISOString()
  });
  return { ...spot, contract, contractFill, database, repository, pending, coordinator, id: pending.id };
}

const marketBuy = (clientOrderId = 'offline-client'): OrderRequest => ({
  symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy', baseQuantity: '0.01', clientOrderId
});

for (const mode of ['SPOT_FIRST', 'CONCURRENT'] as const) {
  test(`${mode} buys the exact base quantity with a protected FOK order and ends HEDGED`, async t => {
    const c = setup(t, mode);
    c.contract.createResults.push(c.contractFill(mode === 'CONCURRENT' ? 'CONTRACT_MARKET' : 'CONTRACT_HEDGE_GTC'));
    await c.coordinator.confirmAndExecute(c.id);
    assert.equal(c.repository.getStrategy(c.id).state, 'HEDGED');
    assert.equal(c.submissions.length, 1);
    const sent = c.submissions[0]!;
    // Hand calculation: ask 60000 * 1.005 = 60300.
    assert.deepEqual([sent.orderType, String(sent.force).toUpperCase(), sent.size, sent.price], ['limit', 'FOK', '0.01', '60300']);
    const saved = c.repository.listOrders(c.id).find(({ role }) => role === 'SPOT_MARKET')!;
    assert.deepEqual([saved.request.type, saved.request.timeInForce, saved.request.price, saved.request.quoteBudget], ['limit', 'FOK', '60300', undefined]);
    assert.equal(saved.snapshot?.quantityBasis, undefined);
    assert.equal(saved.snapshot?.filledBaseQuantity, '0.01');
    await c.coordinator.confirmAndExecute(c.id);
    assert.equal(c.submissions.length, 1);
    assert.equal(c.contract.createdRequests.length, 1);
  });
}

test('SPOT_FIRST ends without exposure when the FOK order does not fill', async t => {
  const c = setup(t, 'SPOT_FIRST', 'none');
  await c.coordinator.confirmAndExecute(c.id);
  const strategy = c.repository.getStrategy(c.id);
  assert.deepEqual([strategy.state, strategy.failureCode], ['FAILED', 'NO_FILL']);
  assert.equal(c.submissions.length, 1);
  assert.equal(c.contract.createdRequests.length, 0);
});

test('CONCURRENT hedges a filled contract with one spot GTC when the FOK order does not fill', async t => {
  const c = setup(t, 'CONCURRENT', 'none');
  c.contract.createResults.push(c.contractFill('CONTRACT_MARKET'));
  await c.coordinator.confirmAndExecute(c.id);
  await c.coordinator.confirmAndExecute(c.id);
  assert.equal(c.repository.getStrategy(c.id).state, 'WAITING_HEDGE');
  assert.equal(c.submissions.length, 2);
  const gtc = c.submissions[1]!;
  assert.deepEqual([gtc.orderType, String(gtc.force).toUpperCase(), gtc.size, gtc.price], ['limit', 'GTC', '0.01', '60020']);
  assert.equal(c.contract.createdRequests.length, 1);
});

test('an accepted FOK order that cannot be looked up stays pending and is not resent', async t => {
  const c = setup(t, 'SPOT_FIRST');
  c.exchange.fetchOrder = async () => { throw new Error('synthetic lookup unavailable'); };
  await c.coordinator.confirmAndExecute(c.id);
  await c.coordinator.confirmAndExecute(c.id);
  assert.equal(c.submissions.length, 1);
  assert.equal(c.repository.getStrategy(c.id).state, 'EXECUTING');
  assert.equal(c.repository.listOrders(c.id)[0]?.snapshot, null);
  assert.equal(c.contract.createdRequests.length, 0);
});

test('submission uses the saved price without reading the market again', async t => {
  const c = setup(t, 'SPOT_FIRST');
  const prepared = await c.gateway.prepareOrder(marketBuy());
  c.setTicker({ ask: '99999' });
  await c.gateway.createOrder(prepared);
  assert.equal(c.submissions[0]?.price, '60300');
});

for (const [percent, ask, expected] of [
  ['0', '60000', '60000'], ['1.25', '60000', '60750'], ['5', '60000', '63000'],
  // 60000.01 * 1.005 = 60300.01005, rounded down to the 0.01 price step.
  [undefined, '60000.01', '60300.01']
] as const) {
  test(`protection ${percent ?? 'default'} turns ask ${ask} into ${expected}`, async t => {
    const c = setup(t, 'SPOT_FIRST', 'full', percent === undefined ? {} : { [PERCENT]: percent });
    c.setTicker({ ask, last: '1' });
    assert.deepEqual(await c.gateway.prepareOrder(marketBuy()),
      { ...marketBuy(), type: 'limit', price: expected, timeInForce: 'FOK' });
  });
}

test('the last price is used when the ask is missing', async t => {
  const c = setup(t, 'SPOT_FIRST');
  c.setTicker({ last: '59000' });
  assert.equal((await c.gateway.prepareOrder(marketBuy())).price, '59295');
});

for (const [name, ticker, percent, pattern] of [
  ['missing', {}, '0.5', /ask.*last/u],
  ['not positive', { ask: '0', last: '-1' }, '0.5', /ask.*0.*last.*-1/u],
  ['rounded below the reference', { ask: '60000.005' }, '0', /expected at least 60000\.005; actual 60000/u]
] as const) {
  test(`neither leg is submitted when the reference price is ${name}`, async t => {
    const c = setup(t, 'CONCURRENT', 'full', { [PERCENT]: percent });
    c.setTicker(ticker);
    await assert.rejects(c.coordinator.confirmAndExecute(c.id), pattern);
    assert.equal(c.repository.listOrders(c.id).length, 0);
    assert.equal(c.submissions.length + c.contract.createdRequests.length, 0);
  });
}

test('an unprotected Bitget spot market buy is never submitted', async t => {
  const c = setup(t, 'SPOT_FIRST');
  for (const request of [marketBuy(), { ...marketBuy(), quoteBudget: '600' }]) {
    await assert.rejects(c.gateway.createOrder(request), { code: 'NO_ORDER_SUBMITTED' });
  }
  assert.equal(c.submissions.length, 0);
});

test('new plans accept only the complete protected form', t => {
  const c = setup(t, 'SPOT_FIRST');
  const market = marketBuy(makeClientOrderId(c.id, 'SPOT_MARKET'));
  const valid = protectedSpotRequest(market);
  const { price: _price, ...unpriced } = valid;
  for (const request of [
    market, { ...market, quoteBudget: '600' }, unpriced,
    { ...valid, timeInForce: 'GTC' as const }, { ...valid, quoteBudget: '600' }
  ]) assert.throws(() => c.repository.planOrder(c.id, 'SPOT_MARKET', request), /protected|FOK/u);
  assert.equal(c.repository.listOrders(c.id).length, 0);
  assert.deepEqual(c.repository.planOrder(c.id, 'SPOT_MARKET', valid).request, valid);
});

test('protected and legacy orders each reject the other quantity basis', t => {
  const market = (id: string) => ({ ...marketBuy(makeClientOrderId(id, 'SPOT_MARKET')), quoteBudget: '600' });
  const common = (id: string) => ({
    exchangeId: 'bitget', exchangeOrderId: 'spot-1', clientOrderId: makeClientOrderId(id, 'SPOT_MARKET'), symbol: SYMBOL,
    kind: 'spot' as const, side: 'buy' as const, filledBaseQuantity: '0.01', averagePrice: '60000', status: 'closed' as const, updatedAt: clock().toISOString()
  });
  const base = { requestedBaseQuantity: '0.01', remainingBaseQuantity: '0' };
  const quote = {
    quantityBasis: 'quote' as const, requestedBaseQuantity: null, remainingBaseQuantity: null,
    requestedQuoteQuantity: '600', filledQuoteQuantity: '600', remainingQuoteQuantity: '0'
  };
  const current = setup(t, 'SPOT_FIRST');
  const order = current.repository.planOrder(current.id, 'SPOT_MARKET', protectedSpotRequest(market(current.id)));
  for (const type of ['limit', 'market'] as const) {
    assert.throws(() => current.repository.attachOrderSnapshot(order.id, { ...common(current.id), ...quote, type }));
  }
  assert.equal(current.repository.attachOrderSnapshot(order.id, { ...common(current.id), ...base, type: 'limit' }), 'attached');

  const legacy = setup(t, 'SPOT_FIRST');
  const old = planLegacySpotOrder(legacy.database, legacy.repository, legacy.id, market(legacy.id));
  for (const type of ['limit', 'market'] as const) {
    assert.throws(() => legacy.repository.attachOrderSnapshot(old.id, { ...common(legacy.id), ...base, type }));
  }
  assert.equal(legacy.repository.attachOrderSnapshot(old.id, { ...common(legacy.id), ...quote, type: 'market' }), 'attached');
});

for (const [percent, required] of [[undefined, '100.5'], ['0', '100'], ['1.25', '101.25'], ['5', '105']] as const) {
  test(`preflight reserves ${required} USDT for 100 USDT of Bitget spot at protection ${percent ?? 'default'}`, async () => {
    const { spot, contract } = loopGateways('bitget');
    const registry = new ExchangeRegistry(new Map([['bitget', spot], ['okx', contract]]));
    const service = percent === undefined
      ? new PreflightService(registry, clock)
      : new PreflightService(registry, clock, percent);
    const input = { spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: LOOP_SYMBOL, mode: 'CONCURRENT', requestedBaseQuantity: '1' } as const;
    spot.freeUsdt = required;
    assert.equal((await service.run(input)).spotFreeUsdt, required);
    spot.freeUsdt = String(Number(required) - 0.01);
    await assert.rejects(service.run(input), (error: unknown) => {
      const { detail } = withErrorPhase(error as TradeOpsError, 'preflight');
      assert.equal(detail.code, 'BALANCE_INSUFFICIENT');
      assert.match(String(detail.expected), new RegExp(`${required.replace('.', '\\.')}$`, 'u'));
      return true;
    });
  });
}

for (const [name, ticker, required] of [
  ['the ask when it is above the last price', { ask: '100.4', last: '100' }, '100.902'],
  ['the ask when it is below the last price', { ask: '99', last: '100' }, '99.495'],
  ['the last price when the ask is missing', { last: '100' }, '100.5']
] as const) {
  test(`preflight funds cover the submitted limit price based on ${name}`, async () => {
    const { contract } = loopGateways('bitget');
    const spot = bitgetSpot({}, 'full');
    let freeUsdt: string = required;
    let tickerReads = 0;
    spot.exchange.fetchBalance = async () => ({ free: { USDT: freeUsdt }, USDT: { free: freeUsdt } });
    spot.exchange.fetchTicker = async () => { tickerReads++; return ticker; };
    const service = new PreflightService(new ExchangeRegistry(new Map<string, ExchangeGateway>([['bitget', spot.gateway], ['okx', contract]])), clock);
    const input = { spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: LOOP_SYMBOL, mode: 'CONCURRENT', requestedBaseQuantity: '1' } as const;
    const accepted = await service.run(input);
    assert.equal(accepted.spotReferencePrice, '100', 'the displayed reference stays the last price');
    assert.equal(tickerReads, 1, 'both prices come from one ticker');
    const { price } = await spot.gateway.prepareOrder({ ...marketBuy(), baseQuantity: '1' });
    assert.ok(Number(price) <= Number(required), `limit ${price} is covered by ${required}`);
    freeUsdt = String(Number(required) - 0.001);
    await assert.rejects(service.run(input), (error: unknown) => {
      const { detail } = withErrorPhase(error as TradeOpsError, 'preflight');
      assert.equal(detail.code, 'BALANCE_INSUFFICIENT');
      assert.ok(String(detail.expected).endsWith(` ${required}`), String(detail.expected));
      return true;
    });
  });
}

for (const percent of ['0.5', '5']) {
  test(`CONTRACT_FIRST needs no protection margin at ${percent} percent because its spot leg is a GTC order`, async () => {
    const { spot, contract } = loopGateways('bitget');
    spot.askPrices.set(`spot:${LOOP_SYMBOL}`, '100.4');
    const service = new PreflightService(new ExchangeRegistry(new Map([['bitget', spot], ['okx', contract]])), clock, percent);
    const input = { spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: LOOP_SYMBOL, requestedBaseQuantity: '1' } as const;
    spot.freeUsdt = '100';
    assert.equal((await service.run({ ...input, mode: 'CONTRACT_FIRST' })).spotFreeUsdt, '100');
    for (const mode of ['SPOT_FIRST', 'CONCURRENT'] as const) await assert.rejects(service.run({ ...input, mode }), /100/u);
    spot.freeUsdt = '99.99';
    await assert.rejects(service.run({ ...input, mode: 'CONTRACT_FIRST' }), (error: unknown) => {
      const { detail } = withErrorPhase(error as TradeOpsError, 'preflight');
      assert.equal(detail.code, 'BALANCE_INSUFFICIENT');
      assert.ok(String(detail.expected).endsWith(' 100'), String(detail.expected));
      return true;
    });
  });
}

test('OKX spot preflight keeps requiring only the reference notional', async () => {
  const { spot, contract } = loopGateways('okx');
  spot.freeUsdt = '100';
  const service = new PreflightService(new ExchangeRegistry(new Map([['okx', spot], ['bitget', contract]])), clock, '5');
  await service.run({ spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: LOOP_SYMBOL, mode: 'CONCURRENT', requestedBaseQuantity: '1' });
});

function serviceEnv(percent: string): NodeJS.ProcessEnv {
  const credentials = ['BITGET', 'OKX'].flatMap(id => ['API_KEY', 'SECRET', 'PASSWORD'].map(field => [`TRADING_${id}_${field}`, `synthetic-${id}-${field}`]));
  return { TRADING_EXCHANGES: 'bitget,okx', ...Object.fromEntries(credentials), [PERCENT]: percent };
}

test('the running service checks funds with the configured protection', async t => {
  const { spot, contract } = loopGateways('bitget');
  const composition = composeService({
    env: serviceEnv('1.25'), logger: false, databaseFactory: () => new Database(':memory:'),
    gatewayFactory: id => id === 'bitget' ? spot : contract
  });
  t.after(async () => { await composition.server.close(); composition.database.close(); });
  assert.equal(composition.config.bitgetSpotProtectionPercent, '1.25');
  const preflight = async (freeUsdt: string) => {
    spot.freeUsdt = freeUsdt;
    return composition.preflightService.run({ spotExchangeId: 'bitget', contractExchangeId: 'okx', symbol: LOOP_SYMBOL, mode: 'CONCURRENT', requestedBaseQuantity: '1' });
  };
  await assert.rejects(preflight('101.24'));
  assert.equal((await preflight('101.25')).spotFreeUsdt, '101.25');
});

test('an invalid protection stops startup before any database or exchange is opened', () => {
  let opened = 0;
  const open = (): never => { opened++; throw new Error('must not be opened'); };
  assert.throws(() => composeService({ env: serviceEnv('5.01'), databaseFactory: open, gatewayFactory: open }), /TRADING_BITGET_SPOT_PROTECTION_PERCENT/u);
  assert.equal(opened, 0);
});
