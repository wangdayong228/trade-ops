import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqliteHedgeMonitoringRepository } from '../../src/storage/sqlite-hedge-monitoring-repository.js';
import { MONITORING_SCHEMA_OBJECTS, V4_MONITORING_SCHEMA_OBJECTS } from '../../src/storage/hedge-monitoring-schema.js';
import { SQLITE_STRATEGY_SCHEMA, SQLITE_V5_SCHEMA_METADATA } from '../../src/storage/schema.js';
import { SQLITE_HEDGE_LOOP_SCHEMA } from '../../src/storage/hedge-loop-schema.js';
import { newNotification } from '../../src/monitoring/hedge-monitoring.js';
import type { HedgeAlert } from '../../src/monitoring/hedge-monitoring-types.js';

function source(kind:'main-v5'|'risk-v5') {
 const db=new Database(':memory:');
 db.exec(kind==='main-v5'?SQLITE_STRATEGY_SCHEMA:SQLITE_STRATEGY_SCHEMA.replace(SQLITE_HEDGE_LOOP_SCHEMA,''));
 for(const object of kind==='main-v5'?V4_MONITORING_SCHEMA_OBJECTS:MONITORING_SCHEMA_OBJECTS)db.exec(object.sql);
 db.exec(`DROP TABLE strategy_schema_metadata; ${SQLITE_V5_SCHEMA_METADATA}`);
 const now='2026-10-17T00:00:00.000Z';
 const alert:HedgeAlert={id:'synthetic-alert',strategyId:null,key:'synthetic-key',ruleCode:'MONITORING_FAULT',severity:'CRITICAL',highestSeverity:'CRITICAL',active:true,firstSeenAt:now,updatedAt:now,recoveredAt:null,revision:1,evidence:{message:'synthetic fault'},lastDeliveredAt:null};
 const item=newNotification(alert,'FIRST',now,[]);
 db.prepare('INSERT INTO hedge_alerts(id,strategy_id,stable_key,active,severity,first_seen_at,data_json) VALUES(?,NULL,?,1,?,?,?)').run(alert.id,alert.key,alert.severity,now,JSON.stringify(alert,null,2));
 db.prepare('INSERT INTO hedge_notification_outbox VALUES(?,?,?,?,?,?,?)').run(item.id,item.alertId,item.sequence,item.status,item.nextAttemptAt,item.supersededBy,JSON.stringify(item,null,2));
 db.prepare('INSERT INTO hedge_monitoring_events(strategy_id,occurred_at,kind,evidence_json) VALUES(NULL,?,?,?)').run(now,'synthetic_event','{ "proof": "immutable history" }');
 return db;
}
function facts(db:Database.Database){
 return {schema:db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),rows:['hedge_alerts','hedge_notification_outbox','hedge_monitoring_events'].map(table=>db.prepare(`SELECT * FROM ${table}`).all())};
}
for(const kind of ['main-v5','risk-v5']as const){
 test(`combines pinned ${kind} into v6 without rewriting notification or event history`,t=>{
  const db=source(kind);t.after(()=>db.close());
  const raw=['hedge_alerts','hedge_notification_outbox','hedge_monitoring_events'].map(table=>db.prepare(`SELECT ${table==='hedge_monitoring_events'?'evidence_json':'data_json'} FROM ${table}`).pluck().all());
  new SqliteStrategyRepository(db);
  assert.equal(db.prepare('SELECT version FROM strategy_schema_metadata').pluck().get(),6);
  new SqliteHedgeMonitoringRepository(db);
  for(const name of ['hedge_loops','hedge_loop_batches','position_risk_snapshots'])assert.ok(db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(name));
  assert.deepEqual(['hedge_alerts','hedge_notification_outbox','hedge_monitoring_events'].map(table=>db.prepare(`SELECT ${table==='hedge_monitoring_events'?'evidence_json':'data_json'} FROM ${table}`).pluck().all()),raw);
  const complete=facts(db);new SqliteStrategyRepository(db);assert.deepEqual(facts(db),complete);
 });
 test(`rolls back the complete ${kind} migration on a final-phase failure`,t=>{
  const db=source(kind);t.after(()=>db.close());const before=facts(db),exec=db.exec.bind(db);let injected=false;
  db.exec=sql=>{const result=exec(sql);if(sql.includes(kind==='main-v5'?'CREATE TABLE position_risk_snapshots':'CREATE TABLE hedge_loops')){injected=true;throw new Error('synthetic final-phase failure');}return result;};
  assert.throws(()=>new SqliteStrategyRepository(db));assert.equal(injected,true);assert.deepEqual(facts(db),before);assert.equal(db.inTransaction,false);
 });
 test(`refuses a damaged ${kind} source without repairing it`,t=>{
  const db=source(kind);t.after(()=>db.close());db.exec('DROP INDEX hedge_notification_due_idx');const before=facts(db);
  assert.throws(()=>new SqliteStrategyRepository(db));assert.deepEqual(facts(db),before);
 });
}
