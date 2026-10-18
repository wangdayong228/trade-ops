import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeSuiteFixture } from '../support/demo-suite-fixture.js';
const modulePath = '../../src/demo-test/report.js';
const mainPath = '../../src/demo-test/main.js';

test('required NOT_RUN and any FAIL/BLOCKED prevent success; conditional absence is explicit', async () => {
  const { exitCode } = await import(modulePath);
  assert.equal(exitCode([{ required: true, status: 'NOT_RUN' }]), 1);
  assert.equal(exitCode([{ required: true, status: 'PASS' }, { required: false, status: 'NOT_RUN' }]), 0);
  assert.equal(exitCode([{ required: false, status: 'FAIL' }]), 1);
});

test('failure diagnostics retain every aggregate failure and cause while excluding secrets', async () => {
  const { diagnosticError } = await import(modulePath);
  const error = new AggregateError([new Error('original order lookup unavailable'), new Error('evidence ENOSPC synthetic-secret')], 'stopped with unresolved original IDs');
  const output = diagnosticError(error, ['synthetic-secret']);
  assert.match(output, /original order lookup unavailable/);
  assert.match(output, /ENOSPC/); assert.doesNotMatch(output, /synthetic-secret/);
});

test('account markers survive interruption and redact report evidence', async () => {
  const { DemoReport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-report-'));
  const f = makeSuiteFixture(), config = { ...f.config, outputDirectory: join(dir, 'output') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  try {
    const report = new DemoReport(config, identity, { commit: 'synthetic-commit', node: process.version, ccxt: '4.5.68' }, ['synthetic-secret'], join(dir, 'locks'));
    await report.record({ error: 'failed with synthetic-secret' });
    assert.equal(readFileSync(join(report.runDirectory, 'events.jsonl'), 'utf8').includes('synthetic-secret'), false);
    assert.throws(() => new DemoReport(config, identity, {}, [], join(dir, 'locks')), /account.*unresolved/);
    report.finish({ cases: [{ id: 'D04', required: true, status: 'NOT_RUN', taskIds: [], detail: 'not active' }] }, { code: 0, signal: null });
    assert.ok(readFileSync(join(report.runDirectory, 'report.md'), 'utf8').includes('NOT_RUN'));
    assert.throws(() => new DemoReport(config, identity, {}, [], join(dir, 'locks')), /unresolved/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI checks execute before reading config or credentials', () => {
  const result = spawnSync(process.execPath, [new URL(mainPath, import.meta.url).pathname, '--config', '/not-read-secret-file'], { env: {}, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /execute/);
  assert.doesNotMatch(result.stdout + result.stderr, /ENOENT/);
});

test('report write failure cannot produce a successful return or release account markers', async () => {
  const { DemoReport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-report-failure-'));
  const f = makeSuiteFixture(), config = { ...f.config, outputDirectory: join(dir, 'output') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  try {
    const report = new DemoReport(config, identity, {}, [], join(dir, 'locks'));
    rmSync(report.runDirectory, { recursive: true });
    assert.throws(() => report.finish({ cases: [{ id: 'D06', required: true, status: 'PASS', taskIds: [], detail: 'done' }] }, { code: 0, signal: null }), /ENOENT/);
    assert.throws(() => new DemoReport(config, identity, {}, [], join(dir, 'locks')), /unresolved/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('foreign marker blocks final success before releasing any account marker', async () => {
  const { DemoReport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-report-owner-'));
  const config = { ...makeSuiteFixture().config, outputDirectory: join(dir, 'out') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  const locks = join(dir, 'locks');
  try {
    const report = new DemoReport(config, identity, {}, [], locks);
    const paths = readdirSync(locks).map(name => join(locks, name));
    writeFileSync(paths[1]!, JSON.stringify({ runId: 'foreign-run' }));
    assert.equal(report.finish({ cases: [{ id: 'D06', required: true, status: 'PASS', taskIds: [], detail: 'done' }] }, { code: 0, signal: null }), 1);
    assert.equal(readdirSync(locks).length, 2);
    assert.equal(JSON.parse(readFileSync(paths[1]!, 'utf8')).runId, 'foreign-run');
    const saved = JSON.parse(readFileSync(join(report.runDirectory, 'report.json'), 'utf8'));
    assert.equal(saved.exitCode, 1);
    assert.equal(saved.cases.at(-1).status, 'BLOCKED');
    assert.match(saved.cases.at(-1).detail, /expected .*actual foreign-run/);
    assert.match(readFileSync(join(report.runDirectory, 'report.md'), 'utf8'), /退出码 1/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('marker deletion failure is recorded as nonzero in both final reports', async () => {
  const { DemoReport } = await import(modulePath);
  const dir = mkdtempSync(join(tmpdir(), 'demo-report-unlink-'));
  const config = { ...makeSuiteFixture().config, outputDirectory: join(dir, 'out') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  const locks = join(dir, 'locks');
  try {
    const report = new DemoReport(config, identity, {}, [], locks);
    chmodSync(locks, 0o500);
    assert.equal(report.finish({ cases: [{ id: 'D06', required: true, status: 'PASS', taskIds: [], detail: 'done' }] }, { code: 0, signal: null }), 1);
    assert.equal(readdirSync(locks).length, 2);
    const saved = JSON.parse(readFileSync(join(report.runDirectory, 'report.json'), 'utf8'));
    assert.equal(saved.exitCode, 1);
    assert.match(saved.cases.at(-1).detail, /EACCES|EPERM/);
    assert.match(readFileSync(join(report.runDirectory, 'report.md'), 'utf8'), /退出码 1/);
  } finally { chmodSync(locks, 0o700); rmSync(dir, { recursive: true, force: true }); }
});

test('full fake suite produces reports, waits for exit, and releases only successful account markers', async () => {
  const { DemoReport } = await import(modulePath);
  const { runWithController } = await import(mainPath);
  assert.equal(typeof runWithController, 'function', 'CLI and fake acceptance must share one lifecycle');
  const dir = mkdtempSync(join(tmpdir(), 'demo-run-fake-'));
  const f = makeSuiteFixture({ loseConfirmation: true });
  const config = { ...f.config, outputDirectory: join(dir, 'out') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  try {
    const report = new DemoReport(config, identity, { source: 'synthetic-fake' }, [], join(dir, 'locks'));
    let exited = false;
    const code = await runWithController(config, report, { async start() {}, driver: f.driver, async stop() { await new Promise(resolve => setTimeout(resolve, 5)); exited = true; return { code: 0, signal: null }; } }, [], new AbortController().signal);
    assert.equal(code, 0); assert.equal(exited, true);
    const result = JSON.parse(readFileSync(join(report.runDirectory, 'report.json'), 'utf8'));
    assert.equal(result.cases.length, 17); assert.equal(result.processExit.code, 0);
    assert.equal(result.cases.find((c: { id: string }) => c.id === 'D05-ten').status, 'PASS');
    new DemoReport(config, identity, {}, [], join(dir, 'locks'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unproven process exit is reported BLOCKED and cannot release account markers', async () => {
  const { DemoReport } = await import(modulePath);
  const { runWithController } = await import(mainPath);
  assert.equal(typeof runWithController, 'function');
  const dir = mkdtempSync(join(tmpdir(), 'demo-run-exit-'));
  const f = makeSuiteFixture(), config = { ...f.config, outputDirectory: join(dir, 'out') };
  const identity = { environment: 'demo', accountAliases: { bitget: 'synthetic-bitget', okx: 'synthetic-okx' } };
  try {
    const report = new DemoReport(config, identity, {}, [], join(dir, 'locks'));
    const code = await runWithController(config, report, { async start() {}, driver: f.driver, async stop() { throw new Error('actual child exit unavailable'); } }, [], new AbortController().signal);
    assert.equal(code, 1);
    assert.match(readFileSync(join(report.runDirectory, 'report.md'), 'utf8'), /actual child exit unavailable/);
    assert.throws(() => new DemoReport(config, identity, {}, [], join(dir, 'locks')), /unresolved/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
