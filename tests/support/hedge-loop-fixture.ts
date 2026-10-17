import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { HedgeLoopInput } from '../../src/domain/hedge-loop.js';
import type { MarketRules } from '../../src/domain/types.js';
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
