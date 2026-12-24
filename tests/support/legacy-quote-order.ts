import type Database from 'better-sqlite3';
import type { OrderRequest } from '../../src/domain/types.js';
import type { StrategyOrderRecord } from '../../src/storage/strategy-repository.js';
import type { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';

/** The current first Bitget spot order for a request written by an older version. */
export function protectedSpotRequest(request: OrderRequest, price = '60300'): OrderRequest {
  const { quoteBudget: _budget, ...rest } = request;
  return { ...rest, type: 'limit', price, timeInForce: 'FOK' };
}

/**
 * Stores a Bitget spot market order as versions before the FOK change wrote it.
 * New plans reject that form, so only the saved request is rewritten.
 */
export function planLegacySpotOrder(
  database: Database.Database,
  repository: SqliteStrategyRepository,
  strategyId: string,
  request: OrderRequest
): StrategyOrderRecord {
  const order = repository.planOrder(strategyId, 'SPOT_MARKET', protectedSpotRequest(request));
  database.prepare('UPDATE strategy_orders SET request_json = ? WHERE id = ?')
    .run(JSON.stringify(request), order.id);
  return repository.listOrders(strategyId).find(({ id }) => id === order.id)!;
}
