import { randomUUID } from 'node:crypto';
import type { OrderRole } from '../domain/types.js';
import { projectErrorEvidence } from '../errors/trade-ops-error.js';
import type {
  HedgeObservation,
  HedgeObserver
} from './hedge-monitoring-types.js';

export function observationTime(observer?: HedgeObserver): string {
  try {
    return observer?.now?.() ?? new Date().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

export function emitObservation(
  observer: HedgeObserver | undefined,
  observation: HedgeObservation
): void {
  // Observation is a side channel. The concrete monitor records its own failures in health().
  try {
    observer?.(observation);
  } catch {
    /* Never grant a trade retry on observer failure. */
  }
}

export function startAction(
  observer: HedgeObserver | undefined,
  strategyId: string,
  step: string,
  role: OrderRole | null = null
) {
  if (observer === undefined)
    return (
      _outcome: 'SUCCEEDED' | 'FAILED' | 'WAITING',
      _evidence: unknown = null
    ): void => {};
  const actionId = randomUUID();
  emitObservation(observer, {
    kind: 'action_started',
    strategyId,
    actionId,
    step,
    role,
    occurredAt: observationTime(observer)
  });
  return (
    outcome: 'SUCCEEDED' | 'FAILED' | 'WAITING',
    evidence: unknown = null
  ): void => {
    emitObservation(observer, {
      kind: 'action_finished',
      strategyId,
      actionId,
      step,
      role,
      outcome,
      evidence,
      occurredAt: observationTime(observer)
    });
  };
}

export async function observeAction<T>(
  observer: HedgeObserver | undefined,
  strategyId: string,
  step: string,
  role: OrderRole | null,
  operation: () => Promise<T>,
  outcome: (result: T) => 'SUCCEEDED' | 'FAILED' | 'WAITING' = () =>
    'SUCCEEDED',
  evidence: (result: T) => unknown = () => null
): Promise<T> {
  if (observer === undefined) return operation();
  const finish = startAction(observer, strategyId, step, role);
  try {
    const result = await operation();
    finish(outcome(result), evidence(result));
    return result;
  } catch (error) {
    finish('FAILED', projectErrorEvidence(error));
    throw error;
  }
}

export function observeSyncAction<T>(
  observer: HedgeObserver | undefined,
  strategyId: string,
  step: string,
  role: OrderRole | null,
  operation: () => T
): T {
  const finish = startAction(observer, strategyId, step, role);
  try {
    const result = operation();
    finish('SUCCEEDED');
    return result;
  } catch (error) {
    finish('FAILED', projectErrorEvidence(error));
    throw error;
  }
}
