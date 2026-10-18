import assert from 'node:assert/strict';
import test from 'node:test';
const modulePath = '../../src/demo-test/observer.js';

for (const spotId of ['bitget', 'okx'] as const) test(`raw read-only observer verifies both original legs with ${spotId} spot`, async () => {
  const { DemoObserver } = await import(modulePath);
  const contractId = spotId === 'okx' ? 'bitget' : 'okx';
  const requests: string[] = [];
  const market = (id: string, kind: string) => ({ id: id === 'bitget' ? 'ETHUSDT' : kind === 'spot' ? 'ETH-USDT' : 'ETH-USDT-SWAP', base: 'ETH', quote: 'USDT', settle: kind === 'swap' ? 'USDT' : undefined, active: true, spot: kind === 'spot', swap: kind === 'swap', linear: kind === 'swap', contractSize: kind === 'swap' ? '0.001' : '1' });
  const clients = Object.fromEntries(['bitget', 'okx'].map(id => [id, {
    async loadMarkets() { return { 'ETH/USDT': market(id, 'spot'), 'ETH/USDT:USDT': market(id, 'swap') }; },
    async request(path: string, _api: unknown, method: string, params: Record<string, string>) {
      assert.equal(method, 'GET'); requests.push(`${id}:${path}`);
      const kind = id === spotId ? 'spot' : 'swap', m = market(id, kind), orderId = id === spotId ? '1' : '2', cid = `cid-${id}`;
      let data: unknown;
      if (path.endsWith('fills') || path.endsWith('fills-history')) {
        assert.equal(params.orderId ?? params.ordId, orderId);
        const fill = id === 'okx' ? { billId: 'bill1', tradeId: 'trade1', ordId: orderId, instId: m.id, side: kind === 'spot' ? 'buy' : 'sell', fillSz: kind === 'spot' ? '0.6' : '600', fillPx: '100', feeCcy: 'USDT', fee: '-0.01' } : { tradeId: 'trade1', orderId, symbol: m.id, side: kind === 'spot' ? 'buy' : 'sell', ...(kind === 'spot' ? { size: '0.6', amount: '60', feeDetail: { deduction: 'no', feeCoin: 'USDT', totalFee: '-0.01' } } : { baseVolume: '0.6', quoteVolume: '60', feeDetail: [{ deduction: 'no', feeCoin: 'USDT', totalFee: '-0.01' }] }) };
        data = id === 'bitget' && kind === 'swap' ? { fillList: [fill], endId: 'trade1' } : [fill];
      } else {
        const raw = id === 'okx' ? { ordId: orderId, clOrdId: cid, instId: m.id, side: kind === 'spot' ? 'buy' : 'sell', ordType: 'market', state: 'filled', accFillSz: kind === 'spot' ? '0.6' : '600', posSide: 'short' } : { orderId, clientOid: cid, symbol: m.id, side: kind === 'spot' ? 'buy' : 'sell', orderType: 'market', ...(kind === 'spot' ? { status: 'filled' } : { state: 'filled', tradeSide: 'open', posSide: 'short' }), baseVolume: '0.6' };
        data = id === 'bitget' && kind === 'swap' ? raw : [raw];
      }
      return { code: id === 'okx' ? '0' : '00000', data };
    }
  }]));
  const observer = new DemoObserver(clients);
  const local = { id: 'original', state: 'HEDGED', spotMarket: { marketId: market(spotId, 'spot').id, contractSize: '1' }, contractMarket: { marketId: market(contractId, 'swap').id, contractSize: '0.001' }, orders: [{ exchangeId: spotId, exchangeOrderId: '1', clientOrderId: `cid-${spotId}`, request: { symbol: 'ETH/USDT', kind: 'spot' } }, { exchangeId: contractId, exchangeOrderId: '2', clientOrderId: `cid-${contractId}`, request: { symbol: 'ETH/USDT', kind: 'swap' } }] };
  const result = await observer.observeOrders(local);
  assert.deepEqual(result.map((r: { filledBase: string }) => r.filledBase), ['0.6', '0.6']);
  assert.ok(result.every((r: { fills: unknown[] }) => r.fills.length === 1));
  assert.equal(requests.length, 4);
});
