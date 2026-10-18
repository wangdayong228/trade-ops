import type { ExecutionMode } from '../domain/types.js';
import { auditAccount, auditCase, IncompleteEvidenceError, type AccountFact, type FillFact, type LocalCase, type RemoteOrderFact } from './accounting.js';
import { check, object, type DemoTestConfig } from './config.js';
import type { ExchangeId, SubmissionFact } from './evidence.js';
import type { ExitFact } from './process.js';

export type CaseStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN';
export interface CaseResult { id: string; required: boolean; status: CaseStatus; taskIds: string[]; detail: string }
export interface SuiteResult { cases: CaseResult[]; retainedPositions?: AccountFact['positions']; error?: string }
export interface DemoSuiteDriver {
  http(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown>;
  rpc<T>(operation: string, params: unknown): Promise<T>;
  restart(): Promise<ExitFact>;
  submissions(): Promise<SubmissionFact[]>;
  pause(ms: number): Promise<void>;
}
const combinations = (['bitget', 'okx'] as const).flatMap(spotExchangeId => (['CONCURRENT', 'CONTRACT_FIRST', 'SPOT_FIRST'] as const).map(mode => ({ spotExchangeId, contractExchangeId: spotExchangeId === 'okx' ? 'bitget' as const : 'okx' as const, mode })));
function suffix(item: { spotExchangeId: ExchangeId; mode: ExecutionMode }): string { return `${item.spotExchangeId}-${item.mode}`; }
export function acceptanceCases(): CaseResult[] {
  return ['D01', ...combinations.map(c => `D02-${suffix(c)}`), 'D03', 'D04', ...combinations.map(c => `D05-${suffix(c)}`), 'D05-ten', 'D06'].map(id => ({ id, required: id !== 'D03', status: 'NOT_RUN', taskIds: [], detail: '尚未执行' }));
}
class SuiteFailure extends Error {
  constructor(readonly status: 'FAIL' | 'BLOCKED', message: string) { super(message); }
}
export async function runDemoSuite(config: DemoTestConfig, driver: DemoSuiteDriver, record: (event: unknown) => Promise<void>, signal?: AbortSignal): Promise<SuiteResult> {
  const cases = acceptanceCases(), result: SuiteResult = { cases };
  const entry = (id: string) => cases.find(c => c.id === id)!;
  let current = entry('D01'), restarted = false;
  const suiteDeadline = performance.now() + config.suiteTimeoutMs;
  let caseDeadline = suiteDeadline;
  const fills: FillFact[] = [], knownIds: string[] = [], knownClientIds = new Set<string>();
  const gtcIds = new Map<string, string>(), gtcSeen = new Set<string>();
  let baseline: AccountFact | undefined, since = 0;
  const event = (value: Record<string, unknown>) => record({ utc: new Date().toISOString(), caseId: current.id, ...value });
  async function bounded<T>(operation: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const remaining = Math.min(suiteDeadline, caseDeadline) - performance.now();
    if (remaining <= 0) throw new SuiteFailure('BLOCKED', `${current.id} deadline exceeded; original task IDs=${current.taskIds.join(',')}; no new authorization`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([operation(), new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new SuiteFailure('BLOCKED', `${current.id} operation timeout after ${Math.ceil(remaining)}ms; original task IDs=${current.taskIds.join(',')}`)), remaining); })]); }
    finally { clearTimeout(timer); }
  }
  async function begin(id: string) { current = entry(id); caseDeadline = Math.min(suiteDeadline, performance.now() + config.caseTimeoutMs); await event({ phase: 'begin' }); }
  async function pass(item = current, detail = '全部必需断言通过') { item.status = 'PASS'; item.detail = detail; await event({ phase: 'case-result', result: item }); }
  async function create(path: string, body: unknown): Promise<string> {
    const preview = object(await bounded(() => driver.http('POST', `${path}/preflight`, body)), 'preflight response');
    check(typeof preview.id === 'string' && preview.state === 'PENDING_CONFIRMATION', 'preflight identity', 'pending original task ID', preview.state);
    current.taskIds.push(preview.id);
    await event({ phase: 'preflight', input: body, preview });
    return preview.id;
  }
  async function confirm(path: string, id: string) {
    await event({ phase: 'confirm-once', taskId: id }); // Persist authorization identity before HTTP.
    try { await bounded(() => driver.http('POST', `${path}/${id}/confirm`, { riskAcknowledged: true })); }
    catch (error) { await event({ phase: 'confirmation-response-unknown', taskId: id, error: error instanceof Error ? error.message : String(error) }); }
  }
  async function audit(local: LocalCase) {
    const remote = await bounded(() => driver.rpc<RemoteOrderFact[]>('observe', { id: local.id }));
    const submissions = await driver.submissions();
    let audited: ReturnType<typeof auditCase>;
    try { audited = auditCase(local, remote, submissions); }
    catch (error) { throw new SuiteFailure(error instanceof IncompleteEvidenceError ? 'BLOCKED' : 'FAIL', error instanceof Error ? error.message : String(error)); }
    fills.push(...audited.fills);
    for (const order of local.orders) { knownIds.push(`${order.exchangeId}:${order.exchangeOrderId}`); knownClientIds.add(`${order.exchangeId}:${order.clientOrderId}`); }
    await event({ phase: 'independent-audit', local, remote, submissions: submissions.filter(s => local.orders.some(o => s.exchangeId === o.exchangeId && s.clientOrderId === o.clientOrderId)), totals: audited.totals });
  }
  async function accountCheckpoint() {
    check(baseline !== undefined, 'account baseline', 'captured before authorization', 'missing');
    const final = await bounded(() => driver.rpc<AccountFact>('finalize', { symbol: config.symbol, since, knownOrderIds: knownIds }));
    try { auditAccount(baseline, final, fills); }
    catch (error) { throw new SuiteFailure('FAIL', error instanceof Error ? error.message : String(error)); }
    await event({ phase: 'account-checkpoint', baseline, final, cumulativeFills: fills });
    return final;
  }
  async function inspectGtc(local: LocalCase) {
    const gtcs = local.orders.filter(o => o.role.endsWith('HEDGE_GTC'));
    check(gtcs.length <= 1, 'GTC count', '<=1', gtcs.length);
    const gtc = gtcs[0];
    if (!gtc) return;
    const previous = gtcIds.get(local.id);
    check(previous === undefined || previous === gtc.clientOrderId, 'GTC identity', previous ?? gtc.clientOrderId, gtc.clientOrderId);
    gtcIds.set(local.id, gtc.clientOrderId);
    const attempts = (await driver.submissions()).filter(s => s.exchangeId === gtc.exchangeId && s.clientOrderId === gtc.clientOrderId);
    check(attempts.length <= 1, 'GTC final submissions', '<=1', attempts.length);
    if (gtc.snapshot?.status === 'open') {
      if (gtcSeen.has(local.id)) await pass(entry('D03'), '自然观察到原 GTC 持续挂单；重复查询身份不变且未新增提交');
      gtcSeen.add(local.id);
    }
  }
  async function waitSingle(id: string) {
    for (;;) {
      const status = object(await bounded(() => driver.http('GET', `/api/hedges/${id}`)), 'strategy response');
      const state = object(status.strategy, 'strategy').state;
      await event({ phase: 'status', taskId: id, status });
      if (!restarted && (state === 'EXECUTING' || state === 'WAITING_HEDGE')) {
        await event({ phase: 'active-restart-before', taskId: id, activeState: state, submissions: await driver.submissions() });
        const exit = await bounded(() => driver.restart());
        check(exit.code === 0 && exit.signal === null, 'D04 old process exit', 'code=0 signal=null', JSON.stringify(exit));
        restarted = true; entry('D04').taskIds.push(id);
        await event({ phase: 'active-restart-after', taskId: id, exit });
      }
      const local = await bounded(() => driver.rpc<LocalCase>('local', { id }));
      check(local.id === id, 'local task identity', id, local.id);
      await inspectGtc(local);
      if (local.state === 'HEDGED') {
        await audit(local);
        await accountCheckpoint();
        if (entry('D04').taskIds.includes(id)) await pass(entry('D04'), '实际活跃任务停机、旧进程已退出、沿原库恢复且原角色各一次 POST');
        return;
      }
      if (['FAILED', 'HEDGE_INCOMPLETE', 'PREFLIGHT_INVALIDATED'].includes(local.state)) throw new SuiteFailure('BLOCKED', `${current.id} original task ${id} state=${local.state}; preserve orders and database`);
      await bounded(() => driver.pause(config.pollMs));
    }
  }
  async function runLoop(input: { spotExchangeId: ExchangeId; contractExchangeId: ExchangeId; mode: ExecutionMode }, total: string, batch: string, expectedCount?: number) {
    const id = await create('/api/hedge-loops', { ...input, symbol: config.symbol, totalBaseQuantity: total, batchBaseQuantity: batch });
    await confirm('/api/hedge-loops', id);
    for (;;) {
      const status = object(await bounded(() => driver.http('GET', `/api/hedge-loops/${id}`)), 'loop response');
      await event({ phase: 'loop-status', taskId: id, status });
      const state = object(status.loop, 'loop').state;
      const snapshot = await bounded(() => driver.rpc<{ state: string; batches: (LocalCase & { batchNumber: number; completedAt: string })[] }>('loop', { id }));
      for (const local of snapshot.batches) await inspectGtc(local);
      if (state === 'COMPLETED') {
        check(snapshot.state === 'COMPLETED', 'HTTP/local loop state', 'COMPLETED', snapshot.state);
        const count = snapshot.batches.length;
        check(expectedCount === undefined ? count >= 2 && count <= 3 : count === expectedCount, 'actual loop batches', expectedCount === undefined ? '2–3' : String(expectedCount), count);
        for (const [index, local] of snapshot.batches.entries()) {
          check(local.batchNumber === index + 1, 'loop batch number', String(index + 1), local.batchNumber);
          if (index > 0) {
            const previous = snapshot.batches[index - 1]!;
            check(previous.state === 'HEDGED' && typeof previous.completedAt === 'string' && local.orders.every(o => o.createdAt >= previous.completedAt), 'loop serial completion', 'prior HEDGED before next order plan', `${previous.id}/${previous.completedAt}`);
          }
          await audit(local);
        }
        await accountCheckpoint();
        return;
      }
      if (state === 'STOPPED') throw new SuiteFailure('BLOCKED', `${current.id} loop ${id} stopped; preserve child identities`);
      await bounded(() => driver.pause(config.pollMs));
    }
  }
  try {
    await begin('D01');
    const environment = object(await bounded(() => driver.http('GET', '/api/runtime-environment')), 'environment response');
    check(environment.environment === 'demo' && environment.fundingRateSyncEnabled === false && environment.externalNotificationsEnabled === false, 'runtime environment', 'demo, funding/notifications disabled', JSON.stringify(environment));
    baseline = await bounded(() => driver.rpc<AccountFact>('baseline', { symbol: config.symbol }));
    check(baseline.openOrders.length === 0, 'baseline orders', 'no pending orders on dedicated account', baseline.openOrders.length);
    since = Date.now();
    await event({ phase: 'baseline', environment, baseline, since });
    const singles: { id: string; combination: typeof combinations[number] }[] = [];
    for (const combination of combinations) singles.push({ id: await create('/api/hedges', { ...combination, symbol: config.symbol, requestedBaseQuantity: config.baseQuantity }), combination });
    await pass();
    for (const single of singles) {
      await begin(`D02-${suffix(single.combination)}`); current.taskIds.push(single.id);
      await confirm('/api/hedges', single.id); await waitSingle(single.id); await pass();
    }
    if (!restarted) { entry('D04').detail = '未捕获实际 EXECUTING/WAITING_HEDGE；必需覆盖未满足，停止新增循环'; return result; }
    for (const combination of combinations) {
      await begin(`D05-${suffix(combination)}`); await runLoop(combination, config.shortLoop.totalBaseQuantity, config.shortLoop.batchBaseQuantity); await pass();
    }
    await begin('D05-ten');
    const spotExchangeId = config.tenLoop.spotExchangeId;
    await runLoop({ spotExchangeId, contractExchangeId: spotExchangeId === 'okx' ? 'bitget' : 'okx', mode: 'CONCURRENT' }, config.tenLoop.totalBaseQuantity, config.tenLoop.batchBaseQuantity, 10); await pass();
    await begin('D06');
    const allSubmissions = await driver.submissions();
    check(allSubmissions.every(s => knownClientIds.has(`${s.exchangeId}:${s.clientOrderId}`)), 'run submissions', 'only known original client IDs', 'unattributed POST');
    const final = await accountCheckpoint();
    result.retainedPositions = final.positions;
    await event({ phase: 'account-audit', baseline, final, fills, retainedPositions: final.positions }); await pass();
    if (entry('D03').status === 'NOT_RUN') entry('D03').detail = '未自然观察到持续挂单/部分成交 GTC；条件覆盖未发生';
    return result;
  } catch (error) {
    current.status = error instanceof SuiteFailure ? error.status : 'BLOCKED';
    current.detail = error instanceof Error ? error.message : String(error);
    result.error = `${current.id}: ${current.detail}`;
    try { await event({ phase: 'stopped', result: current }); }
    catch (writeError) { throw new AggregateError([error, writeError], `${current.id} stopped; original task IDs=${current.taskIds.join(',')}; stop evidence write failed`); }
    return result;
  }
}
