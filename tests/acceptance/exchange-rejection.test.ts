import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { OrderNotFound } from 'ccxt';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { ExecutionMode, MarketRules, OrderSnapshot } from '../../src/domain/types.js';
import { CcxtExchangeGateway, type CcxtOrder } from '../../src/exchanges/ccxt-exchange-gateway.js';
import type { ExchangeGateway } from '../../src/exchanges/exchange-gateway.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import type { TradeEvent } from '../../src/logging/trade-events.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { FakeExchangeGateway } from '../support/fake-exchange-gateway.js';
import {
  bitgetRejection,
  offlineCcxtExchange,
  OFFLINE_SWAP_SYMBOL,
  OFFLINE_SYMBOL
} from '../support/offline-ccxt-exchange.js';

const NOW = '2026-12-24T00:00:00.000Z';
const clock = () => new Date(NOW);
const QUANTITY = '0.01';

/** Fake OKX spot leg against the production Bitget adapter, which always answers with `code`. */
function setup(t: TestContext, mode: ExecutionMode, code: string) {
  const { exchange, posts } = offlineCcxtExchange('bitget', () => ({ status: 400, body: bitgetRejection(code) }));
  exchange.fetchLeverage = async () => ({
    info: { posMode: 'hedge_mode', marginMode: 'crossed', crossedMarginLeverage: '2' },
    marginMode: 'cross', shortLeverage: 2
  }) as never;
  const remote: { order: CcxtOrder | null } = { order: null };
  exchange.fetchOrder = async () => {
    if (remote.order === null) throw new OrderNotFound('synthetic order not found');
    return remote.order;
  };
  const spot = new FakeExchangeGateway('okx');
  const spotMarket: MarketRules = {
    exchangeId: 'okx', symbol: OFFLINE_SYMBOL, marketId: 'BTC-USDT', kind: 'spot', base: 'BTC', quote: 'USDT',
    active: true, amountStep: '0.001', contractSize: '1', minBaseAmount: '0.001', minQuoteNotional: '1', priceStep: '0.1'
  };
  spot.markets.set(`spot:${OFFLINE_SYMBOL}`, spotMarket);
  const database = new Database(':memory:');
  t.after(() => database.close());
  const repository = new SqliteStrategyRepository(database, clock);
  const { id } = repository.createPending({
    spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: OFFLINE_SYMBOL,
    requestedBaseQuantity: QUANTITY, effectiveBaseQuantity: QUANTITY, mode, spotMarket,
    contractMarket: { ...spotMarket, exchangeId: 'bitget', marketId: 'BTCUSDT', kind: 'swap', minQuoteNotional: '5' },
    accountSettings: { marginMode: 'cross', positionMode: 'hedged', leverage: '2' },
    spotFreeUsdt: '100000', contractFreeUsdt: '100000', spotReferencePrice: '60000', contractReferencePrice: '60000',
    riskAcknowledgementRequired: true, createdAt: NOW
  });
  const events: TradeEvent[] = [];
  const sink = { record: (event: Readonly<TradeEvent>) => { events.push(structuredClone(event)); } };
  const registry = new ExchangeRegistry(new Map<string, ExchangeGateway>([
    ['okx', spot], ['bitget', new CcxtExchangeGateway('bitget', exchange)]
  ]));
  const coordinator = new HedgeCoordinator(registry, repository, new HedgeReconciliation(registry, repository, sink), sink);
  return {
    id, posts, remote, spot, repository, events,
    run: () => coordinator.confirmAndExecute(id),
    result() {
      const { state, failureCode } = repository.getStrategy(id);
      return { state, failureCode };
    },
    eventNames: (): string[] => events.map(({ event }) => event)
  };
}

function spotSnapshot(id: string, status: 'open' | 'closed'): OrderSnapshot {
  const filled = status === 'closed';
  return {
    exchangeId: 'okx', exchangeOrderId: 'okx-spot-1', clientOrderId: makeClientOrderId(id, 'SPOT_MARKET'),
    symbol: OFFLINE_SYMBOL, kind: 'spot', type: 'market', side: 'buy',
    requestedBaseQuantity: QUANTITY, filledBaseQuantity: filled ? QUANTITY : '0',
    remainingBaseQuantity: filled ? '0' : QUANTITY, averagePrice: filled ? '60000' : null,
    status, updatedAt: NOW
  };
}

test('a rejected first leg without any fill ends as FAILED', async (t) => {
  const f = setup(t, 'CONTRACT_FIRST', '43012');

  await f.run();
  await f.run();

  assert.deepEqual(f.result(), { state: 'FAILED', failureCode: 'ORDER_SUBMISSION_FAILED' });
  assert.equal(f.posts.length, 1);
  assert.equal(f.spot.createdRequests.length, 0);
  assert.equal(f.eventNames().includes('order_rejected_before_submit'), false);
  assert.equal(f.eventNames().includes('order_submit_uncertain'), false);
  const rejected = f.events.filter(({ event }) => String(event) === 'order_rejected_by_exchange');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.failureCode, 'ORDER_SUBMISSION_FAILED');
  const evidence = JSON.stringify(rejected[0]?.evidence);
  assert.match(evidence, /43012/u);
  assert.match(evidence, /POST \/api\/v2\/mix\/order\/place-order query=none: HTTP 400/u);
  assert.match(evidence, /size.{1,5}0\.01/u);
});

test('a rejected concurrent leg exposes the filled leg and is never hedged automatically', async (t) => {
  const f = setup(t, 'CONCURRENT', '43012');
  f.spot.createResults.push(spotSnapshot(f.id, 'closed'));

  await f.run();
  await f.run();

  assert.deepEqual(f.result(), { state: 'HEDGE_INCOMPLETE', failureCode: 'INCONSISTENT_ORDER_STATE' });
  assert.equal(f.posts.length, 1);
  assert.equal(f.spot.createdRequests.length, 1);
  assert.deepEqual(f.repository.listOrders(f.id).map(({ role }) => role).sort(), ['CONTRACT_MARKET', 'SPOT_MARKET']);
});

test('a rejected concurrent leg waits for the other leg to become final', async (t) => {
  const f = setup(t, 'CONCURRENT', '43012');
  f.spot.createResults.push(spotSnapshot(f.id, 'open'));

  await f.run();
  assert.deepEqual(f.result(), { state: 'EXECUTING', failureCode: null });

  f.spot.seedObservedOrder(spotSnapshot(f.id, 'closed'));
  await f.run();

  assert.deepEqual(f.result(), { state: 'HEDGE_INCOMPLETE', failureCode: 'INCONSISTENT_ORDER_STATE' });
  assert.equal(f.posts.length, 1);
  assert.equal(f.spot.createdRequests.length, 1);
});

test('a rejected residual GTC ends as HEDGE_INCOMPLETE', async (t) => {
  const f = setup(t, 'SPOT_FIRST', '43012');
  f.spot.createResults.push(spotSnapshot(f.id, 'closed'));

  await f.run();
  await f.run();

  assert.deepEqual(f.result(), { state: 'HEDGE_INCOMPLETE', failureCode: 'ORDER_SUBMISSION_FAILED' });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0]?.order.orderType, 'limit');
});

test('a code outside the allowlist stays uncertain and is never resubmitted', async (t) => {
  const f = setup(t, 'CONCURRENT', '40015');
  f.spot.createResults.push(spotSnapshot(f.id, 'closed'));

  for (let round = 0; round < 3; round += 1) await f.run();

  assert.deepEqual(f.result(), { state: 'EXECUTING', failureCode: null });
  assert.equal(f.posts.length, 1);
  assert.equal(f.eventNames().includes('order_submit_uncertain'), true);
  assert.equal(f.eventNames().includes('order_rejected_by_exchange'), false);
});

test('a remote order found after a rejection overrides it', async (t) => {
  const f = setup(t, 'CONCURRENT', '43012');
  f.spot.createResults.push(spotSnapshot(f.id, 'closed'));
  f.remote.order = {
    id: 'bitget-1', clientOrderId: makeClientOrderId(f.id, 'CONTRACT_MARKET'), symbol: OFFLINE_SWAP_SYMBOL,
    type: 'market', side: 'sell', amount: 0.01, filled: 0.01, remaining: 0, average: 60000,
    status: 'closed', timestamp: Date.parse(NOW)
  } as unknown as CcxtOrder;

  await f.run();
  assert.deepEqual(f.result(), { state: 'EXECUTING', failureCode: null });
  await f.run();

  assert.deepEqual(f.result(), { state: 'HEDGED', failureCode: null });
  assert.equal(f.posts.length, 1);
});
