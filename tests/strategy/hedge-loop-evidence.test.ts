import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type { BaseOrderSnapshot, ExecutionMode, OrderRequest, OrderRole, OrderSnapshot } from '../../src/domain/types.js';
import { TradeOpsError } from '../../src/errors/trade-ops-error.js';
import type { PreflightResult } from '../../src/strategy/preflight-service.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import type { StrategyOrderRecord, StrategyRecord } from '../../src/storage/strategy-repository.js';
import { planLegacySpotOrder, protectedSpotRequest } from '../support/legacy-quote-order.js';

const MODULE = '../../src/strategy/hedge-loop-evidence.js';
async function evidence(): Promise<(strategy: Readonly<StrategyRecord>, orders: readonly StrategyOrderRecord[]) => string> {
  const module = await import(MODULE).catch(() => null);
  assert.ok(module, '缺少循环 HEDGED 成交证据模块');
  assert.equal(typeof module.hedgedBaseQuantity, 'function');
  return module.hedgedBaseQuantity;
}
const Exact = Decimal.clone({ precision: 10_020 });
const AT = '2026-10-17T00:00:00.000Z';

function preflight(mode: ExecutionMode, quantity: string, quoteBuy = false): PreflightResult {
  const spotExchangeId = quoteBuy ? 'bitget' : 'okx';
  const contractExchangeId = quoteBuy ? 'okx' : 'bitget';
  const common = {
    symbol: 'BTC/USDT', base: 'BTC', quote: 'USDT' as const,
    active: true, minBaseAmount: '0.001', minQuoteNotional: '0', priceStep: '0.1'
  };
  return {
    spotExchangeId, contractExchangeId, symbol: 'BTC/USDT', mode,
    requestedBaseQuantity: quantity, effectiveBaseQuantity: quantity,
    spotMarket: { ...common, exchangeId: spotExchangeId, marketId: 'BTC-USDT', kind: 'spot', amountStep: '0.001', contractSize: '1' },
    contractMarket: { ...common, exchangeId: contractExchangeId, marketId: 'BTC-SWAP', kind: 'swap', amountStep: '1', contractSize: '0.001' },
    accountSettings: { marginMode: 'cross', positionMode: 'hedged', leverage: '2' },
    spotFreeUsdt: '1000000', contractFreeUsdt: '1000000', spotReferencePrice: '100', contractReferencePrice: '100',
    riskAcknowledgementRequired: true, createdAt: AT
  };
}

interface Seed {
  readonly strategy: StrategyRecord;
  readonly orders: readonly StrategyOrderRecord[];
}
// Valid evidence uses only public repository writes into an in-memory database.
function legalSeed(t: TestContext, mode: ExecutionMode = 'CONCURRENT', spotFill = '1', contractFill = '1', gtcStatus: 'closed' | 'canceled' = 'closed', bitgetSpot: false | 'legacy' | 'protected' = false, quantity = '1'): Seed {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const repository = new SqliteStrategyRepository(database, () => new Date(AT));
  const preview = preflight(mode, quantity, bitgetSpot !== false);
  const strategy = repository.createPending(preview);
  assert.equal(repository.claimForExecution(strategy.id), true);
  const plan = (role: OrderRole, amount: string, fill: string, status: 'closed' | 'canceled') => {
    const spot = role.startsWith('SPOT_');
    const market = role.endsWith('_MARKET');
    const quoteBuy = spot && market && bitgetSpot === 'legacy';
    const base: OrderRequest = {
      symbol: 'BTC/USDT', kind: spot ? 'spot' : 'swap', type: market ? 'market' : 'limit',
      side: spot ? 'buy' : 'sell', baseQuantity: amount,
      clientOrderId: makeClientOrderId(strategy.id, role),
      ...(!spot ? { marginMode: 'cross' as const, positionSide: 'SHORT' as const } : {}),
      ...(!market ? { price: '100', timeInForce: 'GTC' as const } : {}),
      ...(quoteBuy ? { quoteBudget: '100' } : {})
    };
    const request = spot && market && bitgetSpot === 'protected' ? protectedSpotRequest(base, '100.5') : base;
    const order = quoteBuy
      ? planLegacySpotOrder(database, repository, strategy.id, request)
      : repository.planOrder(strategy.id, role, request);
    const common = {
      exchangeId: order.exchangeId, exchangeOrderId: `${role}-remote`, clientOrderId: order.clientOrderId,
      symbol: request.symbol, kind: request.kind, type: request.type, side: request.side,
      filledBaseQuantity: fill, averagePrice: '100', status, updatedAt: AT
    };
    const snapshot: OrderSnapshot = quoteBuy
      ? { ...common, quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null,
        requestedQuoteQuantity: '100', filledQuoteQuantity: '80', remainingQuoteQuantity: '20' }
      : { ...common, requestedBaseQuantity: amount, remainingBaseQuantity: new Exact(amount).minus(fill).toString() };
    repository.attachOrderSnapshot(order.id, snapshot);
  };
  if (mode !== 'CONTRACT_FIRST') plan('SPOT_MARKET', quantity, spotFill, 'closed');
  if (mode !== 'SPOT_FIRST') plan('CONTRACT_MARKET', quantity, contractFill, 'closed');
  const actualSpot = mode === 'CONTRACT_FIRST' ? '0' : spotFill;
  const actualContract = mode === 'SPOT_FIRST' ? '0' : contractFill;
  const delta = new Exact(actualSpot).minus(actualContract);
  if (!delta.isZero()) {
    plan(delta.gt(0) ? 'CONTRACT_HEDGE_GTC' : 'SPOT_HEDGE_GTC', delta.abs().toString(), delta.abs().toString(), gtcStatus);
  }
  assert.equal(repository.transition(strategy.id, ['EXECUTING'], 'HEDGED'), true);
  return { strategy: repository.getStrategy(strategy.id), orders: repository.listOrders(strategy.id) };
}

for (const mode of ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'] as const) {
  test(`uses actual base fills from legal repository records in ${mode}`, async (t) => {
    const read = await evidence();
    const seed = legalSeed(t, mode, '0.8', '0.8');
    assert.equal(read(seed.strategy, seed.orders), '0.8');
    assert.equal(seed.strategy.preflight.contractMarket.contractSize, '0.001');
  });
}
test('accepts a fully filled canceled hedge GTC after residual conservation', async (t) => {
  const read = await evidence();
  for (const fills of [['1', '0.6'], ['0.6', '1']] as const) {
    const seed = legalSeed(t, 'CONCURRENT', fills[0], fills[1], 'canceled');
    assert.equal(read(seed.strategy, seed.orders), '1');
  }
});
test('uses base fills rather than the Bitget quote budget or contract units', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'CONCURRENT', '0.8', '0.8', 'closed', 'legacy');
  assert.equal(read(seed.strategy, seed.orders), '0.8');
  assert.equal(seed.orders[0]?.snapshot?.quantityBasis, 'quote');
});
test('accepts the protected Bitget FOK order and rejects a GTC order in its place', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'SPOT_FIRST', '1', '1', 'closed', 'protected');
  assert.equal(read(seed.strategy, seed.orders), '1');
  const [spot, ...others] = seed.orders;
  rejected(read, { ...seed, orders: [{ ...spot!, request: { ...spot!.request, timeInForce: 'GTC' } }, ...others] }, /role\.type/u);
});
test('reconciles a tiny GTC residual and more than 40 significant base digits exactly', async (t) => {
  const read = await evidence();
  const quantity = '12345678901234567890123456789012345678901234567890.00000000000000000002';
  const seed = legalSeed(t, 'CONCURRENT', quantity,
    '12345678901234567890123456789012345678901234567890.00000000000000000001', 'closed', false, quantity);
  assert.equal(read(seed.strategy, seed.orders), quantity);
});

test('passes canonical local evidence beyond the stored scalar length to loop progress', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'CONCURRENT', '1e10000', '1e10000', 'closed', false, '1e10000');
  const completed = read(seed.strategy, seed.orders);
  assert.equal(completed, `1${'0'.repeat(10_000)}`);
  const { calculateLoopProgress } = await import('../../src/domain/hedge-loop.js');
  const progress = calculateLoopProgress('1', '1', [completed]);
  assert.equal(progress.completedBaseQuantity, completed);
  assert.equal(progress.excessBaseQuantity, '9'.repeat(10_000));
  assert.equal(progress.nextRequestedBaseQuantity, null);
});

test('blocks canonical evidence beyond the established rendering cap with field evidence', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'CONCURRENT', '1e1000000', '1e1000000', 'closed', false, '1e1000000');
  rejected(read, seed, /width/u);
});

test('retains bounded exact diagnosis for synthetic GTC request corruption at the rendering cap', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'CONCURRENT', '1e1000000', '0', 'closed', false, '1e1000000');
  const gtc = seed.orders[2]!;
  // Direct construction below intentionally violates the reconciled GTC request.
  rejected(read, { ...seed, orders: [...seed.orders.slice(0, 2), {
    ...gtc, request: { ...gtc.request, baseQuantity: '2e1000000' }
  }] }, /request/u);
});

test('preserves long expected quantities in the integrity error evidence', async (t) => {
  const read = await evidence();
  const amount = '9'.repeat(2100);
  const seed = legalSeed(t, 'CONCURRENT', amount, '0', 'closed', false, amount);
  const gtc = seed.orders[2]!;
  assert.equal(read(seed.strategy, seed.orders), amount);
  assert.throws(() => read(seed.strategy, [...seed.orders.slice(0, 2), {
    ...gtc, request: { ...gtc.request, baseQuantity: '1' }
  }]), (error) => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'STORAGE_RECORD_INVALID');
    assert.equal('field' in error.detail.subject && error.detail.subject.field, 'gtc.request.baseQuantity');
    assert.ok(error.detail.evidence?.message.includes('9'.repeat(2099)));
    return true;
  });
});

function rejected(read: Awaited<ReturnType<typeof evidence>>, seed: Seed, field: RegExp): void {
  assert.throws(() => read(seed.strategy, seed.orders), (error) => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'STORAGE_RECORD_INVALID');
    assert.equal(error.detail.phase, 'storage');
    assert.match('field' in error.detail.subject ? error.detail.subject.field ?? '' : '', field);
    assert.ok(error.detail.expected);
    assert.notEqual(error.detail.actual, undefined);
    return true;
  });
}

test('rejects synthetic corruption of a claimed HEDGED strategy and its order facts', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t);
  // Every mutation below is a corruption fixture, never a legitimate repository transition.
  rejected(read, { ...seed, strategy: { ...seed.strategy, state: 'WAITING_HEDGE' } }, /state/u);
  rejected(read, { ...seed, strategy: { ...seed.strategy, failureCode: 'NO_FILL' } }, /failure/u);
  rejected(read, { ...seed, orders: [] }, /roles/u);
  const mutateFirst = (change: Partial<StrategyOrderRecord>) => ({ ...seed, orders: [{ ...seed.orders[0]!, ...change }, seed.orders[1]!] });
  rejected(read, mutateFirst({ role: 'CONTRACT_MARKET' }), /roles/u);
  rejected(read, mutateFirst({ strategyId: 'other-child' }), /strategyId/u);
  rejected(read, mutateFirst({ status: 'open', snapshot: { ...seed.orders[0]!.snapshot!, status: 'open' } }), /status/u);
  rejected(read, mutateFirst({ snapshot: null }), /snapshot/u);
  rejected(read, mutateFirst({ submissionDisposition: 'SUBMISSION_UNCERTAIN' }), /submission/u);
  rejected(read, mutateFirst({ status: 'rejected', snapshot: { ...seed.orders[0]!.snapshot!, status: 'rejected' } }), /status/u);
  rejected(read, mutateFirst({ snapshot: { ...seed.orders[0]!.snapshot!, filledBaseQuantity: '0.6', remainingBaseQuantity: '0.4' } as BaseOrderSnapshot }), /total/u);
  rejected(read, { ...seed, orders: seed.orders.map((order) => ({ ...order, snapshot: { ...order.snapshot!, filledBaseQuantity: '0', remainingBaseQuantity: '1' } as BaseOrderSnapshot })) }, /total/u);
});
test('rejects synthetic GTC role, amount, conservation and terminal contradictions', async (t) => {
  const read = await evidence();
  const seed = legalSeed(t, 'CONCURRENT', '1', '0.6');
  const gtc = seed.orders[2]!;
  const mutated = (change: Partial<StrategyOrderRecord>): Seed => ({ ...seed, orders: [...seed.orders.slice(0, 2), { ...gtc, ...change }] });
  rejected(read, mutated({ role: 'SPOT_HEDGE_GTC' }), /role/u);
  rejected(read, mutated({ request: { ...gtc.request, baseQuantity: '0.5' } }), /request/u);
  rejected(read, mutated({ status: 'canceled', snapshot: { ...gtc.snapshot!, status: 'canceled', filledBaseQuantity: '0.3', remainingBaseQuantity: '0.1' } as BaseOrderSnapshot }), /gtc/u);
  rejected(read, mutated({ snapshot: { ...gtc.snapshot!, remainingBaseQuantity: '0.1' } as BaseOrderSnapshot }), /gtc/u);
  rejected(read, mutated({ status: 'open', snapshot: { ...gtc.snapshot!, status: 'open' } }), /status/u);
});
