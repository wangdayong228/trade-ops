import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeIdentity } from '../config/exchange-environment.js';
import { redactText } from '../logging/logger.js';
import type { DemoTestConfig } from './config.js';
import { appendDurable } from './evidence.js';
import type { ExitFact } from './process.js';
import type { CaseResult, SuiteResult } from './suite.js';

export function exitCode(cases: Pick<CaseResult, 'required' | 'status'>[]): number {
  return cases.length > 0 && cases.every(c => c.status === 'PASS' || !c.required && c.status === 'NOT_RUN') ? 0 : 1;
}
function durableWrite(path: string, value: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`, fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, path);
}
export function diagnosticError(error: unknown, secrets: readonly string[]): string {
  const seen = new Set<unknown>();
  function describe(value: unknown): string {
    if (seen.has(value)) return '[circular cause]'; seen.add(value);
    if (!(value instanceof Error)) return String(value);
    const children = value instanceof AggregateError ? value.errors.map(child => `\nFailure: ${describe(child)}`).join('') : '';
    return `${value.stack ?? value.message}${children}${value.cause === undefined ? '' : `\nCaused by: ${describe(value.cause)}`}`;
  }
  return redactText(describe(error), secrets);
}
export class DemoReport {
  readonly runId = randomUUID();
  readonly runDirectory: string;
  private locks: string[] = [];
  constructor(config: DemoTestConfig, identity: RuntimeIdentity, metadata: Record<string, string>, private readonly secrets: readonly string[], lockDirectory = join(homedir(), '.trade-ops', 'demo-test-locks')) {
    mkdirSync(config.outputDirectory, { recursive: true, mode: 0o700 });
    this.runDirectory = join(config.outputDirectory, this.runId);
    mkdirSync(this.runDirectory, { mode: 0o700 });
    mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
    try {
      for (const id of ['bitget', 'okx'] as const) {
        const key = createHash('sha256').update(`${id}:${identity.accountAliases[id]}`).digest('hex');
        const path = join(lockDirectory, `${key}.json`);
        let fd: number;
        try { fd = openSync(path, 'wx', 0o600); }
        catch (error) { throw new Error(`demo account unresolved run check failed: expected no active/unreviewed run for ${id}/${identity.accountAliases[id]}; actual marker ${path}; inspect previous report before manually removing marker`, { cause: error }); }
        try { writeFileSync(fd, JSON.stringify({ runId: this.runId, runDirectory: this.runDirectory, exchangeId: id, accountAlias: identity.accountAliases[id] })); fsyncSync(fd); } finally { closeSync(fd); }
        this.locks.push(path);
      }
      durableWrite(join(this.runDirectory, 'manifest.json'), JSON.stringify({ runId: this.runId, utc: new Date().toISOString(), identity, config, metadata }, null, 2));
      durableWrite(join(this.runDirectory, 'submissions.jsonl'), '');
    } catch (error) { for (const path of this.locks) unlinkSync(path); this.locks = []; throw error; }
  }
  private sanitize(value: unknown): unknown {
    if (typeof value === 'string') return redactText(value, this.secrets);
    if (Array.isArray(value)) return value.map(v => this.sanitize(v));
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.sanitize(item)]));
    return value;
  }
  async record(event: unknown): Promise<void> { appendDurable(join(this.runDirectory, 'events.jsonl'), this.sanitize(event)); }
  finish(result: SuiteResult, processExit: ExitFact): number {
    let code = processExit.code === 0 && processExit.signal === null ? exitCode(result.cases) : 1;
    const blocked = (error: unknown) => {
      code = 1;
      const detail = diagnosticError(error, this.secrets);
      result = { ...result, cases: [...result.cases, { id: 'REPORT', required: true, status: 'BLOCKED', taskIds: [], detail }] };
    };
    const verifyMarker = (path: string) => {
      const marker = JSON.parse(readFileSync(path, 'utf8')) as { runId: string };
      if (marker.runId !== this.runId) throw new Error(`demo account marker ownership check failed at ${path}: expected ${this.runId}; actual ${marker.runId}`);
    };
    // Check every owner before releasing any marker or publishing success.
    if (code === 0) {
      try { for (const path of this.locks) verifyMarker(path); }
      catch (error) { blocked(error); }
    }
    this.writeReport(result, processExit, code);
    if (code === 0) {
      try { for (const path of this.locks) { verifyMarker(path); unlinkSync(path); } }
      catch (error) { blocked(error); this.writeReport(result, processExit, code); }
    }
    return code;
  }
  private writeReport(result: SuiteResult, processExit: ExitFact, code: number): void {
    const final = this.sanitize({ runId: this.runId, utc: new Date().toISOString(), exitCode: code, processExit, ...result });
    durableWrite(join(this.runDirectory, 'report.json'), JSON.stringify(final, null, 2));
    const markdown = [`# 模拟盘自动测试报告`, '', `运行：${this.runId}`, `结果：${code === 0 ? 'PASS' : '未通过'}；退出码 ${code}`, `测试进程退出：code=${processExit.code}，signal=${processExit.signal}`, '', '| 案例 | 结果 | 说明 |', '| --- | --- | --- |', ...result.cases.map(c => `| ${c.id} | ${c.status} | ${c.detail.replaceAll('|', '/').replaceAll('\n', ' ')} |`), '', `保留持仓：${JSON.stringify(result.retainedPositions ?? '未完成最终核账，必须人工核对原订单')}`, '', '成功会保留已知配平模拟持仓；不自动撤单、平仓或还原账户。详细预检、原 ID、提交与核账证据见 events.jsonl / submissions.jsonl。', code === 0 ? '所有必需案例通过；D03 可因自然条件未出现而 NOT_RUN。' : '停止新测试；审查原任务、原数据库及未决订单后，再人工处置账户运行标记。'];
    durableWrite(join(this.runDirectory, 'report.md'), redactText(markdown.join('\n'), this.secrets));
  }
}
