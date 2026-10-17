import { calculateLoopProgress, validateHedgeLoopInput } from '../domain/hedge-loop.js';
import {
  createTradeOpsError, projectTradeOpsError, safeFailureCategory, withErrorPhase,
  type ErrorCode, type ErrorDetail, type TradeOpsError
} from '../errors/trade-ops-error.js';
import type { OperationalLog } from '../logging/logger.js';
import type { HedgeLoopRepository, HedgeLoopSnapshot } from '../storage/hedge-loop-repository.js';
import type { HedgeCoordinator } from './hedge-coordinator.js';
import type { PreflightService } from './preflight-service.js';
import { revalidatePendingStrategy } from './confirmation-validation.js';
import { releaseStrategyOperation, tryAcquireStrategyOperation } from './strategy-operation-owner.js';

export interface HedgeLoopServiceDependencies {
  readonly repository: HedgeLoopRepository;
  readonly preflight: Pick<PreflightService, 'run'>;
  readonly coordinator: Pick<HedgeCoordinator, 'confirmAndExecute'>;
  readonly secretProvider?: () => readonly string[];
  readonly operationalLog?: OperationalLog;
}

function loopFailure(
  code: ErrorCode, loopId: string, field: string, expected: string, actual: string
): TradeOpsError {
  return createTradeOpsError({
    code, phase: 'confirmation', subject: { type: 'hedge-loop', loopId, field }, expected, actual
  });
}

function storageFailure(error: unknown, loopId: string, operation: string, cause: unknown = error): TradeOpsError {
  let trusted: TradeOpsError | undefined;
  try {
    const candidate = error as TradeOpsError;
    const phased = withErrorPhase(candidate, 'storage');
    trusted = candidate.detail.phase === 'storage' ? candidate : phased;
  } catch { /* Untrusted failures are classified without inspecting their properties. */ }
  if (trusted !== undefined) {
    return cause === error ? trusted : createTradeOpsError(trusted.detail, undefined, { cause });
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

  constructor(private readonly dependencies: HedgeLoopServiceDependencies) {}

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
        const failure = await revalidatePendingStrategy(record, this.dependencies.preflight);
        this.assertOpen(id);
        if (failure !== undefined) {
          this.invalidate(snapshot, failure);
          throw failure;
        }
        try {
          this.dependencies.repository.commitLoopConfirmation(snapshot);
        } catch (error) {
          throw storageFailure(error, id, 'loop confirmation commit');
        }
      } finally {
        releaseStrategyOperation(record.id);
      }
    }));
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async stop(): Promise<void> {
    this.beginShutdown();
    await Promise.all([...this.inFlight]);
  }

  private assertOpen(loopId: string): void {
    if (this.shuttingDown) {
      throw loopFailure('HEDGE_LOOP_SHUTTING_DOWN', loopId, 'shutdown', 'new operation admission open', 'shutdown begun');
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

  private invalidate(snapshot: HedgeLoopSnapshot, failure: TradeOpsError): void {
    const id = snapshot.loop.id;
    let persisted: ErrorDetail;
    try {
      persisted = projectTradeOpsError(failure, this.dependencies.secretProvider?.() ?? [], false);
    } catch (error) {
      throw storageFailure(error, id, 'preflight invalidation evidence projection',
        new AggregateError([failure, error], 'preflight failure and evidence projection failed'));
    }
    try {
      this.dependencies.repository.invalidateLoopBatch(snapshot, persisted);
    } catch (error) {
      throw storageFailure(error, id, 'loop preflight invalidation',
        new AggregateError([failure, error], 'preflight invalidation and persistence failed'));
    }
  }
}
