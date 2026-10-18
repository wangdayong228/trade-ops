import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import { retryDelayMs } from '../../src/notifications/notification-policy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationFixture } from '../support/notification-fixture.js';
test('C preserves all agreed delays, jitter bounds and continues beyond 24 hours',async t=>{
 assert.deepEqual([1,2,3,4,5,6,7,8].map(n=>retryDelayMs(n,()=>0)),[10000,30000,60000,120000,300000,900000,1800000,1800000]);
 assert.equal(retryDelayMs(1,()=>1),12000);assert.equal(retryDelayMs(1000,()=>0),1800000);
 const f=notificationFixture();t.after(f.close);const d=new NotificationDispatcher({...f.options,sender:{send:async()=>({kind:'UNKNOWN',evidence:'synthetic lost response'})}});
 for(let i=0;i<60;i++){await d.runOnce();f.advance(1800000);}
 assert.equal(f.repo.shared.notifications()[0]?.attemptCount,60);assert.equal(f.repo.shared.notifications()[0]?.status,'UNKNOWN');
});
test('known acceptance whose result cannot be saved only retries persistence',async t=>{
 const f=notificationFixture();t.after(f.close);let calls=0;
 const d=new NotificationDispatcher({...f.options,sender:{send:async()=>{calls++;f.db.exec("CREATE TEMP TRIGGER fail_result BEFORE UPDATE ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT,'synthetic disk full'); END");return {kind:'ACCEPTED',evidence:'synthetic known success'};}}});
 await d.runOnce();assert.equal(calls,1);assert.equal(f.repo.shared.notifications()[0]?.status,'SENDING');f.advance(86400000);await d.runOnce();assert.equal(calls,1);
 f.db.exec('DROP TRIGGER fail_result');await d.runOnce();assert.equal(calls,1);assert.equal(f.repo.shared.notifications()[0]?.status,'DELIVERED');
});
test('claim acknowledgment lost after real commit invokes zero sender calls and preserves the attempt',async t=>{
 const f=notificationFixture();t.after(f.close);const original=f.repo.shared.claimDue.bind(f.repo.shared);let first=true;
 f.repo.shared.claimDue=(...args)=>{const claimed=original(...args);if(first&&claimed){first=false;throw new Error('synthetic lost commit acknowledgment');}return claimed;};
 const d=new NotificationDispatcher(f.options);await d.runOnce();assert.equal(f.sender.calls.length,0);assert.equal(f.repo.shared.notifications()[0]?.status,'SENDING');
 await d.runOnce();f.advance(10000);await d.runOnce();assert.equal(f.sender.calls.length,1);
});
test('single sender observes 6.1s spacing, global cooldown and restart delay',async t=>{
 const f=notificationFixture();t.after(f.close);f.sender.results.push({kind:'REJECTED',evidence:'synthetic 429',cooldownMs:900000});
 const d=new NotificationDispatcher(f.options);await d.runOnce();f.advance(600000);await d.runOnce();assert.equal(f.sender.calls.length,1);
 const restarted=new NotificationDispatcher(f.options);f.advance(299999);await restarted.runOnce();assert.equal(f.sender.calls.length,1);f.advance(1);await restarted.runOnce();assert.equal(f.sender.calls.length,2);
 f.observe('1.1');f.advance(6099);await restarted.runOnce();assert.equal(f.sender.calls.length,2);f.advance(1);await restarted.runOnce();assert.equal(f.sender.calls.length,3);
});
test('10:00 first, 10:05 upgrade, 10:10 recovery yields only current recovery summary at 14:00',async t=>{
 const f=notificationFixture();t.after(f.close);f.sender.results.push({kind:'UNKNOWN',evidence:'synthetic response lost'});const d=new NotificationDispatcher({...f.options,atAllOnCritical:true});
 await d.runOnce();const original=f.repo.shared.notifications()[0]!,frozen=JSON.stringify(original.frozenPayload);
 f.advance(300000);f.observe('1.1');f.advance(300000);f.observe('1.8');f.observe('1.8');f.advance(13800000);await d.runOnce();
 assert.equal(f.sender.calls.length,2);assert.match(f.sender.calls[1]!.text,/此前异常，现已恢复/);assert.match(f.sender.calls[1]!.text,/此前通知可能已收到/);assert.equal(f.sender.calls[1]!.atAll,false);
 const history=f.repo.shared.notifications(),old=history.find(n=>n.id===original.id)!;assert.equal(old.status,'UNKNOWN');assert.equal(JSON.stringify(old.frozenPayload),frozen);
 const summary=history.find(n=>n.kind==='SUMMARY')!;assert.equal(summary.failureCount,1);assert.equal(summary.retryChainId,original.retryChainId);assert.equal(summary.firstPendingAt,original.firstPendingAt);assert.equal(summary.status,'DELIVERED');
});
test('summary creation and new revisions never bypass the original backoff',async t=>{
 const f=notificationFixture();t.after(f.close);f.sender.results.push({kind:'UNKNOWN',evidence:'synthetic'});const d=new NotificationDispatcher(f.options);await d.runOnce();
 f.advance(6100);f.observe('1.1');await d.runOnce();assert.equal(f.sender.calls.length,1);assert.equal(f.repo.shared.notifications().some(n=>n.kind==='SUMMARY'),false,'not due: do not accumulate summaries');
 f.advance(3899);await d.runOnce();assert.equal(f.sender.calls.length,1);f.advance(1);await d.runOnce();assert.equal(f.sender.calls.length,2);
});
test('a logical timeout cannot release a real request slot, and late acceptance belongs to its original attempt',async t=>{
 const f=notificationFixture();t.after(f.close);let release!:()=>void;const gate=new Promise<void>(r=>{release=r});let calls=0;
 const sender={send:async()=>{calls++;return {kind:'UNKNOWN' as const,evidence:'synthetic logical timeout'};},waitForIdle:async()=>{await gate;return {kind:'ACCEPTED' as const,evidence:'synthetic late acceptance'};}};
 const d=new NotificationDispatcher({...f.options,sender});const first=d.runOnce();await new Promise(r=>setImmediate(r));f.advance(30000);await d.runOnce();
 let stopped=false;const stop=d.stop().then(()=>{stopped=true;});await new Promise(r=>setImmediate(r));
 try{assert.equal(calls,1);assert.equal(stopped,false);}finally{release();await Promise.all([first,stop]);}
 assert.equal(f.repo.shared.notifications()[0]?.status,'DELIVERED');
});
test('channel configuration failure waits for a changed signing configuration before resuming original chain',async t=>{
 const f=notificationFixture();t.after(f.close);f.sender.results.push({kind:'BLOCKED',scope:'CHANNEL',evidence:'synthetic auth rejected',repairTag:'config-a'});
 const d=new NotificationDispatcher({...f.options,configurationTag:'config-a'});await d.runOnce();f.advance(86400000);await d.runOnce();assert.equal(f.sender.calls.length,1);
 const repaired=new NotificationDispatcher({...f.options,configurationTag:'config-b'});f.advance(60000);await repaired.runOnce();assert.equal(f.sender.calls.length,2);
 assert.equal(f.repo.shared.notifications()[0]?.status,'BLOCKED');assert.ok(f.repo.shared.notifications()[0]?.supersededBy);
});
test('wall-clock rollback stops dispatch while preserving pending records',async t=>{
 const f=notificationFixture();t.after(f.close);const d=new NotificationDispatcher(f.options);f.rollback();await d.runOnce();assert.equal(f.sender.calls.length,0);assert.equal(d.health().status,'BLOCKED');
});
test('risk reminders wait thirty minutes after acceptance, require fresh evidence and never create a second unresolved chain',async t=>{
 const f=notificationFixture();t.after(f.close);const d=new NotificationDispatcher(f.options);await d.runOnce();
 f.advance(1799999);f.observe('1.4');await d.runOnce();assert.equal(f.sender.calls.length,1);
 f.advance(1);await d.runOnce();assert.equal(f.sender.calls.length,2);assert.equal(f.repo.shared.notifications().at(-1)?.kind,'REMINDER');
 f.advance(1800000);await d.runOnce();assert.equal(f.sender.calls.length,2,'old risk evidence cannot create a reminder');
 f.observe('1.4');f.sender.results.push({kind:'UNKNOWN',evidence:'synthetic lost reminder'});await d.runOnce();
 f.advance(1800000);f.observe('1.4');await d.runOnce();assert.equal(f.repo.shared.notifications().filter(n=>n.kind==='REMINDER').length,2);
});
test('NOT_CONFIGURED performs no send and ITEM blocking does not delay another alert',async t=>{
 const f=notificationFixture();t.after(f.close);await new NotificationDispatcher({...f.options,configured:'NOT_CONFIGURED'}).runOnce();assert.equal(f.sender.calls.length,0);
 f.sender.results.push({kind:'BLOCKED',scope:'ITEM',evidence:'synthetic invalid message'});const d=new NotificationDispatcher(f.options);await d.runOnce();
 f.advance(86400000);await d.runOnce();assert.equal(f.sender.calls.length,1);
 f.observe('1.8');f.observe('1.8');f.observe('1.4');f.advance(6100);await d.runOnce();assert.equal(f.sender.calls.length,2);
});
test('nonfinite or regressing monotonic clocks fail closed before claiming',async t=>{
 const f=notificationFixture();t.after(f.close);let mono=10;const d=new NotificationDispatcher({...f.options,monotonicMs:()=>mono});await d.runOnce();f.advance(6100);f.observe('1.1');mono=9;await d.runOnce();assert.equal(f.sender.calls.length,1);assert.equal(d.health().status,'BLOCKED');
 mono=NaN;await d.runOnce();assert.equal(f.sender.calls.length,1);
});
test('outbox index corruption and terminal rewrites are rejected with evidence',async t=>{
 const f=notificationFixture();t.after(f.close);const d=new NotificationDispatcher(f.options);await d.runOnce();const delivered=f.repo.shared.notifications()[0]!;
 assert.throws(()=>f.repo.shared.saveNotification({...delivered,status:'PENDING'}),/DELIVERED/);
 f.db.prepare("UPDATE hedge_notification_outbox SET status='PENDING' WHERE id=?").run(delivered.id);
 assert.throws(()=>f.repo.shared.notification(delivered.id),/status.*PENDING.*DELIVERED/);
});
test('mismatched attempt preserves conflict evidence and fails closed',async t=>{
 const f=notificationFixture();t.after(f.close);const item=f.repo.shared.claimDue(new Date(f.now()).toISOString())!;
 assert.throws(()=>f.repo.shared.recordAttemptResult(item.id,'wrong-attempt',{kind:'ACCEPTED',evidence:'synthetic wrong identity'},new Date(f.now()).toISOString(),()=>0),/attempt.*wrong-attempt/);
 assert.equal(f.repo.shared.notification(item.id)?.status,'SENDING');assert.match(JSON.stringify(f.db.prepare("SELECT evidence_json FROM hedge_monitoring_events WHERE kind='notification_result'").all()),/wrong-attempt/);
});
test('critical first messages honor atAll while recurrence links a new instance and rule changes are explicit',async t=>{
 const f=notificationFixture(true);t.after(f.close);f.observe('1.1');const upgrade=f.repo.shared.notifications().find(n=>n.kind==='UPGRADE')!;assert.equal(upgrade.frozenPayload.atAll,true);
});
test('recurrence links a distinct prior instance',async t=>{
 const f=notificationFixture();t.after(f.close);
 f.observe('1.8');f.observe('1.8');const old=f.repo.readAlerts({limit:50}).items.find(a=>!a.active)!;f.observe('1.4');const current=f.repo.readAlerts({limit:50}).items.find(a=>a.active)!;
 assert.notEqual(current.id,old.id);assert.equal(current.evidence.previousInstanceId,old.id);
 });
test('rule changes are explicit in recovery messages',async t=>{
 const f=notificationFixture();t.after(f.close);const changed={...f.repo.policy,version:'synthetic-policy-v2'};f.observe('1.8',changed);f.observe('1.8',changed);
 const recovery=f.repo.shared.notifications().filter(n=>n.kind==='RECOVERY').at(-1)!;assert.match(recovery.frozenPayload.text,/规则已变更/);assert.equal(recovery.frozenPayload.atAll,false);
});
test('channel health reports cooldown immediately and storage faults until persistence recovers',async t=>{
 const f=notificationFixture();t.after(f.close);const states:unknown[]=[];f.sender.results.push({kind:'REJECTED',cooldownMs:600000,evidence:'synthetic rate limit'});
 const options=Object.assign(f.options,{onHealthChange:(state:unknown)=>states.push(state)});const d=new NotificationDispatcher(options);await d.runOnce();assert.equal(d.health().status,'COOLDOWN');assert.ok(states.length);
 const broken=notificationFixture();t.after(broken.close);broken.db.exec("CREATE TEMP TRIGGER fail_claim BEFORE UPDATE ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT,'synthetic unavailable storage'); END");const b=new NotificationDispatcher(broken.options);await b.runOnce();assert.equal(b.health().status,'STORAGE_UNAVAILABLE');assert.equal(broken.sender.calls.length,0);
 broken.db.exec('DROP TRIGGER fail_claim');await b.runOnce();await b.runOnce();assert.equal(b.health().status,'READY');
});
test('HEDGE and POSITION_RISK share the same sender and request spacing',async t=>{
 const f=notificationFixture();t.after(f.close);const {newNotification}=await import('../../src/monitoring/hedge-monitoring.js');const now=new Date(f.now()).toISOString();
 const alert={sourceKind:'HEDGE' as const,id:'synthetic-hedge-alert',strategyId:null,key:'synthetic-hedge-key',ruleCode:'CHECK_STALE',severity:'WARNING' as const,highestSeverity:'WARNING' as const,active:true,firstSeenAt:now,updatedAt:now,recoveredAt:null,revision:1,evidence:{reason:'synthetic stale check'},lastDeliveredAt:null};
 f.repo.shared.commitObservation({alerts:[alert],notifications:[newNotification(alert,'FIRST',now,[])]});const d=new NotificationDispatcher(f.options);await d.runOnce();await d.runOnce();assert.equal(f.sender.calls.length,1);f.advance(6100);await d.runOnce();assert.equal(f.sender.calls.length,2);assert.ok(f.sender.calls.some(p=>p.title.includes('持仓风险')));assert.ok(f.sender.calls.some(p=>p.title.includes('对冲报警')));
});
