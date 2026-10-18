import { readdirSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Decimal } from './decimal.js';

export interface LoopConfig { totalBaseQuantity: string; batchBaseQuantity: string }
export interface DemoTestConfig {
  symbol: string;
  baseQuantity: string;
  shortLoop: LoopConfig;
  tenLoop: LoopConfig & { spotExchangeId: 'bitget' | 'okx' };
  pollMs: number;
  caseTimeoutMs: number;
  suiteTimeoutMs: number;
  shutdownTimeoutMs: number;
  port: number;
  outputDirectory: string;
}

export function check(condition: unknown, field: string, expected: string, actual: unknown): asserts condition {
  if (!condition) throw new Error(`${field} check failed: expected ${expected}; actual ${String(actual)}`);
}
export function object(value: unknown, field: string): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), field, 'object', typeof value);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(value)) check(allowed.includes(key), field, 'known fields', `unknown field ${key}`);
}
export function positiveQuantity(value: unknown, field: string): string {
  check(typeof value === 'string' && value.length <= 64 && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && new Decimal(value).gt(0), field, 'explicit positive decimal string', 'missing-or-invalid');
  return value;
}
function loop(value: unknown, field: string, min: number, max: number): LoopConfig {
  const item = object(value, field);
  keys(item, field === 'tenLoop' ? ['totalBaseQuantity', 'batchBaseQuantity', 'spotExchangeId'] : ['totalBaseQuantity', 'batchBaseQuantity'], field);
  const totalBaseQuantity = positiveQuantity(item.totalBaseQuantity, `${field}.totalBaseQuantity`);
  const batchBaseQuantity = positiveQuantity(item.batchBaseQuantity, `${field}.batchBaseQuantity`);
  const count = new Decimal(totalBaseQuantity).div(batchBaseQuantity);
  check(count.isInteger() && count.gte(min) && count.lte(max), field, `${min}–${max} requested batches`, count.toString());
  return { totalBaseQuantity, batchBaseQuantity };
}
export function parseDemoTestConfig(value: unknown): DemoTestConfig {
  const item = object(value, 'config');
  keys(item, ['symbol', 'baseQuantity', 'shortLoop', 'tenLoop', 'pollMs', 'caseTimeoutMs', 'suiteTimeoutMs', 'shutdownTimeoutMs', 'port', 'outputDirectory'], 'config');
  check(typeof item.symbol === 'string' && /^[A-Z0-9]+\/USDT$/.test(item.symbol), 'symbol', 'BASE/USDT', 'missing-or-invalid');
  const baseQuantity = positiveQuantity(item.baseQuantity, 'baseQuantity');
  const shortLoop = loop(item.shortLoop, 'shortLoop', 2, 3), ten = loop(item.tenLoop, 'tenLoop', 10, 10);
  const spotExchangeId = object(item.tenLoop, 'tenLoop').spotExchangeId;
  check(spotExchangeId === 'bitget' || spotExchangeId === 'okx', 'tenLoop.spotExchangeId', 'bitget or okx', spotExchangeId);
  for (const name of ['pollMs', 'caseTimeoutMs', 'suiteTimeoutMs', 'shutdownTimeoutMs', 'port'] as const) {
    check(Number.isSafeInteger(item[name]) && Number(item[name]) > 0 && Number(item[name]) <= 2147483647, name, 'positive integer within Node timer range <=2147483647', item[name]);
  }
  check(Number(item.port) <= 65535 && item.port !== 3000, 'port', '1–65535 excluding 3000', item.port);
  check(Number(item.pollMs) < Number(item.caseTimeoutMs) && Number(item.caseTimeoutMs) <= Number(item.suiteTimeoutMs), 'timeouts', 'poll < case <= suite', `${item.pollMs}/${item.caseTimeoutMs}/${item.suiteTimeoutMs}`);
  check(typeof item.outputDirectory === 'string' && isAbsolute(item.outputDirectory) && !item.outputDirectory.includes('\0'), 'outputDirectory', 'absolute path', 'missing-or-invalid');
  return { symbol: item.symbol, baseQuantity, shortLoop, tenLoop: { ...ten, spotExchangeId }, pollMs: Number(item.pollMs), caseTimeoutMs: Number(item.caseTimeoutMs), suiteTimeoutMs: Number(item.suiteTimeoutMs), shutdownTimeoutMs: Number(item.shutdownTimeoutMs), port: Number(item.port), outputDirectory: item.outputDirectory };
}
export function readDemoTestArguments(args: readonly string[]): string {
  check(args.includes('--execute'), 'execute', 'explicit --execute', 'missing');
  const at = args.indexOf('--config'), path = args[at + 1];
  check(at >= 0 && path !== undefined && isAbsolute(path), 'config', 'absolute config path', 'missing-or-relative');
  check(args.length === 3 && args.filter(a => a === '--execute').length === 1, 'arguments', '--config PATH --execute', 'unknown-or-duplicate');
  return path;
}
export function integrationTestFiles(): string[] {
  const requiredAcceptance = ['hedge-crash-recovery', 'hedge-integrity', 'hedge-loop', 'hedge-monitoring', 'hedge-opening', 'quote-budget', 'position-risk-merge-review-fixes', 'position-risk-monitoring', 'position-risk-review-regressions'];
  const acceptance = readdirSync('dist/tests/acceptance').filter(f => f.endsWith('.test.js'));
  for (const name of requiredAcceptance) check(acceptance.includes(`${name}.test.js`), 'offline integration file', `${name}.test.js`, 'missing');
  return [
    ...acceptance.map(f => `dist/tests/acceptance/${f}`),
    ...readdirSync('dist/tests/demo-test').filter(f => f.endsWith('.test.js')).map(f => `dist/tests/demo-test/${f}`),
    ...['demo-main', 'main'].map(f => `dist/tests/${f}.test.js`),
    ...['ccxt-environment', 'ccxt-gateway', 'ccxt-request-control'].map(f => `dist/tests/exchanges/${f}.test.js`),
    'dist/tests/config/exchange-environment.test.js',
    'dist/tests/storage/sqlite-runtime-binding.test.js'
  ].sort();
}
export function integrationExitCode(output: string, status: number | null): number {
  const count = (label: string) => Number(new RegExp(`^# ${label} (\\d+)$`, 'm').exec(output)?.[1] ?? NaN);
  return status === 0 && count('tests') > 0 && count('pass') === count('tests') && count('fail') === 0 && count('cancelled') === 0 && count('skipped') === 0 ? 0 : 1;
}
