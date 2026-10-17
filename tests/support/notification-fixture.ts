import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { okxRawReads } from './position-risk-fixtures.js';
import { FakeNotificationSender } from './fake-notification-sender.js';
export function notificationFixture(atAllOnCritical=false){
 const db=new Database(':memory:');new SqliteStrategyRepository(db);let now=1700000000010,mono=0,generation=0;
 const repo=new SqlitePositionRiskRepository(db,()=>now,['okx'],policy,true,atAllOnCritical);const sender=new FakeNotificationSender();
 const observe=(value:string,nextPolicy=policy)=>{
  const original=normalizeRiskReads(okxRawReads()),subjects=original.subjects.filter(s=>s.scope==='POOL').map(s=>({...s,metrics:s.metrics.map(m=>({...m,rawValue:value,observedAtMs:now,requestStartedAtMs:now,requestFinishedAtMs:now}))}));
  repo.applyObservation({...original,observedAtMs:now,generation:++generation,subjects},nextPolicy);
 };
 const options={store:repo.shared,sender,nowMs:()=>now,monotonicMs:()=>mono,random:()=>0};
 observe('1.4');return {db,repo,sender,observe,options,advance:(ms:number)=>{now+=ms;mono+=ms;},now:()=>now,rollback:()=>{now-=3600000;},close:()=>db.close()};
}
