import assert from 'node:assert/strict';
import test from 'node:test';
const modulePath = '../../src/demo-test/accounting.js';

function fixture() {
  const market = { marketId: 'ETH-USDT-SWAP', contractSize: '0.001' };
  const orders = [
    { role: 'SPOT_MARKET', exchangeId: 'bitget', clientOrderId: 's', exchangeOrderId: '1', request: { kind: 'spot', side: 'buy', type: 'limit', baseQuantity: '1', price: '100.5', timeInForce: 'FOK' }, snapshot: { status: 'closed', filledBaseQuantity: '1' } },
    { role: 'CONTRACT_MARKET', exchangeId: 'okx', clientOrderId: 'c', exchangeOrderId: '2', request: { kind: 'swap', side: 'sell', type: 'market', baseQuantity: '0.6' }, snapshot: { status: 'closed', filledBaseQuantity: '0.6' } },
    { role: 'CONTRACT_HEDGE_GTC', exchangeId: 'okx', clientOrderId: 'g', exchangeOrderId: '3', request: { kind: 'swap', side: 'sell', type: 'limit', baseQuantity: '0.4', price: '100' }, snapshot: { status: 'closed', filledBaseQuantity: '0.4' } }
  ];
  const local = { id: 'task', state: 'HEDGED', spotMarket: { marketId: 'ETHUSDT', contractSize: '1' }, contractMarket: market, orders };
  const remote = orders.map((o, i) => ({ exchangeId: o.exchangeId, clientOrderId: o.clientOrderId, exchangeOrderId: o.exchangeOrderId, marketId: i === 0 ? 'ETHUSDT' : market.marketId, kind: o.request.kind, positionSide: i === 0 ? 'spot' : 'short', side: o.request.side, type: o.request.type, status: 'closed', filledBase: o.snapshot.filledBaseQuantity, fills: [{ id: `fill${i}`, exchangeId: o.exchangeId, kind: o.request.kind, orderId: o.exchangeOrderId, baseCurrency: 'ETH', base: o.snapshot.filledBaseQuantity, quote: String(Number(o.snapshot.filledBaseQuantity) * 100), fees: [{ currency: i === 0 ? 'ETH' : 'USDT', delta: i === 0 ? '-0.001' : '-0.02' }] }] }));
  const submissions = orders.map((o, i) => ({ exchangeId: o.exchangeId, clientOrderId: o.clientOrderId, marketId: i === 0 ? 'ETHUSDT' : market.marketId, side: o.request.side, type: o.request.type, positionSide: i === 0 ? null : 'short', quantity: ['1', '600', '400'][i], price: ['100.5', null, '100'][i] }));
  return { local, remote, submissions };
}

test('independent hand calculation checks 600+400 contracts, gross base and signed fees', async () => {
  const { auditCase } = await import(modulePath);
  const { local, remote, submissions } = fixture();
  assert.deepEqual(auditCase(local, remote, submissions).totals, { spotBase: '1', contractBase: '1', residualBase: '0' });
  remote[2]!.filledBase = '0.1'; remote[2]!.fills[0]!.base = '0.1';
  assert.throws(() => auditCase(local, remote, submissions), /filled|residual/);
});

test('duplicate POST, missing fill, wrong original ID and missing fees cannot pass', async () => {
  const { auditCase } = await import(modulePath);
  for (const mutation of [
    (f: ReturnType<typeof fixture>) => f.submissions.push(f.submissions[0]!),
    (f: ReturnType<typeof fixture>) => { f.remote[0]!.fills = []; },
    (f: ReturnType<typeof fixture>) => { f.remote[0]!.clientOrderId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.remote[0]!.fills[0]!.fees = []; }
  ]) {
    const f = fixture(); mutation(f);
    assert.throws(() => auditCase(f.local, f.remote, f.submissions), /submission|fill|identity|fees/);
  }
});

test('account audit distinguishes spot cash, swap cash, funding, fees and extra positions', async () => {
  const { auditAccount } = await import(modulePath);
  const f = fixture();
  const baseline = { wallets: { 'bitget:spot': { ETH: '2', USDT: '500' }, 'okx:cash': { USDT: '500' } }, positions: { bitget: { short: '0', long: '0' }, okx: { short: '0', long: '0' } }, openOrders: [], funding: [] };
  const final = { wallets: { 'bitget:spot': { ETH: '2.999', USDT: '400' }, 'okx:cash': { USDT: '500.06' } }, positions: { bitget: { short: '0', long: '0' }, okx: { short: '1', long: '0' } }, openOrders: [], funding: [{ id: 'fund1', exchangeId: 'okx', currency: 'USDT', delta: '0.1' }] };
  auditAccount(baseline, final, f.remote.flatMap(o => o.fills));
  final.positions.okx.long = '0.1';
  assert.throws(() => auditAccount(baseline, final, f.remote.flatMap(o => o.fills)), /position/);
  final.positions.okx.long = '0'; final.wallets['okx:cash'].USDT = '500.07';
  assert.throws(() => auditAccount(baseline, final, f.remote.flatMap(o => o.fills)), /cash/);
});

test('cash audit preserves tiny fills beside balances longer than global Decimal precision', async () => {
  const { auditAccount } = await import(modulePath);
  const baseline = { wallets: { 'okx:cash': { ETH: '123456789012345678901234567890123456789012345678901234567890.000000000000001', USDT: '100' } }, positions: { bitget: { short: '0', long: '0' }, okx: { short: '0', long: '0' } }, openOrders: [], funding: [] };
  const final = structuredClone(baseline);
  final.wallets['okx:cash'].ETH = '123456789012345678901234567890123456789012345678901234567890.000000000000003';
  final.wallets['okx:cash'].USDT = '99.9999999999999999999';
  auditAccount(baseline, final, [{ id: 'tiny', exchangeId: 'okx', kind: 'spot', orderId: 'o', baseCurrency: 'ETH', base: '0.000000000000002', quote: '0.0000000000000000001', fees: [{ currency: 'ETH', delta: '0' }] }]);
});

test('a contract sell must prove opening-short direction in both request and remote facts', async () => {
  const { auditCase } = await import(modulePath);
  const f = fixture();
  const submissions = f.submissions.map(s => ({ ...s, positionSide: 'net' }));
  assert.throws(() => auditCase(f.local, f.remote, submissions), /position side/);
});
