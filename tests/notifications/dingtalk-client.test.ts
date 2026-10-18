import assert from 'node:assert/strict';
import test from 'node:test';
import { DingtalkClient } from '../../src/notifications/dingtalk-client.js';
import { configuredSecretValues } from '../../src/logging/logger.js';
import { redactEvidenceText } from '../../src/errors/error-evidence.js';
const config = {
  status: 'READY' as const,
  accessToken: 'synthetic-token',
  secret: 'synthetic-secret',
  atAllOnCritical: false
};
const payload = { title: '合成报警', text: '任务 fake-1', atAll: false };
test('signs with the independently computed HMAC vector, encodes once, and re-signs each request', async () => {
  let time = 1729152000000;
  const requests: URL[] = [];
  const client = new DingtalkClient({
    config,
    nowMs: () => time,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      assert.equal(url.origin, 'https://oapi.dingtalk.com');
      assert.equal(url.pathname, '/robot/send');
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.method, 'POST');
      assert.equal(JSON.parse(String(init?.body)).at.isAtAll, false);
      return new Response('{"errcode":0}');
    }
  });
  assert.equal((await client.send(payload)).kind, 'ACCEPTED');
  assert.equal(
    requests[0]?.searchParams.get('sign'),
    'tRNw/hDqS8isepsZWwo8alEgUquwe3VpvsFq+Zed1hM='
  );
  time++;
  await client.send(payload);
  assert.notEqual(
    requests[0]?.searchParams.get('sign'),
    requests[1]?.searchParams.get('sign')
  );
});
for (const [status, body, kind] of [
  [200, '{"errcode":0}', 'ACCEPTED'],
  [200, '{"errcode":"0"}', 'ACCEPTED'],
  [200, '{"errcode":410100}', 'REJECTED'],
  [429, '{"errcode":410100}', 'REJECTED'],
  [503, '{"errcode":0}', 'UNKNOWN'],
  [200, '{"errcode":-1}', 'UNKNOWN'],
  [200, '{"errcode":310000}', 'BLOCKED'],
  [200, '{"errcode":false}', 'UNKNOWN'],
  [200, '{"errcode":null}', 'UNKNOWN'],
  [200, '{"errcode":"00"}', 'UNKNOWN'],
  [200, '{}', 'UNKNOWN'],
  [200, 'not json', 'UNKNOWN']
] as const)
  test(`strict DingTalk response ${status}/${body}`, async () => {
    let calls = 0;
    const c = new DingtalkClient({
      config,
      fetch: async () => {
        calls++;
        return new Response(body, { status });
      }
    });
    const result = await c.send(payload);
    assert.equal(result.kind, kind);
    assert.equal(calls, 1);
    if (status === 429 || body.includes('410100'))
      assert.ok(result.cooldownMs! >= 600000);
  });
test('overall deadline includes hanging body and does not rely on fetch honoring AbortSignal', async () => {
  let timeout!: () => void;
  let requestedMs = 0;
  const c = new DingtalkClient({
    config,
    fetch: async () => new Response(new ReadableStream({ start() {} })),
    setTimer: (fn, ms) => {
      timeout = fn;
      requestedMs = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {}
  });
  const running = c.send(payload);
  await new Promise((r) => setImmediate(r));
  timeout();
  assert.equal((await running).kind, 'UNKNOWN');
  assert.equal(requestedMs, 10000);
});
test('credentials, signatures and nested URL errors cannot enter public evidence', async () => {
  const c = new DingtalkClient({
    config,
    fetch: async (input) => {
      throw new Error(`network ${String(input)}`, {
        cause: new Error('synthetic-secret')
      });
    }
  });
  const result = await c.send(payload);
  assert.doesNotMatch(
    JSON.stringify(result),
    /synthetic-token|synthetic-secret|sign=[^[]/
  );
  assert.equal(
    configuredSecretValues({
      TRADING_DINGTALK_ACCESS_TOKEN: 'synthetic-token',
      TRADING_DINGTALK_SECRET: 'synthetic-secret'
    }).length,
    2
  );
  assert.doesNotMatch(
    redactEvidenceText(
      'https://oapi.dingtalk.com/robot/send?sign=synthetic-sign'
    ),
    /synthetic-sign/
  );
});
test('a prohibited redirect is blocked without following it', async () => {
  let calls = 0;
  const c = new DingtalkClient({
    config,
    fetch: async () => {
      calls++;
      return new Response('', {
        status: 302,
        headers: { location: 'https://invalid.example' }
      });
    }
  });
  assert.equal((await c.send(payload)).kind, 'BLOCKED');
  assert.equal(calls, 1);
});
test('429 with contradictory success is blocked and a hanging 429 body retains the channel cooldown', async () => {
  const c = new DingtalkClient({
    config,
    fetch: async () => new Response('{"errcode":0}', { status: 429 })
  });
  const result = await c.send(payload);
  assert.equal(result.kind, 'BLOCKED');
  assert.ok(result.cooldownMs! >= 600000);
  let expire!: () => void;
  const slow = new DingtalkClient({
    config,
    fetch: async () =>
      new Response(new ReadableStream({ start() {} }), {
        status: 429,
        headers: { 'retry-after': '1200' }
      }),
    setTimer: (fn) => {
      expire = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {}
  });
  const running = slow.send(payload);
  await new Promise((r) => setImmediate(r));
  expire();
  const timeout = await running;
  assert.equal(timeout.kind, 'UNKNOWN');
  assert.ok(timeout.cooldownMs! >= 1200000);
});
for (const [code, scope, repairable] of [
  [400101, 'CHANNEL', true],
  [400102, 'CHANNEL', true],
  [400106, 'CHANNEL', true],
  [400013, 'CHANNEL', true],
  [310000, 'CHANNEL', true],
  [40035, 'ITEM', false],
  [43004, 'ITEM', false],
  [400105, 'ITEM', false],
  [430101, 'ITEM', false],
  [430102, 'ITEM', false],
  [430103, 'ITEM', false],
  [430104, 'ITEM', false],
  [123456, 'CHANNEL', false]
] as const)
  test(`official robot error classification ${code}`, async () => {
    const c = new DingtalkClient({
      config,
      fetch: async () =>
        new Response(
          JSON.stringify({
            errcode: code,
            errmsg: 'synthetic documented category'
          })
        )
    });
    const r = await c.send(payload);
    assert.equal(r.kind, 'BLOCKED');
    assert.equal(r.scope, scope);
    assert.equal(typeof r.repairTag === 'string', repairable);
  });
