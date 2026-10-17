import type { HedgeLoopInput, HedgeLoopState } from '../domain/hedge-loop.js';
import type { ErrorDetail } from '../errors/trade-ops-error.js';
import type { PreflightResult } from '../strategy/preflight-service.js';
import type { StrategyRecord, StrategyOrderRecord } from './strategy-repository.js';

export interface HedgeLoopRecord {
  readonly id: string;
  readonly state: HedgeLoopState;
  readonly input: HedgeLoopInput;
  readonly initialPreflight: PreflightResult;
  readonly confirmedAt: string | null;
  readonly issue: ErrorDetail | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface HedgeLoopBatch {
  readonly loopId: string;
  readonly batchNumber: number;
  readonly strategy: StrategyRecord;
  readonly orders: readonly StrategyOrderRecord[];
}
export interface HedgeLoopSnapshot {
  readonly loop: HedgeLoopRecord;
  readonly batches: readonly HedgeLoopBatch[];
}
export interface HedgeLoopRepository {
  createLoop(input: HedgeLoopInput, preview: PreflightResult): HedgeLoopSnapshot;
  getLoop(id: string): HedgeLoopSnapshot;
  listRunningLoopIds(): readonly string[];
  getLoopIdForStrategy(strategyId: string): string | null;
  appendLoopBatch(expected: HedgeLoopSnapshot, preview: PreflightResult): HedgeLoopSnapshot;
  commitLoopConfirmation(expected: HedgeLoopSnapshot): void;
  invalidateLoopBatch(expected: HedgeLoopSnapshot, failure: ErrorDetail): void;
  stopLoop(expected: HedgeLoopSnapshot, failure: ErrorDetail): void;
  completeLoop(expected: HedgeLoopSnapshot): void;
  recordLoopBlock(expected: HedgeLoopSnapshot, failure: ErrorDetail | null): void;
}
