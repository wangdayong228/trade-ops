import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { bitget, functions } from 'ccxt';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { ExecutionMode, MarketRules, OrderSnapshot } from '../../src/domain/types.js';
import { CcxtExchangeGateway, type CcxtExchangeLike, type CcxtMarket, type CcxtOrder } from '../../src/exchanges/ccxt-exchange-gateway.js';
import type { ExchangeGateway } from '../../src/exchanges/exchange-gateway.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';

const SYMBOL = 'BTC/USDT';
const SWAP_SYMBOL = 'BTC/USDT:USDT';
const clock = () => new Date('2026-12-24T00:00:00.000Z');

// CCXT fixes Bitget contractSize at 1; the tradable step comes from precision.
const bitgetSwap: CcxtMarket = {
  id: 'BTCUSDT', symbol: SWAP_SYMBOL, base: 'BTC', quote: 'USDT', settle: 'USDT',
  type: 'swap', spot: false, margin: false, swap: true, future: false,
  option: false, contract: true, linear: true, inverse: false,
  active: true, contractSize: 1, precision: { amount: 0.001, price: 0.1 },
  limits: { amount: { min: 0.001, max: undefined }, price: { min: undefined, max: undefined }, cost: { min: 5, max: undefined } },
  info: {}
};

/** Real CCXT request builder and order parser over an in-memory order book; no network. */
function offlineBitget(marketFill: string) {
  const adapter = new bitget();
  adapter.setMarkets([bitgetSwap as never]);
  adapter.precisionMode = functions.TICK_SIZE;
  const transport = adapter as unknown as CcxtExchangeLike;
  const submissions: Record<string, unknown>[] = [];
  const remote = new Map<string, Record<string, unknown>>();
  const parse = (raw: Record<string, unknown>) =>
    adapter.parseOrder(raw, adapter.market(SWAP_SYMBOL)) as unknown as CcxtOrder;
  // Anything not stubbed below must fail instead of reaching an exchange.
  adapter.fetch = async () => { throw new Error('synthetic Bitget adapter must not use the network'); };
  transport.loadMarkets = async () => ({ [SWAP_SYMBOL]: bitgetSwap });
  transport.fetchLeverage = async () => ({
    info: { posMode: 'hedge_mode', marginMode: 'crossed', crossedMarginLeverage: '2' },
    marginMode: 'cross', shortLeverage: 2
  }) as never;
  transport.fetchTicker = async () => ({ bid: '60000', ask: '60000', last: '60000' });
  transport.createOrder = async (symbol, type, side, amount, price, params) => {
    const request = adapter.createOrderRequest(symbol, type, side, amount, price, params) as Record<string, unknown>;
    submissions.push(request);
    const clientOid = String(request.clientOid);
    const filled = type === 'market' ? marketFill : String(request.size);
    remote.set(clientOid, {
      symbol: 'BTCUSDT', orderId: `bitget-${submissions.length}`, clientOid,
      size: request.size, baseVolume: filled, priceAvg: '60000', price: request.price ?? '',
      state: filled === request.size ? 'filled' : 'canceled', side: 'sell', orderType: type,
      force: 'gtc', marginMode: 'crossed', marginCoin: 'USDT', posSide: 'short', tradeSide: 'open',
      cTime: String(clock().getTime()), uTime: String(clock().getTime())
    });
    return parse({ orderId: `bitget-${submissions.length}`, clientOid });
  };
  transport.fetchOrder = async (id, _symbol, params) => {
    const clientId = (params as Record<string, unknown> | undefined)?.clientOrderId;
    const raw = [...remote.values()].find(({ orderId, clientOid }) => orderId === id || clientOid === clientId);
    assert.ok(raw, `synthetic Bitget order unavailable: ${id}`);
    return parse(raw);
  };
  return { gateway: new CcxtExchangeGateway('bitget', transport), submissions };
}

function setup(mode: ExecutionMode, quantity: string, contractMarketFill: string) {
  const { gateway: contract, submissions } = offlineBitget(contractMarketFill);
  const spot = new FakeExchangeGateway('okx');
  const spotMarket: MarketRules = {
    exchangeId: 'okx', symbol: SYMBOL, marketId: 'BTC-USDT', kind: 'spot', base: 'BTC', quote: 'USDT',
    active: true, amountStep: '0.001', contractSize: '1', minBaseAmount: '0.001', minQuoteNotional: '1', priceStep: '0.1'
  };
  spot.markets.set(`spot:${SYMBOL}`, spotMarket);
  const database = new Database(':memory:');
  const repository = new SqliteStrategyRepository(database, clock);
  const pending = repository.createPending({
    spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: SYMBOL,
    requestedBaseQuantity: quantity, effectiveBaseQuantity: quantity, mode, spotMarket,
    contractMarket: { ...spotMarket, exchangeId: 'bitget', marketId: 'BTCUSDT', kind: 'swap', minQuoteNotional: '5' },
    accountSettings: { marginMode: 'cross', positionMode: 'hedged', leverage: '2' },
    spotFreeUsdt: '100000', contractFreeUsdt: '100000', spotReferencePrice: '60000', contractReferencePrice: '60000',
    riskAcknowledgementRequired: true, createdAt: clock().toISOString()
  });
  repository.confirmPreflight(pending);
  const spotFill: OrderSnapshot = {
    exchangeId: 'okx', exchangeOrderId: 'okx-spot-1', clientOrderId: makeClientOrderId(pending.id, 'SPOT_MARKET'),
    symbol: SYMBOL, kind: 'spot', type: 'market', side: 'buy',
    requestedBaseQuantity: quantity, filledBaseQuantity: quantity, remainingBaseQuantity: '0',
    averagePrice: '60000', status: 'closed', updatedAt: clock().toISOString()
  };
  spot.createResults.push(spotFill);
  const registry = new ExchangeRegistry(new Map<string, ExchangeGateway>([['okx', spot], ['bitget', contract]]));
  const coordinator = new HedgeCoordinator(registry, repository, new HedgeReconciliation(registry, repository));
  return { database, repository, id: pending.id, coordinator, spot, submissions };
}

for (const { mode, quantity, contractMarketFill, sizes } of [
  { mode: 'SPOT_FIRST', quantity: '0.01', contractMarketFill: '0', sizes: ['0.01'] },
  { mode: 'CONCURRENT', quantity: '0.01', contractMarketFill: '0.004', sizes: ['0.01', '0.006'] }
] as const) {
  test(`${mode} hedges ${quantity} BTC on Bitget contracts whose contractSize is one coin`, async (t) => {
    const f = setup(mode, quantity, contractMarketFill);
    t.after(() => f.database.close());

    await f.coordinator.confirmAndExecute(f.id);

    const strategy = f.repository.getStrategy(f.id);
    assert.equal(strategy.state, 'HEDGED', `failureCode=${strategy.failureCode}`);
    assert.equal(f.spot.createdRequests.length, 1);
    assert.deepEqual(f.submissions.map(({ size }) => size), sizes);
    const gtc = f.repository.listOrders(f.id).at(-1);
    assert.equal(gtc?.role, 'CONTRACT_HEDGE_GTC');
    assert.equal(gtc.request.baseQuantity, sizes.at(-1));
    assert.equal(gtc.snapshot?.filledBaseQuantity, sizes.at(-1));
  });
}
