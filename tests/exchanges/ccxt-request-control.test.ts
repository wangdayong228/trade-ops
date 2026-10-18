import assert from 'node:assert/strict';
import test from 'node:test';
import { bitget } from 'ccxt';
import { CcxtRequestControl,controlledCcxtFetch,withCcxtReadContext,type RequestIdentity } from '../../src/exchanges/ccxt-request-control.js';
import { FakeRiskClock,flushRiskTasks } from '../support/fake-risk-clock.js';
const identity:RequestIdentity={exchangeId:'bitget',accountAlias:'same-uid',endpoint:'/api/v2/mix/position/all-position',owner:'RISK'};
test('risk starts are at least one second apart and release does not erase quota history',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),signal=new AbortController().signal;const starts:number[]=[];
 const release=await control.acquire(identity,signal);release();
 const next=control.acquire({...identity,endpoint:'/api/v2/mix/account/accounts'},signal).then(r=>{starts.push(clock.monoMs());r()});
 await flushRiskTasks();assert.deepEqual(starts,[]);await clock.advance(999);assert.deepEqual(starts,[]);await clock.advance(1);await next;assert.deepEqual(starts,[1000]);
});
test('queued trading reads get priority and share the endpoint budget across clients',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),signal=new AbortController().signal,order:string[]=[];
 for(let i=0;i<5;i++){const release=await control.acquire({...identity,owner:'TRADING'},signal);release();}
 const risk=control.acquire(identity,signal).then(r=>{order.push('risk');r()});
 const trade=control.acquire({...identity,owner:'TRADING'},signal).then(r=>{order.push('trade');r()});
 await flushRiskTasks();assert.deepEqual(order,[]);await clock.advance(1000);await Promise.all([risk,trade]);assert.deepEqual(order,['trade','risk']);
});
test('429 cooldown obeys longer Retry-After and defaults to sixty seconds, independently per source',async()=>{
 for(const retry of [null,'90']){
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),signal=new AbortController().signal;control.rateLimited(identity,retry);let started=false;
 const pending=control.acquire(identity,signal).then(r=>{started=true;r()});
 await clock.advance(retry?89999:59999);assert.equal(started,false);await clock.advance(1);await pending;assert.equal(started,true);
 }
});
test('public funding is an IP budget and cannot consume the private account quota',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),signal=new AbortController().signal;
 const r=await control.acquire({...identity,accountAlias:null,owner:'FUNDING',endpoint:'/api/v2/mix/market/history-fund-rate'},signal);r();
 const privateRelease=await control.acquire(identity,signal);privateRelease();assert.equal(clock.monoMs(),0);
});
test('canceled request waiting inside CCXT throttle never reaches injected transport',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),abort=new AbortController();let sends=0;
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r});
 const client=new bitget({apiKey:'synthetic-key',secret:'synthetic-secret',password:'synthetic-password',enableRateLimit:true,
 fetchImplementation:controlledCcxtFetch({...identity,clock,control,transport:async()=>{sends++;return new Response('{"code":"00000","data":[]}')}})});
 client.throttle=async()=>{await gate;};
 const result=withCcxtReadContext({generation:1,signal:abort.signal,deadlineMonoMs:5000},()=>client.privateMixGetV2MixPositionAllPosition({productType:'USDT-FUTURES'}));
 abort.abort(new Error('synthetic deadline expired'));release();await assert.rejects(result,/deadline|abort|截止/);assert.equal(sends,0);
});
test('deadline includes response body; a body ignoring abort keeps the real call occupied',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),abort=new AbortController();let finish!:()=>void;let settled=false;let transportSignal:AbortSignal|undefined;
 const gate=new Promise<void>(r=>{finish=r});
 const transport=controlledCcxtFetch({...identity,clock,control,transport:async(_url,init)=>{
  transportSignal=init?.signal??undefined;const response=new Response('{"code":"00000","data":[]}');response.text=async()=>{await gate;return '{"code":"00000","data":[]}';};return response;
 }});
 const pending=withCcxtReadContext({generation:1,signal:abort.signal,deadlineMonoMs:5000},()=>transport('https://synthetic.invalid/api/v2/mix/position/all-position',{signal:abort.signal}).then(r=>r.text())).finally(()=>{settled=true;});
 await flushRiskTasks();await clock.advance(5000);assert.equal(transportSignal?.aborted,true);assert.equal(settled,false);
 finish();await assert.rejects(pending,/deadline|abort|截止/);assert.equal(settled,true);
});
test('deadline during shared budget wait cancels before any outbound request',async()=>{
 const clock=new FakeRiskClock(),control=new CcxtRequestControl(clock),abort=new AbortController();let sends=0;
 control.rateLimited(identity,null);
 const transport=controlledCcxtFetch({...identity,clock,control,transport:async()=>{sends++;return new Response('{}')}});
 const pending=withCcxtReadContext({generation:1,signal:abort.signal,deadlineMonoMs:5000},()=>transport('https://synthetic.invalid/api/v2/mix/position/all-position',{method:'GET'}));
 const rejected=assert.rejects(pending,/截止/);await clock.advance(5000);await rejected;assert.equal(sends,0);
});

test('demo validation runs again after the budget wait immediately before transport', async () => {
 const headers = new Headers({ PAPTRADING: '1' }); let sends = 0;
 const control = new CcxtRequestControl();
 control.acquire = async () => { headers.delete('paptrading'); return () => {}; };
 const send = controlledCcxtFetch({ exchangeId: 'bitget', accountAlias: 'demo-bitget', owner: 'TRADING', environment: 'demo', control,
  transport: async () => { sends++; return new Response('{}'); } });
 await assert.rejects(send('https://synthetic.invalid/api/v2/mix/order/place-order', { method: 'POST', headers }), /paptrading/);
 assert.equal(sends, 0);
});

test('RISK rejects a POST carried by Request before transport', async()=>{
 let sends=0;
 const send=controlledCcxtFetch({...identity,transport:async()=>{sends++;return new Response('{}');}});
 await assert.rejects(send(new Request('https://synthetic.invalid/api/v2/mix/position/all-position',{method:'POST'})),/GET/);
 assert.equal(sends,0);
});

test('RISK method validation runs again after a budget wait',async()=>{
 let sends=0;const init:RequestInit={method:'GET'};const control=new CcxtRequestControl();
 control.acquire=async()=>{init.method='POST';return ()=>{};};
 const send=controlledCcxtFetch({...identity,control,transport:async()=>{sends++;return new Response('{}');}});
 await assert.rejects(send('https://synthetic.invalid/api/v2/mix/position/all-position',init),/GET/);assert.equal(sends,0);
});
