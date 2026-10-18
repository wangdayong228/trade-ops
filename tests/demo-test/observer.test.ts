import assert from 'node:assert/strict';
import test from 'node:test';
const modulePath = '../../src/demo-test/observer.js';

test('raw OKX quantities are contracts, Bitget mix quantities already base, fees retain signs', async () => {
  const { decodeFill } = await import(modulePath);
  const market = { kind: 'swap', marketId: 'ETH-USDT-SWAP', contractSize: '0.001' };
  const okx = decodeFill('okx', market, { billId: 'b', tradeId: 't', ordId: 'o', instId: market.marketId, side: 'sell', fillSz: '600', fillPx: '100', feeCcy: 'USDT', fee: '-0.02' });
  assert.equal(okx.base, '0.6'); assert.equal(okx.quote, '60'); assert.equal(okx.fees[0].delta, '-0.02');
  const bitget = decodeFill('bitget', { ...market, marketId: 'ETHUSDT' }, { tradeId: 't', orderId: 'o', symbol: 'ETHUSDT', side: 'sell', baseVolume: '0.6', quoteVolume: '60', feeDetail: [{ feeCoin: 'USDT', totalFee: '0.01', deduction: 'no' }] });
  assert.equal(bitget.base, '0.6'); assert.equal(bitget.fees[0].delta, '0.01');
  assert.throws(() => decodeFill('okx', market, { fillSz: '600' }), /check failed/);
});

test('pagination reads beyond a full page and blocks nonadvancing cursors or conflicting duplicates', async () => {
  const { readPages } = await import(modulePath);
  let calls = 0;
  const all = await readPages(async (cursor: string | undefined) => { calls++; return cursor === undefined ? [{ id: '2', value: 'a' }, { id: '1', value: 'b' }] : []; }, (r: { id: string }) => r.id, 2);
  assert.equal(all.length, 2); assert.equal(calls, 2);
  await assert.rejects(readPages(async () => [{ id: '2' }, { id: '1' }], (r: { id: string }) => r.id, 2), /cursor|duplicate/);
});
