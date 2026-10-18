import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import ccxt from 'ccxt';
import { isEntrypoint, loadRuntimeConfig } from '../main.js';
import { resolveDemoRuntimeEnvironment } from '../config/exchange-environment.js';
import { configuredSecretValues } from '../logging/logger.js';
import { parseDemoTestConfig, readDemoTestArguments, type DemoTestConfig } from './config.js';
import { DemoProcess, type ExitFact } from './process.js';
import { DemoReport, diagnosticError } from './report.js';
import { readSubmissions } from './evidence.js';
import { acceptanceCases, runDemoSuite, type DemoSuiteDriver, type SuiteResult } from './suite.js';

export interface DemoTestController { start(): Promise<void>; stop(): Promise<ExitFact>; driver: DemoSuiteDriver }
export async function runWithController(config: DemoTestConfig, report: DemoReport, controller: DemoTestController, secrets: readonly string[], signal: AbortSignal): Promise<number> {
  let result: SuiteResult = { cases: acceptanceCases() }, processExit: ExitFact = { code: null, signal: null };
  const blocked = (error: unknown) => {
    const detail = diagnosticError(error, secrets);
    result.error = result.error ? `${result.error}\n${detail}` : detail;
    const target = result.cases.find(c => c.required && c.status !== 'PASS') ?? result.cases.at(-1)!;
    target.status = 'BLOCKED'; target.detail = result.error;
  };
  try {
    signal.throwIfAborted(); await controller.start();
    result = await runDemoSuite(config, controller.driver, value => report.record(value), signal);
  } catch (error) { blocked(error); }
  finally {
    try { processExit = await controller.stop(); }
    catch (error) { blocked(error); }
    try { await report.record({ phase: 'test-process-exit', processExit }); }
    catch (error) { blocked(error); }
  }
  return report.finish(result, processExit);
}

export async function runDemoTest(args: readonly string[], suppliedEnv: NodeJS.ProcessEnv): Promise<number> {
  const configPath = readDemoTestArguments(args); // No config or credential access before explicit execution.
  const config = parseDemoTestConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  const env = resolveDemoRuntimeEnvironment({ ...suppliedEnv, TRADING_DATABASE_PATH: join(config.outputDirectory, 'preflight-only.sqlite'), PORT: String(config.port), HOST: '127.0.0.1', TRADING_POSITION_RISK_ENABLED: 'false' });
  const runtime = loadRuntimeConfig(env);
  const metadata = { commit: execFileSync('git', ['rev-parse', 'HEAD'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim(), node: process.version, ccxt: ccxt.version };
  const report = new DemoReport(config, runtime.identity, metadata, configuredSecretValues(env));
  const processDriver = new DemoProcess({ env, runDirectory: report.runDirectory, port: config.port, timeoutMs: config.shutdownTimeoutMs });
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('operator interruption; preserve original task IDs and database'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    const base = `http://127.0.0.1:${config.port}`;
    const driver: DemoSuiteDriver = {
      async http(method, path, body) {
        const response = await fetch(`${base}${path}`, { method, headers: { origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(config.caseTimeoutMs)]) });
        const text = await response.text();
        if (!response.ok) throw new Error(`${method} ${path} HTTP check failed: expected 2xx; actual ${response.status}; body=${text}`);
        return JSON.parse(text) as unknown;
      },
      rpc: (operation, params) => processDriver.rpc(operation, params),
      restart: () => processDriver.restart(),
      async submissions() { return readSubmissions(join(report.runDirectory, 'submissions.jsonl')); },
      pause: ms => new Promise(resolve => setTimeout(resolve, ms))
    };
    const code = await runWithController(config, report, { start: () => processDriver.start(), stop: () => processDriver.stop(), driver }, configuredSecretValues(env), abort.signal);
    process.stdout.write(`模拟盘自动测试${code === 0 ? '通过' : '未通过'}；报告：${join(report.runDirectory, 'report.md')}\n`);
    return code;
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  }
}
if (isEntrypoint(import.meta.url, process.argv[1])) {
  void runDemoTest(process.argv.slice(2), process.env).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`${diagnosticError(error, configuredSecretValues(process.env))}\n`); process.exitCode = 1;
  });
}
