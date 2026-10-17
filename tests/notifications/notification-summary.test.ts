import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { okxRawReads } from '../support/position-risk-fixtures.js';
test('risk messages identify the notification, real pool or position, units and evidence time',()=>{
 const db=new Database(':memory:');try{
  new SqliteStrategyRepository(db);const repo=new SqlitePositionRiskRepository(db);repo.applyObservation(normalizeRiskReads(okxRawReads()),policy);
  const notifications=repo.shared.notifications();assert.equal(notifications.length,3);
  for(const n of notifications){
   assert.match(n.frozenPayload.title,/Trade Ops 持仓风险/);assert.ok(n.frozenPayload.text.includes(n.id));assert.ok(n.frozenPayload.text.includes(n.alertId));
   assert.match(n.frozenPayload.text,/账户：okx/);assert.match(n.frozenPayload.text,/证据：/);assert.equal(n.frozenPayload.atAll,false);
   assert.doesNotMatch(n.frozenPayload.text,/"requestStartedAtMs"|"lastTrusted"/);
  }
  assert.ok(notifications.some(n=>n.frozenPayload.text.includes('保证金池')));
  assert.ok(notifications.some(n=>n.frozenPayload.text.includes('mark/liq')));
 }finally{db.close();}
});
