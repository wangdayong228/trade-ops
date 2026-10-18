import type { OrderRole, StrategyState } from '../domain/types.js';
import type { ReconciliationResult } from '../strategy/hedge-reconciliation.js';

export interface QuantityView {
  spotBase: string | null;
  contractBase: string | null;
  matchedBase: string | null;
  residualBase: string | null;
  matchingPercent: string | null;
  direction: 'SPOT_EXCESS' | 'CONTRACT_EXCESS' | 'BALANCED' | null;
}

export interface ReconciliationCheck {
  check: string;
  role: OrderRole | null;
  status: 'PASSED' | 'FAILED' | 'NOT_RUN' | 'NOT_APPLICABLE';
  expected: string;
  actual: string;
  evidence: unknown;
}

export interface ReconciliationReport {
  id: string;
  strategyId: string;
  startedAt: string;
  completedAt: string;
  strategyState: StrategyState;
  evidenceRevision: string;
  checks: ReconciliationCheck[];
  result: ReconciliationResult;
  complete: boolean;
  quantitiesVerified?: boolean;
  quantities: QuantityView;
}

export interface CurrentAction {
  id: string;
  step: string;
  role: OrderRole | null;
  startedAt: string;
  observedAt: string;
  outcome?: 'SUCCEEDED' | 'FAILED' | 'WAITING' | 'INTERRUPTED';
  evidence?: unknown;
}

export type HedgeObservation = {
  strategyId: string | null;
  occurredAt: string;
} & (
  | {
      kind: 'action_started';
      actionId: string;
      role: OrderRole | null;
      step: string;
    }
  | {
      kind: 'action_finished';
      actionId: string;
      role: OrderRole | null;
      step: string;
      outcome: 'SUCCEEDED' | 'FAILED' | 'WAITING';
      evidence?: unknown;
    }
  | { kind: 'reconciliation'; report: ReconciliationReport }
  | { kind: 'monitor_cycle'; phase: 'started' | 'finished' }
  | { kind: 'gap'; evidence: unknown }
);
export interface HedgeObserver {
  (observation: HedgeObservation): void;
  now?: () => string;
}

export interface MonitoringSnapshot {
  strategyId: string;
  observedAt: string;
  report: ReconciliationReport | null;
  lastCompleteCheckAt: string | null;
  lastProgressAt: string;
  progressRevision: string;
  blockedSince: string | null;
  waitingSince: string | null;
  coverage: 'CURRENT' | 'GAP' | 'PRE_MONITORING';
  actions: CurrentAction[];
  guard: { step: string; evidence: unknown; since: string } | null;
  reachedSteps?: string[];
  submissions?: CurrentAction[];
  checkedRoles?: OrderRole[];
  failedRoles?: OrderRole[];
}

export interface MonitoringEvent {
  sourceKind?: 'HEDGE' | 'POSITION_RISK';
  alertId?: string | null;
  id: number;
  strategyId: string | null;
  occurredAt: string;
  kind: string;
  evidence: unknown;
}

export interface HedgeAlert {
  sourceKind?: 'HEDGE' | 'POSITION_RISK';
  id: string;
  strategyId: string | null;
  ruleCode: string;
  key: string;
  severity: 'WARNING' | 'CRITICAL';
  highestSeverity: 'WARNING' | 'CRITICAL';
  active: boolean;
  firstSeenAt: string;
  updatedAt: string;
  recoveredAt: string | null;
  revision: number;
  evidence: unknown;
  lastDeliveredAt: string | null;
  previousAlertId?: string | null;
}

export interface FrozenNotificationPayload {
  title: string;
  text: string;
  atAll: boolean;
}
export type DingtalkAttemptResult = {
  kind: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'BLOCKED';
  evidence: unknown;
  scope?: 'CHANNEL' | 'ITEM';
  certainty?: 'NOT_SENT' | 'REJECTED' | 'UNKNOWN';
  cooldownMs?: number;
  /** Opaque one-way configuration equality tag; never contains the recipient or signing key. */
  repairTag?: string;
};
export interface OutboxNotification {
  coveredThroughEventId?: number;
  id: string;
  alertId: string;
  kind: 'FIRST' | 'UPGRADE' | 'RECOVERY' | 'REMINDER' | 'SUMMARY';
  sequence: number;
  alertRevision: number;
  frozenPayload: FrozenNotificationPayload;
  status: 'PENDING' | 'SENDING' | 'DELIVERED' | 'UNKNOWN' | 'BLOCKED';
  attemptId: string | null;
  attemptCount: number;
  retryChainId: string;
  failureCount: number;
  firstPendingAt: string;
  nextAttemptAt: string;
  supersededBy: string | null;
  covers: string[];
  lastAttemptAt: string | null;
  completedAt: string | null;
  cooldownUntil: string | null;
  diagnostic: DingtalkAttemptResult | null;
  monitoringTrusted?: boolean;
}
export interface MonitoringWrite {
  snapshot?: MonitoringSnapshot;
  events?: Array<Omit<MonitoringEvent, 'id'>>;
  alerts?: HedgeAlert[];
  notifications?: OutboxNotification[];
}
