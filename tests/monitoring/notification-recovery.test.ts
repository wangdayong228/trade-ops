import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationFixture } from '../support/notification-fixture.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
test('startup SENDING recovery retains immutable attempts and waits before sending an UNKNOWN retry',async t=>{
 const f=notificationFixture();t.after(f.close);const item=f.repo.shared.claimDue(new Date(f.now()).toISOString())!;
 f.repo.shared.recoverSending(new Date(f.now()+10000).toISOString(),()=>0);
 const recovered=f.repo.shared.notification(item.id)!;assert.equal(recovered.status,'UNKNOWN');assert.equal(recovered.attemptId,item.attemptId);
 const d=new NotificationDispatcher(f.options);await d.runOnce();assert.equal(f.sender.calls.length,0);f.advance(60000);await d.runOnce();assert.equal(f.sender.calls.length,1);
});
