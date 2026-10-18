import Database from 'better-sqlite3';
import type {
  BaseOrderSnapshot,
  ExecutionMode,
  MarketKind,
  OrderRequest,
  OrderRole,
  OrderSnapshot
} from '../../src/domain/types.js';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqliteHedgeMonitoringRepository } from '../../src/storage/sqlite-hedge-monitoring-repository.js';
import { HedgeMonitoring } from '../../src/monitoring/hedge-monitoring.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import type { PreflightResult } from '../../src/strategy/preflight-service.js';
import { FakeExchangeGateway } from './fake-exchange-gateway.js';

export function monitoringFixture(mode: ExecutionMode = 'CONCURRENT') {
  let now = Date.parse('2026-10-17T08:00:00.000Z');
  const clock = () => new Date(now).toISOString();
  const database = new Database(':memory:');
  const repository = new SqliteStrategyRepository(
    database,
    () => new Date(now)
  );
  const spot = new FakeExchangeGateway('okx'),
    contract = new FakeExchangeGateway('bitget');
  const market = (spotLeg: boolean) => ({
    exchangeId: spotLeg ? 'okx' : 'bitget',
    symbol: 'BTC/USDT',
    marketId: spotLeg ? 'BTC-USDT' : 'BTCUSDT-SWAP',
    kind: spotLeg ? ('spot' as const) : ('swap' as const),
    base: 'BTC',
    quote: 'USDT' as const,
    active: true,
    amountStep: '0.1',
    contractSize: spotLeg ? '1' : '0.1',
    minBaseAmount: '0.1',
    priceStep: '0.1'
  });
  spot.markets.set('spot:BTC/USDT', market(true));
  contract.markets.set('swap:BTC/USDT', market(false));
  spot.lastPrices.set('spot:BTC/USDT', '60000');
  contract.lastPrices.set('swap:BTC/USDT', '60000');
  const preflight: PreflightResult = {
    spotExchangeId: 'okx',
    contractExchangeId: 'bitget',
    symbol: 'BTC/USDT',
    mode,
    requestedBaseQuantity: '1',
    effectiveBaseQuantity: '1',
    spotMarket: market(true),
    contractMarket: market(false),
    accountSettings: contract.accountSettings,
    spotFreeUsdt: '100000',
    contractFreeUsdt: '100000',
    spotReferencePrice: '60000',
    contractReferencePrice: '60000',
    riskAcknowledgementRequired: true,
    createdAt: clock()
  };
  const strategyId = repository.createPending(preflight).id;
  const registry = new ExchangeRegistry(
    new Map([
      ['okx', spot],
      ['bitget', contract]
    ])
  );
  const originalLookups = [spot, contract].map((g) => ({
    fetch: g.fetchOrder.bind(g),
    find: g.findOrderByClientId.bind(g)
  }));
  const store = new SqliteHedgeMonitoringRepository(database, clock);
  const monitoring = new HedgeMonitoring(repository, store, clock);
  const reconciliation = new HedgeReconciliation(
    registry,
    repository,
    undefined,
    undefined,
    monitoring.observe
  );
  const coordinator = new HedgeCoordinator(
    registry,
    repository,
    reconciliation,
    undefined,
    undefined,
    monitoring.observe
  );
  const request = (role: OrderRole): OrderRequest => ({
    symbol: 'BTC/USDT',
    kind: role.startsWith('SPOT') ? 'spot' : 'swap',
    type: role.endsWith('MARKET') ? 'market' : 'limit',
    side: role.startsWith('SPOT') ? 'buy' : 'sell',
    baseQuantity: '1',
    clientOrderId: makeClientOrderId(strategyId, role),
    ...(role.startsWith('CONTRACT')
      ? { positionSide: 'SHORT' as const, marginMode: 'isolated' as const }
      : {}),
    ...(role.endsWith('GTC')
      ? { price: '60000', timeInForce: 'GTC' as const }
      : {})
  });
  const snapshot = (
    role: OrderRole,
    filled = '1',
    status: 'closed' | 'open' = 'closed'
  ): BaseOrderSnapshot => ({
    symbol: 'BTC/USDT',
    kind: request(role).kind,
    type: request(role).type,
    side: request(role).side,
    clientOrderId: request(role).clientOrderId,
    exchangeId: role.startsWith('SPOT') ? 'okx' : 'bitget',
    exchangeOrderId: `fake-${role}`,
    requestedBaseQuantity: '1',
    filledBaseQuantity: filled,
    remainingBaseQuantity: filled === '1' ? '0' : '0.4',
    averagePrice: '60000',
    status,
    updatedAt: clock()
  });
  for (const role of (mode === 'CONCURRENT'
    ? ['SPOT_MARKET', 'CONTRACT_MARKET', 'SPOT_HEDGE_GTC', 'CONTRACT_HEDGE_GTC']
    : mode === 'CONTRACT_FIRST'
      ? ['CONTRACT_MARKET', 'SPOT_HEDGE_GTC']
      : ['SPOT_MARKET', 'CONTRACT_HEDGE_GTC']) as OrderRole[])
    (role.startsWith('SPOT') ? spot : contract).createResults.push(
      snapshot(role)
    );
  const planConcurrentOrders = () => {
    repository.claimForExecution(strategyId);
    repository.planOrdersAtomically(
      strategyId,
      ['SPOT_MARKET', 'CONTRACT_MARKET'].map((role) => ({
        role: role as OrderRole,
        request: request(role as OrderRole)
      }))
    );
    spot.seedObservedOrder(snapshot('SPOT_MARKET'));
    contract.seedObservedOrder(snapshot('CONTRACT_MARKET'));
  };
  return {
    strategyId,
    database,
    repository,
    store,
    monitoring,
    coordinator,
    reconciliation,
    spot,
    contract,
    clock,
    request,
    snapshot,
    planConcurrentOrders,
    executeToWaitingGtc: async () => {
      contract.createResults.splice(
        0,
        contract.createResults.length,
        {
          ...snapshot('CONTRACT_MARKET'),
          filledBaseQuantity: '0.6',
          remainingBaseQuantity: '0.4'
        },
        {
          ...snapshot('CONTRACT_HEDGE_GTC'),
          requestedBaseQuantity: '0.4',
          filledBaseQuantity: '0.1',
          remainingBaseQuantity: '0.3',
          status: 'open'
        }
      );
      await coordinator.confirmAndExecute(strategyId);
    },
    restoreLookups: () => {
      [spot, contract].forEach((g, i) => {
        g.fetchOrder = originalLookups[i]!.fetch;
        g.findOrderByClientId = originalLookups[i]!.find;
      });
    },
    advance: (ms: number) => {
      now += ms;
    },
    failLookup: (role: OrderRole) => {
      const gateway = role.startsWith('SPOT') ? spot : contract;
      gateway.fetchOrder = async () => {
        throw new Error(`synthetic ${role} fetch unavailable`);
      };
      gateway.findOrderByClientId = async () => {
        throw new Error(`synthetic ${role} lookup unavailable`);
      };
    },
    pauseSubmission: (role: OrderRole) => {
      const gateway = role.startsWith('SPOT') ? spot : contract;
      let entered!: () => void, release!: () => void;
      const entry = new Promise<void>((r) => {
          entered = r;
        }),
        gate = new Promise<void>((r) => {
          release = r;
        });
      const original = gateway.createOrder.bind(gateway);
      gateway.createOrder = async (req) => {
        entered();
        await gate;
        return original(req);
      };
      return { entered: entry, release };
    },
    close: async () => {
      database.close();
    }
  };
}
