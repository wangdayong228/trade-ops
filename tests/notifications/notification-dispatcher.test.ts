import assert from 'node:assert/strict';
import test from 'node:test';
import { retryDelayMs } from '../../src/notifications/notification-policy.js';
import { NotificationDispatcher } from '../../src/notifications/notification-dispatcher.js';
import { monitoringFixture } from '../support/hedge-monitoring-fixture.js';
import type { DingtalkAttemptResult } from '../../src/monitoring/hedge-monitoring-types.js';
import { newNotification } from '../../src/monitoring/hedge-monitoring.js';
async function queued() {
  const f = monitoringFixture();
  f.planConcurrentOrders();
  f.failLookup('SPOT_MARKET');
  await f.reconciliation.run(f.strategyId);
  f.advance(30000);
  f.monitoring.scanOnce();
  return f;
}
test('C has no attempt cutoff and jitter cannot shorten the agreed delay', () => {
  const expected = [
    10000, 30000, 60000, 120000, 300000, 900000, 1800000, 1800000
  ];
  assert.deepEqual(
    expected.map((_, i) => retryDelayMs(i + 1, () => 0)),
    expected
  );
  assert.equal(
    retryDelayMs(1000, () => 0),
    1800000
  );
  assert.equal(
    retryDelayMs(1, () => 1),
    12000
  );
});
test('notification summaries select business fields, escape Markdown, and preserve the failure point without copying raw evidence', async (t) => {
  const f = await queued();
  t.after(f.close);
  const alert = f.store.alerts()[0]!;
  const item = newNotification(
    {
      ...alert,
      evidence: {
        failure: {
          check: 'order[identity]',
          expected: 'original-order',
          actual: 'different-order',
          evidence: { raw: 'RAW_EVIDENCE_MUST_STAY_ON_PAGE' }
        },
        context: {
          symbol: '[fake](https://invalid.example) <script>',
          state: 'EXECUTING',
          step: 'VERIFYING_ORDER',
          spotExchangeId: 'okx',
          contractExchangeId: 'bitget',
          quantities: {
            spotBase: '1',
            contractBase: '0.7',
            residualBase: '0.3'
          }
        }
      }
    },
    'FIRST',
    f.clock(),
    []
  );
  assert.doesNotMatch(
    item.frozenPayload.text,
    /RAW_EVIDENCE_MUST_STAY_ON_PAGE|https:\/\/|<script>/
  );
  assert.match(item.frozenPayload.text, /order\\\[identity\\\]/);
  assert.match(item.frozenPayload.text, /original-order/);
  assert.match(item.frozenPayload.text, /different-order/);
  assert.match(item.frozenPayload.text, /现货.*1.*合约.*0\.7.*残差.*0\.3/);
  assert.match(item.frozenPayload.title, /首次/);
  const recovered = newNotification(
    {
      ...alert,
      active: false,
      recoveredAt: f.clock(),
      evidence: {
        previousFailure: {
          failure: { check: 'orderIdentity', actual: 'mismatched client ID' }
        },
        recoveredBy: 'synthetic-recovery-report',
        context: {
          state: 'HEDGED',
          quantities: { spotBase: '1', contractBase: '1', residualBase: '0' }
        }
      }
    },
    'RECOVERY',
    f.clock(),
    [],
    true
  );
  assert.match(recovered.frozenPayload.text, /此前异常，现已恢复/);
  assert.match(recovered.frozenPayload.text, /mismatched client ID/);
  assert.match(recovered.frozenPayload.text, /synthetic-recovery-report/);
  assert.equal(recovered.frozenPayload.atAll, false);
  const long = newNotification(
    {
      ...alert,
      evidence: { failure: { check: 'orderIdentity', actual: 'x'.repeat(500) } }
    },
    'FIRST',
    f.clock(),
    []
  );
  assert.match(long.frozenPayload.text, /字段过长（500 字符）.*任务 ID/);
  assert.doesNotMatch(long.frozenPayload.text, /x{160}/);
});
test('unknown delivery persists an attempt and retries on the original chain without any trading calls', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        calls++;
        throw new Error('synthetic response lost after remote acceptance');
      }
    }
  });
  const before =
    f.spot.createdRequests.length + f.contract.createdRequests.length;
  await d.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.notifications()[0]?.status, 'UNKNOWN');
  f.advance(9999);
  await d.runOnce();
  assert.equal(calls, 1);
  f.advance(1);
  await d.runOnce();
  assert.equal(calls, 2);
  assert.equal(f.store.notifications()[0]?.failureCount, 2);
  assert.equal(
    f.spot.createdRequests.length + f.contract.createdRequests.length,
    before
  );
});
test('intent persistence failure guarantees zero sender calls', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  f.database.exec(
    "CREATE TEMP TRIGGER fail_claim BEFORE UPDATE ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT,'synthetic claim disk failure'); END;"
  );
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    sender: {
      send: async () => {
        calls++;
        return { kind: 'ACCEPTED', evidence: 'fake' };
      }
    }
  });
  await d.runOnce();
  assert.equal(calls, 0);
  assert.equal(f.store.notifications()[0]?.status, 'PENDING');
});
test('known acceptance with result save failure only retries saving, never the message', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    sender: {
      send: async () => {
        calls++;
        f.database.exec(
          "CREATE TEMP TRIGGER fail_result BEFORE UPDATE ON hedge_notification_outbox BEGIN SELECT RAISE(ABORT,'synthetic result disk failure'); END;"
        );
        return { kind: 'ACCEPTED', evidence: 'synthetic accepted' };
      }
    }
  });
  await d.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.notifications()[0]?.status, 'SENDING');
  f.advance(86400000);
  await d.runOnce();
  assert.equal(calls, 1);
  f.database.exec('DROP TRIGGER fail_result');
  await d.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.notifications()[0]?.status, 'DELIVERED');
});
test('single dispatcher cannot overlap sends and stop waits for the in-flight result', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0,
    release!: (r: DingtalkAttemptResult) => void;
  const gate = new Promise<DingtalkAttemptResult>((r) => {
    release = r;
  });
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    sender: {
      send: async () => {
        calls++;
        return gate;
      }
    }
  });
  const run = d.runOnce();
  await new Promise((r) => setImmediate(r));
  await d.runOnce();
  assert.equal(calls, 1);
  let stopped = false;
  const stopping = d.stop().then(() => {
    stopped = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false);
  release({ kind: 'ACCEPTED', evidence: 'fake' });
  await run;
  await stopping;
  assert.equal(stopped, true);
});
test('global cooldown applies to other alerts and restart retains a 60s conservative delay', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const options = {
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        calls++;
        return {
          kind: 'REJECTED' as const,
          evidence: 'fake 429',
          cooldownMs: 900000
        };
      }
    }
  };
  const d = new NotificationDispatcher(options);
  await d.runOnce();
  assert.equal(calls, 1);
  f.advance(600000);
  await d.runOnce();
  assert.equal(calls, 1);
  const restarted = new NotificationDispatcher(options);
  f.advance(299999);
  await restarted.runOnce();
  assert.equal(calls, 1);
  f.advance(1);
  await restarted.runOnce();
  assert.equal(calls, 2);
});

test('unknown first alert plus reliable recovery sends a new current summary without resetting C', async (t) => {
  const f = await queued();
  t.after(f.close);
  const bodies: string[] = [];
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    atAllOnCritical: true,
    sender: {
      send: async (p) => {
        bodies.push(p.text);
        return bodies.length === 1
          ? { kind: 'UNKNOWN', evidence: 'synthetic lost response' }
          : { kind: 'ACCEPTED', evidence: 'synthetic received' };
      }
    }
  });
  await d.runOnce();
  const original = f.store.notifications()[0]!;
  const originalBody = original.frozenPayload.text;
  f.advance(5000);
  f.restoreLookups();
  await f.reconciliation.run(f.strategyId);
  f.monitoring.scanOnce();
  await d.runOnce();
  assert.equal(bodies.length, 1);
  f.advance(5000);
  await d.runOnce();
  assert.equal(bodies.length, 2);
  assert.match(bodies[1]!, /此前异常，现已恢复/);
  assert.match(bodies[1]!, /此前通知可能已收到/);
  const history = f.store.notifications();
  assert.equal(history.find((n) => n.id === original.id)?.status, 'UNKNOWN');
  assert.equal(
    history.find((n) => n.id === original.id)?.frozenPayload.text,
    originalBody
  );
  const summary = history.find((n) => n.kind === 'SUMMARY')!;
  assert.equal(summary.failureCount, 1);
  assert.equal(summary.firstPendingAt, original.firstPendingAt);
  assert.equal(summary.status, 'DELIVERED');
  assert.equal(summary.frozenPayload.atAll, false);
  assert.ok(summary.covers.includes(original.id));
});

test('a permanent item failure waits for changed facts and never blindly retries', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    sender: {
      send: async () => {
        calls++;
        return {
          kind: 'BLOCKED',
          scope: 'ITEM',
          evidence: 'synthetic illegal message'
        };
      }
    }
  });
  await d.runOnce();
  f.advance(86400000);
  await d.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.notifications()[0]?.status, 'BLOCKED');
});
test('intent commit acknowledgment lost after commit still makes zero calls and can recover on a later tick', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const original = f.store.claimDue.bind(f.store);
  let first = true;
  f.store.claimDue = (...args) => {
    const claimed = original(...args);
    if (first && claimed) {
      first = false;
      throw new Error('synthetic commit acknowledgement lost');
    }
    return claimed;
  };
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        calls++;
        return { kind: 'ACCEPTED', evidence: 'fake' };
      }
    }
  });
  await d.runOnce();
  assert.equal(calls, 0);
  assert.equal(f.store.notifications()[0]?.status, 'SENDING');
  f.advance(10000);
  await d.runOnce();
  f.advance(30000);
  await d.runOnce();
  assert.equal(
    calls,
    1,
    'same process knows its failed claim did not invoke the sender'
  );
});

test('channel rejection remains blocked for unchanged configuration and resumes through a new summary after repair', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const options = {
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    configurationTag: 'synthetic-config-a',
    sender: {
      send: async () => {
        calls++;
        return {
          kind: 'BLOCKED' as const,
          scope: 'CHANNEL' as const,
          evidence: 'synthetic rejected signing configuration',
          repairTag: 'synthetic-config-a'
        };
      }
    }
  };
  await new NotificationDispatcher(options).runOnce();
  const original = f.store.notifications()[0]!;
  f.advance(86400000);
  await new NotificationDispatcher(options).runOnce();
  assert.equal(calls, 1);
  const repaired = new NotificationDispatcher({
    ...options,
    configurationTag: 'synthetic-config-b',
    sender: {
      send: async () => {
        calls++;
        return { kind: 'ACCEPTED', evidence: 'fake accepted' };
      }
    }
  });
  f.advance(60000);
  await repaired.runOnce();
  assert.equal(calls, 2);
  assert.equal(f.store.notification(original.id)?.status, 'BLOCKED');
  assert.ok(f.store.notification(original.id)?.supersededBy);
  assert.equal(
    f.store.notifications().find((n) => n.kind === 'SUMMARY')?.status,
    'DELIVERED'
  );
});
test('summary uses last-known wording when monitoring cannot verify current risk', async (t) => {
  const f = await queued();
  t.after(f.close);
  const bodies: string[] = [];
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    currentMonitoringTrusted: () => false,
    sender: {
      send: async (p) => {
        bodies.push(p.text);
        return { kind: 'ACCEPTED', evidence: 'fake' };
      }
    }
  });
  await d.runOnce();
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!, /最后已知.*当前无法核实/);
});
test('unknown attempts continue beyond 24 hours without resetting the original retry chain', async (t) => {
  const f = await queued();
  t.after(f.close);
  let calls = 0;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        calls++;
        return { kind: 'UNKNOWN', evidence: 'synthetic no response' };
      }
    }
  });
  const original = f.store.notifications()[0]!;
  for (let i = 0; i < 55; i++) {
    await d.runOnce();
    f.advance(1800000);
  }
  const current = f.store.notification(original.id)!;
  assert.equal(calls, 55);
  assert.equal(current.failureCount, 55);
  assert.equal(current.retryChainId, original.retryChainId);
  assert.equal(current.firstPendingAt, original.firstPendingAt);
});
test('changed facts cannot supersede SENDING and become a summary only after the attempt result is saved', async (t) => {
  const f = await queued();
  t.after(f.close);
  let release!: (r: DingtalkAttemptResult) => void;
  let calls = 0;
  const d = new NotificationDispatcher({
    store: f.store,
    nowMs: () => Date.parse(f.clock()),
    random: () => 0,
    sender: {
      send: async () => {
        calls++;
        return calls === 1
          ? new Promise((r) => {
              release = r;
            })
          : { kind: 'ACCEPTED', evidence: 'fake' };
      }
    }
  });
  const run = d.runOnce();
  await new Promise((r) => setImmediate(r));
  const original = f.store.notifications()[0]!;
  f.restoreLookups();
  await f.reconciliation.run(f.strategyId);
  f.store.coalesce(original.alertId);
  await d.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.store.notification(original.id)?.supersededBy, null);
  release({ kind: 'UNKNOWN', evidence: 'fake lost response' });
  await run;
  f.advance(10000);
  await d.runOnce();
  assert.equal(calls, 2);
  assert.equal(f.store.notification(original.id)?.status, 'UNKNOWN');
  assert.ok(f.store.notification(original.id)?.supersededBy);
});
test('startup recovers a committed intent without a retained result as UNKNOWN and duplicate completion is idempotent', async (t) => {
  const f = await queued();
  t.after(f.close);
  const original = f.store.claimDue(f.clock())!;
  f.store.recoverSending(f.clock(), () => 0);
  const recovered = f.store.notification(original.id)!;
  assert.equal(recovered.status, 'UNKNOWN');
  assert.equal(recovered.attemptId, original.attemptId);
  assert.equal(recovered.failureCount, 1);
  f.store.recordAttemptResult(
    original.id,
    original.attemptId!,
    recovered.diagnostic!,
    recovered.completedAt!,
    () => 0
  );
  assert.equal(f.store.notification(original.id)?.failureCount, 1);
  assert.throws(()=>f.store.recordAttemptResult(
    original.id,
    'unrelated-attempt',
    { kind: 'ACCEPTED', evidence: 'late wrong identity' },
    f.clock(),
    () => 0
  ),/attempt identity failed/);
  assert.equal(f.store.notification(original.id)?.status, 'UNKNOWN');
});
test('critical activity mentions everyone only when configured, including reminders and summaries; recovery never mentions everyone', async (t) => {
  const f = await queued();
  t.after(f.close);
  const alert = {
    ...f.store.alerts()[0]!,
    severity: 'CRITICAL' as const,
    highestSeverity: 'CRITICAL' as const
  };
  for (const kind of ['FIRST', 'UPGRADE', 'REMINDER', 'SUMMARY'] as const) {
    assert.equal(
      newNotification(alert, kind, f.clock(), [], true).frozenPayload.atAll,
      true
    );
    assert.equal(
      newNotification(alert, kind, f.clock(), [], false).frozenPayload.atAll,
      false
    );
  }
  assert.equal(
    newNotification(
      { ...alert, active: false },
      'RECOVERY',
      f.clock(),
      [],
      true
    ).frozenPayload.atAll,
    false
  );
});
