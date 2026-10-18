import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';

const modulePath = '../../src/demo-test/config.js';
const valid = { symbol: 'ETH/USDT', baseQuantity: '0.01', shortLoop: { totalBaseQuantity: '0.02', batchBaseQuantity: '0.01' }, tenLoop: { totalBaseQuantity: '0.1', batchBaseQuantity: '0.01', spotExchangeId: 'okx' }, pollMs: 100, caseTimeoutMs: 60000, suiteTimeoutMs: 1800000, shutdownTimeoutMs: 30000, port: 3101, outputDirectory: '/tmp/demo-test-output' };

test('demo config requires explicit execute and an absolute config path', async () => {
  const { readDemoTestArguments } = await import(modulePath);
  assert.throws(() => readDemoTestArguments(['--config', '/tmp/x.json']), /execute/);
  assert.throws(() => readDemoTestArguments(['--execute', '--config', 'x.json']), /absolute/);
  assert.throws(() => readDemoTestArguments(['--execute', '--config', '/tmp/x.json', '--other']), /arguments/);
  assert.equal(readDemoTestArguments(['--config', '/tmp/x.json', '--execute']), '/tmp/x.json');
});

test('demo config rejects missing fields, unsafe defaults and unknown secrets', async () => {
  const { parseDemoTestConfig } = await import(modulePath);
  assert.deepEqual(parseDemoTestConfig(valid), valid);
  for (const [key, value] of Object.entries({ symbol: 'eth/usdt', baseQuantity: '0', pollMs: 0, port: 3000, outputDirectory: 'relative' })) {
    assert.throws(() => parseDemoTestConfig({ ...valid, [key]: value }), new RegExp(key));
  }
  assert.throws(() => parseDemoTestConfig({ ...valid, apiKey: 'synthetic-secret' }), /unknown.*apiKey/);
  assert.throws(() => parseDemoTestConfig({ ...valid, shortLoop: { totalBaseQuantity: '0.01', batchBaseQuantity: '0.01' } }), /2.*3/);
  assert.throws(() => parseDemoTestConfig({ ...valid, tenLoop: { ...valid.tenLoop, totalBaseQuantity: '0.09' } }), /10/);
  assert.throws(() => parseDemoTestConfig({}), /symbol/);
  assert.throws(() => parseDemoTestConfig({ ...valid, suiteTimeoutMs: 2147483648 }), /suiteTimeoutMs/);
});

test('offline integration aggregation includes recovery, protocol and every new runner test', async () => {
  const { integrationTestFiles } = await import(modulePath);
  const files: string[] = integrationTestFiles();
  assert.ok(files.includes('dist/tests/acceptance/hedge-crash-recovery.test.js'));
  assert.ok(files.includes('dist/tests/exchanges/ccxt-environment.test.js'));
  assert.ok(files.includes('dist/tests/demo-test/config.test.js'));
  assert.ok(files.every(existsSync));
  assert.equal(new Set(files).size, files.length);
});

test('offline integration does not turn skipped, cancelled, empty or timed-out runs into success', async () => {
  const { integrationExitCode } = await import(modulePath);
  const output = '# tests 4\n# pass 4\n# fail 0\n# cancelled 0\n# skipped 0\n';
  assert.equal(integrationExitCode(output, 0), 0);
  assert.equal(integrationExitCode(output.replace('# skipped 0', '# skipped 1'), 0), 1);
  assert.equal(integrationExitCode(output.replace('# cancelled 0', '# cancelled 1'), 0), 1);
  assert.equal(integrationExitCode(output, null), 1);
  assert.equal(integrationExitCode('', 0), 1);
});
