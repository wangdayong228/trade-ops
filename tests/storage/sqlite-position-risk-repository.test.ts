import { SQLITE_HEDGE_LOOP_SCHEMA } from '../../src/storage/hedge-loop-schema.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { bitgetRawReads,okxRawReads } from '../support/position-risk-fixtures.js';
import { SQLITE_STRATEGY_SCHEMA } from '../../src/storage/schema.js';
import { V4_MONITORING_SCHEMA_OBJECTS } from '../../src/storage/hedge-monitoring-schema.js';
function fixture(){const db=new Database(':memory:');new SqliteStrategyRepository(db);let now=1700000000010;const repo=new SqlitePositionRiskRepository(db,()=>now,['bitget','okx']);return {db,repo,advance:(ms:number)=>{now+=ms},now:()=>now};}
const query={limit:50};
test('observations atomically save one active instance and one initial intent per metric',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());const o=normalizeRiskReads(bitgetRawReads());
 repo.applyObservation(o,policy);repo.applyObservation(o,policy);
 const alerts=repo.readAlerts(query);assert.equal(alerts.items.length,2);
 assert.equal((db.prepare('SELECT count(*) n FROM hedge_notification_outbox').get() as {n:number}).n,2);
 assert.equal((db.prepare('SELECT count(*) n FROM strategies').get() as {n:number}).n,0);
 assert.ok(alerts.items.every(a=>a.sourceKind==='POSITION_RISK'));
 assert.equal(repo.shared.alerts().filter(a=>a.strategyId!==null).length,0);
});
test('outbox trigger failure rolls back snapshot alerts and immutable events together',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT, 'synthetic-outbox-write-failure'); END");
 assert.throws(()=>repo.applyObservation(normalizeRiskReads(okxRawReads()),policy),/synthetic-outbox-write-failure/);
 for(const table of ['position_risk_snapshots','hedge_alerts','hedge_monitoring_events'])assert.equal((db.prepare(`SELECT count(*) n FROM ${table}`).get()as{n:number}).n,0,table);
});
test('restart retains identities but marks snapshots unrefreshed and resets all recovery',t=>{
 const {db,repo,now}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 const before=repo.readAlerts(query).items;
 const restarted=new SqlitePositionRiskRepository(db,now,['bitget','okx']);restarted.resetForProcess();
 assert.deepEqual(restarted.readAlerts(query).items.map(a=>[a.id,a.firstSeenAtMs]),before.map(a=>[a.id,a.firstSeenAtMs]));
 assert.ok(restarted.readOverview(query,now()).accounts.every(a=>a.stale));
});
test('stable alert and event cursors keep a fixed bound and bind filters',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 const first=repo.readAlerts({limit:1});assert.equal(first.items.length,1);assert.ok(first.nextCursor);
 const second=repo.readAlerts({limit:1,cursor:first.nextCursor!});assert.notEqual(second.items[0]?.id,first.items[0]?.id);
 assert.throws(()=>repo.readAlerts({limit:1,accountAlias:'bitget',cursor:first.nextCursor!}),/cursor/);
 const detail=repo.readAlert(first.items[0]!.id,{limit:1});assert.ok(detail?.events.items.length);
 const summary=repo.readOverview({limit:1,accountAlias:'bitget'},1700000000010);assert.equal(summary.summary.activeAlerts,3);
});
test('invalid stored enums cannot become an empty healthy list',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 db.exec("UPDATE hedge_alerts SET data_json=json_set(data_json,'$.evidence.ruleId','UNKNOWN_RULE')");
 assert.throws(()=>repo.readAlerts(query),/ruleId.*UNKNOWN_RULE/);
});
test('coverage expiry uses supplied monotonic ages; two real healthy rounds recover faults',t=>{
 const {db,repo,now}=fixture();t.after(()=>db.close());const o=normalizeRiskReads(bitgetRawReads());repo.applyObservation(o,policy);
 repo.applyCoverageTick(now(),[{exchangeId:'bitget',accountAlias:'bitget',part:'positions',ageMs:30000,awaitingRefresh:false}]);
 const fault=repo.readAlerts(query).items.find(a=>a.ruleId==='COVERAGE');assert.equal(fault?.severity,'WARNING');
 repo.applyCoverageTick(now(),[{exchangeId:'bitget',accountAlias:'bitget',part:'positions',ageMs:120000,awaitingRefresh:false}]);
 assert.equal(repo.readAlerts(query).items.find(a=>a.id===fault?.id)?.severity,'CRITICAL');
 repo.applyObservation({...o,generation:2},policy);assert.equal(repo.readAlerts(query).items.find(a=>a.id===fault?.id)?.active,true);
 repo.applyObservation({...o,generation:3},policy);assert.equal(repo.readAlerts(query).items.find(a=>a.id===fault?.id)?.active,false);
});
test('stale OKX settings invalidate all dependent rules without recovering their alerts',t=>{
 const {db,repo,now}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 repo.applyCoverageTick(now(),[{exchangeId:'okx',accountAlias:'okx',part:'settings',ageMs:30000,awaitingRefresh:false}]);
 assert.ok(repo.readAlerts(query).items.filter(a=>a.ruleId!=='COVERAGE').every(a=>a.evidence.currentValidity==='STALE'));
});
test('indexed and JSON alert identities cannot silently diverge',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 db.exec("UPDATE hedge_alerts SET data_json=json_set(data_json,'$.id','forged-id')");
 assert.throws(()=>repo.readAlerts(query),/alert.*id.*(期望|expected)/);
});
test('known v4 monitoring schema upgrades once without changing existing facts or business rows',()=>{
 const db=new Database(':memory:');try{
  db.exec(SQLITE_STRATEGY_SCHEMA.replace(SQLITE_HEDGE_LOOP_SCHEMA,''));for(const object of V4_MONITORING_SCHEMA_OBJECTS)db.exec(object.sql);
  db.exec('DROP TABLE strategy_schema_metadata; CREATE TABLE strategy_schema_metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=4)); INSERT INTO strategy_schema_metadata VALUES(1,4);');
  db.prepare('INSERT INTO hedge_monitoring_events(strategy_id,occurred_at,kind,evidence_json) VALUES(NULL,?,?,?)').run('2026-10-17T00:00:00.000Z','gap','{"check":"synthetic v4 fact"}');
  const before=db.prepare('SELECT id,occurred_at,kind,evidence_json FROM hedge_monitoring_events').all();
  new SqliteStrategyRepository(db);new SqliteStrategyRepository(db);
  assert.equal((db.prepare('SELECT version FROM strategy_schema_metadata').get()as{version:number}).version,6);
  assert.deepEqual(db.prepare('SELECT id,occurred_at,kind,evidence_json FROM hedge_monitoring_events').all(),before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});
test('a half installed schema fails atomically without pretending it is a known v4 database',()=>{
 const db=new Database(':memory:');try{
  db.exec(SQLITE_STRATEGY_SCHEMA);db.exec('CREATE TABLE position_risk_snapshots(unrecognized TEXT)');
  const before=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  assert.throws(()=>new SqliteStrategyRepository(db),/schema|架构|结构|存储|migrat/);
  assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),before);
 }finally{db.close();}
});
test('shared claim persists attempt before sending and restart preserves its unknown delivery fact',t=>{
 const {db,repo,now}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(bitgetRawReads()),policy);
 const item=repo.shared.claimDue(new Date(now()).toISOString());assert.ok(item?.attemptId);assert.equal(item?.status,'SENDING');
 assert.equal(repo.shared.claimDue(new Date(now()).toISOString()),null);
 repo.shared.recoverSending(new Date(now()+20000).toISOString(),()=>0);
 const recovered=repo.shared.notification(item!.id)!;assert.equal(recovered.status,'UNKNOWN');assert.equal(recovered.attemptId,item?.attemptId);
 assert.equal(repo.shared.alerts('HEDGE').length,0);
 const detail=repo.readAlert(item!.alertId,{limit:1});assert.ok(detail?.events.nextCursor);
 const next=repo.readAlert(item!.alertId,{limit:1,cursor:detail!.events.nextCursor!});assert.ok(next!.events.items[0]!.id<detail!.events.items[0]!.id);
});
test('restart recurrence remains a new instance even when wall time and generation repeat',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());const initial=normalizeRiskReads(bitgetRawReads({liquidationPrice:'90'},{rank:'0'}));repo.applyObservation(initial,policy);
 const id=repo.readAlerts(query).items[0]!.id;const safe=normalizeRiskReads(bitgetRawReads({liquidationPrice:'50'},{rank:'0'}));repo.applyObservation({...safe,generation:2},policy);repo.applyObservation({...safe,generation:3},policy);
 repo.resetForProcess();repo.applyObservation(initial,policy);const all=repo.readAlerts(query).items;assert.equal(all.length,2);assert.notEqual(all.find(a=>a.active)?.id,id);
});
test('stored thresholds are projected from a strict decimal whitelist',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 db.exec("UPDATE hedge_alerts SET data_json=json_set(data_json,'$.evidence.evidence.thresholds.warning',123)");
 assert.throws(()=>repo.readAlerts(query),/thresholds.warning/);
});
test('risk evidence cannot disagree with its common alert identity or indexed snapshot account',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 db.exec("UPDATE hedge_alerts SET data_json=json_set(data_json,'$.evidence.active',json('false'))");assert.throws(()=>repo.readOverview(query,1700000000010),/active.*(expected|期望)/);
});
test('snapshot account corruption cannot be projected under another account',t=>{
 const {db,repo}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
 db.exec("UPDATE position_risk_snapshots SET data_json=json_set(data_json,'$.observation.accountAlias','another-account')");assert.throws(()=>repo.readOverview(query,1700000000010),/(?:snapshot|subject).*accountAlias/);
});
test('overview aggregates delivery counts without loading historical notification bodies',t=>{
 const {db,repo,now}=fixture();t.after(()=>db.close());repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);const read=repo.shared.notifications.bind(repo.shared);
 repo.shared.notifications=(id?:string)=>{assert.notEqual(id,undefined,'historical bodies must not be loaded for overview');return read(id);};
 assert.equal(repo.readOverview(query,now()).channel.pendingCount,3);
});
