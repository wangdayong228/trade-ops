import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import { evaluateRisk, type AlertState } from '../../src/position-risk/risk-evaluator.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { normalizeRiskReads, type RiskObservation, type RiskRuleId } from '../../src/position-risk/risk-observation.js';
import { bitgetRawReads, okxRawReads, rawRead } from '../support/position-risk-fixtures.js';
function observation(rule:RiskRuleId,value:string,generation=1):RiskObservation{
 const reads=rule.startsWith('BITGET')?bitgetRawReads({marginMode:'isolated',marginRatio:value},{rank:value}):okxRawReads({mgnMode:'isolated',mgnRatio:value,adl:rule==='OKX_ADL'?value:'0'});
 if(rule==='LIQUIDATION')reads.splice(0,reads.length,...bitgetRawReads({liquidationPrice:value,markPrice:'1'},{rank:'0'}));
 const o=normalizeRiskReads(reads),now=o.observedAtMs+generation*10000;return {...o,generation,observedAtMs:now,subjects:o.subjects.filter(s=>s.scope==='POSITION').map(s=>({...s,metrics:s.metrics.filter(m=>m.ruleId===rule).map(m=>({...m,observedAtMs:now,requestFinishedAtMs:now}))}))};
}
function states(previous:readonly AlertState[],o:RiskObservation){return evaluateRisk(previous,o,policy).map(t=>t.state);}
test('every threshold uses exact inclusive opening and respects each exchange direction',()=>{
 const cases:Record<RiskRuleId,readonly [string,string|null][]>={
 BITGET_ISOLATED_MARGIN:[['0.79999999999999999999999999999999999999999999999',null],['0.8','WARNING'],['0.94999999999999999999999999999999999999999999999','WARNING'],['0.95','CRITICAL']],
 OKX_MARGIN:[['1.50000000000000000000000000000000000000000000001',null],['1.5','WARNING'],['1.20000000000000000000000000000000000000000000001','WARNING'],['1.2','CRITICAL'],['0','CRITICAL'],['-1','CRITICAL']],
 LIQUIDATION:[['0.89999999999999999999999999999999999999999999999',null],['0.9','WARNING'],['0.96999999999999999999999999999999999999999999999','WARNING'],['0.97','CRITICAL'],['1.1','CRITICAL']],
 BITGET_ADL:[['0.79999999999999999999999999999999999999999999999',null],['0.8','WARNING'],['0.95','CRITICAL'],['1','CRITICAL']],
 OKX_ADL:[['0',null],['3',null],['4','WARNING'],['5','CRITICAL']]
 };
 for(const [rule,casesForRule]of Object.entries(cases))for(const [value,severity]of casesForRule){
   const result=evaluateRisk([],observation(rule as RiskRuleId,value),policy);
   assert.equal(result[0]?.state.severity??null,severity,`${rule}=${value}`);
 }
});
test('long 100/90 and short 90/100 independently match hand calculated q=0.9',()=>{
 for(const [holdSide,markPrice,liquidationPrice]of [['long','100','90'],['short','90','100']]){
   const o=normalizeRiskReads(bitgetRawReads({holdSide,markPrice,liquidationPrice},{holdSide,rank:'0'}));
   assert.equal(evaluateRisk([],o,policy).find(t=>t.state.ruleId==='LIQUIDATION')?.state.severity,'WARNING');
 }
});
test('cross multiplication preserves more than 40 significant digits without changing global Decimal',()=>{
 const precision=Decimal.precision;
 const o=normalizeRiskReads(bitgetRawReads({markPrice:'100000000000000000000000000000000000000000000000001',liquidationPrice:'90000000000000000000000000000000000000000000000000.8'},{rank:'0'}));
 assert.equal(evaluateRisk([],o,policy).length,0);assert.equal(Decimal.precision,precision);
});
test('critical downgrade and full recovery require two distinct continuous trusted rounds',()=>{
 for(const rule of ['BITGET_ISOLATED_MARGIN','OKX_MARGIN','LIQUIDATION','BITGET_ADL','OKX_ADL'] as const){
   const v=rule==='OKX_MARGIN'?['1.1','1.4','1.8']:rule==='OKX_ADL'?['5','3','2']:['0.98','0.89','0.7'];
   let previous=states([],observation(rule,v[0]!,1));const id=previous[0]!.id;
   previous=states(previous,observation(rule,v[1]!,2));assert.equal(previous[0]?.severity,'CRITICAL');
   const downgrade=evaluateRisk(previous,observation(rule,v[1]!,3),policy);assert.equal(downgrade[0]?.kind,'DOWNGRADE');
   previous=downgrade.map(t=>t.state);previous=states(previous,observation(rule,v[2]!,4));
   const end=evaluateRisk(previous,observation(rule,v[2]!,5),policy);assert.equal(end[0]?.kind,'END');assert.equal(end[0]?.endReason,'THRESHOLD_CLEAR');assert.equal(end[0]?.state.id,id);
 }
});
test('changing recovery basis resets count instead of turning downgrade into clear',()=>{
 let previous=states([],observation('OKX_MARGIN','1.1',1));previous=states(previous,observation('OKX_MARGIN','1.4',2));
 const result=evaluateRisk(previous,observation('OKX_MARGIN','1.8',3),policy);assert.equal(result[0]?.state.active,true);assert.equal(result[0]?.state.recoveryCount,1);
 assert.equal(evaluateRisk(result.map(t=>t.state),observation('OKX_MARGIN','1.8',4),policy)[0]?.kind,'END');
});
test('failed samples, skipped generations, stale data and restart cannot accumulate recovery',()=>{
 for(const interruption of ['missing','skip','stale','restart']){
  let previous=states([],observation('OKX_MARGIN','1.1',1));previous=states(previous,observation('OKX_MARGIN','1.8',2));
  let bad=observation('OKX_MARGIN','1.8',3);
  if(interruption==='missing')bad={...bad,subjects:bad.subjects.map(s=>({...s,metrics:s.metrics.map(m=>({...m,state:'UNAVAILABLE' as const}))}))};
  if(interruption==='stale')bad={...bad,observedAtMs:bad.observedAtMs+120000};
  if(interruption==='restart')previous=previous.map(s=>({...s,recoveryCount:0,recoveryTarget:null,lastGeneration:0}));
  if(interruption==='skip')bad={...bad,generation:4};
  const result=evaluateRisk(previous,bad,policy);assert.equal(result[0]?.state.active,true,interruption);
 }
});
test('duplicate generation changes neither revision nor recovery counters',()=>{
 const previous=states([],observation('OKX_MARGIN','1.1',1));assert.deepEqual(evaluateRisk(previous,observation('OKX_MARGIN','1.8',1),policy),[]);
});
test('account mode changes cannot manufacture absence or threshold recovery',()=>{
 const initial=normalizeRiskReads(okxRawReads());let previous=states([],initial);
 const reads=okxRawReads({pos:'2',posSide:'long'});reads[0]=rawRead('okx','settings',[{acctLv:'2',posMode:'long_short_mode'}]);
 const changed=normalizeRiskReads(reads);previous=states(previous,{...changed,generation:2});
 const result=evaluateRisk(previous,{...changed,generation:3},policy);
 assert.ok(result.filter(t=>t.state.id===previous.find(s=>s.ruleId==='LIQUIDATION')?.id).every(t=>t.state.active));
});
test('absence only ends positions after two complete rounds, and never ends pools',()=>{
 const o=normalizeRiskReads(okxRawReads());let previous=states([],o);assert.ok(previous.some(s=>s.subjectScope==='POOL'));
 const empty={...o,generation:2,subjects:o.subjects.filter(s=>s.scope==='POOL')};
 previous=states(previous,empty);assert.ok(previous.filter(s=>s.subjectScope==='POSITION').every(s=>s.active));
 const result=evaluateRisk(previous,{...empty,generation:3},policy);assert.ok(result.filter(t=>t.state.subjectScope==='POSITION').every(t=>t.kind==='END'&&t.endReason==='POSITION_ABSENT'));
 assert.equal(result.find(t=>t.state.subjectScope==='POOL')?.state.active,true);
 const incomplete=evaluateRisk(states([],o),{...empty,completePositions:false},policy);assert.ok(incomplete.every(t=>t.state.active&&t.state.recoveryCount===0));
});
test('Bitget no-estimated-liquidation ends explicitly; OKX empty liquidation cannot clear',()=>{
 for(const exchange of ['bitget','okx']){
  const read=()=>exchange==='bitget'?bitgetRawReads():okxRawReads();const initial=normalizeRiskReads(read());let previous=states([],initial);
  const reads=read();reads[1]=exchange==='bitget'?rawRead('bitget','positions',[{...((reads[1]!.response as {data:object[]}).data[0]),liquidationPrice:'0'}]):rawRead('okx','positions',[{...((reads[1]!.response as {data:object[]}).data[0]),liqPx:''}]);
  const o=normalizeRiskReads(reads);previous=states(previous,{...o,generation:2});const result=evaluateRisk(previous,{...o,generation:3},policy).find(t=>t.state.ruleId==='LIQUIDATION');
  assert.equal(result?.state.active,exchange==='okx');if(exchange==='bitget')assert.equal(result?.endReason,'NO_ESTIMATED_LIQUIDATION');
 }
});
test('fresh timestamps alone do not change notification revision; invalidity and rule changes do',()=>{
 const first=states([],observation('OKX_MARGIN','1.1',1));
 const second=evaluateRisk(first,observation('OKX_MARGIN','1.1',2),policy)[0]!;assert.equal(second.state.revision,first[0]!.revision);
 const changed=evaluateRisk([second.state],observation('OKX_MARGIN','1.1',3),{...policy,version:'new'})[0]!;
 assert.equal(changed.state.businessKey,first[0]!.businessKey);assert.equal(changed.state.revision,first[0]!.revision+1);
});
test('safe margin never suppresses an independent high ADL alert',()=>{
 const o=normalizeRiskReads(okxRawReads({mgnMode:'isolated',mgnRatio:'5',liqPx:'200',adl:'5'}));
 assert.equal(evaluateRisk([],o,policy).filter(t=>t.state.subjectScope==='POSITION').map(t=>t.state.ruleId).join(','),'OKX_ADL');
});
test('a threshold version change requires two recovery samples under the new version',()=>{
 let previous=states([],observation('OKX_MARGIN','1.1',1));previous=states(previous,observation('OKX_MARGIN','1.8',2));
 const changed={...policy,version:'new-threshold-version'};const first=evaluateRisk(previous,observation('OKX_MARGIN','1.8',3),changed)[0]!;
 assert.equal(first.state.active,true);assert.equal(first.state.recoveryCount,1);assert.equal(evaluateRisk([first.state],observation('OKX_MARGIN','1.8',4),changed)[0]?.kind,'END');
});
