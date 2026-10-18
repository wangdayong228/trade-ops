import { calculateLoopProgress, validateHedgeLoopInput } from '../domain/hedge-loop.js';
import {
  createTradeOpsError, projectTradeOpsError, safeFailureCategory, withErrorPhase,
  type ErrorCode, type ErrorDetail, type TradeOpsError
} from '../errors/trade-ops-error.js';
import { nonThrowingOperationalLog, type OperationalLog } from '../logging/logger.js';
import { observeAction } from '../monitoring/hedge-observation.js';
import type { HedgeObserver } from '../monitoring/hedge-monitoring-types.js';
import type { HedgeLoopRepository, HedgeLoopSnapshot } from '../storage/hedge-loop-repository.js';
import type { HedgeCoordinator } from './hedge-coordinator.js';
import type { PreflightResult, PreflightService } from './preflight-service.js';
import { findPreflightDrift, revalidatePendingStrategy } from './confirmation-validation.js';
import { hedgedBaseQuantity } from './hedge-loop-evidence.js';
import { releaseStrategyOperation, tryAcquireStrategyOperation } from './strategy-operation-owner.js';

export interface HedgeLoopServiceDependencies {
  readonly repository: HedgeLoopRepository;
  readonly preflight: Pick<PreflightService, 'run'>;
  readonly coordinator: Pick<HedgeCoordinator, 'confirmAndExecute'>;
  readonly secretProvider?: () => readonly string[];
  readonly operationalLog?: OperationalLog;
  readonly observer?: HedgeObserver;
}

interface LoopBatchContext {
  readonly batchNumber: number;
  readonly requestedBaseQuantity: string;
  readonly effectiveBaseQuantity?: string | undefined;
}

function loopFailure(
  code: ErrorCode, loopId: string, field: string, expected: string, actual: string, cause?: TradeOpsError
): TradeOpsError {
  return createTradeOpsError({
    code, phase: 'confirmation', subject: { type: 'hedge-loop', loopId, field }, expected, actual
  }, undefined, cause === undefined ? undefined : { cause });
}

function storageFailure(error: unknown, loopId: string, operation: string, cause: unknown = error): TradeOpsError {
  let trusted: TradeOpsError | undefined;
  try {
    const candidate = error as TradeOpsError;
    const phased = withErrorPhase(candidate, 'storage');
    trusted = candidate.detail.phase === 'storage' ? candidate : phased;
  } catch { /* Untrusted failures are classified without inspecting their properties. */ }
  if (trusted !== undefined) {
    if (cause === error) return trusted;
    const detail = trusted.detail;
    return createTradeOpsError({
      code: detail.code, phase: detail.phase, subject: detail.subject,
      expected: detail.expected, actual: detail.actual, occurredAt: detail.occurredAt,
      ...(detail.evidence === undefined ? {} : { evidence: detail.evidence })
    }, undefined, { cause });
  }
  return createTradeOpsError({
    code: 'STORAGE_OPERATION_FAILED', phase: 'storage',
    subject: { type: 'database', table: 'hedge_loops', recordId: loopId, operation },
    expected: `successful ${operation}`, actual: safeFailureCategory(error)
  }, undefined, { cause });
}

export class HedgeLoopService {
  private shuttingDown = false;
  private readonly activeLoops = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly failureContexts = new WeakMap<TradeOpsError, string>();
  private readonly pureShutdownFailures = new WeakMap<TradeOpsError, string>();
  private readonly operationalLog: OperationalLog | undefined;

  constructor(private readonly dependencies: HedgeLoopServiceDependencies) {
    this.operationalLog = nonThrowingOperationalLog(dependencies.operationalLog);
  }

  create(input: unknown): Promise<HedgeLoopSnapshot> {
    return this.runOperation('new-loop', async () => {
      const validated = validateHedgeLoopInput(input);
      const quantity = calculateLoopProgress(validated.totalBaseQuantity, validated.batchBaseQuantity, []).nextRequestedBaseQuantity!;
      const preview = await this.dependencies.preflight.run({
        spotExchangeId: validated.spotExchangeId, contractExchangeId: validated.contractExchangeId,
        symbol: validated.symbol, mode: validated.mode, requestedBaseQuantity: quantity
      });
      this.assertOpen('new-loop');
      try {
        return this.dependencies.repository.createLoop(validated, preview);
      } catch (error) {
        throw storageFailure(error, 'new-loop', 'loop creation');
      }
    });
  }

  confirm(id: string): Promise<void> {
    return this.runOperation(id, () => this.withLoopLock(id, async () => {
      let snapshot: HedgeLoopSnapshot;
      try {
        snapshot = this.dependencies.repository.getLoop(id);
      } catch (error) {
        throw storageFailure(error, id, 'loop confirmation read');
      }
      return this.withSnapshotContext(() => snapshot, 'loop confirmation', async () => {
        if (snapshot.loop.state === 'RUNNING') return;
        if (snapshot.loop.state !== 'PENDING_CONFIRMATION') {
          throw loopFailure('HEDGE_LOOP_STATE_MISMATCH', id, 'state', 'PENDING_CONFIRMATION or already RUNNING', snapshot.loop.state);
        }
        const latest = snapshot.batches.at(-1);
        if (latest === undefined) {
          throw createTradeOpsError({
            code: 'STORAGE_RECORD_INVALID', phase: 'storage',
            subject: { type: 'hedge-loop', loopId: id, field: 'batches' },
            expected: 'one pending initial batch', actual: 'no batches'
          });
        }
        const record = latest.strategy;
        if (!tryAcquireStrategyOperation(record.id)) {
          throw createTradeOpsError({
            code: 'STRATEGY_OPERATION_BUSY', phase: 'confirmation',
            subject: { type: 'strategy', strategyId: record.id, field: 'operationLock' },
            expected: 'available', actual: 'busy'
          });
        }
        try {
          const failure = await observeAction(this.dependencies.observer, record.id, 'CONFIRMATION_RECHECK', null,
            () => revalidatePendingStrategy(record, this.dependencies.preflight),
            result => result === undefined ? 'SUCCEEDED' : 'FAILED');
          this.assertOpen(id, failure);
          if (failure !== undefined) {
            throw this.invalidate(snapshot, failure);
          }
          try {
            this.dependencies.repository.commitLoopConfirmation(snapshot);
          } catch (error) {
            throw storageFailure(error, id, 'loop confirmation commit');
          }
        } finally {
          releaseStrategyOperation(record.id);
        }
      });
    }));
  }

  advance(id: string): Promise<void> {
    return this.runOperation(id, () => this.withLoopLock(id, () => this.advanceOwned(id)));
  }

  recover(): Promise<void> {
    // A monitor scan admitted before shutdown may reach the parent stage only after its child await.
    if (this.shuttingDown) return Promise.resolve();
    return this.runOperation('loop-recovery', async () => {
      const ids = this.dependencies.repository.listRunningLoopIds();
      for (const id of ids) {
        if (this.shuttingDown) return;
        try {
          await this.advance(id);
        } catch (error) {
          if (this.shuttingDown && this.pureShutdownFailures.get(error as TradeOpsError) === id) return;
          this.operationalLog?.error('hedge_loop_recovery_failed', error);
        }
      }
    });
  }

  private async advanceOwned(id: string): Promise<void> {
    let snapshot = this.readLoop(id);
    let nextBatchContext: LoopBatchContext | undefined;
    return this.withSnapshotContext(() => snapshot, 'loop advancement', async () => {
      if (snapshot.loop.state !== 'RUNNING') return;
      let latest = snapshot.batches.at(-1)!;
      // Parent diagnostics never remove an already-authorized child's recovery path.
      if (latest.strategy.state === 'EXECUTING' || latest.strategy.state === 'WAITING_HEDGE') {
        await this.executeBatch(snapshot);
        return;
      }
      if (!this.canResumeParent(snapshot)) return;
      if (latest.strategy.state === 'PENDING_CONFIRMATION') {
        await this.confirmBatch(snapshot);
        return;
      }
      if (latest.strategy.state === 'FAILED' || latest.strategy.state === 'HEDGE_INCOMPLETE') {
        const failure = loopFailure('HEDGE_LOOP_CHILD_FAILED', id, `batches.${latest.batchNumber}.state`,
          'reliably HEDGED', `${latest.strategy.state}:${latest.strategy.failureCode}`);
        const contextual = this.withLoopContext(snapshot, failure, latest.batchNumber,
          latest.strategy.requestedBaseQuantity, latest.strategy.effectiveBaseQuantity);
        try { this.dependencies.repository.stopLoop(snapshot, this.projectFailure(contextual)); }
        catch (error) { throw storageFailure(error, id, 'loop child failure stop'); }
        return;
      }
      // This also rejects contradictory local terminal facts before any exchange access.
      const completed = snapshot.batches.map(batch => hedgedBaseQuantity(batch.strategy, batch.orders));
      const progress = calculateLoopProgress(snapshot.loop.input.totalBaseQuantity, snapshot.loop.input.batchBaseQuantity, completed);
      const issue = snapshot.loop.issue;
      if (issue !== null && issue.subject.type === 'hedge-loop'
        && issue.subject.field !== `advance.append.${latest.batchNumber + 1}`) {
        // Only a matching child outcome proves an execute/confirmation/committed-append block resolved.
        try { this.dependencies.repository.recordLoopBlock(snapshot, null); }
        catch (error) { throw storageFailure(error, id, 'loop clear-block'); }
        snapshot = this.readLoop(id);
        latest = snapshot.batches.at(-1)!;
      }
      if (progress.nextRequestedBaseQuantity === null) {
        try { this.dependencies.repository.completeLoop(snapshot); }
        catch (error) { throw storageFailure(error, id, 'loop completion'); }
        return;
      }
      const preview = await this.nextPreview(snapshot, progress.nextRequestedBaseQuantity);
      nextBatchContext = { batchNumber: latest.batchNumber + 1,
        requestedBaseQuantity: preview.requestedBaseQuantity, effectiveBaseQuantity: preview.effectiveBaseQuantity };
      this.assertOpen(id);
      try {
        snapshot = this.dependencies.repository.appendLoopBatch(snapshot, preview);
      } catch (error) {
        throw this.blockStep(snapshot, 'append', latest.batchNumber + 1, error);
      }
      nextBatchContext = undefined;
      this.assertOpen(id);
      await this.confirmBatch(snapshot);
    }, () => nextBatchContext);
  }

  private readLoop(id: string): HedgeLoopSnapshot {
    try { return this.dependencies.repository.getLoop(id); }
    catch (error) { throw storageFailure(error, id, 'loop advancement read'); }
  }

  /** Provenance is durable in the issue subject; unknown diagnostics remain blocking. */
  private canResumeParent(snapshot: HedgeLoopSnapshot): boolean {
    const issue = snapshot.loop.issue;
    if (issue === null) return true;
    const latest = snapshot.batches.at(-1)!;
    if (issue.subject.type !== 'hedge-loop' || issue.subject.loopId !== snapshot.loop.id) return false;
    const field = issue.subject.field;
    return (issue.code === 'HEDGE_LOOP_CHILD_FAILED' && field === `advance.execute.${latest.batchNumber}`)
      || (issue.code === 'STORAGE_OPERATION_FAILED' && (field === `advance.confirm.${latest.batchNumber}`
        || field === `advance.append.${latest.batchNumber}`
        || (latest.strategy.state === 'HEDGED' && field === `advance.append.${latest.batchNumber + 1}`)));
  }

  private async nextPreview(snapshot: HedgeLoopSnapshot, quantity: string): Promise<PreflightResult> {
    let preview: PreflightResult | undefined;
    return this.withSnapshotContext(() => snapshot, 'loop next batch preflight', async () => {
      let failure: TradeOpsError | undefined;
      try {
        preview = await this.dependencies.preflight.run({
          spotExchangeId: snapshot.loop.input.spotExchangeId,
          contractExchangeId: snapshot.loop.input.contractExchangeId,
          symbol: snapshot.loop.input.symbol, mode: snapshot.loop.input.mode,
          requestedBaseQuantity: quantity
        }, 'confirmation');
        failure = findPreflightDrift(snapshot.batches.at(-1)!.strategy.id,
          snapshot.loop.initialPreflight, preview, { compareEffectiveQuantity: false });
      } catch (error) {
        try { failure = withErrorPhase(error as TradeOpsError, 'confirmation'); }
        catch {
          failure = createTradeOpsError({ code: 'PREFLIGHT_INVALIDATED', phase: 'confirmation',
            subject: { type: 'hedge-loop', loopId: snapshot.loop.id, field: 'nextBatch.preflight' },
            expected: 'successful next batch preflight', actual: safeFailureCategory(error)
          }, undefined, { cause: error });
        }
      }
      this.assertOpen(snapshot.loop.id, failure);
      if (failure !== undefined) {
        const contextual = this.withLoopContext(snapshot, failure, snapshot.batches.length + 1,
          quantity, preview?.effectiveBaseQuantity);
        try { this.dependencies.repository.stopLoop(snapshot, this.projectFailure(contextual)); }
        catch (error) {
          throw storageFailure(error, snapshot.loop.id, 'loop next batch preflight stop',
            new AggregateError([contextual, error], 'next batch preflight and persistence failed'));
        }
        throw contextual;
      }
      return preview!;
    }, () => ({ batchNumber: snapshot.batches.length + 1,
      requestedBaseQuantity: quantity, effectiveBaseQuantity: preview?.effectiveBaseQuantity }));
  }

  private async confirmBatch(snapshot: HedgeLoopSnapshot): Promise<void> {
    const id = snapshot.loop.id;
    const latest = snapshot.batches.at(-1)!;
    if (!tryAcquireStrategyOperation(latest.strategy.id)) {
      throw createTradeOpsError({ code: 'STRATEGY_OPERATION_BUSY', phase: 'confirmation',
        subject: { type: 'strategy', strategyId: latest.strategy.id, field: 'operationLock' },
        expected: 'available', actual: 'busy' });
    }
    try {
      const failure = await observeAction(this.dependencies.observer, latest.strategy.id, 'CONFIRMATION_RECHECK', null,
        () => revalidatePendingStrategy(latest.strategy, this.dependencies.preflight),
        result => result === undefined ? 'SUCCEEDED' : 'FAILED');
      this.assertOpen(id, failure);
      if (failure !== undefined) {
        throw this.invalidate(snapshot, failure);
      }
      try { this.dependencies.repository.commitLoopConfirmation(snapshot); }
      catch (error) { throw this.blockStep(snapshot, 'confirm', latest.batchNumber, error); }
    } finally {
      releaseStrategyOperation(latest.strategy.id);
    }
    this.assertOpen(id);
    await this.executeBatch(this.readLoop(id));
  }

  private async executeBatch(snapshot: HedgeLoopSnapshot): Promise<void> {
    const latest = snapshot.batches.at(-1)!;
    try { await this.dependencies.coordinator.confirmAndExecute(latest.strategy.id); }
    catch (error) { throw this.blockStep(snapshot, 'execute', latest.batchNumber, error); }
  }

  private blockStep(snapshot: HedgeLoopSnapshot, step: 'append' | 'confirm' | 'execute', batch: number, error: unknown): TradeOpsError {
    const id = snapshot.loop.id;
    let integrityFailure: TradeOpsError | undefined;
    try {
      // Only factory-verified integrity failures can change the durable authorization gate.
      projectTradeOpsError(error as TradeOpsError);
      const candidate = error as TradeOpsError;
      if (candidate.detail.code === 'STORAGE_RECORD_INVALID' || candidate.detail.code === 'STORAGE_TRANSITION_REJECTED') {
        integrityFailure = candidate;
      }
    } catch { /* Ordinary or untrusted failures retain the recoverable step provenance below. */ }
    const original = integrityFailure ?? createTradeOpsError({
      code: step === 'execute' ? 'HEDGE_LOOP_CHILD_FAILED' : 'STORAGE_OPERATION_FAILED', phase: 'storage',
      subject: { type: 'hedge-loop', loopId: id, field: `advance.${step}.${batch}` },
      expected: `successful batch ${batch} ${step}`, actual: safeFailureCategory(error)
    }, undefined, { cause: error });
    const target = snapshot.batches.find(candidate => candidate.batchNumber === batch)?.strategy;
    const quantity = target?.requestedBaseQuantity ?? calculateLoopProgress(snapshot.loop.input.totalBaseQuantity,
      snapshot.loop.input.batchBaseQuantity,
      snapshot.batches.map(candidate => hedgedBaseQuantity(candidate.strategy, candidate.orders))).nextRequestedBaseQuantity!;
    let failure = this.withLoopContext(snapshot, original, batch, quantity, target?.effectiveBaseQuantity);
    try {
      const current = this.readLoop(id);
      if (current.loop.state !== 'RUNNING' || (current.loop.issue !== null && !this.canResumeParent(current))) return failure;
      const currentTarget = current.batches.find(candidate => candidate.batchNumber === batch)?.strategy;
      failure = this.withLoopContext(current, original, batch, quantity, currentTarget?.effectiveBaseQuantity);
      const projected = this.projectFailure(failure);
      // Preserve the first occurrence of an identical failure instead of churning the parent version.
      const comparable = (detail: ErrorDetail | null) => detail === null ? null : { ...detail, occurredAt: undefined };
      if (JSON.stringify(comparable(current.loop.issue)) !== JSON.stringify(comparable(projected))) {
        this.dependencies.repository.recordLoopBlock(current, projected);
      }
    } catch (persistence) {
      return storageFailure(persistence, id, 'loop advancement block persistence',
        new AggregateError([failure, persistence], 'batch advancement and block persistence failed'));
    }
    return failure;
  }

  private projectFailure(failure: TradeOpsError): ErrorDetail {
    return projectTradeOpsError(failure, this.dependencies.secretProvider?.() ?? [], false);
  }

  /** This boundary only adds diagnostics; it never persists failures or claims another operation. */
  private async withSnapshotContext<T>(
    current: () => HedgeLoopSnapshot, operation: string, run: () => Promise<T>,
    batchContext?: () => LoopBatchContext | undefined
  ): Promise<T> {
    try { return await run(); }
    catch (error) {
      const snapshot = current();
      let failure: TradeOpsError;
      try {
        // Validate factory provenance without reading properties from an untrusted thrown value.
        projectTradeOpsError(error as TradeOpsError);
        failure = error as TradeOpsError;
      } catch { failure = storageFailure(error, snapshot.loop.id, operation); }
      if (this.failureContexts.get(failure) === snapshot.loop.id) throw failure;
      const latest = snapshot.batches.at(-1);
      const explicit = batchContext?.();
      if (latest === undefined && explicit === undefined) throw failure;
      const context = explicit ?? { batchNumber: latest!.batchNumber,
        requestedBaseQuantity: latest!.strategy.requestedBaseQuantity,
        effectiveBaseQuantity: latest!.strategy.effectiveBaseQuantity };
      throw this.withLoopContext(snapshot, failure, context.batchNumber,
        context.requestedBaseQuantity, context.effectiveBaseQuantity);
    }
  }

  private withLoopContext(
    snapshot: HedgeLoopSnapshot, failure: TradeOpsError, batchNumber: number,
    requestedBaseQuantity: string, effectiveBaseQuantity?: string
  ): TradeOpsError {
    const completed = snapshot.batches.filter(batch => batch.strategy.state === 'HEDGED')
      .map(batch => hedgedBaseQuantity(batch.strategy, batch.orders));
    const progress = calculateLoopProgress(snapshot.loop.input.totalBaseQuantity,
      snapshot.loop.input.batchBaseQuantity, completed);
    const child = snapshot.batches.find(batch => batch.batchNumber === batchNumber)?.strategy;
    const context = {
      loopId: snapshot.loop.id, batchNumber,
      ...(child === undefined ? {} : { strategyId: child.id }),
      totalBaseQuantity: snapshot.loop.input.totalBaseQuantity,
      completedBaseQuantity: progress.completedBaseQuantity,
      remainingBaseQuantity: progress.remainingBaseQuantity,
      requestedBaseQuantity,
      ...(effectiveBaseQuantity === undefined ? {} : { effectiveBaseQuantity })
    };
    const contextual = createTradeOpsError({
      code: failure.detail.code, phase: failure.detail.phase, subject: failure.detail.subject,
      expected: failure.detail.expected, actual: failure.detail.actual, occurredAt: failure.detail.occurredAt,
      evidence: {
        type: 'HedgeLoopFailureContext',
        message: `loopId=${context.loopId}; batchNumber=${batchNumber}`
          + (child === undefined ? '' : `; strategyId=${child.id}`)
          + `; T=${context.totalBaseQuantity}; C=${context.completedBaseQuantity}`
          + `; R=${context.remainingBaseQuantity}; Q=${requestedBaseQuantity}`
          + (effectiveBaseQuantity === undefined ? '' : `; E=${effectiveBaseQuantity}`),
        body: JSON.stringify(context),
        ...(failure.detail.evidence === undefined ? {} : { cause: failure.detail.evidence })
      }
    }, undefined, { cause: failure });
    this.failureContexts.set(contextual, snapshot.loop.id);
    // Diagnostic wrapping preserves only the identity of a locally generated, otherwise empty gate.
    if (this.pureShutdownFailures.get(failure) === snapshot.loop.id) {
      this.pureShutdownFailures.set(contextual, snapshot.loop.id);
    }
    return contextual;
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async stop(): Promise<void> {
    this.beginShutdown();
    await Promise.all([...this.inFlight]);
  }

  private assertOpen(loopId: string, completedFailure?: TradeOpsError): void {
    if (this.shuttingDown) {
      const gate = loopFailure('HEDGE_LOOP_SHUTTING_DOWN', loopId, 'shutdown',
        'new operation admission open', 'shutdown begun', completedFailure);
      if (completedFailure === undefined) this.pureShutdownFailures.set(gate, loopId);
      throw gate;
    }
  }

  private async runOperation<T>(loopId: string, operation: () => Promise<T>): Promise<T> {
    this.assertOpen(loopId);
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    this.inFlight.add(completion);
    try {
      return await operation();
    } finally {
      this.inFlight.delete(completion);
      finish();
    }
  }

  private async withLoopLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.activeLoops.has(id)) {
      throw loopFailure('HEDGE_LOOP_OPERATION_BUSY', id, 'operationLock', 'available', 'busy');
    }
    this.activeLoops.add(id);
    try {
      return await operation();
    } finally {
      this.activeLoops.delete(id);
    }
  }

  private invalidate(snapshot: HedgeLoopSnapshot, failure: TradeOpsError): TradeOpsError {
    const id = snapshot.loop.id;
    const latest = snapshot.batches.at(-1)!;
    const contextual = this.withLoopContext(snapshot, failure, latest.batchNumber,
      latest.strategy.requestedBaseQuantity, latest.strategy.effectiveBaseQuantity);
    let persisted: ErrorDetail;
    try {
      persisted = this.projectFailure(contextual);
    } catch (error) {
      throw storageFailure(error, id, 'preflight invalidation evidence projection',
        new AggregateError([contextual, error], 'preflight failure and evidence projection failed'));
    }
    try {
      this.dependencies.repository.invalidateLoopBatch(snapshot, persisted);
    } catch (error) {
      throw storageFailure(error, id, 'loop preflight invalidation',
        new AggregateError([contextual, error], 'preflight invalidation and persistence failed'));
    }
    return contextual;
  }
}
