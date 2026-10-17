import type Database from 'better-sqlite3';
import type {
  MonitoringSnapshot,
  MonitoringWrite,
  MonitoringEvent,
  HedgeAlert,
  OutboxNotification
} from '../monitoring/hedge-monitoring-types.js';
import { assertMonitoringSchema } from './hedge-monitoring-schema.js';
import { randomUUID } from 'node:crypto';
import { newNotification } from '../monitoring/hedge-monitoring.js';
import type { DingtalkAttemptResult } from '../monitoring/hedge-monitoring-types.js';
import { retryDelayMs } from '../notifications/notification-policy.js';
import {
  validateMonitoringSnapshot,
  validateHedgeAlert,
  validateOutbox
} from './hedge-monitoring-validation.js';

export function parseMonitoringJson<T>(raw: unknown, context: string): T {
  if (typeof raw !== 'string')
    throw new Error(`${context}: expected JSON text; actual ${typeof raw}`);
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`${context}: stored JSON is invalid`, { cause: error });
  }
}
function indexed(
  row: Record<string, unknown>,
  fields: Record<string, unknown>,
  context: string
): void {
  for (const [key, expected] of Object.entries(fields))
    if (row[key] !== expected)
      throw new Error(
        `${context}.${key}: indexed column differs from JSON evidence; expected ${String(expected)}; actual ${String(row[key])}`
      );
}

export class SqliteHedgeMonitoringRepository {
  constructor(
    readonly database: Database.Database,
    readonly clock: () => string = () => new Date().toISOString()
  ) {
    assertMonitoringSchema(database);
  }

  commitObservation(write: MonitoringWrite): void {
    this.database.transaction(() => {
      if (write.snapshot)
        this.database
          .prepare(
            `INSERT INTO hedge_monitoring_snapshots VALUES(?,?,?)
        ON CONFLICT(strategy_id) DO UPDATE SET observed_at=excluded.observed_at,data_json=excluded.data_json`
          )
          .run(
            write.snapshot.strategyId,
            write.snapshot.observedAt,
            JSON.stringify(write.snapshot)
          );
      for (const event of write.events ?? []) this.appendEvent(event);
      for (const alert of write.alerts ?? []) this.saveAlert(alert);
      for (const notification of write.notifications ?? [])
        this.saveNotification(notification);
    })();
  }

  snapshot(strategyId: string): MonitoringSnapshot | null {
    const row = this.database
      .prepare('SELECT * FROM hedge_monitoring_snapshots WHERE strategy_id=?')
      .get(strategyId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const value = validateMonitoringSnapshot(
      parseMonitoringJson(row.data_json, `monitoring snapshot ${strategyId}`),
      strategyId
    );
    indexed(
      row,
      { strategy_id: value.strategyId, observed_at: value.observedAt },
      `monitoring snapshot ${strategyId}`
    );
    return value;
  }

  appendEvent(event: Omit<MonitoringEvent, 'id'>): void {
    this.database
      .prepare(
        'INSERT INTO hedge_monitoring_events(strategy_id,occurred_at,kind,evidence_json) VALUES(?,?,?,?)'
      )
      .run(
        event.strategyId,
        event.occurredAt,
        event.kind,
        JSON.stringify(event.evidence)
      );
  }

  saveAlert(alert: HedgeAlert): void {
    this.database
      .prepare(
        `INSERT INTO hedge_alerts VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      active=excluded.active,severity=excluded.severity,data_json=excluded.data_json`
      )
      .run(
        alert.id,
        alert.strategyId,
        alert.key,
        Number(alert.active),
        alert.severity,
        alert.firstSeenAt,
        JSON.stringify(alert)
      );
  }

  saveNotification(item: OutboxNotification): void {
    const existing = this.notification(item.id);
    if (
      existing &&
      (JSON.stringify(existing.frozenPayload) !==
        JSON.stringify(item.frozenPayload) ||
        existing.alertId !== item.alertId ||
        existing.sequence !== item.sequence)
    )
      throw new Error(
        `notification ${item.id}: frozen parameters changed; expected original payload/alert/sequence`
      );
    this.database
      .prepare(
        `INSERT INTO hedge_notification_outbox VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      status=excluded.status,next_attempt_at=excluded.next_attempt_at,superseded_by=excluded.superseded_by,data_json=excluded.data_json`
      )
      .run(
        item.id,
        item.alertId,
        item.sequence,
        item.status,
        item.nextAttemptAt,
        item.supersededBy,
        JSON.stringify(item)
      );
  }

  alerts(): HedgeAlert[] {
    return (
      this.database
        .prepare('SELECT * FROM hedge_alerts ORDER BY first_seen_at,id')
        .all() as Array<Record<string, unknown>>
    ).map((row) => {
      const value = validateHedgeAlert(
        parseMonitoringJson<HedgeAlert>(row.data_json, 'monitoring alert')
      );
      indexed(
        row,
        {
          id: value.id,
          strategy_id: value.strategyId,
          stable_key: value.key,
          active: Number(value.active),
          severity: value.severity,
          first_seen_at: value.firstSeenAt
        },
        'monitoring alert'
      );
      return value;
    });
  }

  notifications(alertId?: string): OutboxNotification[] {
    const rows =
      alertId === undefined
        ? this.database
            .prepare('SELECT * FROM hedge_notification_outbox ORDER BY rowid')
            .all()
        : this.database
            .prepare(
              'SELECT * FROM hedge_notification_outbox WHERE alert_id=? ORDER BY sequence'
            )
            .all(alertId);
    return (rows as Array<Record<string, unknown>>).map((row) =>
      this.outboxRow(row)
    );
  }

  notification(id: string): OutboxNotification | null {
    const row = this.database
      .prepare('SELECT * FROM hedge_notification_outbox WHERE id=?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.outboxRow(row) : null;
  }

  currentNotifications(): OutboxNotification[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM hedge_notification_outbox WHERE superseded_by IS NULL AND status<>'DELIVERED' ORDER BY rowid"
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => this.outboxRow(row));
  }

  recentNotifications(strategyId: string, limit = 50): OutboxNotification[] {
    return (
      this.database
        .prepare(
          `SELECT n.* FROM hedge_notification_outbox n JOIN hedge_alerts a ON a.id=n.alert_id
      WHERE a.strategy_id=? ORDER BY n.rowid DESC LIMIT ?`
        )
        .all(strategyId, limit) as Array<Record<string, unknown>>
    )
      .reverse()
      .map((row) => this.outboxRow(row));
  }

  notificationStats() {
    const mismatch = this.database
      .prepare(
        `SELECT id FROM hedge_notification_outbox WHERE
      json_extract(data_json,'$.id') IS NOT id OR json_extract(data_json,'$.alertId') IS NOT alert_id OR
      json_extract(data_json,'$.sequence') IS NOT sequence OR json_extract(data_json,'$.status') IS NOT status OR
      json_extract(data_json,'$.nextAttemptAt') IS NOT next_attempt_at OR json_extract(data_json,'$.supersededBy') IS NOT superseded_by LIMIT 1`
      )
      .get() as { id: string } | undefined;
    if (mismatch)
      throw new Error(
        `notification ${mismatch.id}: indexed summary columns contradict JSON evidence`
      );
    const row = this.database
      .prepare(
        `SELECT
      coalesce(sum(status='UNKNOWN' AND superseded_by IS NOT NULL),0) AS historicalUnknown,
      coalesce(sum(json_extract(data_json,'$.kind')='SUMMARY'),0) AS summaries,
      max(CASE WHEN status='DELIVERED' THEN json_extract(data_json,'$.completedAt') END) AS lastDeliveredAt,
      max(json_extract(data_json,'$.lastAttemptAt')) AS lastStart,
      max(json_extract(data_json,'$.cooldownUntil')) AS cooldownUntil FROM hedge_notification_outbox`
      )
      .get() as {
      historicalUnknown: number;
      summaries: number;
      lastDeliveredAt: string | null;
      lastStart: string | null;
      cooldownUntil: string | null;
    };
    for (const key of [
      'lastDeliveredAt',
      'lastStart',
      'cooldownUntil'
    ] as const)
      if (
        row[key] !== null &&
        (!Number.isFinite(Date.parse(row[key])) ||
          new Date(row[key]).toISOString() !== row[key])
      )
        throw new Error(
          `notification summary ${key}: expected UTC ISO timestamp; actual ${row[key]}`
        );
    const last = this.database
      .prepare(
        `SELECT id FROM hedge_notification_outbox WHERE json_extract(data_json,'$.diagnostic.kind') IS NOT NULL
      AND json_extract(data_json,'$.diagnostic.kind')<>'ACCEPTED' ORDER BY rowid DESC LIMIT 1`
      )
      .get() as { id: string } | undefined;
    return {
      ...row,
      lastFailure: last ? this.notification(last.id)!.diagnostic : null
    };
  }
  private outboxRow(row: Record<string, unknown>): OutboxNotification {
    const value = validateOutbox(
      parseMonitoringJson<OutboxNotification>(
        row.data_json,
        'notification outbox'
      )
    );
    indexed(
      row,
      {
        id: value.id,
        alert_id: value.alertId,
        sequence: value.sequence,
        status: value.status,
        next_attempt_at: value.nextAttemptAt,
        superseded_by: value.supersededBy
      },
      'notification outbox'
    );
    return value;
  }

  claimDue(now: string): OutboxNotification | null {
    return this.database.transaction(() => {
      if (
        this.database
          .prepare(
            "SELECT id FROM hedge_notification_outbox WHERE status='SENDING' LIMIT 1"
          )
          .get()
      )
        return null;
      const row = this.database
        .prepare(
          `SELECT n.id FROM hedge_notification_outbox n JOIN hedge_alerts a ON a.id=n.alert_id
        WHERE n.superseded_by IS NULL AND n.status IN ('PENDING','UNKNOWN') AND n.next_attempt_at<=?
        ORDER BY json_extract(n.data_json,'$.kind')='REMINDER',a.severity='CRITICAL' DESC,
        json_extract(n.data_json,'$.firstPendingAt'),n.rowid LIMIT 1`
        )
        .get(now) as { id: string } | undefined;
      if (!row) return null;
      const item = this.notification(row.id)!;
      const alert = this.alerts().find((a) => a.id === item.alertId);
      if (!alert || alert.revision !== item.alertRevision)
        throw new Error(
          `notification ${item.id}: expected current alert revision ${item.alertRevision}; actual ${alert?.revision ?? 'missing'}`
        );
      const claimed: OutboxNotification = {
        ...item,
        status: 'SENDING',
        attemptId: randomUUID(),
        attemptCount: item.attemptCount + 1,
        lastAttemptAt: now
      };
      this.saveNotification(claimed);
      this.appendEvent({
        strategyId: alert.strategyId,
        occurredAt: now,
        kind: 'notification_attempt',
        evidence: {
          notificationId: item.id,
          attemptId: claimed.attemptId,
          attempt: claimed.attemptCount,
          payload: item.frozenPayload
        }
      });
      return claimed;
    })();
  }

  recordAttemptResult(
    id: string,
    attemptId: string,
    result: DingtalkAttemptResult,
    endedAt: string,
    random: () => number
  ): void {
    this.database.transaction(() => {
      const item = this.notification(id);
      if (!item)
        throw new Error(
          `notification result ${id}: expected persisted item; actual missing`
        );
      if (
        item.attemptId === attemptId &&
        item.completedAt === endedAt &&
        JSON.stringify(item.diagnostic) === JSON.stringify(result)
      )
        return;
      const alert = this.alerts().find((a) => a.id === item.alertId);
      if (!alert)
        throw new Error(
          `notification result ${id}: expected alert ${item.alertId}; actual missing`
        );
      this.appendEvent({
        strategyId: alert.strategyId,
        occurredAt: endedAt,
        kind: 'notification_result',
        evidence: {
          notificationId: id,
          attemptId,
          result,
          conflict: item.attemptId !== attemptId,
          currentAttemptId: item.attemptId
        }
      });
      if (item.attemptId !== attemptId || item.status === 'DELIVERED') return;
      const failureCount =
        result.kind === 'ACCEPTED' ? item.failureCount : item.failureCount + 1;
      const status =
        result.kind === 'ACCEPTED'
          ? 'DELIVERED'
          : result.kind === 'BLOCKED'
            ? 'BLOCKED'
            : result.kind === 'UNKNOWN'
              ? 'UNKNOWN'
              : 'PENDING';
      const nextAttemptAt =
        result.kind === 'ACCEPTED'
          ? endedAt
          : new Date(
              Date.parse(endedAt) + retryDelayMs(failureCount, random)
            ).toISOString();
      const cooldownUntil =
        result.cooldownMs === undefined
          ? item.cooldownUntil
          : new Date(Date.parse(endedAt) + result.cooldownMs).toISOString();
      this.saveNotification({
        ...item,
        status,
        completedAt: endedAt,
        failureCount,
        nextAttemptAt,
        cooldownUntil,
        diagnostic: result
      });
      if (result.kind === 'ACCEPTED')
        this.saveAlert({ ...alert, lastDeliveredAt: endedAt });
    })();
  }

  coalesce(
    alertId: string,
    atAllOnCritical = false,
    force = false,
    monitoringTrusted = true
  ): void {
    this.database.transaction(() => {
      const alert = this.alerts().find((a) => a.id === alertId);
      if (!alert) return;
      const history = this.notifications(alertId);
      const queued = history.filter(
        (n) => n.supersededBy === null && n.status !== 'DELIVERED'
      );
      if (queued.length === 0 || queued.some((n) => n.status === 'SENDING'))
        return;
      if (
        !force &&
        queued.length === 1 &&
        queued[0]!.alertRevision === alert.revision &&
        (queued[0]!.monitoringTrusted ?? true) === monitoringTrusted
      )
        return;
      const oldest = [...queued].sort((a, b) =>
        a.firstPendingAt.localeCompare(b.firstPendingAt)
      )[0]!;
      const summary = newNotification(alert, 'SUMMARY', this.clock(), history);
      summary.retryChainId = oldest.retryChainId;
      summary.failureCount = Math.max(...queued.map((n) => n.failureCount));
      summary.firstPendingAt = oldest.firstPendingAt;
      summary.nextAttemptAt = queued
        .map((n) => n.nextAttemptAt)
        .sort()
        .at(-1)!;
      summary.cooldownUntil =
        queued
          .map((n) => n.cooldownUntil)
          .filter((s): s is string => s !== null)
          .sort()
          .at(-1) ?? null;
      summary.covers = [...new Set(queued.flatMap((n) => [n.id, ...n.covers]))];
      summary.frozenPayload.atAll =
        atAllOnCritical && alert.active && alert.severity === 'CRITICAL';
      summary.monitoringTrusted = monitoringTrusted;
      if (!monitoringTrusted) {
        summary.frozenPayload.title = `Trade Ops 对冲报警｜最后已知，当前无法核实｜${alert.ruleCode}`;
        summary.frozenPayload.text = `最后已知状态，当前无法核实。以下为最后记录的报警事实，不能据此推断当前已恢复或敞口已消除。\n${summary.frozenPayload.text.replace('此前异常，现已恢复', '最后记录为恢复（当前无法核实）').replace('当前仍异常', '最后记录为异常（当前无法核实）')}`;
      }
      const unknown = history.some(
        (n) => summary.covers.includes(n.id) && n.status === 'UNKNOWN'
      );
      summary.frozenPayload.text += `\n汇总 ${summary.covers.length} 条历史通知。${unknown ? '此前通知可能已收到，重试可能重复。' : '原项未发送或明确受阻，已汇总替代。'}`;
      this.saveNotification(summary);
      for (const item of queued)
        this.saveNotification({ ...item, supersededBy: summary.id });
      this.appendEvent({
        strategyId: alert.strategyId,
        occurredAt: this.clock(),
        kind: 'notification_summary',
        evidence: {
          notificationId: summary.id,
          covers: summary.covers,
          alertRevision: alert.revision
        }
      });
    })();
  }

  recoverSending(now: string, random: () => number): void {
    // Only the process holding the existing exclusive database ownership may invoke startup recovery.
    const items = this.notifications().filter((n) => n.status === 'SENDING');
    for (const item of items)
      this.recordAttemptResult(
        item.id,
        item.attemptId!,
        {
          kind: 'UNKNOWN',
          evidence: {
            check: 'startup recovery',
            reason: '上次进程遗留发送意图，可能已接收，可能重复'
          }
        },
        new Date(
          Math.max(Date.parse(now), Date.parse(item.lastAttemptAt!) + 10000)
        ).toISOString(),
        random
      );
  }
}
