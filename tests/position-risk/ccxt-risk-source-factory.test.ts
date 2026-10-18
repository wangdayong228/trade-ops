import assert from 'node:assert/strict';
import test from 'node:test';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import { createCcxtRiskSources } from '../../src/position-risk/ccxt-risk-source-factory.js';
for(const environment of ['production','demo'] as const) test(`${environment}: six raw GET bindings use only CCXT and injected transport without market discovery`,async()=>{
 const calls:{method:string;path:string;query:string}[]=[];
 const env:NodeJS.ProcessEnv=environment==='demo'?{...SYNTHETIC_DEMO_ENV}:{TRADING_EXCHANGES:'bitget,okx'};
 for(const exchange of ['BITGET','OKX']) for(const key of ['API_KEY','SECRET','PASSWORD'])env[`TRADING_${exchange}_${key}`]=`synthetic-${exchange}-${key}`;
 const sources=createCcxtRiskSources(env,async(input,init)=>{
   const url=new URL(String(input));
   const header=url.pathname.includes('/v2/')?'paptrading':'x-simulated-trading';
   assert.equal(new Headers(init?.headers).get(header),environment==='demo'?'1':null);
   calls.push({method:init?.method??'',path:url.pathname,query:url.search});
   return new Response(JSON.stringify({code:url.pathname.includes('/v2/')?'00000':'0',msg:'',data:[]}));
 });
 assert.deepEqual(sources.map(s=>s.accountAlias),environment==='demo'?['demo-bitget','demo-okx']:['bitget','okx']);
 assert.equal(sources.length,2);assert.equal(calls.length,0);
 for(const source of sources)for(const part of source.exchangeId==='bitget'?['positions','pools','adl'] as const:['settings','positions','pools'] as const){
   const r=await source.read(part,{generation:3,signal:new AbortController().signal,deadlineMonoMs:performance.now()+5000});
   assert.equal(r.generation,3);assert.ok(r.finishedAtMs>=r.startedAtMs);
 }
 assert.deepEqual(calls.map(x=>[x.method,x.path]),[
 ['GET','/api/v2/mix/position/all-position'],['GET','/api/v2/mix/account/accounts'],['GET','/api/v2/mix/position/adlRank'],
 ['GET','/api/v5/account/config'],['GET','/api/v5/account/positions'],['GET','/api/v5/account/balance']]);
 assert.ok(calls.slice(0,3).every(x=>x.query==='?productType=USDT-FUTURES'));
 assert.equal(calls[4]?.query,'?instType=SWAP');
});
