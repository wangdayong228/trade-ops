import assert from 'node:assert/strict';
import test from 'node:test';
const modulePath = '../../src/demo-test/suite.js';
const fixturePath = '../support/demo-suite-fixture.js';

test('case matrix includes all six roles/modes, mandatory active restart and actual ten batches', async () => {
  const { acceptanceCases } = await import(modulePath);
  const cases = acceptanceCases();
  assert.equal(cases.filter((c: { id: string }) => c.id.startsWith('D02')).length, 6);
  assert.equal(cases.filter((c: { id: string }) => c.id.startsWith('D05')).length, 7);
  assert.equal(cases.find((c: { id: string }) => c.id === 'D03').required, false);
  assert.equal(cases.find((c: { id: string }) => c.id === 'D04').required, true);
});

test('unknown confirmation never repeats authorization or creates a replacement task', async () => {
  const { runDemoSuite } = await import(modulePath);
  const { makeSuiteFixture } = await import(fixturePath);
  const f = makeSuiteFixture({ loseConfirmation: true });
  const result = await runDemoSuite(f.config, f.driver, async () => {});
  assert.equal(result.cases.every((c: { status: string; required: boolean }) => !c.required || c.status === 'PASS'), true);
  assert.ok([...f.confirmations.values()].every((n: number) => n === 1));
  assert.equal(f.restarts(), 1);
});

test('GTC timeout blocks later confirmations; missing active recovery cannot pass', async () => {
  const { runDemoSuite } = await import(modulePath);
  const { makeSuiteFixture } = await import(fixturePath);
  const f = makeSuiteFixture({ stuckGtc: true });
  const result = await runDemoSuite({ ...f.config, caseTimeoutMs: 30 }, f.driver, async () => {});
  assert.equal([...f.confirmations.values()].reduce((a: number, b: number) => a + b, 0), 1);
  assert.ok(result.cases.some((c: { status: string }) => c.status === 'BLOCKED'));
  const missed = makeSuiteFixture({ noActiveState: true });
  const other = await runDemoSuite(missed.config, missed.driver, async () => {});
  assert.equal(other.cases.find((c: { id: string }) => c.id === 'D04').status, 'NOT_RUN');
  assert.ok(other.cases.some((c: { required: boolean; status: string }) => c.required && c.status !== 'PASS'));
});

test('each case checks independent account deltas before authorizing the next case', async () => {
  const { runDemoSuite } = await import(modulePath);
  const { makeSuiteFixture } = await import(fixturePath);
  const f = makeSuiteFixture();
  const original = f.driver.rpc.bind(f.driver);
  f.driver.rpc = async (operation: string, params: unknown) => {
    const value = await original(operation, params);
    if (operation === 'finalize') value.wallets['okx:cash'].USDT = '999999';
    return value;
  };
  const result = await runDemoSuite(f.config, f.driver, async () => {});
  assert.equal([...f.confirmations.values()].reduce((a: number, b: number) => a + b, 0), 1);
  assert.ok(result.cases.some((c: { status: string }) => c.status === 'FAIL'));
});

test('missing remote fee evidence is BLOCKED and stops further authorization', async () => {
  const { runDemoSuite } = await import(modulePath);
  const { makeSuiteFixture } = await import(fixturePath);
  const f = makeSuiteFixture(), original = f.driver.rpc.bind(f.driver);
  f.driver.rpc = async (operation: string, params: unknown) => {
    const value = await original(operation, params);
    if (operation === 'observe') value[0].fills[0].fees = [];
    return value;
  };
  const result = await runDemoSuite(f.config, f.driver, async () => {});
  assert.equal(result.cases.find((c: { id: string }) => c.id === 'D02-bitget-CONCURRENT').status, 'BLOCKED');
  assert.equal(f.confirmations.size, 1);
});
