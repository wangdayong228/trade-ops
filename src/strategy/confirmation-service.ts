import type { HedgeObserver } from '../monitoring/hedge-monitoring-types.js';
import { observeAction } from '../monitoring/hedge-observation.js';
import { isNativeError, isProxy } from 'node:util/types';
import {
  createTradeOpsError,
  projectTradeOpsError,
  safeFailureCategory,
  withErrorPhase,
  type ErrorPhase,
  type TradeOpsError
} from '../errors/trade-ops-error.js';
import {
  StrategyNotFoundError,
  type StrategyRecord,
  type StrategyRepository
} from '../storage/strategy-repository.js';
import type { PreflightService } from './preflight-service.js';
import { revalidatePendingStrategy } from './confirmation-validation.js';
import {
  releaseStrategyOperation,
  tryAcquireStrategyOperation
} from './strategy-operation-owner.js';

function trustedFailure(
  error: unknown,
  phase: ErrorPhase
): TradeOpsError | undefined {
  try {
    const trusted = error as TradeOpsError;
    const phased = withErrorPhase(trusted, phase);
    return trusted.detail.phase === phase ? trusted : phased;
  } catch {
    return undefined;
  }
}

function isLegacyStrategyNotFound(error: unknown): boolean {
  try {
    return typeof error === 'object'
      && error !== null
      && !isProxy(error)
      && isNativeError(error)
      && Object.getPrototypeOf(error) === StrategyNotFoundError.prototype;
  } catch {
    return false;
  }
}

function storageFailure(
  error: unknown,
  strategyId: string,
  operation: string,
  options?: ErrorOptions
): TradeOpsError {
  const trusted = trustedFailure(error, 'storage');
  if (trusted !== undefined) {
    if (options === undefined) return trusted;
    const detail = trusted.detail;
    return createTradeOpsError({
      code: detail.code,
      phase: detail.phase,
      subject: detail.subject,
      expected: detail.expected,
      actual: detail.actual,
      occurredAt: detail.occurredAt,
      ...(detail.evidence === undefined ? {} : { evidence: detail.evidence })
    }, undefined, options);
  }
  return createTradeOpsError({
    code: 'STORAGE_OPERATION_FAILED',
    phase: 'storage',
    subject: {
      type: 'database',
      table: 'strategies',
      recordId: strategyId,
      operation
    },
    expected: `successful ${operation}`,
    actual: safeFailureCategory(error)
  }, undefined, options ?? { cause: error });
}

function operationBusy(strategyId: string): TradeOpsError {
  return createTradeOpsError({
    code: 'STRATEGY_OPERATION_BUSY',
    phase: 'confirmation',
    subject: { type: 'strategy', strategyId, field: 'operationLock' },
    expected: 'available',
    actual: 'busy'
  });
}

function strategyNotFound(strategyId: string): TradeOpsError {
  return createTradeOpsError({
    code: 'STRATEGY_NOT_FOUND',
    phase: 'confirmation',
    subject: { type: 'strategy', strategyId },
    expected: 'existing strategy',
    actual: 'missing'
  });
}

function stateMismatch(record: Readonly<StrategyRecord>): TradeOpsError {
  return createTradeOpsError({
    code: 'STRATEGY_STATE_MISMATCH',
    phase: 'confirmation',
    subject: { type: 'strategy', strategyId: record.id, field: 'state' },
    expected: 'PENDING_CONFIRMATION',
    actual: record.state
  });
}

function invalidFailureRecord(record: Readonly<StrategyRecord>): TradeOpsError {
  let actual = 'preflightFailure present';
  if (record.failureCode !== null && record.preflightFailure !== null) {
    actual = 'failureCode and preflightFailure present';
  } else if (record.failureCode !== null) {
    actual = 'failureCode present';
  }
  return createTradeOpsError({
    code: 'STORAGE_RECORD_INVALID',
    phase: 'storage',
    subject: {
      type: 'database',
      table: 'strategies',
      recordId: record.id,
      field: 'failure',
      operation: 'read strategy record'
    },
    expected: 'no stored failure before confirmation',
    actual
  });
}

function invalidOrderRecord(
  strategyId: string,
  orderCount: number
): TradeOpsError {
  return createTradeOpsError({
    code: 'STORAGE_RECORD_INVALID',
    phase: 'storage',
    subject: {
      type: 'database',
      table: 'strategy_orders',
      recordId: strategyId,
      operation: 'read confirmation orders'
    },
    expected: 'no orders before confirmation',
    actual: `${orderCount} order records`
  });
}

function evidenceProjectionFailure(
  strategyId: string,
  failure: TradeOpsError,
  error: unknown
): TradeOpsError {
  return createTradeOpsError({
    code: 'STORAGE_OPERATION_FAILED',
    phase: 'storage',
    subject: {
      type: 'database',
      table: 'strategies',
      recordId: strategyId,
      operation: 'preflight invalidation evidence projection'
    },
    expected: 'safe preflight failure projection before persistence',
    actual: safeFailureCategory(error)
  }, undefined, {
    cause: new AggregateError([failure, error], 'preflight failure and evidence projection failed')
  });
}

export class ConfirmationService {
  constructor(
    private readonly repository: StrategyRepository,
    private readonly preflight: Pick<PreflightService, 'run'>,
    private readonly secretProvider: () => readonly string[] = () => [],
    private readonly observer?: HedgeObserver
  ) {}

  async confirm(strategyId: string): Promise<void> {
    if (!tryAcquireStrategyOperation(strategyId)) {
      throw operationBusy(strategyId);
    }
    try {
      const record = this.readInitialRecord(strategyId);
      const failure = await observeAction(this.observer, strategyId, 'CONFIRMATION_RECHECK', null,
        () => revalidatePendingStrategy(record, this.preflight), result => result === undefined ? 'SUCCEEDED' : 'FAILED');
      if (failure !== undefined) {
        this.invalidate(record, failure);
        throw failure;
      }
      this.commitConfirmation(record);
    } finally {
      releaseStrategyOperation(strategyId);
    }
  }

  private readInitialRecord(strategyId: string): StrategyRecord {
    let record: StrategyRecord;
    try {
      record = this.repository.getStrategy(strategyId);
    } catch (error) {
      if (isLegacyStrategyNotFound(error)) {
        throw strategyNotFound(strategyId);
      }
      throw storageFailure(error, strategyId, 'strategy read');
    }
    if (record.state !== 'PENDING_CONFIRMATION') {
      throw stateMismatch(record);
    }
    if (record.failureCode !== null || record.preflightFailure !== null) {
      throw invalidFailureRecord(record);
    }

    let orderCount: number;
    try {
      orderCount = this.repository.listOrders(record.id).length;
    } catch (error) {
      throw storageFailure(error, record.id, 'confirmation order read');
    }
    if (orderCount !== 0) {
      throw invalidOrderRecord(record.id, orderCount);
    }
    let loopId: string | null;
    try {
      loopId = this.repository.getLoopIdForStrategy(record.id);
    } catch (error) {
      throw storageFailure(error, record.id, 'confirmation loop ownership read');
    }
    if (loopId !== null) {
      throw createTradeOpsError({
        code: 'STRATEGY_LOOP_CONFIRMATION_REQUIRED',
        phase: 'confirmation',
        subject: { type: 'hedge-loop', loopId, strategyId: record.id },
        expected: 'parent loop combined confirmation',
        actual: 'standalone child confirmation'
      });
    }
    return record;
  }

  private invalidate(
    record: Readonly<StrategyRecord>,
    failure: TradeOpsError
  ): void {
    let persistedFailure;
    try {
      persistedFailure = projectTradeOpsError(
        failure,
        this.secretProvider(),
        false
      );
    } catch (error) {
      throw evidenceProjectionFailure(record.id, failure, error);
    }
    try {
      this.repository.invalidatePreflight(record, persistedFailure);
    } catch (error) {
      throw storageFailure(
        error,
        record.id,
        'preflight invalidation',
        {
          cause: new AggregateError(
            [failure, error],
            'preflight invalidation and persistence failed'
          )
        }
      );
    }
  }

  private commitConfirmation(record: Readonly<StrategyRecord>): void {
    try {
      this.repository.confirmPreflight(record);
    } catch (error) {
      throw storageFailure(error, record.id, 'preflight confirmation');
    }
  }
}
