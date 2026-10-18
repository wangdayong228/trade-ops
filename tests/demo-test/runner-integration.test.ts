import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';
import { DemoProcess } from '../../src/demo-test/process.js';
import { DemoReport } from '../../src/demo-test/report.js';
import { readSubmissions } from '../../src/demo-test/evidence.js';
import { runWithController } from '../../src/demo-test/main.js';
import { makeSuiteFixture } from '../support/demo-suite-fixture.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import type { DemoSuiteDriver } from '../../src/demo-test/suite.js';

test('runner drives actual HTTP service, loses confirmation responses and restarts against an independent durable fake exchange', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-runner-real-process-'));
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, '127.0.0.1', r));
  const address = socket.address(); assert.ok(address && typeof address !== 'string'); const port = address.port;
  await new Promise<void>(r => socket.close(() => r()));
  const config = { ...makeSuiteFixture().config, port, pollMs: 10, caseTimeoutMs: 15000, suiteTimeoutMs: 45000, outputDirectory: join(dir, 'out') };
  const report = new DemoReport(config, { environment: 'demo', accountAliases: { bitget: 'demo-bitget', okx: 'demo-okx' } }, { source: 'independent-synthetic-exchange' }, Object.values(SYNTHETIC_DEMO_ENV).filter((v): v is string => v !== undefined && v.startsWith('synthetic-')), join(dir, 'locks'));
  const child = new DemoProcess({ env: SYNTHETIC_DEMO_ENV, runDirectory: report.runDirectory, port, timeoutMs: 10000, entry: new URL('../support/demo-test-child.js', import.meta.url) });
  const base = `http://127.0.0.1:${port}`, confirmations = new Map<string, number>();
  let restarts = 0;
  const driver: DemoSuiteDriver = {
    async http(method, path, body) {
      const response = await fetch(`${base}${path}`, { method, headers: { origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
      const text = await response.text(); assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
      if (path.endsWith('/confirm')) { confirmations.set(path, (confirmations.get(path) ?? 0) + 1); throw new Error('synthetic HTTP confirmation response lost after server acceptance'); }
      return JSON.parse(text) as unknown;
    },
    rpc: (operation, params) => child.rpc(operation, params),
    async restart() { restarts++; return child.restart(); },
    async submissions() { return readSubmissions(join(report.runDirectory, 'submissions.jsonl')); },
    pause: ms => new Promise(resolve => setTimeout(resolve, ms))
  };
  try {
    const code = await runWithController(config, report, { start: () => child.start(), stop: () => child.stop(), driver }, [], new AbortController().signal);
    const output = readFileSync(join(report.runDirectory, 'report.md'), 'utf8');
    assert.equal(code, 0, output); assert.equal(restarts, 1);
    assert.ok([...confirmations.values()].every(n => n === 1)); assert.equal(confirmations.size, 13);
    const submissions = readSubmissions(join(report.runDirectory, 'submissions.jsonl'));
    assert.equal(submissions.length, 56); assert.equal(new Set(submissions.map(s => s.clientOrderId)).size, 56);
    assert.equal(child.lastExit?.code, 0);
    const events = readFileSync(join(report.runDirectory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const finalAudit = events.findLast(e => e.phase === 'account-audit');
    assert.equal(finalAudit.final.valuation['bitget:swap:USDT'].unrealizedPnl, '0');
    assert.equal(finalAudit.final.valuation['okx:cash:USDT'].equity, finalAudit.final.wallets['okx:cash'].USDT);
  } finally { await child.stop(); rmSync(dir, { recursive: true, force: true }); }
});
