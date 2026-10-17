import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createTradeOpsError, projectTradeOpsError, TradeOpsError, type ErrorCode, type ErrorDetail } from '../../src/errors/trade-ops-error.js';
import type { ErrorEvidence } from '../../src/errors/error-evidence.js';
import type { HedgeLoopRepository, HedgeLoopSnapshot } from '../../src/storage/hedge-loop-repository.js';
import { ConfirmationService } from '../../src/strategy/confirmation-service.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import { OrderMonitor } from '../../src/strategy/order-monitor.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import type { OperationalLog } from '../../src/logging/logger.js';
import type { PreflightService } from '../../src/strategy/preflight-service.js';
import { releaseStrategyOperation, tryAcquireStrategyOperation } from '../../src/strategy/strategy-operation-owner.js';
import { deferred, hedgeLoopFixture, installLoopOrderLedger, partialLoopFill, LOOP_INPUT, LOOP_SYMBOL } from '../support/hedge-loop-fixture.js';

interface LoopService {
  create(input: unknown): Promise<HedgeLoopSnapshot>;
  confirm(id: string): Promise<void>;
  advance(id: string): Promise<void>;
  recover(): Promise<void>;
  beginShutdown(): void;
  stop(): Promise<void>;
}
interface Dependencies {
  repository: HedgeLoopRepository;
  preflight: Pick<PreflightService, 'run'>;
  coordinator: Pick<HedgeCoordinator, 'confirmAndExecute'>;
  secretProvider?: () => readonly string[];
  operationalLog?: OperationalLog;
}

async function executingService(t: TestContext) {
  const fixture = hedgeLoopFixture(t);
  const ledger = installLoopOrderLedger(fixture);
  const coordinator = new HedgeCoordinator(fixture.registry, fixture.repository,
    new HedgeReconciliation(fixture.registry, fixture.repository));
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const instance = new candidate.HedgeLoopService({ ...fixture, coordinator });
  assert.equal(typeof instance.advance, 'function', 'Task4 requires serial advance behavior');
  assert.equal(typeof instance.recover, 'function', 'Task4 requires persisted loop recovery');
  return { ...fixture, ...ledger, coordinator, service: instance };
}

async function runningLoop(c: Awaited<ReturnType<typeof executingService>>, input = LOOP_INPUT) {
  const pending = await c.service.create(input);
  await c.service.confirm(pending.loop.id);
  return c.repository.getLoop(pending.loop.id);
}

async function awaitedLoopCheck(
  t: TestContext, stage: 'initial-confirm' | 'next-preview' | 'next-confirm', outcome: 'business' | 'unknown' | 'success'
) {
  const c = await executingService(t);
  let snapshot = stage === 'initial-confirm' ? await c.service.create(LOOP_INPUT) : await runningLoop(c);
  if (stage !== 'initial-confirm') {
    await c.service.advance(snapshot.loop.id);
    snapshot = c.repository.getLoop(snapshot.loop.id);
  }
  if (stage === 'next-confirm') {
    const preview = await c.preflight.run({ ...snapshot.batches[0]!.strategy.preflight, requestedBaseQuantity: '1' });
    snapshot = c.repository.appendLoopBatch(snapshot, preview);
  }
  const original = outcome === 'business' ? createTradeOpsError({
    code: 'BALANCE_INSUFFICIENT', phase: 'confirmation',
    subject: { type: 'account', exchangeId: 'okx', symbol: LOOP_SYMBOL, field: 'balance' },
    expected: 'at least 100', actual: '0',
    evidence: { type: 'SyntheticBalanceFailure', message: 'synthetic awaited balance failure', status: 503 }
  }) : new Error('synthetic awaited preflight unavailable');
  const entered = deferred<void>();
  const release = deferred<void>();
  const logged: { event: string; error: unknown }[] = [];
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const resumed = new candidate.HedgeLoopService({ ...c, preflight: {
    async run(input, phase) {
      entered.resolve();
      await release.promise;
      if (outcome !== 'success') throw original;
      return c.preflight.run(input, phase);
    }
  }, operationalLog: {
    info() {}, warn() {}, fatal() {}, error(event, error) { logged.push({ event, error }); }
  } });
  return { ...c, snapshot, original, entered, release, logged, resumed };
}

function assertAwaitedFailure(retained: unknown, original: Error, snapshot: HedgeLoopSnapshot, stage: string): void {
  assert.ok(retained instanceof TradeOpsError);
  assert.equal(retained.detail.code, 'HEDGE_LOOP_SHUTTING_DOWN');
  assert.equal(retained.detail.phase, 'confirmation');
  assert.deepEqual(retained.detail.subject, { type: 'hedge-loop', loopId: snapshot.loop.id, field: 'shutdown' });
  const context = loopFailureContext(retained.detail);
  assert.equal(context.batchNumber, stage === 'initial-confirm' ? 1 : 2);
  assert.equal(context.strategyId, stage === 'next-preview' ? undefined : snapshot.batches.at(-1)!.strategy.id);
  let cause: unknown = retained;
  for (let depth = 0; depth < 6 && cause !== original; depth++) {
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  assert.equal(cause, original, 'the shutdown gate must retain the completed preflight failure identity');
  const projected = JSON.stringify(projectTradeOpsError(retained));
  assert.match(projected, /synthetic awaited/);
  if (original instanceof TradeOpsError) {
    assert.match(projected, /余额充足性检查失败/);
    assert.match(projected, /503/);
  }
}

function loopFailureContext(detail: ErrorDetail): Record<string, unknown> {
  function find(evidence: ErrorEvidence | undefined): ErrorEvidence | undefined {
    if (evidence === undefined) return undefined;
    if (evidence.type === 'HedgeLoopFailureContext') return evidence;
    return find(evidence.cause) ?? evidence.errors?.map(find).find(item => item !== undefined);
  }
  const context = find(detail.evidence);
  assert.ok(context, 'loop failure must include persisted parent/batch context');
  assert.ok(context.body, 'loop failure context must contain the reliable quantity facts');
  return JSON.parse(context.body) as Record<string, unknown>;
}

for (const kind of ['quantity', 'balance'] as const) {
  test(`between-batch ${kind} failure preserves the next batch number and original check after a STOPPED reread`, async t => {
    const c = await executingService(t);
    const input = { ...LOOP_INPUT, totalBaseQuantity: kind === 'quantity' ? '1.01' : '2' };
    const initial = await runningLoop(c, input);
    await c.service.advance(initial.loop.id);
    if (kind === 'balance') c.spot.freeUsdt = '0';
    const quantity = kind === 'quantity' ? '0.01' : '1';
    let original!: TradeOpsError;
    await assert.rejects(c.preflight.run({ ...initial.batches[0]!.strategy.preflight,
      requestedBaseQuantity: quantity }, 'confirmation'), error => {
      assert.ok(error instanceof TradeOpsError);
      original = error;
      return true;
    });
    let returned!: TradeOpsError;
    await assert.rejects(c.service.advance(initial.loop.id), error => {
      assert.ok(error instanceof TradeOpsError);
      returned = error;
      assert.equal(error.detail.code, original.detail.code);
      assert.deepEqual(error.detail.subject, original.detail.subject);
      assert.equal(error.detail.expected, original.detail.expected);
      assert.equal(error.detail.actual, original.detail.actual);
      return true;
    });
    const expected = {
      loopId: initial.loop.id, batchNumber: 2,
      totalBaseQuantity: input.totalBaseQuantity, completedBaseQuantity: '1',
      remainingBaseQuantity: quantity, requestedBaseQuantity: quantity
    };
    const reread = new SqliteStrategyRepository(c.database).getLoop(initial.loop.id);
    assert.equal(reread.loop.state, 'STOPPED');
    assert.equal(reread.batches.length, 1);
    assert.deepEqual(loopFailureContext(reread.loop.issue!), expected);
    assert.deepEqual(loopFailureContext(returned.detail), expected);
    assert.equal(reread.loop.issue!.code, original.detail.code);
    assert.deepEqual(reread.loop.issue!.subject, original.detail.subject);
    assert.equal(reread.loop.issue!.expected, original.detail.expected);
    assert.equal(reread.loop.issue!.actual, original.detail.actual);
    assert.ok(returned.cause instanceof TradeOpsError);
    assert.deepEqual(Object.keys(reread.loop.issue!).sort(), Object.keys({ ...original.detail, evidence: {} }).sort());
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  });
}

test('initial confirmation failure records its current parent, batch and child with exact quantity context', async t => {
  const c = await executingService(t);
  const pending = await c.service.create(LOOP_INPUT);
  const child = pending.batches[0]!.strategy;
  c.spot.freeUsdt = '0';
  let returned!: TradeOpsError;
  await assert.rejects(c.service.confirm(pending.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    returned = error;
    assert.equal(error.detail.code, 'BALANCE_INSUFFICIENT');
    return true;
  });
  const snapshot = new SqliteStrategyRepository(c.database).getLoop(pending.loop.id);
  const expected = { loopId: pending.loop.id, batchNumber: 1, strategyId: child.id,
    totalBaseQuantity: '2', completedBaseQuantity: '0', remainingBaseQuantity: '2',
    requestedBaseQuantity: '1', effectiveBaseQuantity: '1' };
  assert.equal(snapshot.loop.state, 'STOPPED');
  assert.deepEqual(loopFailureContext(snapshot.loop.issue!), expected);
  assert.deepEqual(loopFailureContext(returned.detail), expected);
  assert.deepEqual(snapshot.batches[0]!.strategy.preflightFailure, snapshot.loop.issue);
  assert.ok(returned.cause instanceof TradeOpsError);
  assert.deepEqual(returned.detail.subject, returned.cause.detail.subject);
  assert.equal(returned.detail.expected, returned.cause.detail.expected);
  assert.equal(returned.detail.actual, returned.cause.detail.actual);
  assertNoOrders(c);
});

test('advance executes only the current batch and advances later by its actual equal fills', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c, { ...LOOP_INPUT, totalBaseQuantity: '1.2' });
  const make = c.controls.snapshot;
  c.controls.snapshot = (request, exchangeId) => partialLoopFill(make(request, exchangeId), '0.8');
  await c.service.advance(initial.loop.id);
  let snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(snapshot.batches.length, 1);
  assert.equal(snapshot.batches[0]!.strategy.state, 'HEDGED');
  c.controls.snapshot = make;
  await c.service.advance(initial.loop.id);
  snapshot = c.repository.getLoop(initial.loop.id);
  assert.deepEqual(snapshot.batches.map(b => b.strategy.requestedBaseQuantity), ['1', '0.4']);
  assert.equal(snapshot.batches[1]!.strategy.state, 'HEDGED');
  assert.equal(snapshot.loop.state, 'RUNNING');
  await c.service.advance(initial.loop.id);
  assert.equal(c.repository.getLoop(initial.loop.id).loop.state, 'COMPLETED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('WAITING_HEDGE keeps the batch and takes the GTC price from this batch market fill', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const make = c.controls.snapshot;
  c.controls.snapshot = (request, exchangeId) => request.type === 'limit'
    ? partialLoopFill(make(request, exchangeId), '0', 'open')
    : request.kind === 'swap' ? partialLoopFill(make(request, exchangeId), '0.6') : make(request, exchangeId);
  await c.service.advance(initial.loop.id);
  await c.service.advance(initial.loop.id);
  const snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(snapshot.batches.length, 1);
  assert.equal(snapshot.batches[0]!.strategy.state, 'WAITING_HEDGE');
  const gtc = c.contract.createdRequests.find(request => request.type === 'limit')!;
  assert.equal(gtc.baseQuantity, '0.4');
  assert.equal(gtc.price, '101');
  assert.equal(gtc.timeInForce, 'GTC');
  assert.equal(c.contract.createdRequests.length, 2);
});

test('unknown submissions and temporarily missing orders only query original IDs and never send replacements', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  c.controls.hidden = true;
  c.controls.loseCreateResponse = true;
  await c.service.advance(initial.loop.id);
  const planned = c.repository.listOrders(initial.batches[0]!.strategy.id);
  assert.equal(planned.length, 2);
  assert.ok(planned.every(order => order.submissionDisposition === 'SUBMISSION_UNCERTAIN'));
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 1);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  assert.ok(planned.every(order => c.queries.includes(order.clientOrderId)));
  c.controls.hidden = false;
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).batches[0]!.strategy.state, 'HEDGED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
});

test('an execution account guard blocks new market orders without stopping the unresolved parent', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  c.contract.accountSettings.marginMode = 'cross';
  await c.service.advance(initial.loop.id);
  await c.service.recover();
  const snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(snapshot.loop.state, 'RUNNING');
  assert.equal(snapshot.batches.length, 1);
  assert.equal(snapshot.batches[0]!.strategy.state, 'EXECUTING');
  assertNoOrders(c);
  c.contract.accountSettings.marginMode = 'isolated';
  await c.service.recover();
  assert.equal(c.repository.getStrategy(initial.batches[0]!.strategy.id).state, 'HEDGED');
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 2);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

for (const [name, mutate, expected] of [
  ['balance', (c: Awaited<ReturnType<typeof executingService>>) => { c.spot.freeUsdt = '0'; }, 'BALANCE_INSUFFICIENT'],
  ['market baseline', (c: Awaited<ReturnType<typeof executingService>>) => {
    const key = `spot:${LOOP_SYMBOL}`;
    c.spot.markets.set(key, { ...c.spot.markets.get(key)!, priceStep: '0.2' });
  }, 'PREFLIGHT_INVALIDATED'],
  ['account baseline', (c: Awaited<ReturnType<typeof executingService>>) => { c.contract.accountSettings.marginMode = 'cross'; }, 'PREFLIGHT_INVALIDATED']
] as const) {
  test(`next round stops on ${name} failure after the existing batch is HEDGED`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    await c.service.advance(initial.loop.id);
    mutate(c);
    await assert.rejects(c.service.advance(initial.loop.id), failure(expected));
    const snapshot = c.repository.getLoop(initial.loop.id);
    assert.equal(snapshot.loop.state, 'STOPPED');
    assert.equal(snapshot.loop.issue?.code, expected);
    assert.equal(snapshot.batches.length, 1);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  });
}

for (const [total, code] of [['1.0005', 'QUANTITY_OUT_OF_RANGE'], ['1.01', 'NOTIONAL_OUT_OF_RANGE']] as const) {
  test(`untradable remainder ${total} is stopped without rounding up`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c, { ...LOOP_INPUT, totalBaseQuantity: total });
    await c.service.advance(initial.loop.id);
    await assert.rejects(c.service.advance(initial.loop.id), failure(code));
    assert.equal(c.repository.getLoop(initial.loop.id).loop.state, 'STOPPED');
    assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 1);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  });
}

test('recovery reuses an associated pending next batch and revalidates its saved preview', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const hedged = c.repository.getLoop(initial.loop.id);
  const preview = await c.preflight.run({ ...hedged.batches[0]!.strategy.preflight, requestedBaseQuantity: '1' });
  const pending = c.repository.appendLoopBatch(hedged, preview);
  const childId = pending.batches[1]!.strategy.id;
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const repository = new SqliteStrategyRepository(c.database);
  const resumed = new candidate.HedgeLoopService({ repository, preflight: c.preflight,
    coordinator: new HedgeCoordinator(c.registry, repository, new HedgeReconciliation(c.registry, repository)) });
  await resumed.recover();
  const snapshot = repository.getLoop(initial.loop.id);
  assert.equal(snapshot.batches.length, 2);
  assert.equal(snapshot.batches[1]!.strategy.id, childId);
  assert.equal(snapshot.batches[1]!.strategy.state, 'HEDGED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('a busy associated next child preserves its current context and external owner without revalidation', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const hedged = c.repository.getLoop(initial.loop.id);
  const preview = await c.preflight.run({ ...hedged.batches[0]!.strategy.preflight, requestedBaseQuantity: '1' });
  const pending = c.repository.appendLoopBatch(hedged, preview);
  const childId = pending.batches[1]!.strategy.id;
  const reads = c.spot.marketLoadRequests.length;
  assert.equal(tryAcquireStrategyOperation(childId), true);
  try {
    await assert.rejects(c.service.advance(initial.loop.id), error => {
      failure('STRATEGY_OPERATION_BUSY')(error);
      assert.deepEqual(loopFailureContext((error as TradeOpsError).detail), {
        loopId: initial.loop.id, batchNumber: 2, strategyId: childId,
        totalBaseQuantity: '2', completedBaseQuantity: '1', remainingBaseQuantity: '1',
        requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
      });
      return true;
    });
    assert.equal(tryAcquireStrategyOperation(childId), false);
    assert.equal(c.spot.marketLoadRequests.length, reads);
    assert.deepEqual(c.repository.getLoop(initial.loop.id), pending);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  } finally { releaseStrategyOperation(childId); }
  await c.service.advance(initial.loop.id);
  assert.equal(c.repository.getStrategy(childId).state, 'HEDGED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('overlapping advances and monitor scans append and claim a next batch only once', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const entered = deferred<void>();
  const release = deferred<void>();
  const run = c.preflight.run.bind(c.preflight);
  c.preflight.run = async (...args) => { entered.resolve(); await release.promise; return run(...args); };
  const first = c.service.advance(initial.loop.id);
  await entered.promise;
  await assert.rejects(c.service.advance(initial.loop.id), failure('HEDGE_LOOP_OPERATION_BUSY'));
  const Monitor = OrderMonitor as unknown as new (...args: unknown[]) => OrderMonitor;
  await new Monitor(c.repository, c.coordinator, undefined, c.service).recover();
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 1);
  release.resolve();
  await first;
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 2);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('shutdown after preview or confirmation revalidation prevents any new claim and stop drains advance', async t => {
  for (const gateAt of [1, 2]) {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    await c.service.advance(initial.loop.id);
    const entered = deferred<void>();
    const release = deferred<void>();
    const run = c.preflight.run.bind(c.preflight);
    let calls = 0;
    c.preflight.run = async (...args) => {
      calls++;
      if (calls === gateAt) { entered.resolve(); await release.promise; }
      return run(...args);
    };
    const pending = c.service.advance(initial.loop.id);
    await entered.promise;
    c.service.beginShutdown();
    let stopped = false;
    const stop = c.service.stop().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    release.resolve();
    await assert.rejects(pending, error => {
      failure('HEDGE_LOOP_SHUTTING_DOWN')(error);
      const current = c.repository.getLoop(initial.loop.id);
      assert.deepEqual(loopFailureContext((error as TradeOpsError).detail), {
        loopId: initial.loop.id, batchNumber: 2,
        ...(gateAt === 1 ? {} : { strategyId: current.batches[1]!.strategy.id }),
        totalBaseQuantity: '2', completedBaseQuantity: '1', remainingBaseQuantity: '1',
        requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
      });
      return true;
    });
    await stop;
    const snapshot = c.repository.getLoop(initial.loop.id);
    assert.equal(snapshot.batches.length, gateAt);
    assert.equal(snapshot.batches.at(-1)!.strategy.state, gateAt === 1 ? 'HEDGED' : 'PENDING_CONFIRMATION');
    assert.equal(snapshot.loop.issue, null);
    assertChildUnlocked(snapshot.batches.at(-1)!.strategy.id);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  }
});

for (const write of ['stop', 'clear-block', 'complete'] as const) {
  test(`a ${write} write failure retains the known current child and original persistence cause`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c, { ...LOOP_INPUT, totalBaseQuantity: '1' });
    if (write === 'stop') {
      const make = c.controls.snapshot;
      c.controls.snapshot = (request, exchangeId) => partialLoopFill(make(request, exchangeId), '0', 'canceled');
    }
    await c.service.advance(initial.loop.id);
    let snapshot = c.repository.getLoop(initial.loop.id);
    if (write === 'clear-block') {
      const issue = createTradeOpsError({ code: 'HEDGE_LOOP_CHILD_FAILED', phase: 'storage',
        subject: { type: 'hedge-loop', loopId: initial.loop.id, field: 'advance.execute.1' },
        expected: 'successful batch 1 execute', actual: 'synthetic prior execution response loss' }).detail;
      c.repository.recordLoopBlock(snapshot, issue);
      snapshot = c.repository.getLoop(initial.loop.id);
    }
    const original = new Error(`synthetic ${write} persistence unavailable`);
    if (write === 'stop') c.repository.stopLoop = () => { throw original; };
    else if (write === 'complete') c.repository.completeLoop = () => { throw original; };
    else c.repository.recordLoopBlock = () => { throw original; };
    const sends = c.spot.createdRequests.length + c.contract.createdRequests.length;
    const queries = c.queries.length;
    await assert.rejects(c.service.advance(initial.loop.id), error => {
      failure('STORAGE_OPERATION_FAILED')(error);
      assert.deepEqual(loopFailureContext((error as TradeOpsError).detail), {
        loopId: initial.loop.id, batchNumber: 1, strategyId: initial.batches[0]!.strategy.id,
        totalBaseQuantity: '1', completedBaseQuantity: write === 'stop' ? '0' : '1',
        remainingBaseQuantity: write === 'stop' ? '1' : '0', requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
      });
      assert.ok((error as Error).cause instanceof TradeOpsError);
      assert.equal(((error as Error).cause as Error).cause, original);
      assert.match(JSON.stringify((error as TradeOpsError).detail), new RegExp(write === 'complete' ? 'completion' : write));
      return true;
    });
    assert.deepEqual(c.repository.getLoop(initial.loop.id), snapshot);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, sends);
    assert.equal(c.queries.length, queries);
    assertChildUnlocked(initial.batches[0]!.strategy.id);
  });
}

test('parent snapshot corruption never prevents original child monitoring or sends an extra batch', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  c.controls.hidden = true;
  c.controls.loseCreateResponse = true;
  await c.service.advance(initial.loop.id);
  c.database.prepare("UPDATE hedge_loops SET input_json = '{}' WHERE id = ?").run(initial.loop.id);
  c.controls.hidden = false;
  const Monitor = OrderMonitor as unknown as new (...args: unknown[]) => OrderMonitor;
  await new Monitor(c.repository, c.coordinator, undefined, c.service).recover();
  assert.equal(c.repository.getStrategy(initial.batches[0]!.strategy.id).state, 'HEDGED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
});

test('unknown diagnostic blocks remain across coordinator success and reliable HEDGED evidence', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const issue = createTradeOpsError({ code: 'STORAGE_OPERATION_FAILED', phase: 'storage',
    subject: { type: 'database', table: 'hedge_loops', operation: 'unknown-origin' },
    expected: 'known repair evidence', actual: 'synthetic unrelated failure' }).detail;
  c.repository.recordLoopBlock(c.repository.getLoop(initial.loop.id), issue);
  await c.service.advance(initial.loop.id);
  await c.service.advance(initial.loop.id);
  const snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(snapshot.batches[0]!.strategy.state, 'HEDGED');
  assert.deepEqual(snapshot.loop.issue, issue);
  assert.equal(snapshot.batches.length, 1);
});

for (const code of ['STORAGE_RECORD_INVALID', 'STORAGE_TRANSITION_REJECTED'] as const) {
  test(`trusted ${code} during execution blocks new authorization while original orders still recover`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    c.controls.hidden = true;
    c.controls.loseCreateResponse = true;
    await c.service.advance(initial.loop.id);
    assert.equal(c.repository.getStrategy(initial.batches[0]!.strategy.id).state, 'EXECUTING');
    const original = createTradeOpsError({ code, phase: 'storage',
      subject: { type: 'strategy', strategyId: initial.batches[0]!.strategy.id, field: 'persisted facts' },
      expected: 'unchanged execution facts', actual: 'synthetic execution integrity conflict',
      evidence: { type: 'IntegrityEvidence', message: 'synthetic original execution evidence', body: 'different raw bytes' } });
    const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
    const failing = new candidate.HedgeLoopService({ ...c, coordinator: { async confirmAndExecute() { throw original; } } });
    await assert.rejects(failing.advance(initial.loop.id), error => {
      assert.ok(error instanceof TradeOpsError);
      assert.equal(error.detail.code, code);
      assert.deepEqual(error.detail.subject, original.detail.subject);
      assert.equal(error.detail.expected, original.detail.expected);
      assert.equal(error.detail.actual, original.detail.actual);
      assert.equal(error.cause, original);
      assert.match(JSON.stringify(projectTradeOpsError(error)), /synthetic original execution evidence/u);
      return true;
    });
    const blocked = c.repository.getLoop(initial.loop.id);
    const originalIds = [...c.orders.keys()];
    c.controls.hidden = false;
    const repository = new SqliteStrategyRepository(c.database);
    const restored = new candidate.HedgeLoopService({ repository, preflight: c.preflight,
      coordinator: new HedgeCoordinator(c.registry, repository, new HedgeReconciliation(c.registry, repository)) });
    const queries = c.queries.length;
    await restored.recover();
    assert.equal(repository.getStrategy(initial.batches[0]!.strategy.id).state, 'HEDGED');
    for (const clientId of originalIds) {
      assert.ok(c.queries.slice(queries).includes(clientId), 'recovery must query every originally authorized unresolved client ID');
    }
    for (let scan = 0; scan < 3; scan++) await restored.recover();
    const after = repository.getLoop(initial.loop.id);
    assert.equal(after.loop.state, 'RUNNING');
    assert.deepEqual(after.loop.issue, blocked.loop.issue);
    assert.equal(after.loop.version, blocked.loop.version);
    assert.equal(after.batches.length, 1);
    assert.deepEqual([...c.orders.keys()], originalIds);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  });
}

test('a trusted temporary execution failure clears only after its original child reliably completes', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const original = createTradeOpsError({ code: 'ACCOUNT_SETTINGS_UNAVAILABLE', phase: 'confirmation',
    subject: { type: 'account', exchangeId: c.contract.exchangeId, symbol: LOOP_SYMBOL, field: 'accountSettings' },
    expected: 'available account settings', actual: 'synthetic temporary account outage' });
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const failing = new candidate.HedgeLoopService({ ...c, coordinator: { async confirmAndExecute() { throw original; } } });
  await assert.rejects(failing.advance(initial.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'HEDGE_LOOP_CHILD_FAILED');
    assert.match(JSON.stringify(projectTradeOpsError(error)), /synthetic temporary account outage/u);
    return true;
  });
  const issue = c.repository.getLoop(initial.loop.id).loop.issue;
  assertNoOrders(c);
  await c.service.recover();
  assert.equal(c.repository.getStrategy(initial.batches[0]!.strategy.id).state, 'HEDGED');
  assert.deepEqual(c.repository.getLoop(initial.loop.id).loop.issue, issue);
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).loop.issue, null);
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 2);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('an integrity block keeps WAITING_HEDGE original GTC lookup available after service reconstruction', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const make = c.controls.snapshot;
  c.controls.snapshot = (request, exchangeId) => request.type === 'limit'
    ? partialLoopFill(make(request, exchangeId), '0', 'open')
    : request.kind === 'swap' ? partialLoopFill(make(request, exchangeId), '0.6') : make(request, exchangeId);
  await c.service.advance(initial.loop.id);
  assert.equal(c.repository.getStrategy(initial.batches[0]!.strategy.id).state, 'WAITING_HEDGE');
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const original = createTradeOpsError({ code: 'STORAGE_RECORD_INVALID', phase: 'storage',
    subject: { type: 'strategy', strategyId: initial.batches[0]!.strategy.id, field: 'persisted facts' },
    expected: 'unchanged execution facts', actual: 'synthetic GTC integrity conflict' });
  const failing = new candidate.HedgeLoopService({ ...c, coordinator: { async confirmAndExecute() { throw original; } } });
  await assert.rejects(failing.advance(initial.loop.id), failure('STORAGE_RECORD_INVALID'));
  const blocked = c.repository.getLoop(initial.loop.id);
  const gtc = blocked.batches[0]!.orders.find(order => order.role === 'CONTRACT_HEDGE_GTC')!;
  const remote = c.orders.get(gtc.clientOrderId)!;
  assert.ok(remote.quantityBasis !== 'quote');
  c.orders.set(gtc.clientOrderId, { ...remote, filledBaseQuantity: '0.4', remainingBaseQuantity: '0', status: 'closed' });
  const queries = c.queries.length;
  const repository = new SqliteStrategyRepository(c.database);
  const restored = new candidate.HedgeLoopService({ repository, preflight: c.preflight,
    coordinator: new HedgeCoordinator(c.registry, repository, new HedgeReconciliation(c.registry, repository)) });
  for (let scan = 0; scan < 3; scan++) await restored.recover();
  const after = repository.getLoop(initial.loop.id);
  assert.equal(after.batches[0]!.strategy.state, 'HEDGED');
  assert.ok(c.queries.slice(queries).includes(gtc.exchangeOrderId!), 'GTC recovery queries its original exchange ID');
  assert.deepEqual(after.loop.issue, blocked.loop.issue);
  assert.equal(after.batches.length, 1);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 3);
});

test('a forged integrity detail cannot acquire trusted classification or block resolved execution forever', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const forged = Object.assign(new Error('synthetic untrusted integrity-shaped failure'), {
    detail: { code: 'STORAGE_RECORD_INVALID', phase: 'storage' }
  });
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const failing = new candidate.HedgeLoopService({ ...c, coordinator: { async confirmAndExecute() { throw forged; } } });
  await assert.rejects(failing.advance(initial.loop.id), failure('HEDGE_LOOP_CHILD_FAILED'));
  assert.equal(c.repository.getLoop(initial.loop.id).loop.issue?.code, 'HEDGE_LOOP_CHILD_FAILED');
  await c.service.recover();
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).loop.issue, null);
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 2);
});

test('execution diagnostics survive no-op coordinator success, repeat without version churn, and clear only on the matching child outcome', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const original = new Error('synthetic child persistence unavailable');
  const failing = new candidate.HedgeLoopService({ ...c, coordinator: {
    async confirmAndExecute() { throw original; }
  } });
  await assert.rejects(failing.advance(initial.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.ok(error.cause instanceof TradeOpsError);
    assert.equal(error.cause.cause, original);
    assert.equal(loopFailureContext(error.detail).strategyId, initial.batches[0]!.strategy.id);
    return true;
  });
  const blocked = c.repository.getLoop(initial.loop.id);
  assert.equal(blocked.loop.issue?.subject.type, 'hedge-loop');
  assert.match(JSON.stringify(blocked.loop.issue), /synthetic child persistence unavailable/);
  assert.equal(loopFailureContext(blocked.loop.issue!).batchNumber, 1);
  assert.equal(loopFailureContext(blocked.loop.issue!).strategyId, initial.batches[0]!.strategy.id);
  await assert.rejects(failing.advance(initial.loop.id));
  assert.equal(c.repository.getLoop(initial.loop.id).loop.version, blocked.loop.version);
  const noop = new candidate.HedgeLoopService({ ...c, coordinator: { async confirmAndExecute() {} } });
  await noop.recover();
  assert.deepEqual(c.repository.getLoop(initial.loop.id).loop.issue, blocked.loop.issue);
  const repository = new SqliteStrategyRepository(c.database);
  const restored = new candidate.HedgeLoopService({ repository, preflight: c.preflight,
    coordinator: new HedgeCoordinator(c.registry, repository, new HedgeReconciliation(c.registry, repository)) });
  await restored.recover();
  assert.equal(repository.getLoop(initial.loop.id).batches[0]!.strategy.state, 'HEDGED');
  assert.deepEqual(repository.getLoop(initial.loop.id).loop.issue, blocked.loop.issue);
  await restored.recover();
  assert.equal(repository.getLoop(initial.loop.id).loop.issue, null);
  assert.equal(repository.getLoop(initial.loop.id).batches.length, 2);
});

for (const committed of [false, true]) {
  test(`a next-batch append ${committed ? 'response loss' : 'definite failure'} recovers the exact persisted step after restart`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    await c.service.advance(initial.loop.id);
    const append = c.repository.appendLoopBatch.bind(c.repository);
    c.repository.appendLoopBatch = (expected, preview) => {
      if (committed) append(expected, preview);
      throw new Error('synthetic next-batch append failure');
    };
    await assert.rejects(c.service.advance(initial.loop.id));
    const blocked = c.repository.getLoop(initial.loop.id);
    assert.equal(blocked.batches.length, committed ? 2 : 1);
    assert.equal(blocked.loop.issue?.subject.type === 'hedge-loop' && blocked.loop.issue.subject.field, 'advance.append.2');
    const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
    const repository = new SqliteStrategyRepository(c.database);
    const restored = new candidate.HedgeLoopService({ repository, preflight: c.preflight,
      coordinator: new HedgeCoordinator(c.registry, repository, new HedgeReconciliation(c.registry, repository)) });
    await restored.recover();
    const snapshot = repository.getLoop(initial.loop.id);
    assert.equal(snapshot.loop.issue, null);
    assert.equal(snapshot.batches.length, 2);
    assert.equal(snapshot.batches[1]!.strategy.state, 'HEDGED');
    if (committed) assert.equal(snapshot.batches[1]!.strategy.id, blocked.batches[1]!.strategy.id);
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
  });
}

test('unknown confirmation commit response keeps the original authorized next child and clears only after its authorization is proven', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const commit = c.repository.commitLoopConfirmation.bind(c.repository);
  c.repository.commitLoopConfirmation = expected => { commit(expected); throw new Error('synthetic commit response lost'); };
  await assert.rejects(c.service.advance(initial.loop.id));
  const blocked = c.repository.getLoop(initial.loop.id);
  const child = blocked.batches[1]!.strategy;
  assert.equal(child.state, 'EXECUTING');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
  await c.service.recover();
  assert.equal(c.repository.getStrategy(child.id).state, 'HEDGED');
  assert.deepEqual(c.repository.getLoop(initial.loop.id).loop.issue, blocked.loop.issue);
  await c.service.recover();
  assert.equal(c.repository.getLoop(initial.loop.id).loop.state, 'COMPLETED');
  assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 2);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 4);
});

test('second preflight rejects drift after next-batch append and atomically stops its still-unsent child', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const run = c.preflight.run.bind(c.preflight);
  let calls = 0;
  c.preflight.run = async (...args) => {
    calls++;
    const result = await run(...args);
    if (calls === 1) c.contract.accountSettings.marginMode = 'cross';
    return result;
  };
  await assert.rejects(c.service.advance(initial.loop.id), failure('PREFLIGHT_INVALIDATED'));
  const snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(calls, 2);
  assert.equal(snapshot.loop.state, 'STOPPED');
  assert.equal(snapshot.batches[1]!.strategy.state, 'PREFLIGHT_INVALIDATED');
  assert.deepEqual(snapshot.batches[1]!.strategy.preflightFailure, snapshot.loop.issue);
  assert.deepEqual(loopFailureContext(snapshot.loop.issue!), {
    loopId: initial.loop.id, batchNumber: 2, strategyId: snapshot.batches[1]!.strategy.id,
    totalBaseQuantity: '2', completedBaseQuantity: '1', remainingBaseQuantity: '1',
    requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
  });
  await c.service.advance(initial.loop.id);
  await c.service.recover();
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
});

for (const terminal of ['FAILED', 'HEDGE_INCOMPLETE'] as const) {
  test(`parent stops only after original full reconciliation establishes ${terminal}`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    const make = c.controls.snapshot;
    c.controls.snapshot = (request, exchangeId) => terminal === 'FAILED'
      ? partialLoopFill(make(request, exchangeId), '0', 'canceled')
      : request.type === 'limit' ? partialLoopFill(make(request, exchangeId), '0', 'canceled')
        : request.kind === 'swap' ? partialLoopFill(make(request, exchangeId), '0.6') : make(request, exchangeId);
    await c.service.advance(initial.loop.id);
    let snapshot = c.repository.getLoop(initial.loop.id);
    assert.equal(snapshot.loop.state, 'RUNNING');
    assert.equal(snapshot.batches[0]!.strategy.state, terminal);
    await c.service.advance(initial.loop.id);
    snapshot = c.repository.getLoop(initial.loop.id);
    assert.equal(snapshot.loop.state, 'STOPPED');
    assert.equal(snapshot.loop.issue?.code, 'HEDGE_LOOP_CHILD_FAILED');
    assert.equal(loopFailureContext(snapshot.loop.issue!).batchNumber, 1);
    assert.equal(loopFailureContext(snapshot.loop.issue!).strategyId, initial.batches[0]!.strategy.id);
    const sends = c.spot.createdRequests.length + c.contract.createdRequests.length;
    await c.service.advance(initial.loop.id);
    await c.service.recover();
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, sends);
    assert.equal(snapshot.batches.length, 1);
  });
}

test('a poisoned shared repository refuses parent and child recovery without a bypass connection', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  await c.service.advance(initial.loop.id);
  const prepare = c.database.prepare.bind(c.database);
  let failed = false;
  c.database.function('inject_loop_update_failure', () => { failed = true; throw new Error('synthetic loop update failure'); });
  c.database.exec('CREATE TRIGGER fail_loop_update BEFORE UPDATE ON hedge_loops BEGIN SELECT inject_loop_update_failure(); END;');
  c.database.prepare = ((sql: string) => {
    if (failed && /SELECT/iu.test(sql)) throw new Error('synthetic rollback verification unavailable');
    return prepare(sql);
  }) as typeof c.database.prepare;
  await assert.rejects(c.service.advance(initial.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    const projected = JSON.stringify(projectTradeOpsError(error));
    assert.match(projected, /synthetic rollback verification unavailable/);
    assert.match(projected, /synthetic loop update failure/);
    assert.deepEqual(loopFailureContext(error.detail), {
      loopId: initial.loop.id, batchNumber: 2,
      totalBaseQuantity: '2', completedBaseQuantity: '1', remainingBaseQuantity: '1',
      requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
    });
    return true;
  });
  c.database.prepare = prepare;
  await assert.rejects(c.service.recover(), /rollback/iu);
  const Monitor = OrderMonitor as unknown as new (...args: unknown[]) => OrderMonitor;
  await assert.rejects(new Monitor(c.repository, c.coordinator, undefined, c.service).recover(), /rollback/iu);
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
});

test('one corrupt loop does not skip a healthy loop or the next scan', async t => {
  const c = await executingService(t);
  const broken = await runningLoop(c);
  const healthy = await runningLoop(c);
  c.database.prepare("UPDATE hedge_loops SET input_json = '{}' WHERE id = ?").run(broken.loop.id);
  await c.service.recover();
  assert.equal(c.repository.getLoop(healthy.loop.id).batches[0]!.strategy.state, 'HEDGED');
  await c.service.recover();
  assert.equal(c.repository.getLoop(healthy.loop.id).batches.length, 2);
});

test('background recovery after shutdown is a no-op before any repository access', async t => {
  const c = await service(t);
  c.repository.listRunningLoopIds = () => { assert.fail('closed background recovery must not scan the repository'); };
  c.repository.getLoop = () => { assert.fail('closed background recovery must not read a loop'); };
  c.service.beginShutdown();
  await c.service.recover();
  await c.service.stop();
  await c.service.recover();
  assert.deepEqual(c.executions, []);
  assertNoOrders(c);
});

test('monitor shutdown drains an already active child scan without admitting parent recovery', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const entered = deferred<void>();
  const release = deferred<void>();
  const monitor = new OrderMonitor(c.repository, {
    async confirmAndExecute(id) { entered.resolve(); await release.promise; await c.coordinator.confirmAndExecute(id); }
  }, undefined, c.service);
  const recovery = monitor.recover();
  await entered.promise;
  c.service.beginShutdown();
  c.repository.listRunningLoopIds = () => { assert.fail('monitor must not start parent recovery during shutdown'); };
  let stopped = false;
  const stop = monitor.stop().then(() => { stopped = true; });
  await c.service.stop();
  await Promise.resolve();
  assert.equal(stopped, false);
  release.resolve();
  await Promise.all([recovery, stop]);
  const snapshot = c.repository.getLoop(initial.loop.id);
  assert.equal(snapshot.loop.state, 'RUNNING');
  assert.equal(snapshot.batches.length, 1);
  assert.equal(snapshot.batches[0]!.strategy.state, 'HEDGED');
  assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
});

for (const stage of ['initial-confirm', 'next-preview', 'next-confirm'] as const) {
  for (const outcome of ['business', 'unknown'] as const) {
    test(`${stage} shutdown retains its already failed ${outcome} check without persisting or claiming`, async t => {
      const c = await awaitedLoopCheck(t, stage, outcome);
      const queries = c.queries.length;
      const request = stage === 'initial-confirm' ? c.resumed.confirm(c.snapshot.loop.id) : c.resumed.advance(c.snapshot.loop.id);
      const rejection = assert.rejects(request, error => {
        assertAwaitedFailure(error, c.original, c.snapshot, stage);
        return true;
      });
      await c.entered.promise;
      c.resumed.beginShutdown();
      let stopped = false;
      const stop = c.resumed.stop().then(() => { stopped = true; });
      await Promise.resolve();
      assert.equal(stopped, false);
      c.release.resolve();
      await Promise.all([rejection, stop]);
      assert.equal(stopped, true);
      assert.deepEqual(c.repository.getLoop(c.snapshot.loop.id), c.snapshot);
      assert.equal(c.queries.length, queries);
      assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, stage === 'initial-confirm' ? 0 : 2);
      assertChildUnlocked(c.snapshot.batches.at(-1)!.strategy.id);
    });
  }
}

for (const stage of ['next-preview', 'next-confirm'] as const) {
  for (const outcome of ['business', 'unknown', 'success'] as const) {
    test(`recovery ${stage} shutdown ${outcome === 'success' ? 'silences only its pure gate' : `logs its already failed ${outcome} check`}`, async t => {
      const c = await awaitedLoopCheck(t, stage, outcome);
      const queries = c.queries.length;
      const recovery = c.resumed.recover();
      await c.entered.promise;
      c.resumed.beginShutdown();
      const stop = c.resumed.stop();
      c.release.resolve();
      await Promise.all([recovery, stop]);
      if (outcome === 'success') assert.deepEqual(c.logged, []);
      else {
        assert.equal(c.logged.length, 1);
        assert.equal(c.logged[0]!.event, 'hedge_loop_recovery_failed');
        assertAwaitedFailure(c.logged[0]!.error, c.original, c.snapshot, stage);
      }
      assert.deepEqual(c.repository.getLoop(c.snapshot.loop.id), c.snapshot);
      assert.equal(c.queries.length, queries);
      assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, 2);
      assertChildUnlocked(c.snapshot.batches.at(-1)!.strategy.id);
    });
  }
}

test('recovery cannot mistake an externally created same-code same-subject error for its local pure gate', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c);
  const entered = deferred<void>();
  const release = deferred<void>();
  const logged: unknown[] = [];
  const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
  const resumed = new candidate.HedgeLoopService({ ...c, operationalLog: {
    info() {}, warn() {}, fatal() {}, error(_event, error) { logged.push(error); }
  } });
  const external = createTradeOpsError({ code: 'HEDGE_LOOP_SHUTTING_DOWN', phase: 'confirmation',
    subject: { type: 'hedge-loop', loopId: initial.loop.id, field: 'shutdown' },
    expected: 'new operation admission open', actual: 'shutdown begun' });
  // Exercise recover's continuation boundary with an external object having identical public fields.
  resumed.advance = async () => { entered.resolve(); await release.promise; throw external; };
  const recovery = resumed.recover();
  await entered.promise;
  resumed.beginShutdown();
  const stop = resumed.stop();
  release.resolve();
  await Promise.all([recovery, stop]);
  assert.deepEqual(logged, [external]);
  assert.deepEqual(c.repository.getLoop(initial.loop.id), initial);
  assertNoOrders(c);
});

for (const unexpected of [false, true]) {
  test(`in-flight recovery drains shutdown and ${unexpected ? 'retains an unexpected failure log' : 'does not log its expected shutdown gate'}`, async t => {
    const c = await executingService(t);
    const initial = await runningLoop(c);
    if (!unexpected) await c.service.advance(initial.loop.id);
    const other = await runningLoop(c);
    const entered = deferred<void>();
    const release = deferred<void>();
    const run = c.preflight.run.bind(c.preflight);
    c.preflight.run = async (...args) => { entered.resolve(); await release.promise; return run(...args); };
    const logged: { event: string; error: unknown }[] = [];
    const candidate = await import(SERVICE_MODULE) as { HedgeLoopService: Constructor };
    const original = new Error('synthetic recovery failure during shutdown');
    const resumed = new candidate.HedgeLoopService({ ...c,
      ...(unexpected ? { coordinator: {
        async confirmAndExecute() { entered.resolve(); await release.promise; throw original; }
      } } : {}), operationalLog: {
      info() {}, warn() {}, fatal() {}, error(event, error) { logged.push({ event, error }); }
    } });
    // A second loop must remain unclaimed when the admitted first operation returns after closing.
    c.repository.listRunningLoopIds = () => [initial.loop.id, other.loop.id];
    const recovery = resumed.recover();
    await entered.promise;
    resumed.beginShutdown();
    let stopped = false;
    const stop = resumed.stop().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    release.resolve();
    await recovery;
    await stop;
    assert.equal(stopped, true);
    assert.equal(c.repository.getLoop(initial.loop.id).batches.length, 1);
    assert.equal(c.repository.getLoop(initial.loop.id).loop.issue?.code ?? null, unexpected ? 'HEDGE_LOOP_CHILD_FAILED' : null);
    assert.equal(c.repository.getLoop(other.loop.id).batches[0]!.strategy.state, 'EXECUTING');
    assert.equal(c.spot.createdRequests.length + c.contract.createdRequests.length, unexpected ? 0 : 2);
    if (unexpected) {
      assert.equal(logged.length, 1);
      assert.equal(logged[0]!.event, 'hedge_loop_recovery_failed');
      assert.ok(logged[0]!.error instanceof TradeOpsError);
      assert.equal(logged[0]!.error.cause instanceof TradeOpsError && logged[0]!.error.cause.cause, original);
    } else assert.deepEqual(logged, []);
  });
}

test('terminal parents never reopen and late contradictory local evidence does not query exchanges', async t => {
  const c = await executingService(t);
  const initial = await runningLoop(c, { ...LOOP_INPUT, totalBaseQuantity: '1' });
  await c.service.advance(initial.loop.id);
  await c.service.advance(initial.loop.id);
  const queries = c.queries.length;
  await c.service.advance(initial.loop.id);
  await c.service.recover();
  assert.equal(c.queries.length, queries);
  c.database.prepare("UPDATE strategy_orders SET status = 'open' WHERE strategy_id = ?").run(initial.batches[0]!.strategy.id);
  await assert.rejects(c.service.advance(initial.loop.id));
  assert.equal((c.database.prepare('SELECT state FROM hedge_loops WHERE id = ?').get(initial.loop.id) as {state: string}).state, 'COMPLETED');
  assert.equal(c.queries.length, queries);
});
type Constructor = new (dependencies: Dependencies) => LoopService;
const SERVICE_MODULE = '../../src/strategy/hedge-loop-service.js';
async function service(t: TestContext, overrides: Partial<Dependencies> = {}) {
  const fixture = hedgeLoopFixture(t);
  const executions: string[] = [];
  const candidate: unknown = await import(SERVICE_MODULE);
  const Constructor = (candidate as { HedgeLoopService?: Constructor }).HedgeLoopService;
  assert.equal(typeof Constructor, 'function', 'Task3 requires HedgeLoopService create/confirm/lifecycle behavior');
  const instance = new Constructor!({
    repository: fixture.repository, preflight: fixture.preflight,
    coordinator: { async confirmAndExecute(id) { executions.push(id); } }, ...overrides
  });
  return { ...fixture, service: instance, executions };
}
function failure(code: ErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, code);
    return true;
  };
}
function counts(context: ReturnType<typeof hedgeLoopFixture>): number[] {
  return ['hedge_loops', 'hedge_loop_batches', 'strategies', 'strategy_orders']
    .map(table => (context.database.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
}
function assertNoOrders(context: ReturnType<typeof hedgeLoopFixture>): void {
  assert.equal(context.spot.createdRequests.length + context.contract.createdRequests.length, 0);
  assert.equal(counts(context)[3], 0);
}
function assertChildUnlocked(id: string): void {
  assert.equal(tryAcquireStrategyOperation(id), true);
  releaseStrategyOperation(id);
}

test('creation validates input before reads and first preflight failure writes no parent or child', async t => {
  const c = await service(t);
  await assert.rejects(c.service.create({ ...LOOP_INPUT, totalBaseQuantity: '0' }), failure('QUANTITY_OUT_OF_RANGE'));
  assert.equal(c.spot.marketLoadRequests.length, 0);
  const original = c.spot.markets.get(`spot:${LOOP_SYMBOL}`)!;
  c.spot.markets.set(`spot:${LOOP_SYMBOL}`, { ...original, active: false });
  await assert.rejects(c.service.create(LOOP_INPUT), failure('MARKET_INACTIVE'));
  assert.deepEqual(counts(c), [0, 0, 0, 0]);
  assert.equal(c.contract.marketLoadRequests.length, 0);
  assert.equal(c.spot.balanceRequests.length + c.contract.balanceRequests.length, 0);
  assertNoOrders(c);
});

test('creation atomically stores one pending child with min(batch,total), including exact decimal quantities', async t => {
  const c = await service(t);
  for (const [total, batch, wanted] of [['0.300', '1', '0.3'], ['2', '0.123', '0.123']] as const) {
    const snapshot = await c.service.create({ ...LOOP_INPUT, totalBaseQuantity: total, batchBaseQuantity: batch });
    assert.equal(snapshot.loop.state, 'PENDING_CONFIRMATION');
    assert.equal(snapshot.batches.length, 1);
    assert.equal(snapshot.batches[0]!.strategy.requestedBaseQuantity, wanted);
    assert.equal(snapshot.batches[0]!.strategy.state, 'PENDING_CONFIRMATION');
    assert.equal(snapshot.loop.confirmedAt, null);
  }
  assert.deepEqual(counts(c), [2, 2, 2, 0]);
  assert.deepEqual(c.executions, []);
  assertNoOrders(c);
});

test('confirmation holds parent and child locks through revalidation and authorizes without execution', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const childId = snapshot.batches[0]!.strategy.id;
  const entered = deferred<void>();
  const release = deferred<void>();
  let reads = 0;
  const pending = await service(t, {
    repository: c.repository,
    preflight: { async run(input, phase) { reads++; entered.resolve(); await release.promise; return c.preflight.run(input, phase); } }
  });
  const first = pending.service.confirm(snapshot.loop.id);
  await entered.promise;
  assert.equal(tryAcquireStrategyOperation(childId), false);
  await assert.rejects(pending.service.confirm(snapshot.loop.id), failure('HEDGE_LOOP_OPERATION_BUSY'));
  assert.equal(reads, 1);
  assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'PENDING_CONFIRMATION');
  assertNoOrders(c);
  release.resolve();
  await first;
  const confirmed = c.repository.getLoop(snapshot.loop.id);
  assert.equal(confirmed.loop.state, 'RUNNING');
  assert.equal(confirmed.batches[0]!.strategy.state, 'EXECUTING');
  assert.ok(confirmed.loop.confirmedAt);
  assert.deepEqual(confirmed.loop.initialPreflight, snapshot.loop.initialPreflight);
  assert.deepEqual(pending.executions, []);
  assertChildUnlocked(childId);
  assertNoOrders(c);
});

test('a busy child refuses confirmation before revalidation or invalidation and keeps its owner', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const id = snapshot.batches[0]!.strategy.id;
  const reads = c.spot.marketLoadRequests.length;
  assert.equal(tryAcquireStrategyOperation(id), true);
  try {
    await assert.rejects(c.service.confirm(snapshot.loop.id), error => {
      failure('STRATEGY_OPERATION_BUSY')(error);
      assert.deepEqual(loopFailureContext((error as TradeOpsError).detail), {
        loopId: snapshot.loop.id, batchNumber: 1, strategyId: id,
        totalBaseQuantity: '2', completedBaseQuantity: '0', remainingBaseQuantity: '2',
        requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
      });
      return true;
    });
    assert.equal(tryAcquireStrategyOperation(id), false);
    assert.equal(c.spot.marketLoadRequests.length, reads);
    assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'PENDING_CONFIRMATION');
  } finally { releaseStrategyOperation(id); }
  await c.service.confirm(snapshot.loop.id);
  assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'RUNNING');
});

for (const [name, mutate, code, field] of [
  ['market rule', (c: Awaited<ReturnType<typeof service>>) => {
    const key = `spot:${LOOP_SYMBOL}`;
    c.spot.markets.set(key, { ...c.spot.markets.get(key)!, priceStep: '0.2' });
  }, 'PREFLIGHT_INVALIDATED', 'priceStep'],
  ['account margin mode', (c: Awaited<ReturnType<typeof service>>) => { c.contract.accountSettings.marginMode = 'cross'; }, 'PREFLIGHT_INVALIDATED', 'marginMode'],
  ['account leverage', (c: Awaited<ReturnType<typeof service>>) => { c.contract.accountSettings.leverage = '3'; }, 'PREFLIGHT_INVALIDATED', 'leverage'],
  ['position mode first error', (c: Awaited<ReturnType<typeof service>>) => { c.contract.accountSettings.positionMode = 'one-way'; c.spot.freeUsdt = '0'; }, 'ACCOUNT_POSITION_MODE_MISMATCH', 'positionMode'],
  ['spot insufficient balance', (c: Awaited<ReturnType<typeof service>>) => { c.spot.freeUsdt = '99.999'; }, 'BALANCE_INSUFFICIENT', 'balance']
] as const) test(`confirmation atomically invalidates parent and child on ${name}`, async t => {
  const c = await service(t);
  const original = await c.service.create(LOOP_INPUT);
  mutate(c);
  await assert.rejects(c.service.confirm(original.loop.id), error => {
    failure(code)(error);
    assert.match(JSON.stringify((error as TradeOpsError).detail), new RegExp(field));
    return true;
  });
  const current = c.repository.getLoop(original.loop.id);
  assert.equal(current.loop.state, 'STOPPED');
  assert.equal(current.batches[0]!.strategy.state, 'PREFLIGHT_INVALIDATED');
  assert.deepEqual(current.loop.issue, current.batches[0]!.strategy.preflightFailure);
  assert.deepEqual(current.loop.initialPreflight, original.loop.initialPreflight);
  assert.equal(current.loop.confirmedAt, null);
  assert.deepEqual(c.executions, []);
  assertChildUnlocked(original.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('confirmation effective quantity drift invalidates both records with exact evidence', async t => {
  const c = await service(t);
  const original = await c.service.create(LOOP_INPUT);
  const modified = await service(t, { repository: c.repository, preflight: {
    async run(input, phase) { return { ...await c.preflight.run(input, phase), effectiveBaseQuantity: '0.999' }; }
  } });
  await assert.rejects(modified.service.confirm(original.loop.id), error => {
    failure('PREFLIGHT_INVALIDATED')(error);
    assert.equal((error as TradeOpsError).detail.expected, '1');
    assert.equal((error as TradeOpsError).detail.actual, '0.999');
    return true;
  });
  assert.equal(c.repository.getLoop(original.loop.id).loop.state, 'STOPPED');
  assertNoOrders(c);
});

test('fresh legal prices and balances preserve immutable baseline; RUNNING retry does not revalidate', async t => {
  const c = await service(t);
  const original = await c.service.create(LOOP_INPUT);
  c.spot.lastPrices.set(`spot:${LOOP_SYMBOL}`, '101');
  c.contract.lastPrices.set(`swap:${LOOP_SYMBOL}`, '121');
  c.spot.freeUsdt = '999'; c.contract.freeUsdt = '999';
  await c.service.confirm(original.loop.id);
  const first = c.repository.getLoop(original.loop.id);
  const reads = c.spot.marketLoadRequests.length + c.contract.marketLoadRequests.length;
  c.spot.freeUsdt = '0';
  await c.service.confirm(original.loop.id);
  assert.deepEqual(c.repository.getLoop(original.loop.id), first);
  assert.equal(c.spot.marketLoadRequests.length + c.contract.marketLoadRequests.length, reads);
  assert.deepEqual(first.loop.initialPreflight, original.loop.initialPreflight);
  assert.deepEqual(c.executions, []);
  assertNoOrders(c);
});

test('standalone confirmation and direct coordinator cannot claim a pending loop child before exchange access', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const id = snapshot.batches[0]!.strategy.id;
  const reads = c.spot.marketLoadRequests.length + c.contract.marketLoadRequests.length;
  await assert.rejects(new ConfirmationService(c.repository, c.preflight).confirm(id), failure('STRATEGY_LOOP_CONFIRMATION_REQUIRED'));
  const coordinator = new HedgeCoordinator(c.registry, c.repository, {
    async run() { assert.fail('pending loop child must be rejected before reconciliation'); }
  });
  await assert.rejects(coordinator.confirmAndExecute(id), failure('STRATEGY_LOOP_CONFIRMATION_REQUIRED'));
  assert.equal(c.spot.marketLoadRequests.length + c.contract.marketLoadRequests.length, reads);
  assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'PENDING_CONFIRMATION');
  assertChildUnlocked(id);
  assertNoOrders(c);
});

test('unknown commit result is rejected rather than reported as accepted, and RUNNING is locally verifiable', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const commit = c.repository.commitLoopConfirmation.bind(c.repository);
  const original = new Error('synthetic lost local commit response');
  c.repository.commitLoopConfirmation = expected => { commit(expected); throw original; };
  await assert.rejects(c.service.confirm(snapshot.loop.id), error => {
    failure('STORAGE_OPERATION_FAILED')(error);
    assert.equal(loopFailureContext((error as TradeOpsError).detail).strategyId, snapshot.batches[0]!.strategy.id);
    assert.ok((error as Error).cause instanceof TradeOpsError);
    assert.equal(((error as Error).cause as Error).cause, original);
    return true;
  });
  assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'RUNNING');
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  const reads = c.spot.marketLoadRequests.length;
  await c.service.confirm(snapshot.loop.id);
  assert.equal(c.spot.marketLoadRequests.length, reads);
  assertNoOrders(c);
});

test('a rejected authorization write stays pending without a secondary invalidation', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const rejected = createTradeOpsError({ code: 'STORAGE_TRANSITION_REJECTED', phase: 'storage',
    subject: { type: 'hedge-loop', loopId: snapshot.loop.id, field: 'version' }, expected: 'unchanged version 1', actual: 'synthetic conflict' });
  c.repository.commitLoopConfirmation = () => { throw rejected; };
  c.repository.invalidateLoopBatch = () => { assert.fail('commit failure must not trigger invalidation'); };
  await assert.rejects(c.service.confirm(snapshot.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(loopFailureContext(error.detail).batchNumber, 1);
    assert.equal(error.cause, rejected);
    assert.equal(error.detail.code, rejected.detail.code);
    assert.deepEqual(error.detail.subject, rejected.detail.subject);
    assert.equal(error.detail.expected, rejected.detail.expected);
    assert.equal(error.detail.actual, rejected.detail.actual);
    assert.equal(error.detail.occurredAt, rejected.detail.occurredAt);
    return true;
  });
  assert.deepEqual(c.repository.getLoop(snapshot.loop.id), snapshot);
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('a failed invalidation preserves business and persistence causes without accepting confirmation', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const business = createTradeOpsError({ code: 'BALANCE_INSUFFICIENT', phase: 'confirmation',
    subject: { type: 'account', exchangeId: 'okx', symbol: LOOP_SYMBOL, field: 'balance' }, expected: 'at least 100', actual: '0' });
  const persistence = new Error('synthetic invalidation transaction failed');
  const secured = await service(t, { repository: c.repository, preflight: { async run() { throw business; } } });
  c.repository.invalidateLoopBatch = () => { throw persistence; };
  await assert.rejects(secured.service.confirm(snapshot.loop.id), error => {
    failure('STORAGE_OPERATION_FAILED')(error);
    assert.equal(loopFailureContext((error as TradeOpsError).detail).batchNumber, 1);
    const original = (error as Error).cause;
    assert.ok(original instanceof TradeOpsError);
    const causes = original.cause;
    assert.ok(causes instanceof AggregateError);
    assert.equal(causes.errors.length, 2);
    assert.ok(causes.errors[0] instanceof TradeOpsError);
    assert.equal(causes.errors[0].cause, business);
    assert.equal(causes.errors[1], persistence);
    assert.equal(loopFailureContext(causes.errors[0].detail).batchNumber, 1);
    return true;
  });
  assert.deepEqual(c.repository.getLoop(snapshot.loop.id), snapshot);
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('a trusted invalidation persistence failure preserves its exact fields and aggregate original causes', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const business = createTradeOpsError({ code: 'BALANCE_INSUFFICIENT', phase: 'confirmation',
    subject: { type: 'account', exchangeId: 'okx', symbol: LOOP_SYMBOL, field: 'balance' },
    expected: 'at least 100', actual: '0' });
  const original = new Error('synthetic parent update failed');
  const persistence = createTradeOpsError({ code: 'STORAGE_TRANSITION_REJECTED', phase: 'storage',
    subject: { type: 'database', table: 'hedge_loops', recordId: snapshot.loop.id, field: 'rollback' },
    expected: 'verified rollback with intact original rows', actual: 'synthetic verification read unavailable',
    occurredAt: '2026-10-17T01:02:03.000Z',
    evidence: { type: 'SyntheticRollbackFailure', message: 'synthetic rollback verification read unavailable',
      status: 500, body: 'synthetic original row verification failed' }
  }, undefined, { cause: original });
  const secured = await service(t, { repository: c.repository, preflight: { async run() { throw business; } } });
  c.repository.invalidateLoopBatch = () => { throw persistence; };
  await assert.rejects(secured.service.confirm(snapshot.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, persistence.detail.code);
    assert.equal(error.detail.phase, persistence.detail.phase);
    assert.deepEqual(error.detail.subject, persistence.detail.subject);
    assert.equal(error.detail.expected, persistence.detail.expected);
    assert.equal(error.detail.actual, persistence.detail.actual);
    assert.equal(error.detail.occurredAt, persistence.detail.occurredAt);
    assert.deepEqual(error.detail.evidence?.cause, persistence.detail.evidence);
    assert.equal(loopFailureContext(error.detail).strategyId, snapshot.batches[0]!.strategy.id);
    const retained = error.cause;
    assert.ok(retained instanceof TradeOpsError);
    assert.deepEqual(retained.detail, persistence.detail);
    assert.ok(retained.cause instanceof AggregateError);
    assert.equal(retained.cause.errors.length, 2);
    assert.ok(retained.cause.errors[0] instanceof TradeOpsError);
    assert.equal(retained.cause.errors[0].cause, business);
    assert.equal(retained.cause.errors[1], persistence);
    assert.equal(retained.cause.errors[1].cause, original);
    const projected = JSON.stringify(projectTradeOpsError(error));
    assert.match(projected, /synthetic rollback verification read unavailable/);
    assert.match(projected, /synthetic parent update failed/);
    assert.match(projected, /余额充足性检查失败/);
    return true;
  });
  assert.deepEqual(c.repository.getLoop(snapshot.loop.id), snapshot);
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('a same-name evidence container from another source cannot bypass known snapshot decoration', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  for (const loopId of ['synthetic-other-loop', snapshot.loop.id]) {
    const original = createTradeOpsError({ code: 'STORAGE_TRANSITION_REJECTED', phase: 'storage',
      subject: { type: 'hedge-loop', loopId: snapshot.loop.id, field: 'version' }, expected: 'unchanged version', actual: 'synthetic conflict',
      evidence: { type: 'HedgeLoopFailureContext', message: 'synthetic external context',
        body: JSON.stringify({ loopId, batchNumber: 99, strategyId: 'synthetic-unrelated-child' }) } });
    c.repository.commitLoopConfirmation = () => { throw original; };
    await assert.rejects(c.service.confirm(snapshot.loop.id), error => {
      assert.ok(error instanceof TradeOpsError);
      assert.equal(error.cause, original);
      assert.deepEqual(loopFailureContext(error.detail), {
        loopId: snapshot.loop.id, batchNumber: 1, strategyId: snapshot.batches[0]!.strategy.id,
        totalBaseQuantity: '2', completedBaseQuantity: '0', remainingBaseQuantity: '2',
        requestedBaseQuantity: '1', effectiveBaseQuantity: '1'
      });
      assert.equal(error.detail.evidence?.cause?.body, original.detail.evidence?.body);
      return true;
    });
  }
  assert.deepEqual(c.repository.getLoop(snapshot.loop.id), snapshot);
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('facts changing under held ownership reject authorization instead of treating it as an accepted race', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const entered = deferred<void>(); const release = deferred<void>();
  const gated = await service(t, { repository: c.repository, preflight: {
    async run(input, phase) { entered.resolve(); await release.promise; return c.preflight.run(input, phase); }
  } });
  const operation = gated.service.confirm(snapshot.loop.id);
  const rejected = assert.rejects(operation, failure('STORAGE_TRANSITION_REJECTED'));
  await entered.promise;
  // Deliberately corrupt the captured CAS bytes; no exchange is involved.
  c.database.prepare("UPDATE strategies SET preflight_json = preflight_json || ' ' WHERE id = ?")
    .run(snapshot.batches[0]!.strategy.id);
  release.resolve();
  await rejected;
  assert.equal(c.repository.getLoop(snapshot.loop.id).loop.state, 'PENDING_CONFIRMATION');
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  assertNoOrders(c);
});

test('shared baseline comparison permits final-round quantity changes while preserving market and account checks', async t => {
  const c = hedgeLoopFixture(t);
  const initial = await c.preflight.run({ ...LOOP_INPUT, requestedBaseQuantity: '1' });
  const actual = { ...initial, requestedBaseQuantity: '0.5', effectiveBaseQuantity: '0.5' };
  const modulePath = '../../src/strategy/confirmation-validation.js';
  const { findPreflightDrift } = await import(modulePath) as typeof import('../../src/strategy/confirmation-validation.js');
  assert.equal(findPreflightDrift('baseline', initial, actual, { compareEffectiveQuantity: false }), undefined);
  const quantityDrift = findPreflightDrift('baseline', initial, actual, { compareEffectiveQuantity: true });
  assert.equal(quantityDrift?.detail.code, 'PREFLIGHT_INVALIDATED');
  assert.equal(quantityDrift?.detail.actual, '0.5');
  actual.accountSettings = { ...initial.accountSettings, marginMode: 'cross' };
  const settingsDrift = findPreflightDrift('baseline', initial, actual, { compareEffectiveQuantity: false });
  assert.equal(settingsDrift?.detail.code, 'PREFLIGHT_INVALIDATED');
  assert.equal(settingsDrift?.detail.actual, 'cross');
});

test('stored failure evidence is projected with synthetic secrets before combined invalidation', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const rejected = createTradeOpsError({ code: 'BALANCE_INSUFFICIENT', phase: 'confirmation',
    subject: { type: 'account', exchangeId: 'okx', symbol: LOOP_SYMBOL, field: 'freeUsdt' }, expected: 'at least 100', actual: 'synthetic-only-secret',
    evidence: { type: 'SyntheticBalanceResponse', message: 'synthetic balance endpoint unavailable',
      status: 503, body: 'balance diagnostic synthetic-only-secret' }
  }, undefined, { cause: new Error('synthetic original balance request failure') });
  const secured = await service(t, { repository: c.repository, preflight: { async run() { throw rejected; } }, secretProvider: () => ['synthetic-only-secret'] });
  await assert.rejects(secured.service.confirm(snapshot.loop.id), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.cause, rejected);
    assert.equal(error.detail.code, rejected.detail.code);
    assert.deepEqual(error.detail.subject, rejected.detail.subject);
    assert.equal(error.detail.expected, rejected.detail.expected);
    assert.equal(error.detail.actual, rejected.detail.actual);
    assert.equal(error.detail.occurredAt, rejected.detail.occurredAt);
    assert.equal(loopFailureContext(error.detail).strategyId, snapshot.batches[0]!.strategy.id);
    return true;
  });
  const persisted = c.repository.getLoop(snapshot.loop.id);
  assert.doesNotMatch(JSON.stringify(persisted.loop.issue), /synthetic-only-secret/);
  assert.match(JSON.stringify(persisted.loop.issue), /synthetic original balance request failure/);
  assert.match(JSON.stringify(persisted.loop.issue), /synthetic balance endpoint unavailable/);
  assert.match(JSON.stringify(persisted.loop.issue), /503/);
  assert.equal(loopFailureContext(persisted.loop.issue!).batchNumber, 1);
  assert.equal(persisted.loop.state, 'STOPPED');
  assertNoOrders(c);
});

test('secret projection failure leaves pending records untouched and releases both locks', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const secured = await service(t, { repository: c.repository, preflight: { async run() { throw new Error('synthetic preflight unavailable'); } }, secretProvider: () => { throw new Error('synthetic provider unavailable'); } });
  await assert.rejects(secured.service.confirm(snapshot.loop.id), failure('STORAGE_OPERATION_FAILED'));
  assert.deepEqual(c.repository.getLoop(snapshot.loop.id), snapshot);
  assertChildUnlocked(snapshot.batches[0]!.strategy.id);
  await c.service.confirm(snapshot.loop.id);
});

for (const operation of ['create', 'confirm'] as const) test(`shutdown after awaited ${operation} preflight blocks persistence and stop drains admitted call`, async t => {
  const c = await service(t);
  const original = operation === 'confirm' ? await c.service.create(LOOP_INPUT) : undefined;
  const entered = deferred<void>(); const release = deferred<void>();
  const gated = await service(t, { repository: c.repository, preflight: {
    async run(input, phase) { entered.resolve(); await release.promise; return c.preflight.run(input, phase); }
  } });
  const request = operation === 'confirm' ? gated.service.confirm(original!.loop.id) : gated.service.create(LOOP_INPUT);
  const rejection = assert.rejects(request, error => {
    failure('HEDGE_LOOP_SHUTTING_DOWN')(error);
    if (original) {
      assert.equal(loopFailureContext((error as TradeOpsError).detail).batchNumber, 1);
      assert.equal(loopFailureContext((error as TradeOpsError).detail).strategyId, original.batches[0]!.strategy.id);
    } else {
      assert.equal((error as TradeOpsError).detail.evidence, undefined);
    }
    return true;
  });
  await entered.promise;
  gated.service.beginShutdown();
  let stopped = false;
  const stop = gated.service.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release.resolve();
  await rejection; await stop;
  assert.equal(stopped, true);
  assert.deepEqual(counts(c), original ? [1, 1, 1, 0] : [0, 0, 0, 0]);
  if (original) {
    assert.deepEqual(c.repository.getLoop(original.loop.id), original);
    assertChildUnlocked(original.batches[0]!.strategy.id);
  }
  assertNoOrders(c);
});

test('new operations after shutdown refuse reads and writes', async t => {
  const c = await service(t);
  c.service.beginShutdown();
  c.repository.getLoop = () => { assert.fail('shutdown must reject before repository read'); };
  await assert.rejects(c.service.confirm('missing'), failure('HEDGE_LOOP_SHUTTING_DOWN'));
  await assert.rejects(c.service.create(LOOP_INPUT), failure('HEDGE_LOOP_SHUTTING_DOWN'));
  await assert.rejects(c.service.advance('missing'), failure('HEDGE_LOOP_SHUTTING_DOWN'));
  await c.service.stop();
  assert.deepEqual(counts(c), [0, 0, 0, 0]);
});

test('terminal states from local snapshots reject repeat confirmation without preflight', async t => {
  const c = await service(t);
  const snapshot = await c.service.create(LOOP_INPUT);
  const reads = c.spot.marketLoadRequests.length;
  // Service state-gate unit test: terminal DTOs are supplied directly, not claimed as reconciled executions.
  for (const state of ['COMPLETED', 'STOPPED'] as const) {
    c.repository.getLoop = () => ({ ...snapshot, loop: { ...snapshot.loop, state } });
    await assert.rejects(c.service.confirm(snapshot.loop.id), error => {
      failure('HEDGE_LOOP_STATE_MISMATCH')(error);
      assert.equal((error as TradeOpsError).detail.actual, state);
      assert.equal(loopFailureContext((error as TradeOpsError).detail).batchNumber, 1);
      assert.equal(loopFailureContext((error as TradeOpsError).detail).strategyId, snapshot.batches[0]!.strategy.id);
      return true;
    });
  }
  assert.equal(c.spot.marketLoadRequests.length, reads);
  assertNoOrders(c);
});
