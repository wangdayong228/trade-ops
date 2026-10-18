import assert from 'node:assert/strict';
import test from 'node:test';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
import { SqlitePositionRiskRepository } from '../../src/storage/sqlite-position-risk-repository.js';
import { DEFAULT_RISK_POLICY as policy } from '../../src/position-risk/risk-policy.js';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { bitgetRawReads } from '../support/position-risk-fixtures.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import type { FrozenNotificationPayload } from '../../src/monitoring/hedge-monitoring-types.js';

test('both monitors share one outbox while keeping alerts and reminders within their own domain',async t=>{
 const f=monitoringFixture();t.after(f.close);
 const now=()=>Date.parse(f.clock());
 const risk=new SqlitePositionRiskRepository(f.database,now,['bitget'],policy,true,true,f.store);
 const observe=(generation:number)=>risk.applyObservation(normalizeRiskReads(bitgetRawReads({liquidationPrice:'98'},{rank:'0'}).map(r=>({...r,generation,startedAtMs:now(),finishedAtMs:now()}))),policy);
 observe(1);
 assert.equal(risk.shared,f.monitoring.store);
 assert.equal(f.monitoring.alerts({}).items.length,0,'hedge alert API does not list position risk alerts');
 const calls:FrozenNotificationPayload[]=[];
 const dispatcher=new NotificationDispatcher({store:f.store,nowMs:now,monotonicMs:now,random:()=>0,atAllOnCritical:true,
  sender:{async send(payload){calls.push(payload);return {kind:'ACCEPTED',evidence:'synthetic acceptance'};}},
  currentMonitoringTrusted:(_id,alert)=>alert.sourceKind==='POSITION_RISK'?risk.isAlertTrusted(alert):f.monitoring.health().status==='READY'});
 t.after(()=>dispatcher.stop());
 await dispatcher.runOnce();assert.equal(calls.length,1);assert.equal(calls[0]!.atAll,true);
 f.advance(1800000);observe(2);
 f.monitoring.scanOnce();
 assert.equal(f.store.notifications().filter(n=>n.kind==='REMINDER').length,0,'hedge scanner cannot create risk reminders');
 await dispatcher.runOnce();
 assert.equal(calls.length,2);assert.equal(f.store.notifications().filter(n=>n.kind==='REMINDER').length,1,'shared dispatcher queues exactly one current risk reminder');
 assert.equal(f.store.notifications().filter(n=>n.status==='DELIVERED').length,2);
 assert.equal(f.store.notificationStats().lastDeliveredAt,new Date(f.store.notificationState().lastAcceptedAtMs!).toISOString());
 assert.equal(f.spot.createdRequests.length+f.contract.createdRequests.length,0);
});
