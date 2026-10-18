import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
const modulePath = '../../src/demo-test/process.js';

test('real isolated fake application stops, exits, and restarts with its original database', async () => {
  const { DemoProcess } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-child-'));
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const port = address.port;
  await new Promise<void>(r => server.close(() => r()));
  writeFileSync(join(dir, 'submissions.jsonl'), '');
  const processDriver = new DemoProcess({ env: SYNTHETIC_DEMO_ENV, runDirectory: dir, port, timeoutMs: 10000, entry: new URL('../support/demo-test-child.js', import.meta.url) });
  try {
    await processDriver.start();
    const first = await processDriver.rpc('identity', {});
    const exit = await processDriver.stop(); assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    await processDriver.start();
    assert.deepEqual(await processDriver.rpc('identity', {}), first);
    await processDriver.disconnect();
    assert.equal(processDriver.lastExit.code, 0);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/runtime-environment`));
  } finally { await processDriver.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('occupied port is rejected by the test process before construction or exchange access', async () => {
  const { assertPortAvailable } = await import(modulePath);
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try { await assert.rejects(assertPortAvailable(address.port), /EADDRINUSE/); }
  finally { await new Promise<void>(r => server.close(() => r())); }
});
