import type { StrategyRecord } from '../storage/strategy-repository.js';
import type {
  HedgeAlert,
  MonitoringSnapshot
} from './hedge-monitoring-types.js';

export const DEFAULT_MONITORING_POLICY = {
  unconfirmedMs: 30_000,
  stalledMs: 60_000,
  gtcWarningMs: 300_000,
  gtcCriticalMs: 900_000,
  checkStaleMs: 30_000,
  reminderMs: 1_800_000,
  scanMs: 5_000
};
export type MonitoringPolicy = typeof DEFAULT_MONITORING_POLICY;
export interface AlertFacts {
  strategy: StrategyRecord;
  snapshot: MonitoringSnapshot | null;
  reportApplicable: boolean;
  now: string;
}
export interface AlertMutation {
  ruleCode: string;
  severity: 'WARNING' | 'CRITICAL';
  evidence: unknown;
  recoverable: boolean;
  checkKey: string;
}
export function evaluateAlerts(
  facts: AlertFacts,
  previous: readonly HedgeAlert[],
  policy: MonitoringPolicy
): AlertMutation[] {
  const { strategy: s, snapshot: snap, reportApplicable, now } = facts;
  const active = s.state === 'EXECUTING' || s.state === 'WAITING_HEDGE';
  const terminal = ['HEDGED', 'FAILED', 'HEDGE_INCOMPLETE'].includes(s.state);
  const result = reportApplicable ? snap?.report?.result : null;
  const elapsed = (since: string | null | undefined) =>
    Math.max(0, Date.parse(now) - Date.parse(since ?? s.updatedAt));
  const mutations: AlertMutation[] = [];
  const add = (
    ruleCode: string,
    severity: 'WARNING' | 'CRITICAL',
    evidence: unknown,
    recoverable = true,
    checkKey = ruleCode
  ) => {
    const old = previous.find((a) => a.active && a.ruleCode === ruleCode);
    mutations.push({
      ruleCode,
      severity: old?.severity === 'CRITICAL' ? 'CRITICAL' : severity,
      evidence,
      recoverable,
      checkKey
    });
  };
  const residual = reportApplicable
    ? snap?.report?.quantities.residualBase
    : null;
  const positive =
    residual !== null && residual !== undefined && /[1-9]/.test(residual);
  if (s.state === 'HEDGE_INCOMPLETE')
    add(
      'HEDGE_INCOMPLETE',
      'CRITICAL',
      {
        failureCode: s.failureCode,
        residualBase: residual ?? null,
        disposition: '系统未验证处置结果'
      },
      false
    );
  if (s.state === 'FAILED')
    add(
      'FAILED',
      positive ? 'CRITICAL' : 'WARNING',
      {
        failureCode: s.failureCode,
        residualBase: residual ?? null,
        disposition: '系统未验证处置结果'
      },
      false
    );
  const conflict =
    result?.kind === 'pending' &&
    [
      'INVALID_LOCAL_TOPOLOGY',
      'ORDER_EVIDENCE_MISMATCH',
      'ORDER_SNAPSHOT_INVALID'
    ].includes(result.reason);
  if (conflict)
    add(
      'INTEGRITY_CONFLICT',
      'CRITICAL',
      result,
      true,
      result.strategyOrderId ?? result.check ?? 'roleTopology'
    );
  if (
    terminal &&
    snap?.coverage !== 'PRE_MONITORING' &&
    (!reportApplicable || !snap?.report?.complete || snap.coverage === 'GAP')
  )
    add('REPORT_GAP', 'CRITICAL', {
      state: s.state,
      reportId: snap?.report?.id ?? null,
      applicable: reportApplicable
    });
  if (active) {
    if (snap?.guard) {
      if (positive || elapsed(snap.guard.since) >= policy.unconfirmedMs)
        add(
          'EXECUTION_BLOCKED',
          positive ? 'CRITICAL' : 'WARNING',
          snap.guard,
          true,
          snap.guard.step
        );
    }
    if (
      positive &&
      result?.kind === 'pending' &&
      ['MARKET_RULES_UNAVAILABLE', 'PRICE_QUANTIZATION_FAILED'].includes(
        result.reason
      )
    )
      add(
        'EXPOSURE_BLOCKED',
        'CRITICAL',
        { ...result, residualBase: residual },
        true,
        result.check ?? 'GTC_AUTHORIZATION'
      );
    if (
      !conflict &&
      result?.kind === 'pending' &&
      elapsed(snap?.blockedSince) >= policy.unconfirmedMs
    )
      add('INTEGRITY_UNCONFIRMED', 'WARNING', result);
    if (snap?.waitingSince && reportApplicable) {
      const duration = elapsed(snap.waitingSince);
      if (duration >= policy.gtcWarningMs)
        add(
          'GTC_WAIT',
          duration >= policy.gtcCriticalMs ? 'CRITICAL' : 'WARNING',
          { since: snap.waitingSince, residualBase: residual ?? null }
        );
    }
    if (
      s.state === 'EXECUTING' &&
      elapsed(snap?.lastProgressAt) > policy.stalledMs
    )
      add('EXECUTION_STALLED', 'WARNING', {
        since: snap?.lastProgressAt ?? s.updatedAt
      });
    if (elapsed(snap?.lastCompleteCheckAt) > policy.checkStaleMs)
      add('CHECK_STALE', 'CRITICAL', {
        lastCheckAt: snap?.lastCompleteCheckAt ?? null,
        since: snap?.lastCompleteCheckAt ?? s.updatedAt
      });
  }
  return mutations;
}
