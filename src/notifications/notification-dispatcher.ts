import type { SqliteHedgeMonitoringRepository } from '../storage/sqlite-hedge-monitoring-repository.js';
import type {
  DingtalkAttemptResult,
  FrozenNotificationPayload
} from '../monitoring/hedge-monitoring-types.js';
import { projectErrorEvidence } from '../errors/trade-ops-error.js';
export interface DispatcherOptions {
  store: SqliteHedgeMonitoringRepository;
  sender: {
    send(payload: FrozenNotificationPayload): Promise<DingtalkAttemptResult>;
  };
  nowMs?: () => number;
  monotonicMs?: () => number;
  random?: () => number;
  configured?: 'READY' | 'NOT_CONFIGURED' | 'BLOCKED';
  atAllOnCritical?: boolean;
  configurationTag?: string;
  secretProvider?: () => readonly string[];
  currentMonitoringTrusted?: (strategyId: string | null) => boolean;
  onFault?: (evidence: unknown) => void;
}
export class NotificationDispatcher {
  private active: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private fault: unknown = null;
  private pendingSave: {
    id: string;
    attemptId: string;
    result: DingtalkAttemptResult;
    endedAt: string;
  } | null = null;
  private failedClaim: {
    at: string;
    priorAttempts: Set<string | null>;
  } | null = null;
  private readonly startupAllowedAt: number;
  private readonly nowMs: () => number;
  private lastMonotonic: number | null = null;
  private lastWall: number;
  private reportFault(evidence: unknown): void {
    try {
      this.options.onFault?.(evidence);
    } catch {
      /* Diagnostic output cannot authorize another send. */
    }
  }
  constructor(readonly options: DispatcherOptions) {
    this.nowMs = options.nowMs ?? Date.now;
    this.lastWall = this.nowMs();
    this.startupAllowedAt =
      this.lastWall +
      (options.store.notifications().some((n) => n.lastAttemptAt !== null)
        ? 60000
        : 0);
  }
  async runOnce(): Promise<void> {
    if (this.active !== null || this.stopped) return;
    this.active = this.dispatch();
    try {
      await this.active;
    } finally {
      this.active = null;
    }
  }
  private async dispatch(): Promise<void> {
    try {
      if (this.pendingSave !== null) {
        this.savePending();
        return;
      }
      if (this.failedClaim !== null) {
        const candidate = this.options.store
          .notifications()
          .find(
            (n) =>
              n.status === 'SENDING' &&
              n.lastAttemptAt === this.failedClaim!.at &&
              !this.failedClaim!.priorAttempts.has(n.attemptId)
          );
        if (candidate) {
          this.pendingSave = {
            id: candidate.id,
            attemptId: candidate.attemptId!,
            endedAt: new Date(this.nowMs()).toISOString(),
            result: {
              kind: 'REJECTED',
              evidence: {
                check: 'claim acknowledgement lost',
                actual:
                  'control flow proved sender was not called; resume original queue'
              }
            }
          };
          this.savePending();
        }
        this.failedClaim = null;
        return;
      }
      if (
        this.options.configured !== undefined &&
        this.options.configured !== 'READY'
      )
        return;
      const wall = this.nowMs(),
        monotonic = (this.options.monotonicMs ?? this.nowMs)();
      if (wall < this.lastWall) {
        this.fault = {
          check: 'notification clock',
          expected: 'nondecreasing wall clock',
          actual: 'clock moved backwards; dispatch paused'
        };
        return;
      }
      this.lastWall = wall;
      if (
        wall < this.startupAllowedAt ||
        (this.lastMonotonic !== null && monotonic - this.lastMonotonic < 6100)
      )
        return;
      const history = this.options.store.notifications();
      const lastStart = Math.max(
        0,
        ...history.map((n) =>
          n.lastAttemptAt === null ? 0 : Date.parse(n.lastAttemptAt)
        )
      );
      const cooldown = Math.max(
        0,
        ...history.map((n) =>
          n.cooldownUntil === null ? 0 : Date.parse(n.cooldownUntil)
        )
      );
      const blocked = history.filter(
        (n) =>
          n.supersededBy === null &&
          n.status === 'BLOCKED' &&
          n.diagnostic?.scope === 'CHANNEL'
      );
      for (const item of blocked) {
        if (
          !item.diagnostic?.repairTag ||
          !this.options.configurationTag ||
          item.diagnostic.repairTag === this.options.configurationTag
        ) {
          this.fault = item.diagnostic;
          return;
        }
      }
      for (const item of blocked)
        this.options.store.coalesce(
          item.alertId,
          this.options.atAllOnCritical,
          true
        );
      if (wall - lastStart < 6100 || wall < cooldown) return;
      for (const alert of this.options.store.alerts())
        this.options.store.coalesce(
          alert.id,
          this.options.atAllOnCritical,
          false,
          this.options.currentMonitoringTrusted?.(alert.strategyId) ?? true
        );
      this.failedClaim = {
        at: new Date(wall).toISOString(),
        priorAttempts: new Set(history.map((n) => n.attemptId))
      };
      const item = this.options.store.claimDue(new Date(wall).toISOString());
      this.failedClaim = null;
      if (item === null) return;
      // The committed SENDING row and attempt exist before the single external call.
      this.lastMonotonic = monotonic;
      let result: DingtalkAttemptResult;
      try {
        result = await this.options.sender.send(item.frozenPayload);
      } catch (error) {
        result = {
          kind: 'UNKNOWN',
          evidence: projectErrorEvidence(
            error,
            this.options.secretProvider?.() ?? [],
            false
          )
        };
      }
      if (result.kind !== 'ACCEPTED') {
        const { repairTag: _, ...publicResult } = result;
        this.reportFault(publicResult);
      }
      this.pendingSave = {
        id: item.id,
        attemptId: item.attemptId!,
        result,
        endedAt: new Date(Math.max(wall, this.nowMs())).toISOString()
      };
      this.savePending();
    } catch (error) {
      this.fault = projectErrorEvidence(
        error,
        this.options.secretProvider?.() ?? [],
        false
      );
      this.reportFault(this.fault);
    }
  }
  private savePending(): void {
    const pending = this.pendingSave!;
    this.options.store.recordAttemptResult(
      pending.id,
      pending.attemptId,
      pending.result,
      pending.endedAt,
      this.options.random ?? Math.random
    );
    this.pendingSave = null;
    this.fault = null;
  }
  start(): void {
    if (this.timer !== null) return;
    this.stopped = false;
    this.options.store.recoverSending(
      new Date(this.nowMs()).toISOString(),
      this.options.random ?? Math.random
    );
    this.timer = setInterval(() => {
      void this.runOnce();
    }, 1000);
    void this.runOnce();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.active !== null) await this.active;
    if (this.pendingSave !== null) {
      try {
        this.savePending();
      } catch (error) {
        this.fault = projectErrorEvidence(
          error,
          this.options.secretProvider?.() ?? [],
          false
        );
        throw error;
      }
    }
  }
  health(): Record<string, unknown> {
    return {
      status:
        this.options.configured && this.options.configured !== 'READY'
          ? this.options.configured
          : this.fault
            ? 'BLOCKED'
            : 'READY',
      evidence: this.fault,
      pendingSave: this.pendingSave !== null
    };
  }
}
