import { randomUUID } from 'node:crypto';
import {
  evaluateAlerts,
  DEFAULT_MONITORING_POLICY,
  type MonitoringPolicy
} from './hedge-alert-policy.js';
import {
  reportApplies,
  assertApplicableReportEvidence
} from './hedge-monitoring-projection.js';
import type {
  HedgeAlert,
  OutboxNotification
} from './hedge-monitoring-types.js';
import { notificationPayload } from '../notifications/notification-payload.js';
import type { StrategyRepository } from '../storage/strategy-repository.js';
import type { SqliteHedgeMonitoringRepository } from '../storage/sqlite-hedge-monitoring-repository.js';
import type {
  CurrentAction,
  HedgeObserver,
  MonitoringSnapshot,
  MonitoringEvent
} from './hedge-monitoring-types.js';
import { evidenceRevision } from './hedge-monitoring-projection.js';
import {
  TradeOpsError,
  projectErrorEvidence
} from '../errors/trade-ops-error.js';
import {
  monitoringList,
  monitoringDetail,
  monitoringAlerts,
  monitoringEvents,
  publicMonitoringEvidence,
  type MonitoringQuery
} from './hedge-monitoring-read-model.js';
import type { ErrorEvidence } from '../errors/error-evidence.js';

export interface HedgeMonitoringOptions {
  secretProvider?: () => readonly string[];
  atAllOnCritical?: boolean;
  onFault?: (evidence: ErrorEvidence) => void;
  monotonicMs?: () => number;
}

export class HedgeMonitoring {
  private readonly actions = new Map<string, Map<string, CurrentAction>>();
  private readonly eventRevisions = new Map<string, string>();
  private fault: unknown = null;
  private readonly gaps = new Set<string>();
  private highWater = 0;
  private wallHighWater: number;
  private clockFault: unknown = null;
  private readonly anchorWall: number;
  private readonly anchorMonotonic: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private notificationHealthProvider: () => Record<string, unknown> = () => ({
    status: 'NOT_CONFIGURED',
    reason: '钉钉未配置，外部报警不可用'
  });
  constructor(
    readonly repository: StrategyRepository,
    readonly store: SqliteHedgeMonitoringRepository,
    readonly clock: () => string = () => new Date().toISOString(),
    readonly policy: MonitoringPolicy = DEFAULT_MONITORING_POLICY,
    readonly options: HedgeMonitoringOptions = {}
  ) {
    const persisted = this.store.database
      .prepare(
        `SELECT max(t) AS t FROM (
        SELECT max(observed_at) AS t FROM hedge_monitoring_snapshots UNION ALL SELECT max(json_extract(data_json,'$.updatedAt')) AS t FROM hedge_alerts
      )`
      )
      .get() as { t: string | null };
    this.highWater = Math.max(
      Date.parse(this.clock()),
      persisted.t === null ? 0 : Date.parse(persisted.t) || 0
    );
    this.anchorWall = this.highWater;
    this.wallHighWater = this.highWater;
    this.anchorMonotonic = options.monotonicMs?.() ?? 0;
    this.observe.now = () => this.observationNow();
  }
  private observationNow(): string {
    const wall = Date.parse(this.clock());
    if (wall < this.wallHighWater)
      this.clockFault = {
        check: 'monitoring clock',
        expected: 'nondecreasing observation time',
        actual: '时钟回拨，保留已有计时和报警'
      };
    else this.clockFault = null;
    this.wallHighWater = Math.max(this.wallHighWater, wall);
    const logical = this.options.monotonicMs
      ? this.anchorWall +
        Math.max(0, this.options.monotonicMs() - this.anchorMonotonic)
      : wall;
    this.highWater = Math.max(this.highWater, logical);
    return new Date(this.highWater).toISOString();
  }
  private degrade(error: unknown, persist = true): void {
    const evidence = projectErrorEvidence(
      error,
      this.options.secretProvider?.() ?? [],
      false
    );
    this.fault = evidence;
    try {
      this.options.onFault?.(evidence);
    } catch {
      /* Fault reporting cannot change trade control flow. */
    }
    if (!persist) return;
    try {
      const old = this.store
        .alerts('HEDGE')
        .find((a) => a.key === 'monitoring:MONITORING_FAULT' && a.active);
      if (old && JSON.stringify(old.evidence) === JSON.stringify(evidence))
        return;
      const now = this.observationNow();
      const alert: HedgeAlert = old
        ? { ...old, evidence, updatedAt: now, revision: old.revision + 1 }
        : {
            id: randomUUID(),
            strategyId: null,
            key: 'monitoring:MONITORING_FAULT',
            ruleCode: 'MONITORING_FAULT',
            severity: 'CRITICAL',
            highestSeverity: 'CRITICAL',
            active: true,
            firstSeenAt: now,
            updatedAt: now,
            recoveredAt: null,
            revision: 1,
            evidence,
            lastDeliveredAt: null
          };
      this.store.commitObservation({
        alerts: [alert],
        events: [
          {
            strategyId: null,
            occurredAt: now,
            kind: 'monitoring_fault',
            evidence
          }
        ],
        notifications: old
          ? []
          : [
              newNotification(
                alert,
                'FIRST',
                now,
                this.store.notifications(alert.id),
                this.options.atAllOnCritical
              )
            ]
      });
    } catch {
      /* Storage may itself be unavailable; health and stdout retain the failure. Never send outside the outbox. */
    }
  }
  readonly observe: HedgeObserver = (observation) => {
    observation = publicMonitoringEvidence(
      observation,
      this.options.secretProvider?.() ?? []
    ) as typeof observation;
    const id = observation.strategyId;
    const now = this.observationNow();
    if (id !== null && observation.kind === 'action_started') {
      const actions = this.actions.get(id) ?? new Map();
      actions.set(observation.actionId, {
        id: observation.actionId,
        step: observation.step,
        role: observation.role,
        startedAt: now,
        observedAt: now
      });
      this.actions.set(id, actions);
    } else if (id !== null && observation.kind === 'action_finished')
      this.actions.get(id)?.delete(observation.actionId);
    try {
      const events: Array<Omit<MonitoringEvent, 'id'>> = [];
      if (this.fault !== null)
        events.push({
          strategyId: null,
          occurredAt: now,
          kind: 'gap',
          evidence: { recoveredAt: now, previousFault: this.fault }
        });
      let snapshot: MonitoringSnapshot | undefined;
      if (id !== null) {
        const strategy = this.repository.getStrategy(id),
          orders = this.repository.listOrders(id);
        const revision = evidenceRevision(strategy, orders);
        snapshot = this.store.snapshot(id) ?? {
          strategyId: id,
          observedAt: now,
          report: null,
          lastCompleteCheckAt: null,
          lastProgressAt: now,
          progressRevision: revision,
          blockedSince: null,
          waitingSince: null,
          coverage: 'CURRENT',
          actions: [],
          guard: null
        };
        if (snapshot.progressRevision !== revision) {
          snapshot.lastProgressAt = now;
          snapshot.progressRevision = revision;
        }
        snapshot.observedAt = now;
        snapshot.actions = [...this.currentActions(id)];
        if (observation.kind === 'action_started') {
          const step = `${observation.step}:${observation.role ?? ''}`;
          if (!(snapshot.reachedSteps ?? []).includes(step)) {
            snapshot.reachedSteps = [...(snapshot.reachedSteps ?? []), step];
            snapshot.lastProgressAt = now;
          }
          if (observation.step === 'RECONCILING') {
            snapshot.checkedRoles = [];
            snapshot.failedRoles = [];
          }
        }
        if (
          observation.kind === 'action_finished' &&
          observation.role !== null
        ) {
          if (observation.step === 'SUBMITTING') {
            snapshot.submissions = [
              ...(snapshot.submissions ?? []).filter(
                (a) => a.role !== observation.role
              ),
              {
                id: observation.actionId,
                step: observation.step,
                role: observation.role,
                startedAt: now,
                observedAt: now,
                outcome: observation.outcome,
                evidence: observation.evidence
              }
            ];
            if (observation.outcome === 'SUCCEEDED')
              snapshot.lastProgressAt = now;
          }
          if (observation.step === 'VERIFYING_ORDER') {
            if (observation.outcome === 'SUCCEEDED')
              snapshot.checkedRoles = [
                ...(snapshot.checkedRoles ?? []),
                observation.role
              ];
            else
              snapshot.failedRoles = [
                ...(snapshot.failedRoles ?? []),
                observation.role
              ];
          }
        }
        if (observation.kind === 'gap' || this.gaps.has(id))
          snapshot.coverage = 'GAP';
        if (observation.kind === 'reconciliation') {
          if (observation.report.result.kind !== 'observed_state') {
            if (
              observation.report.complete &&
              snapshot.report?.result.kind !== observation.report.result.kind
            )
              snapshot.lastProgressAt = now;
            snapshot.report = observation.report;
            snapshot.lastCompleteCheckAt = now;
            if (observation.report.complete) snapshot.coverage = 'CURRENT';
            if (observation.report.result.kind === 'pending')
              snapshot.blockedSince ??= now;
            else snapshot.blockedSince = null;
            if (
              observation.report.complete &&
              strategy.state === 'WAITING_HEDGE' &&
              orders.some(
                (o) => o.role.endsWith('GTC') && o.snapshot?.status === 'open'
              )
            )
              snapshot.waitingSince ??= now;
            else if (strategy.state !== 'WAITING_HEDGE')
              snapshot.waitingSince = null;
          }
        }
        if (
          observation.kind === 'action_finished' &&
          ['ACCOUNT_GUARD', 'GTC_PRICE', 'PREPARING', 'EXECUTION'].includes(
            observation.step
          )
        ) {
          if (observation.outcome !== 'SUCCEEDED')
            snapshot.guard = {
              step: observation.step,
              evidence: observation.evidence ?? observation.outcome,
              since: snapshot.guard?.since ?? now
            };
          else if (snapshot.guard?.step === observation.step)
            snapshot.guard = null;
        }
      }
      const key = `${id}:${observation.kind}:${'step' in observation ? observation.step : ''}:${'role' in observation ? observation.role : ''}`;
      const { occurredAt: _, ...fact } = observation;
      const stable = {
        ...fact,
        ...('actionId' in fact ? { actionId: undefined } : {}),
        ...('report' in fact
          ? {
              report: {
                result: fact.report.result,
                checks: fact.report.checks,
                evidenceRevision: fact.report.evidenceRevision
              }
            }
          : {})
      };
      const revision = JSON.stringify(stable);
      if (this.eventRevisions.get(key) !== revision)
        events.push({
          strategyId: id,
          occurredAt: now,
          kind: observation.kind,
          evidence: observation
        });
      this.store.commitObservation({
        ...(snapshot ? { snapshot } : {}),
        events
      });
      this.eventRevisions.set(key, revision);
      if (id !== null) this.gaps.delete(id);
      if (
        observation.kind === 'reconciliation' ||
        observation.kind === 'gap' ||
        (observation.kind === 'action_finished' &&
          ['ACCOUNT_GUARD', 'GTC_PRICE', 'PREPARING', 'EXECUTION'].includes(
            observation.step
          ) &&
          observation.outcome !== 'SUCCEEDED')
      )
        this.scanOnce();
    } catch (error) {
      if (id !== null) this.gaps.add(id);
      this.degrade(error);
    }
  };
  currentActions(strategyId: string): readonly CurrentAction[] {
    return [...(this.actions.get(strategyId)?.values() ?? [])].map((a) => ({
      ...a
    }));
  }
  health(): { status: 'READY' | 'DEGRADED'; evidence?: unknown } {
    return this.fault === null && this.clockFault === null
      ? { status: 'READY' }
      : { status: 'DEGRADED', evidence: this.fault ?? this.clockFault };
  }
  notificationHealth(): Record<string, unknown> {
    return this.notificationHealthProvider();
  }
  setNotificationHealthProvider(provider: () => Record<string, unknown>): void {
    this.notificationHealthProvider = provider;
  }
  private read<T>(operation: () => T): T {
    try {
      return this.store.database.transaction(
        () =>
          publicMonitoringEvidence(
            operation(),
            this.options.secretProvider?.() ?? []
          ) as T
      )();
    } catch (error) {
      if (
        !(error instanceof TradeOpsError && error.detail.phase === 'request') &&
        !(error instanceof Error && error.name === 'StrategyNotFoundError')
      )
        this.degrade(error, false);
      throw error;
    }
  }
  list(query: MonitoringQuery = {}) {
    return this.read(() => monitoringList(this, query));
  }
  detail(id: string) {
    return this.read(() => monitoringDetail(this, id));
  }
  events(id: string, query: MonitoringQuery = {}) {
    return this.read(() => monitoringEvents(this, id, query));
  }
  alerts(query: MonitoringQuery = {}) {
    return this.read(() => monitoringAlerts(this, query));
  }

  scanOnce(): void {
    try {
      const now = this.observationNow(),
        changes: HedgeAlert[] = [],
        notifications: OutboxNotification[] = [],
        events: Array<Omit<MonitoringEvent, 'id'>> = [];
      if (this.fault !== null)
        events.push({
          strategyId: null,
          occurredAt: now,
          kind: 'gap',
          evidence: { previousFault: this.fault, recoveredAt: now }
        });
      const previous = this.store.alerts('HEDGE');
      const ids = this.store.database
        .prepare('SELECT id FROM strategies')
        .all() as Array<{ id: string }>;
      for (const { id } of ids) {
        const strategy = this.repository.getStrategy(id),
          orders = this.repository.listOrders(id),
          snapshot = this.store.snapshot(id);
        const applicable = snapshot?.report
          ? reportApplies(snapshot.report, strategy, orders)
          : false;
        if (applicable)
          assertApplicableReportEvidence(snapshot!.report!, strategy, orders);
        const old = previous.filter((a) => a.strategyId === id);
        const desired = evaluateAlerts(
          { strategy, snapshot, reportApplicable: applicable, now },
          old,
          this.policy
        );
        for (const mutation of desired) {
          const key = `${id}:${mutation.ruleCode}:${mutation.checkKey}`;
          mutation.evidence = {
            failure: mutation.evidence,
            context: {
              symbol: strategy.symbol,
              spotExchangeId: strategy.spotExchangeId,
              contractExchangeId: strategy.contractExchangeId,
              state: strategy.state,
              step:
                snapshot?.guard?.step ??
                (strategy.state === 'WAITING_HEDGE'
                  ? '等待既有 GTC 成交'
                  : '等待既有订单查回'),
              quantities: applicable ? snapshot?.report?.quantities : null,
              quantitiesAt: applicable ? snapshot?.report?.completedAt : null
            }
          };
          const existing = old.find((a) => a.key === key && a.active);
          const changed =
            existing === undefined ||
            existing.severity !== mutation.severity ||
            JSON.stringify(existing.evidence, (key, value) =>
              key === 'quantitiesAt' ? undefined : value
            ) !==
              JSON.stringify(mutation.evidence, (key, value) =>
                key === 'quantitiesAt' ? undefined : value
              );
          if (!changed) continue;
          const alert: HedgeAlert = existing
            ? {
                ...existing,
                severity: mutation.severity,
                highestSeverity:
                  mutation.severity === 'CRITICAL'
                    ? 'CRITICAL'
                    : existing.highestSeverity,
                evidence: mutation.evidence,
                updatedAt: now,
                revision: existing.revision + 1
              }
            : {
                id: randomUUID(),
                strategyId: id,
                ruleCode: mutation.ruleCode,
                key,
                severity: mutation.severity,
                highestSeverity: mutation.severity,
                active: true,
                firstSeenAt: now,
                updatedAt: now,
                recoveredAt: null,
                revision: 1,
                evidence: mutation.evidence,
                lastDeliveredAt: null,
                previousAlertId:
                  old.filter((a) => a.key === key).at(-1)?.id ?? null
              };
          changes.push(alert);
          events.push({
            strategyId: id,
            occurredAt: now,
            kind: 'alert_changed',
            evidence: alert
          });
          if (!existing || existing.severity !== alert.severity)
            notifications.push(
              newNotification(
                alert,
                existing ? 'UPGRADE' : 'FIRST',
                now,
                this.store.notifications(alert.id),
                this.options.atAllOnCritical
              )
            );
        }
        for (const existing of old.filter(
          (a) =>
            a.active &&
            !desired.some((m) => `${id}:${m.ruleCode}:${m.checkKey}` === a.key)
        )) {
          // Failed terminal tasks have no disposition proof. A fresh unrelated observation cannot clear them.
          const fresh =
            snapshot?.lastCompleteCheckAt &&
            snapshot.lastCompleteCheckAt >= existing.updatedAt;
          const proof =
            existing.ruleCode === 'CHECK_STALE'
              ? fresh
              : fresh &&
                applicable &&
                snapshot?.report?.complete &&
                snapshot.guard === null;
          if (
            !proof ||
            ['FAILED', 'HEDGE_INCOMPLETE'].includes(existing.ruleCode)
          )
            continue;
          const alert = {
            ...existing,
            active: false,
            recoveredAt: now,
            updatedAt: now,
            revision: existing.revision + 1,
            evidence: {
              previousFailure: existing.evidence,
              recoveredBy: snapshot?.report?.id,
              lastCheckAt: snapshot?.lastCompleteCheckAt,
              context: {
                symbol: strategy.symbol,
                spotExchangeId: strategy.spotExchangeId,
                contractExchangeId: strategy.contractExchangeId,
                state: strategy.state,
                step: '对账检查已恢复',
                quantities: applicable ? snapshot?.report?.quantities : null,
                quantitiesAt: applicable ? snapshot?.report?.completedAt : null
              }
            }
          };
          changes.push(alert);
          events.push({
            strategyId: id,
            occurredAt: now,
            kind: 'alert_recovered',
            evidence: alert
          });
          notifications.push(
            newNotification(
              alert,
              'RECOVERY',
              now,
              this.store.notifications(alert.id),
              this.options.atAllOnCritical
            )
          );
        }
      }
      for (const alert of previous.filter(
        (a) =>
          a.active &&
          a.lastDeliveredAt !== null &&
          Date.parse(now) - Date.parse(a.lastDeliveredAt!) >=
            this.policy.reminderMs
      )) {
        const chain = this.store.notifications(alert.id);
        if (
          !changes.some((a) => a.id === alert.id) &&
          !chain.some(
            (n) => n.supersededBy === null && n.status !== 'DELIVERED'
          )
        )
          notifications.push(
            newNotification(
              alert,
              'REMINDER',
              now,
              chain,
              this.options.atAllOnCritical
            )
          );
      }
      const serviceFault = previous.find(
        (a) =>
          a.strategyId === null && a.ruleCode === 'MONITORING_FAULT' && a.active
      );
      if (serviceFault) {
        const recovered = {
          ...serviceFault,
          active: false,
          recoveredAt: now,
          updatedAt: now,
          revision: serviceFault.revision + 1,
          evidence: {
            previousFailure: serviceFault.evidence,
            check: 'local monitoring scan',
            actual:
              'all persisted tasks read and validated; coverage gaps remain explicit per task',
            recoveredAt: now
          }
        };
        changes.push(recovered);
        notifications.push(
          newNotification(
            recovered,
            'RECOVERY',
            now,
            this.store.notifications(recovered.id),
            this.options.atAllOnCritical
          )
        );
      }
      this.store.commitObservation({ alerts: changes, notifications, events });
      this.fault = null;
    } catch (error) {
      this.degrade(error);
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.recoverInterruptedActions();
    this.scanOnce();
    this.timer = setInterval(() => this.scanOnce(), this.policy.scanMs);
  }
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private recoverInterruptedActions(): void {
    try {
      const ids = this.store.database
        .prepare('SELECT strategy_id AS id FROM hedge_monitoring_snapshots')
        .all() as Array<{ id: string }>;
      for (const { id } of ids) {
        const snapshot = this.store.snapshot(id)!;
        if (snapshot.actions.length === 0) continue;
        this.store.commitObservation({
          snapshot: { ...snapshot, actions: [], coverage: 'GAP' },
          events: [
            {
              strategyId: id,
              occurredAt: this.clock(),
              kind: 'actions_interrupted',
              evidence: {
                actions: snapshot.actions.map((a) => ({
                  ...a,
                  outcome: 'INTERRUPTED'
                })),
                reason: '上次进程中断，待恢复核实'
              }
            }
          ]
        });
      }
    } catch (error) {
      this.degrade(error);
    }
  }
}

export function newNotification(
  alert: HedgeAlert,
  kind: OutboxNotification['kind'],
  now: string,
  existing: OutboxNotification[],
  atAllOnCritical = false
): OutboxNotification {
  const id = randomUUID(),
    frozenPayload = notificationPayload(alert, kind);
  frozenPayload.text += `\n通知：${id}`;
  frozenPayload.atAll =
    atAllOnCritical && alert.active && alert.severity === 'CRITICAL';
  return {
    id,
    alertId: alert.id,
    kind,
    sequence: Math.max(0, ...existing.map((n) => n.sequence)) + 1,
    alertRevision: alert.revision,
    frozenPayload,
    status: 'PENDING',
    attemptId: null,
    attemptCount: 0,
    retryChainId: randomUUID(),
    failureCount: 0,
    firstPendingAt: now,
    nextAttemptAt: now,
    supersededBy: null,
    covers: [],
    lastAttemptAt: null,
    completedAt: null,
    cooldownUntil: null,
    diagnostic: null
  };
}
