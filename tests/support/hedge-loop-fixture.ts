import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import type { HedgeLoopInput } from '../../src/domain/hedge-loop.js';
import type { BaseOrderSnapshot, MarketRules, OrderRequest } from '../../src/domain/types.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { PreflightService } from '../../src/strategy/preflight-service.js';
import { FakeExchangeGateway } from './fake-exchange-gateway.js';

export const LOOP_SYMBOL = 'BTC/USDT';
export const LOOP_NOW = '2026-10-17T00:00:00.000Z';
export const LOOP_INPUT: HedgeLoopInput = {
  spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: LOOP_SYMBOL,
  mode: 'CONCURRENT', totalBaseQuantity: '2', batchBaseQuantity: '1'
};

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function hedgeLoopFixture(t: TestContext) {
  const database = new Database(':memory:');
  t.after(() => { if (database.open) database.close(); });
  const repository = new SqliteStrategyRepository(database, () => new Date(LOOP_NOW));
  const spot = new FakeExchangeGateway('okx');
  const contract = new FakeExchangeGateway('bitget');
  const market: Omit<MarketRules, 'exchangeId' | 'marketId' | 'kind'> = {
    symbol: LOOP_SYMBOL, base: 'BTC', quote: 'USDT', active: true,
    amountStep: '0.001', contractSize: '1', minBaseAmount: '0.001',
    minQuoteNotional: '5', priceStep: '0.1'
  };
  spot.markets.set(`spot:${LOOP_SYMBOL}`, {
    ...market, exchangeId: 'okx', marketId: 'BTCUSDT', kind: 'spot'
  });
  contract.markets.set(`swap:${LOOP_SYMBOL}`, {
    ...market, exchangeId: 'bitget', marketId: 'BTCUSDT-SWAP', kind: 'swap',
    amountStep: '1', contractSize: '0.001'
  });
  spot.lastPrices.set(`spot:${LOOP_SYMBOL}`, '100');
  contract.lastPrices.set(`swap:${LOOP_SYMBOL}`, '120');
  const registry = new ExchangeRegistry(new Map([['okx', spot], ['bitget', contract]]));
  const preflight = new PreflightService(registry, () => new Date(LOOP_NOW));
  return { database, repository, spot, contract, registry, preflight };
}

/** A remote order ledger independent of SQLite; all gateway traffic stays in memory. */
export function installLoopOrderLedger(fixture: ReturnType<typeof hedgeLoopFixture>) {
  const orders = new Map<string, BaseOrderSnapshot>();
  const queries: string[] = [];
  const controls = {
    snapshot: (request: OrderRequest, exchangeId: string): BaseOrderSnapshot => ({
      exchangeId, exchangeOrderId: `remote-${request.clientOrderId}`,
      clientOrderId: request.clientOrderId, symbol: request.symbol, kind: request.kind,
      type: request.type, side: request.side,
      requestedBaseQuantity: request.baseQuantity, filledBaseQuantity: request.baseQuantity,
      remainingBaseQuantity: '0', averagePrice: request.kind === 'spot' ? '101' : '119',
      status: 'closed', updatedAt: LOOP_NOW
    }),
    hidden: false,
    loseCreateResponse: false
  };
  for (const gateway of [fixture.spot, fixture.contract]) {
    gateway.createOrder = async request => {
      gateway.createdRequests.push(request);
      const snapshot = controls.snapshot(request, gateway.exchangeId);
      orders.set(request.clientOrderId, snapshot);
      if (controls.loseCreateResponse) throw new Error('synthetic submission response lost');
      return snapshot;
    };
    gateway.findOrderByClientId = async clientOrderId => {
      queries.push(clientOrderId);
      return controls.hidden ? null : orders.get(clientOrderId) ?? null;
    };
    gateway.fetchOrder = async exchangeOrderId => {
      queries.push(exchangeOrderId);
      const snapshot = [...orders.values()].find(order => order.exchangeOrderId === exchangeOrderId);
      if (controls.hidden || snapshot === undefined) throw new Error(`synthetic order temporarily unavailable: ${exchangeOrderId}`);
      return snapshot;
    };
  }
  return { orders, queries, controls };
}

export function partialLoopFill(snapshot: BaseOrderSnapshot, filled: string, status: BaseOrderSnapshot['status'] = 'closed'): BaseOrderSnapshot {
  return { ...snapshot, filledBaseQuantity: filled,
    remainingBaseQuantity: new Decimal(snapshot.requestedBaseQuantity).minus(filled).toFixed(), status };
}
