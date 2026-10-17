import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { PositionRiskMonitor } from '../../src/position-risk/position-risk-monitor.js';
import type { PositionRiskSource } from '../../src/position-risk/position-risk-source.js';
import type { RiskPart,ReadContext,RawRiskRead } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { bitgetRawReads,okxRawReads } from '../support/position-risk-fixtures.js';
import { FakeRiskClock,flushRiskTasks } from '../support/fake-risk-clock.js';
import { AuthenticationError } from 'ccxt';
function source(exchangeId:'bitget'|'okx',clock:FakeRiskClock,override?:(part:RiskPart,context:ReadContext)=>Promise<RawRiskRead>):PositionRiskSource{
 return {exchangeId,accountAlias:exchangeId,read:override??(async(part,ctx)=>{const reads=exchangeId==='bitget'?bitgetRawReads():okxRawReads();const r=reads.find(r=>r.part===part)!;return {...r,generation:ctx.generation,startedAtMs:clock.wallMs(),finishedAtMs:clock.wallMs()};})};
}
function fixture(sources:(clock:FakeRiskClock)=>PositionRiskSource[]){const clock=new FakeRiskClock(),db=new Database(':memory:');new SqliteStrategyRepository(db);const repo=new SqlitePositionRiskRepository(db,clock.wallMs,['bitget','okx']);const monitor=new PositionRiskMonitor({sources:sources(clock),repository:repo,policy,clock});return {clock,db,repo,monitor};}
test('one account round is non-reentrant and OKX settings must succeed before dependent requests',async()=>{
 const calls:RiskPart[]=[];const f=fixture(clock=>{const original=source('okx',clock);return [source('okx',clock,async(part,ctx)=>{calls.push(part);return original.read(part,ctx);})]});
 try{await Promise.all([f.monitor.runOnce('okx'),f.monitor.runOnce('okx')]);assert.equal(calls.filter(p=>p==='settings').length,1);assert.equal(calls[0],'settings');assert.equal(f.repo.readAlerts({limit:50}).items.length,3);}finally{await f.monitor.stop();f.db.close();}
});
test('an abort-ignoring source keeps its slot; late data cannot overwrite the next generation',async()=>{
 let release!:()=>void;let positionCalls=0;const gate=new Promise<void>(r=>{release=r});
 const f=fixture(clock=>{const normal=source('bitget',clock);return [source('bitget',clock,async(part,ctx)=>{
  if(part==='positions'){positionCalls++;await gate;}return normal.read(part,ctx);
 }),source('okx',clock)];});
 const first=f.monitor.runOnce('bitget');await flushRiskTasks();await f.clock.advance(5000);await first;
 assert.equal(positionCalls,1);await f.monitor.runOnce('bitget');assert.equal(positionCalls,1);
 await f.monitor.runOnce('okx');assert.equal(f.repo.readAlerts({limit:50,accountAlias:'okx'}).items.length,3);
 await f.clock.advance(120000);f.monitor.scanCoverage();assert.ok(f.repo.readAlerts({limit:100}).items.some(a=>a.ruleId==='COVERAGE'&&a.severity==='CRITICAL'));
 release();await flushRiskTasks();assert.equal(f.repo.readOverview({limit:100},f.clock.wallMs()).positions.items.filter(s=>s.exchangeId==='bitget').length,0);
 await f.monitor.runOnce('bitget');assert.equal(positionCalls,2);await f.monitor.stop();f.db.close();
});
test('monotonic staleness is unaffected by wall-clock rollback and stop waits for true completion',async()=>{
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r});let blocking=false;
 const f=fixture(clock=>{const normal=source('bitget',clock);return [source('bitget',clock,async(part,ctx)=>{if(blocking&&part==='positions')await gate;return normal.read(part,ctx);})]});
 await f.monitor.runOnce('bitget');f.clock.rollbackWall(3600000);await f.clock.advance(30000);f.monitor.scanCoverage();assert.ok(f.repo.readAlerts({limit:100}).items.some(a=>a.ruleId==='COVERAGE'));
 blocking=true;const round=f.monitor.runOnce('bitget');await flushRiskTasks();let stopped=false;const stop=f.monitor.stop().then(()=>{stopped=true;});await flushRiskTasks();assert.equal(stopped,false);
 release();await Promise.all([round,stop]);assert.equal(stopped,true);f.db.close();
});
test('authentication faults block only that source and do not retry every ten seconds',async()=>{
 let calls=0;const f=fixture(clock=>{const normal=source('bitget',clock);return [source('bitget',clock,async(part,ctx)=>{
  if(part==='positions'){calls++;throw new AuthenticationError('synthetic permission denied');}return normal.read(part,ctx);
 })]});
 try{await f.monitor.runOnce('bitget');await f.clock.advance(10000);await f.monitor.runOnce('bitget');assert.equal(calls,1);assert.equal(f.monitor.health().blockedSources,1);}finally{await f.monitor.stop();f.db.close();}
});
test('unsupported OKX settings stop dependent reads before positions or balances',async()=>{
 const calls:RiskPart[]=[];const f=fixture(clock=>[source('okx',clock,async(part,ctx)=>{calls.push(part);return {...okxRawReads({},'1').find(r=>r.part===part)!,generation:ctx.generation,startedAtMs:clock.wallMs(),finishedAtMs:clock.wallMs()};})]);
 try{await f.monitor.runOnce('okx');assert.deepEqual(calls,['settings']);assert.ok(f.repo.readAlerts({limit:100}).items.some(a=>a.ruleId==='COVERAGE'));}finally{await f.monitor.stop();f.db.close();}
});
test('a real storage failure leaves durable coverage-gap evidence after recovery',async()=>{
 const f=fixture(clock=>[source('okx',clock)]);try{
  f.db.exec("CREATE TEMP TRIGGER fail_snapshot BEFORE INSERT ON position_risk_snapshots BEGIN SELECT RAISE(ABORT,'synthetic capacity failure'); END");
  await f.monitor.runOnce('okx');assert.equal(f.monitor.health().status,'DEGRADED');assert.equal(f.repo.readAlerts({limit:100}).items.length,0);
  await f.clock.advance(40000);f.db.exec('DROP TRIGGER fail_snapshot');await f.monitor.runOnce('okx');assert.equal(f.monitor.health().status,'READY');
  const events=f.db.prepare("SELECT evidence_json FROM hedge_monitoring_events WHERE kind='monitoring_gap'").all();assert.ok(events.length>0);assert.match(JSON.stringify(events),/synthetic capacity failure/);
 }finally{await f.monitor.stop();f.db.close();}
});
