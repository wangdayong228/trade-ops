import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fork } from 'node:child_process';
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

test('actual runner death disconnects its application and closes the HTTP listener', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-orphan-'));
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, '127.0.0.1', r));
  const address = socket.address(); assert.ok(address && typeof address !== 'string'); const port = address.port;
  await new Promise<void>(r => socket.close(() => r()));
  writeFileSync(join(dir, 'submissions.jsonl'), '');
  const parent = fork(new URL('../support/demo-test-orphan-parent.js', import.meta.url), [dir, String(port)], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const exited = new Promise<number | null>(resolve => parent.once('exit', resolve));
    await new Promise<void>((resolve, reject) => { parent.once('message', () => resolve()); parent.once('error', reject); parent.once('exit', code => { if (code !== 0) reject(new Error(`fake parent exit ${code}`)); }); });
    assert.equal(await exited, 0);
    const deadline = Date.now() + 5000;
    let closed = false;
    while (Date.now() < deadline && !closed) {
      try { await fetch(`http://127.0.0.1:${port}/api/runtime-environment`, { signal: AbortSignal.timeout(500) }); }
      catch { closed = true; }
      if (!closed) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(closed, true, 'orphan HTTP listener must close');
  } finally { parent.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});

test('shutdown timeout obtains actual SIGKILL exit evidence and is not a clean exit', async () => {
  const { DemoProcess } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-stuck-'));
  const child = new DemoProcess({ env: SYNTHETIC_DEMO_ENV, runDirectory: dir, port: 3109, timeoutMs: 300, entry: new URL('../support/demo-test-stuck-child.js', import.meta.url) });
  try {
    await child.start();
    const exit = await child.stop();
    assert.equal(exit.code, null); assert.equal(exit.signal, 'SIGKILL');
    assert.deepEqual(child.lastExit, exit);
  } finally { await child.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('an external stop supersedes an in-progress restart and cannot leave a new application running', async () => {
  const { DemoProcess } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-restart-stop-'));
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, '127.0.0.1', r));
  const address = socket.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port; await new Promise<void>(r => socket.close(() => r()));
  writeFileSync(join(dir, 'submissions.jsonl'), '');
  const child = new DemoProcess({ env: SYNTHETIC_DEMO_ENV, runDirectory: dir, port, timeoutMs: 5000, entry: new URL('../support/demo-test-child.js', import.meta.url) });
  try {
    await child.start();
    const restart = child.restart();
    const results = await Promise.allSettled([restart, child.stop()]);
    assert.equal(results[0]!.status, 'rejected', 'external stop must supersede pending restart');
    await assert.rejects(child.rpc('identity', {}), /disconnected/);
  } finally { await child.stop(); rmSync(dir, { recursive: true, force: true }); }
});
