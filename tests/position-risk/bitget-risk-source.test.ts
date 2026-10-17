import assert from 'node:assert/strict';
import test from 'node:test';
import { BitgetRiskSource } from '../../src/position-risk/bitget-risk-source.js';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { bitgetRawReads, rawRead, BITGET_POSITION } from '../support/position-risk-fixtures.js';
const positions = (reads: ReturnType<typeof bitgetRawReads>) => normalizeRiskReads(reads).subjects.filter(x=>x.scope==='POSITION');
test('retains locked positions using total and keeps all three independent inputs',()=>{
  const [p]=positions(bitgetRawReads({marginMode:'isolated',marginRatio:'0.96'}));
  assert.equal(p?.quantity,'2'); assert.equal(p?.quantityUnit,'base');
  assert.equal(p?.metrics.find(x=>x.ruleId==='BITGET_ADL')?.rawValue,'0.95');
  assert.equal(p?.metrics.find(x=>x.ruleId==='BITGET_ISOLATED_MARGIN')?.rawValue,'0.96');
});
test('deferred cross margin field never creates a metric or source fault',()=>{
  const o=normalizeRiskReads(bitgetRawReads());
  assert.equal(o.completePositions,true);
  assert.ok(o.sourceStates.every(x=>x.state==='VALID'));
  assert.equal(o.subjects.flatMap(x=>x.metrics).some(x=>x.sourceField.includes('crossedRiskRate')),false);
  assert.equal(o.subjects[0]?.metrics.find(x=>x.ruleId==='LIQUIDATION')?.state,'VALID');
});
test('duplicate ADL identity or deprecated-only rank stays unknown while price remains usable',()=>{
  const reads=bitgetRawReads(); reads[2]=rawRead('bitget','adl',[
    {symbol:'BTCUSDT',marginCoin:'USDT',holdSide:'long',rank:'0.1'},
    {symbol:'BTCUSDT',marginCoin:'USDT',holdSide:'long',rank:'0.9'}]);
  assert.equal(positions(reads)[0]?.metrics.find(x=>x.ruleId==='BITGET_ADL')?.state,'INVALID');
  assert.equal(positions(reads)[0]?.metrics.find(x=>x.ruleId==='LIQUIDATION')?.state,'VALID');
  assert.equal(positions(bitgetRawReads({}, {rank:undefined}))[0]?.metrics.find(x=>x.ruleId==='BITGET_ADL')?.state,'UNAVAILABLE');
});
test('rank outside accepted subdomain is unsupported, zero is valid and never clamped',()=>{
  for(const [rank,state] of [['0','VALID'],['1','VALID'],['1.01','UNSUPPORTED'],['-0.1','UNSUPPORTED'],['NaN','INVALID']] as const){
    assert.equal(positions(bitgetRawReads({}, {rank}))[0]?.metrics.find(x=>x.ruleId==='BITGET_ADL')?.state,state);
  }
});
test('explicit nonpositive liquidation price has official not-applicable semantics only for Bitget',()=>{
  for(const liquidationPrice of ['0','-1']) assert.equal(positions(bitgetRawReads({liquidationPrice}))[0]?.metrics.find(x=>x.ruleId==='LIQUIDATION')?.state,'NOT_APPLICABLE');
  assert.equal(positions(bitgetRawReads({markPrice:'0'}))[0]?.metrics.find(x=>x.ruleId==='LIQUIDATION')?.state,'INVALID');
});
test('unsupported assets and malformed identities cannot prove position absence',()=>{
  for(const position of [{assetMode:'union'},{marginCoin:'USDC'},{holdSide:'unknown'},{posMode:'unknown'},{total:'-1'}]){
    const o=normalizeRiskReads(bitgetRawReads(position));
    assert.equal(o.completePositions,false); assert.ok(o.sourceStates.some(x=>x.state!=='VALID'));
  }
  const reads=bitgetRawReads();reads[0]=rawRead('bitget','pools',[{marginCoin:'USDT',assetMode:'union'}]);
  assert.equal(normalizeRiskReads(reads).completePositions,false);
  reads[1]=rawRead('bitget','positions',{list:[]});
  assert.equal(normalizeRiskReads(reads).completePositions,false);
});
test('two sides have different keys, but duplicate position keys invalidate completeness',()=>{
  const reads=bitgetRawReads(); reads[1]=rawRead('bitget','positions',[BITGET_POSITION,{...BITGET_POSITION,holdSide:'short'}]);
  const o=normalizeRiskReads(reads);assert.equal(o.completePositions,true);assert.equal(new Set(o.subjects.map(x=>x.key)).size,2);
  reads[1]=rawRead('bitget','positions',[BITGET_POSITION,BITGET_POSITION]);assert.equal(normalizeRiskReads(reads).completePositions,false);
});
test('unsupported part fails before any client access',async()=>{
  let calls=0;const read=async()=>{calls++;return {}};
  const source=new BitgetRiskSource({privateMixGetV2MixPositionAllPosition:read,privateMixGetV2MixAccountAccounts:read,privateMixGetV2MixPositionAdlRank:read});
  await assert.rejects(source.read('settings',{generation:1,signal:new AbortController().signal,deadlineMonoMs:100}),/settings.*positions.*pools.*adl/);
  assert.equal(calls,0);
});
test('duplicate position identities cannot supply a trusted liquidation or margin sample',()=>{
 const reads=bitgetRawReads();reads[1]=rawRead('bitget','positions',[BITGET_POSITION,BITGET_POSITION]);const o=normalizeRiskReads(reads);assert.ok(o.subjects.flatMap(s=>s.metrics).every(m=>m.state!=='VALID'));
});
