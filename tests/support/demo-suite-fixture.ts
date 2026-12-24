import { Decimal } from 'decimal.js';
import type { DemoTestConfig } from '../../src/demo-test/config.js';
import type { DemoSuiteDriver } from '../../src/demo-test/suite.js';
import type { AccountFact, LocalCase, RemoteOrderFact } from '../../src/demo-test/accounting.js';
import type { ExchangeId, SubmissionFact } from '../../src/demo-test/evidence.js';
import type { MarketRules, ExecutionMode } from '../../src/domain/types.js';

export function makeSuiteFixture(options: { loseConfirmation?: boolean; stuckGtc?: boolean; noActiveState?: boolean } = {}) {
  const config: DemoTestConfig = { symbol: 'ETH/USDT', baseQuantity: '0.01', shortLoop: { totalBaseQuantity: '0.02', batchBaseQuantity: '0.01' }, tenLoop: { totalBaseQuantity: '0.1', batchBaseQuantity: '0.01', spotExchangeId: 'okx' }, pollMs: 1, caseTimeoutMs: 3000, suiteTimeoutMs: 30000, shutdownTimeoutMs: 3000, port: 3101, outputDirectory: '/tmp/synthetic-output' };
  const confirmations = new Map<string, number>();
  const tasks = new Map<string, { local: LocalCase & { completedAt: string }; remote: RemoteOrderFact[] }>();
  const parents = new Map<string, string[]>();
  const attempts: SubmissionFact[] = [];
  let counter = 0, restarts = 0, clock = Date.UTC(2026, 9, 18);
  const tick = () => new Date(clock++).toISOString();
  function market(exchangeId: ExchangeId, kind: 'spot' | 'swap'): MarketRules {
    return { exchangeId, kind, symbol: config.symbol, marketId: exchangeId === 'bitget' ? 'ETHUSDT' : kind === 'spot' ? 'ETH-USDT' : 'ETH-USDT-SWAP', base: 'ETH', quote: 'USDT', contractSize: kind === 'spot' ? '1' : '0.001', active: true, amountStep: '0.001', priceStep: '0.1', minBaseAmount: '0.001' };
  }
  function allocate(spot: ExchangeId, mode: ExecutionMode, quantity: string) {
    const id = `task-${++counter}`, contract = spot === 'okx' ? 'bitget' : 'okx';
    const spotMarket = market(spot, 'spot'), contractMarket = market(contract, 'swap');
    const orders: LocalCase['orders'] = (['spot', 'swap'] as const).map((kind, index) => {
      const exchangeId = kind === 'spot' ? spot : contract, clientOrderId = `${id}-${kind}`, exchangeOrderId = `${counter}${index}`, createdAt = tick();
      const protectedSpot = kind === 'spot' && spot === 'bitget';
      const request = { symbol: config.symbol, kind, side: kind === 'spot' ? 'buy' as const : 'sell' as const, type: protectedSpot ? 'limit' as const : 'market' as const, baseQuantity: quantity, clientOrderId, ...(protectedSpot ? { price: '100.5', timeInForce: 'FOK' as const } : {}) };
      return { id: clientOrderId, strategyId: id, exchangeId, clientOrderId, exchangeOrderId, role: kind === 'spot' ? 'SPOT_MARKET' : 'CONTRACT_MARKET', request, status: 'closed', submissionDisposition: 'REMOTE_OBSERVED', submissionFailureCode: null, createdAt, updatedAt: tick(), snapshot: { exchangeId, clientOrderId, exchangeOrderId, symbol: config.symbol, kind, side: request.side, type: request.type, requestedBaseQuantity: quantity, filledBaseQuantity: quantity, remainingBaseQuantity: '0', averagePrice: '100', status: 'closed', updatedAt: tick() } };
    });
    const remote: RemoteOrderFact[] = orders.map(o => ({ exchangeId: o.exchangeId as ExchangeId, exchangeOrderId: o.exchangeOrderId!, clientOrderId: o.clientOrderId, marketId: o.request.kind === 'spot' ? spotMarket.marketId : contractMarket.marketId, kind: o.request.kind, positionSide: o.request.kind === 'swap' ? 'short' : 'spot', side: o.request.side, type: o.request.type, status: 'closed', filledBase: quantity, fills: [{ id: `fill-${o.clientOrderId}`, exchangeId: o.exchangeId as ExchangeId, kind: o.request.kind, orderId: o.exchangeOrderId!, baseCurrency: 'ETH', base: quantity, quote: new Decimal(quantity).mul(100).toString(), fees: [{ currency: 'USDT', delta: '-0.001' }] }] }));
    tasks.set(id, { local: { id, state: 'PENDING_CONFIRMATION', spotMarket, contractMarket, orders, completedAt: tick() }, remote });
    return id;
  }
  function confirmTask(id: string) {
    const task = tasks.get(id)!; task.local.state = options.stuckGtc ? 'WAITING_HEDGE' : 'HEDGED';
    for (const order of task.local.orders) attempts.push({ utc: tick(), exchangeId: order.exchangeId as ExchangeId, method: 'POST', path: '/synthetic/create', clientOrderId: order.clientOrderId, marketId: order.request.kind === 'spot' ? task.local.spotMarket.marketId : task.local.contractMarket.marketId, side: order.request.side, type: order.request.type, quantity: (order.exchangeId === 'okx' && order.request.kind === 'swap' ? new Decimal(order.request.baseQuantity).div('0.001').toString() : order.request.baseQuantity), price: order.request.price ?? null, positionSide: order.request.kind === 'spot' ? null : order.exchangeId === 'okx' ? 'short' : 'open' });
  }
  const baseline: AccountFact = { wallets: { 'bitget:spot': { ETH: '0', USDT: '100000' }, 'bitget:swap': { USDT: '100000' }, 'okx:cash': { ETH: '0', USDT: '100000' } }, positions: { bitget: { short: '0', long: '0' }, okx: { short: '0', long: '0' } }, openOrders: [], funding: [] };
  const driver: DemoSuiteDriver = {
    async http(method, path, body) {
      if (path === '/api/runtime-environment') return { environment: 'demo', fundingRateSyncEnabled: false, externalNotificationsEnabled: false };
      const loop = path.startsWith('/api/hedge-loops');
      const input = body as { spotExchangeId: ExchangeId; mode: ExecutionMode; requestedBaseQuantity: string; totalBaseQuantity: string; batchBaseQuantity: string };
      if (path.endsWith('/preflight')) {
        const count = loop ? Number(new Decimal(input.totalBaseQuantity).div(input.batchBaseQuantity)) : 1;
        const ids = Array.from({ length: count }, () => allocate(input.spotExchangeId, input.mode, loop ? input.batchBaseQuantity : input.requestedBaseQuantity));
        const id = loop ? `loop-${++counter}` : ids[0]!; if (loop) parents.set(id, ids);
        return { id, state: 'PENDING_CONFIRMATION', preflight: {} };
      }
      const id = path.split('/')[3]!;
      if (method === 'POST') {
        confirmations.set(id, (confirmations.get(id) ?? 0) + 1);
        for (const child of parents.get(id) ?? [id]) confirmTask(child);
        if (options.loseConfirmation) throw new Error('synthetic confirmation response lost after acceptance');
        return { accepted: true };
      }
      return loop ? { loop: { state: 'COMPLETED' } } : { strategy: { id, state: options.noActiveState || restarts > 0 ? tasks.get(id)!.local.state : 'EXECUTING' } };
    },
    async rpc<T>(operation: string, params: unknown): Promise<T> {
      const p = params as { id: string };
      let value: unknown;
      if (operation === 'baseline') value = structuredClone(baseline);
      else if (operation === 'local') value = tasks.get(p.id)!.local;
      else if (operation === 'observe') value = tasks.get(p.id)!.remote;
      else if (operation === 'loop') value = { state: 'COMPLETED', batches: parents.get(p.id)!.map((id, i) => ({ batchNumber: i + 1, ...tasks.get(id)!.local })) };
      else if (operation === 'finalize') {
        const final = structuredClone(baseline);
        for (const t of tasks.values()) if (t.local.state === 'HEDGED') for (const r of t.remote) for (const fill of r.fills) {
          const wallet = fill.exchangeId === 'okx' ? 'okx:cash' : `bitget:${fill.kind}`;
          const add = (currency: string, delta: string) => { final.wallets[wallet]![currency] = new Decimal(final.wallets[wallet]![currency] ?? '0').plus(delta).toString(); };
          if (fill.kind === 'spot') { add('ETH', fill.base); add('USDT', new Decimal(fill.quote).neg().toString()); }
          else final.positions[fill.exchangeId].short = new Decimal(final.positions[fill.exchangeId].short).plus(fill.base).toString();
          add('USDT', '-0.001');
        }
        value = final;
      } else throw new Error(`unexpected synthetic RPC ${operation}`);
      return structuredClone(value) as T;
    },
    async restart() { restarts++; return { code: 0, signal: null }; },
    async submissions() { return structuredClone(attempts); },
    pause: ms => new Promise(resolve => setTimeout(resolve, ms))
  };
  return { config, driver, confirmations, restarts: () => restarts };
}
