import assert from 'node:assert/strict';
import test from 'node:test';
import { bitget, okx } from 'ccxt';
import { configureCcxtEnvironment, assertCcxtRequestEnvironment } from '../../src/exchanges/ccxt-environment.js';
import { controlledCcxtFetch, CcxtRequestControl } from '../../src/exchanges/ccxt-request-control.js';
import { CcxtExchangeGateway } from '../../src/exchanges/ccxt-exchange-gateway.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';

for (const id of ['bitget', 'okx'] as const) {
  const header = id === 'bitget' ? 'PAPTRADING' : 'x-simulated-trading';
  const path = id === 'bitget' ? '/api/v2/spot/trade/place-order' : '/api/v5/trade/order';
  test(`${id}: invalid demo header and unknown paths fail before final transport`, async () => {
    for (const value of [undefined, '0', '2']) {
      let sends = 0;
      const send = controlledCcxtFetch({ exchangeId: id, accountAlias: `demo-${id}`, owner: 'TRADING', environment: 'demo', transport: async () => { sends++; return new Response('{}'); } });
      await assert.rejects(send(`https://synthetic.invalid${path}`, { method: 'POST', headers: value === undefined ? {} : { [header]: value } }), /environment|环境/);
      assert.equal(sends, 0);
    }
    assert.throws(() => assertCcxtRequestEnvironment(id, 'demo', 'https://synthetic.invalid/api/unknown', { headers: { [header]: '1' } }), /path|路径/);
    assert.throws(() => assertCcxtRequestEnvironment(id, 'production', `https://synthetic.invalid${path}`, { headers: { [header]: '1' } }), /environment|环境/);
  });

  for (const environment of ['demo','production'] as const) test(`${id}/${environment}: actual SDK signs private order/query requests once`, async () => {
    const calls: { path: string; method: string; headers: Headers; body: string }[] = [];
    const client = id === 'bitget' ? new bitget({ apiKey: 'synthetic-key', secret: 'synthetic-secret', password: 'synthetic-password', enableRateLimit: false }) : new okx({ apiKey: 'synthetic-key', secret: 'synthetic-secret', password: 'synthetic-password', enableRateLimit: false });
    configureCcxtEnvironment(client, environment);
    client.fetchImplementation = controlledCcxtFetch({ exchangeId: id, accountAlias: `demo-${id}`, owner: 'TRADING', environment, control: new CcxtRequestControl(), transport: async (input, init) => {
      calls.push({ path: new URL(String(input)).pathname, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ code: id === 'bitget' ? '00000' : '0', data: [], msg: '' }));
    } });
    const methods = id === 'bitget' ? [
      'privateSpotPostV2SpotTradePlaceOrder', 'privateMixPostV2MixOrderPlaceOrder',
      'privateSpotGetV2SpotTradeOrderInfo', 'privateMixGetV2MixOrderDetail',
      'privateSpotGetV2SpotTradeUnfilledOrders', 'privateMixGetV2MixOrderOrdersPending',
      'privateSpotGetV2SpotTradeHistoryOrders', 'privateMixGetV2MixOrderOrdersHistory',
      'privateSpotGetV2SpotAccountAssets', 'privateMixGetV2MixAccountAccount'
    ] : ['privatePostTradeOrder', 'privatePostTradeBatchOrders', 'privateGetTradeOrder', 'privateGetTradeOrdersPending', 'privateGetTradeOrdersHistory', 'privateGetAccountConfig', 'privateGetAccountLeverageInfo', 'privateGetAccountBalance'];
    for (const method of methods) {
      await (client as unknown as Record<string, (params: object) => Promise<unknown>>)[method]!({ clientOid: 'synthetic-client', clOrdId: 'synthetic-client', orderId: 'synthetic-remote', ordId: 'synthetic-remote', symbol: 'BTCUSDT', instId: 'BTC-USDT-SWAP', side: 'sell', tradeSide: 'open', posSide: 'short', size: '400', sz: '400', force: 'gtc', ordType: 'limit' });
    }
    assert.equal(calls.length, methods.length);
    for (const call of calls) {
      assert.equal(call.headers.get(header), environment==='demo'?'1':null);
      assert.ok(call.headers.get(id === 'bitget' ? 'access-sign' : 'ok-access-sign'));
    }
    assert.equal(calls.filter(call => call.method === 'POST').length, 2);
    assert.ok(calls[0]!.body.includes('synthetic-client'));
  });

  test(`${id}: real gateway factory configures sandbox before its first SDK operation`, async t => {
    const ctor = id === 'bitget' ? bitget : okx;
    const original = ctor.prototype.setSandboxMode;
    const settings: boolean[] = [];
    t.mock.method(ctor.prototype, 'setSandboxMode', function(this: bitget & okx, enabled: boolean) { settings.push(enabled); return original.call(this, enabled); });
    let sends = 0;
    t.mock.method(globalThis, 'fetch', async () => { sends++; throw new Error('synthetic transport stopped market discovery'); });
    const gateway = new CcxtExchangeGateway(id, undefined, SYNTHETIC_DEMO_ENV);
    assert.deepEqual(settings, [true]); assert.equal(sends, 0);
    await assert.rejects(gateway.loadMarket('BTC/USDT', 'spot'));
    assert.ok(sends > 0);
  });
}

test('registered public discovery is permitted; mutation and mismatched methods fail closed', () => {
 for (const [id,path] of [['bitget','/api/v2/spot/public/symbols'],['okx','/api/v5/public/instruments']] as const) {
  assert.doesNotThrow(() => assertCcxtRequestEnvironment(id, 'demo', `https://synthetic.invalid${path}`));
  assert.throws(() => assertCcxtRequestEnvironment(id, 'demo', `https://synthetic.invalid${path}`, {method:'POST'}), /path/);
 }
 assert.throws(() => assertCcxtRequestEnvironment('okx','demo','https://synthetic.invalid/api/v5/account/set-leverage',{method:'POST',headers:{'x-simulated-trading':'1'}}), /path/);
});

for(const id of ['bitget','okx'] as const)test(`${id}: pinned SDK does not retry a rejected create POST internally`,async()=>{
 let posts=0;
 const options={apiKey:'synthetic-key',secret:'synthetic-secret',password:'synthetic-password',enableRateLimit:false,options:{maxRetriesOnFailure:0}};
 const client=id==='bitget'?new bitget(options):new okx(options);configureCcxtEnvironment(client,'demo');
 client.fetchImplementation=controlledCcxtFetch({exchangeId:id,environment:'demo',accountAlias:`demo-${id}`,owner:'TRADING',transport:async(_input,init)=>{assert.equal(init?.method,'POST');posts++;return new Response('synthetic upstream unavailable',{status:503});}});
 await assert.rejects(id==='bitget'?(client as bitget).privateSpotPostV2SpotTradePlaceOrder({clientOid:'synthetic-original'}):(client as okx).privatePostTradeOrder({clOrdId:'synthetic-original'}),/503|unavailable/);
 assert.equal(posts,1);
});
