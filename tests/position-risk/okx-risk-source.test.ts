import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { OkxRiskSource } from '../../src/position-risk/okx-risk-source.js';
import { okxRawReads, rawRead, OKX_POSITION } from '../support/position-risk-fixtures.js';
test('net negative positions become short contracts and retain raw ratios',()=>{
 const o=normalizeRiskReads(okxRawReads());const p=o.subjects.find(x=>x.scope==='POSITION');
 assert.equal(p?.side,'short');assert.equal(p?.quantity,'2');assert.equal(p?.quantityUnit,'contracts');
 assert.equal(p?.metrics.find(x=>x.ruleId==='OKX_ADL')?.rawValue,'5');
 assert.equal(o.subjects.find(x=>x.scope==='POOL')?.metrics[0]?.rawValue,'1.4');
});
test('two cross instruments share one real pool; account levels select correct raw source',()=>{
 for(const acctLv of ['2','3','4']){
   const reads=okxRawReads({},acctLv);reads[1]=rawRead('okx','positions',[OKX_POSITION,{...OKX_POSITION,instId:'ETH-USDT-SWAP'}]);
   const o=normalizeRiskReads(reads),pools=o.subjects.filter(x=>x.scope==='POOL');
   assert.equal(pools.length,1);assert.equal(pools[0]?.metrics[0]?.rawValue,acctLv==='2'?'1.4':'1.1');
   assert.equal(o.subjects.filter(x=>x.scope==='POSITION').length,2);
 }
});
test('isolated margin is independent of cross pool; empty liquidation is unavailable',()=>{
 const o=normalizeRiskReads(okxRawReads({mgnMode:'isolated',mgnRatio:'0',liqPx:''}));
 const p=o.subjects.find(x=>x.scope==='POSITION');
 assert.equal(p?.metrics.find(x=>x.ruleId==='OKX_MARGIN')?.rawValue,'0');
 assert.equal(p?.metrics.find(x=>x.ruleId==='LIQUIDATION')?.state,'UNAVAILABLE');
 assert.equal(o.subjects.filter(x=>x.scope==='POOL').length,1);
});
test('invalid levels, missing strings and mode mismatch cannot be interpreted as zero risk',()=>{
 for(const adl of ['-1','6','2.5','',null,5]){
   const o=normalizeRiskReads(okxRawReads({adl}));assert.notEqual(o.subjects.find(x=>x.scope==='POSITION')?.metrics.find(x=>x.ruleId==='OKX_ADL')?.state,'VALID');
 }
 for(const acctLv of ['1','unknown']) assert.equal(normalizeRiskReads(okxRawReads({},acctLv)).completePositions,false);
 const reads=okxRawReads({posSide:'long',pos:'-2'});reads[0]=rawRead('okx','settings',[{acctLv:'2',posMode:'long_short_mode'}]);
 assert.equal(normalizeRiskReads(reads).completePositions,false);
});
test('zero mmr and empty raw ratio is not applicable and cannot masquerade as valid ratio',()=>{
 const reads=okxRawReads({},'3');reads[2]=rawRead('okx','pools',[{mgnRatio:'',mmr:'0',details:[]}]);
 assert.equal(normalizeRiskReads(reads).subjects.find(x=>x.scope==='POOL')?.metrics[0]?.state,'NOT_APPLICABLE');
});
test('partial source failure retains other valid metrics but not pool health or absence',()=>{
 const reads=okxRawReads();reads[2]={...reads[2]!,failure:'synthetic balance timeout',response:null};
 const o=normalizeRiskReads(reads);assert.equal(o.subjects.find(x=>x.scope==='POSITION')?.metrics.find(x=>x.ruleId==='OKX_ADL')?.state,'VALID');
 assert.notEqual(o.subjects.find(x=>x.scope==='POOL')?.metrics[0]?.state,'VALID');
 reads[1]={...reads[1]!,response:{code:'0',data:[],hasMore:true}};assert.equal(normalizeRiskReads(reads).completePositions,false);
});
test('mixed accounts, generations and rounds beyond 15 seconds are rejected',()=>{
 for(const change of [{accountAlias:'another'},{generation:2},{finishedAtMs:1700000016000}]){
   const reads=okxRawReads();reads[1]={...reads[1]!,...change};assert.throws(()=>normalizeRiskReads(reads),/观察.*(账户|轮次|跨度)/);
 }
});
test('OKX ADL is part of positions and never causes an extra request',async()=>{
 let calls=0;const read=async()=>{calls++;return {}};
 const source=new OkxRiskSource({privateGetAccountConfig:read,privateGetAccountPositions:read,privateGetAccountBalance:read});
 await assert.rejects(source.read('adl',{generation:1,signal:new AbortController().signal,deadlineMonoMs:100}),/adl.*settings.*positions.*pools/);assert.equal(calls,0);
});
test('duplicate position identities invalidate the affected metrics and numeric account modes are rejected',()=>{
 const reads=okxRawReads();reads[1]=rawRead('okx','positions',[OKX_POSITION,{...OKX_POSITION,adl:'0',liqPx:'300'}]);const o=normalizeRiskReads(reads);
 assert.ok(o.subjects.filter(s=>s.scope==='POSITION').flatMap(s=>s.metrics).every(m=>m.state!=='VALID'));
 reads[0]=rawRead('okx','settings',[{acctLv:2,posMode:'net_mode'}]);assert.equal(normalizeRiskReads(reads).accountMode,null);
});
