import type Database from 'better-sqlite3';
import type { MonitoringSnapshot, MonitoringWrite, MonitoringEvent, HedgeAlert, OutboxNotification } from '../monitoring/hedge-monitoring-types.js';
import { assertMonitoringSchema } from './hedge-monitoring-schema.js';
import { randomUUID } from 'node:crypto';
import { newNotification } from '../monitoring/hedge-monitoring.js';
import type { DingtalkAttemptResult } from '../monitoring/hedge-monitoring-types.js';
import { retryDelayMs } from '../notifications/notification-policy.js';
import {validateMonitoringSnapshot,validateHedgeAlert,validateOutbox} from './hedge-monitoring-validation.js';
import {validateRiskAlert} from '../monitoring/monitoring-records.js';

export function parseMonitoringJson<T>(raw: unknown, context: string): T {
  if(typeof raw !== 'string') throw new Error(`${context}: expected JSON text; actual ${typeof raw}`);
  try {return JSON.parse(raw) as T;} catch(error) {throw new Error(`${context}: stored JSON is invalid`,{cause:error});}
}

export class SqliteHedgeMonitoringRepository {
  constructor(readonly database: Database.Database, readonly clock: () => string = () => new Date().toISOString()) {assertMonitoringSchema(database);}

  commitObservation(write: MonitoringWrite): void {
    this.database.transaction(()=>{
      if(write.snapshot) this.database.prepare(`INSERT INTO hedge_monitoring_snapshots VALUES(?,?,?)
        ON CONFLICT(strategy_id) DO UPDATE SET observed_at=excluded.observed_at,data_json=excluded.data_json`)
        .run(write.snapshot.strategyId,write.snapshot.observedAt,JSON.stringify(write.snapshot));
      for(const event of write.events ?? []) this.appendEvent(event);
      for(const alert of write.alerts ?? []) this.saveAlert(alert);
      for(const notification of write.notifications ?? []) this.saveNotification(notification);
    })();
  }

  snapshot(strategyId: string): MonitoringSnapshot | null {
    const row=this.database.prepare('SELECT * FROM hedge_monitoring_snapshots WHERE strategy_id=?').get(strategyId) as {strategy_id:string;observed_at:string;data_json:unknown}|undefined;
    if(!row)return null;
    const value=validateMonitoringSnapshot(parseMonitoringJson(row.data_json,`monitoring snapshot ${strategyId}`),strategyId);
    if(row.observed_at!==value.observedAt)throw new Error(`monitoring snapshot ${strategyId}.observedAt: expected indexed timestamp ${row.observed_at}; actual JSON ${value.observedAt}`);
    return value;
  }

  appendEvent(event: Omit<MonitoringEvent,'id'>): void {
    this.database.prepare('INSERT INTO hedge_monitoring_events(strategy_id,occurred_at,kind,evidence_json,source_kind,alert_id) VALUES(?,?,?,?,?,?)')
      .run(event.strategyId,event.occurredAt,event.kind,JSON.stringify(event.evidence),event.sourceKind??'HEDGE',event.alertId??null);
  }

  saveAlert(alert: HedgeAlert): void {
    this.database.prepare(`INSERT INTO hedge_alerts(id,strategy_id,stable_key,active,severity,first_seen_at,data_json,source_kind) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      active=excluded.active,severity=excluded.severity,data_json=excluded.data_json`)
      .run(alert.id,alert.strategyId,alert.key,Number(alert.active),alert.severity,alert.firstSeenAt,JSON.stringify(alert),alert.sourceKind??'HEDGE');
  }

  saveNotification(item: OutboxNotification): void {
    validateOutbox(item);
    const existing=this.notification(item.id);
    if(existing) {
      for(const field of ['frozenPayload','alertId','sequence','kind','alertRevision','firstPendingAt','retryChainId','covers','coveredThroughEventId','monitoringTrusted'] as const)
        if(JSON.stringify(existing[field])!==JSON.stringify(item[field]))throw new Error(`notification ${item.id}: frozen parameters changed at ${field}; expected original value`);
      if(existing.status==='DELIVERED'&&JSON.stringify(existing)!==JSON.stringify(item))throw new Error(`notification ${item.id}: DELIVERED is terminal; actual attempted rewrite to ${item.status}`);
      if(existing.supersededBy!==null&&existing.supersededBy!==item.supersededBy)throw new Error(`notification ${item.id}: supersededBy is immutable; expected ${existing.supersededBy}; actual ${item.supersededBy}`);
    }
    this.database.prepare(`INSERT INTO hedge_notification_outbox VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      status=excluded.status,next_attempt_at=excluded.next_attempt_at,superseded_by=excluded.superseded_by,data_json=excluded.data_json`)
      .run(item.id,item.alertId,item.sequence,item.status,item.nextAttemptAt,item.supersededBy,JSON.stringify(item));
  }

  alerts(sourceKind?:'HEDGE'|'POSITION_RISK'): HedgeAlert[] {
    const rows=sourceKind===undefined?this.database.prepare('SELECT * FROM hedge_alerts ORDER BY first_seen_at,id').all()
      :this.database.prepare('SELECT * FROM hedge_alerts WHERE source_kind=? ORDER BY first_seen_at,id').all(sourceKind);
    return (rows as AlertRow[]).map(parseAlertRow);
  }

  alert(id:string):HedgeAlert|null {
    const row=this.database.prepare('SELECT * FROM hedge_alerts WHERE id=?').get(id) as AlertRow|undefined;
    return row?parseAlertRow(row):null;
  }

  notifications(alertId?: string): OutboxNotification[] {
    const rows=alertId === undefined
      ? this.database.prepare('SELECT * FROM hedge_notification_outbox ORDER BY rowid').all()
      : this.database.prepare('SELECT * FROM hedge_notification_outbox WHERE alert_id=? ORDER BY sequence').all(alertId);
    return (rows as NotificationRow[]).map(parseNotificationRow);
  }

  notification(id:string):OutboxNotification|null {
    const row=this.database.prepare('SELECT * FROM hedge_notification_outbox WHERE id=?').get(id) as NotificationRow|undefined;
    return row?parseNotificationRow(row):null;
  }

  currentNotifications(): OutboxNotification[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM hedge_notification_outbox WHERE superseded_by IS NULL AND status<>'DELIVERED' ORDER BY rowid"
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => parseNotificationRow(row as unknown as NotificationRow));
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
      .map((row) => parseNotificationRow(row as unknown as NotificationRow));
  }

  notificationStats() {
    const state=this.notificationState();
    const iso=(value:number|null)=>value===null?null:new Date(value).toISOString();
    return {historicalUnknown:state.historicalUnknownCount,summaries:state.summaryCount,
      lastDeliveredAt:iso(state.lastAcceptedAtMs),lastStart:iso(state.lastStartMs),
      cooldownUntil:iso(state.cooldownUntilMs),lastFailure:state.lastFailure};
  }

  notificationState(): NotificationState {
    const invalid=this.database.prepare(`SELECT id FROM hedge_notification_outbox WHERE
      id IS NOT json_extract(data_json,'$.id') OR alert_id IS NOT json_extract(data_json,'$.alertId') OR
      sequence IS NOT json_extract(data_json,'$.sequence') OR status IS NOT json_extract(data_json,'$.status') OR
      next_attempt_at IS NOT json_extract(data_json,'$.nextAttemptAt') OR superseded_by IS NOT json_extract(data_json,'$.supersededBy') OR
      json_extract(data_json,'$.kind') IS NULL OR json_extract(data_json,'$.kind') NOT IN ('FIRST','UPGRADE','RECOVERY','REMINDER','SUMMARY') OR
      (status='DELIVERED' AND (json_extract(data_json,'$.diagnostic.kind') IS NOT 'ACCEPTED' OR json_extract(data_json,'$.completedAt') IS NULL))
      LIMIT 1`).get() as {id:string}|undefined;
    if(invalid){this.notification(invalid.id);throw new Error(`notification ${invalid.id}: delivery aggregation integrity check failed; expected consistent identity and accepted evidence`);}
    const row=this.database.prepare(`SELECT count(*) total,
      coalesce(sum(superseded_by IS NULL AND status IN ('PENDING','SENDING')),0) pendingCount,
      coalesce(sum(superseded_by IS NULL AND status='UNKNOWN'),0) retryUnknownCount,
      coalesce(sum(superseded_by IS NOT NULL AND status='UNKNOWN'),0) historicalUnknownCount,
      coalesce(sum(json_extract(data_json,'$.kind')='SUMMARY'),0) summaryCount,
      max(CASE WHEN status='DELIVERED' THEN json_extract(data_json,'$.completedAt') END) lastAccepted,
      min(CASE WHEN superseded_by IS NULL AND status!='DELIVERED' THEN json_extract(data_json,'$.firstPendingAt') END) oldestPending,
      min(CASE WHEN superseded_by IS NULL AND status!='DELIVERED' THEN next_attempt_at END) nextAttempt,
      max(json_extract(data_json,'$.lastAttemptAt')) lastStart,
      max(json_extract(data_json,'$.cooldownUntil')) cooldown
      FROM hedge_notification_outbox`).get() as {total:number;pendingCount:number;retryUnknownCount:number;historicalUnknownCount:number;summaryCount:number;lastAccepted:string|null;oldestPending:string|null;nextAttempt:string|null;lastStart:string|null;cooldown:string|null};
    const time=(value:string|null):number|null=>{if(value===null)return null;const ms=Date.parse(value);if(!Number.isFinite(ms)||new Date(ms).toISOString()!==value)throw new Error(`notification timestamp aggregation: expected UTC timestamp; actual ${value}`);return ms;};
    const lastFailure=this.database.prepare("SELECT id FROM hedge_notification_outbox WHERE json_extract(data_json,'$.diagnostic.kind') IS NOT NULL AND json_extract(data_json,'$.diagnostic.kind')<>'ACCEPTED' ORDER BY rowid DESC LIMIT 1").get() as {id:string}|undefined;
    return {summaryCount:row.summaryCount,lastFailure:lastFailure?this.notification(lastFailure.id)!.diagnostic:null,hasHistory:row.total>0,pendingCount:row.pendingCount,retryUnknownCount:row.retryUnknownCount,historicalUnknownCount:row.historicalUnknownCount,
      lastAcceptedAtMs:time(row.lastAccepted),oldestPendingAtMs:time(row.oldestPending),nextAttemptAtMs:time(row.nextAttempt),lastStartMs:time(row.lastStart),cooldownUntilMs:time(row.cooldown)};
  }

  notificationsWithStatus(status:OutboxNotification['status']):OutboxNotification[] {
    return (this.database.prepare('SELECT * FROM hedge_notification_outbox WHERE status=?').all(status) as NotificationRow[]).map(parseNotificationRow);
  }

  dueAlerts(now:string):HedgeAlert[] {
    // A future retry chain holds its accumulated changes until its inherited due time.
    const rows=this.database.prepare(`SELECT a.* FROM hedge_alerts a JOIN
      (SELECT alert_id,max(next_attempt_at) due FROM hedge_notification_outbox WHERE superseded_by IS NULL AND status!='DELIVERED' GROUP BY alert_id) n
      ON a.id=n.alert_id WHERE n.due<=? ORDER BY a.first_seen_at,a.id`).all(now) as AlertRow[];
    return rows.map(parseAlertRow);
  }

  claimDue(now:string):OutboxNotification|null {
    return this.database.transaction(()=>{
      if(this.database.prepare("SELECT id FROM hedge_notification_outbox WHERE status='SENDING' LIMIT 1").get())return null;
      const row=this.database.prepare(`SELECT n.id FROM hedge_notification_outbox n JOIN hedge_alerts a ON a.id=n.alert_id
        WHERE n.superseded_by IS NULL AND n.status IN ('PENDING','UNKNOWN') AND n.next_attempt_at<=?
        AND NOT EXISTS (SELECT 1 FROM hedge_notification_outbox older WHERE older.alert_id=n.alert_id AND older.superseded_by IS NULL AND older.status!='DELIVERED' AND older.next_attempt_at>?)
        ORDER BY json_extract(n.data_json,'$.kind')='REMINDER',a.severity='CRITICAL' DESC,
        json_extract(n.data_json,'$.firstPendingAt'),n.rowid LIMIT 1`).get(now,now) as {id:string}|undefined;
      if(!row)return null;
      const item=this.notification(row.id)!;
      const alert=this.alert(item.alertId);
      if(!alert||alert.revision!==item.alertRevision)throw new Error(`notification ${item.id}: expected current alert revision ${item.alertRevision}; actual ${alert?.revision??'missing'}`);
      const claimed:OutboxNotification={...item,status:'SENDING',attemptId:randomUUID(),attemptCount:item.attemptCount+1,lastAttemptAt:now};
      this.saveNotification(claimed);
      this.appendEvent({sourceKind:alert.sourceKind??'HEDGE',alertId:alert.id,strategyId:alert.strategyId,occurredAt:now,kind:'notification_attempt',evidence:{notificationId:item.id,attemptId:claimed.attemptId,attempt:claimed.attemptCount,payload:item.frozenPayload}});
      return claimed;
    })();
  }

  recordAttemptResult(id:string,attemptId:string,result:DingtalkAttemptResult,endedAt:string,random:()=>number):void {
    let conflict:string|null=null;
    this.database.transaction(()=>{
      const item=this.notification(id);
      if(!item)throw new Error(`notification result ${id}: expected persisted item; actual missing`);
      if(item.attemptId===attemptId&&item.completedAt===endedAt&&JSON.stringify(item.diagnostic)===JSON.stringify(result))return;
      const alert=this.alert(item.alertId);
      if(!alert)throw new Error(`notification result ${id}: expected alert ${item.alertId}; actual missing`);
      this.appendEvent({sourceKind:alert.sourceKind??'HEDGE',alertId:alert.id,strategyId:alert.strategyId,occurredAt:endedAt,kind:'notification_result',evidence:{notificationId:id,attemptId,result,
        conflict:item.attemptId!==attemptId,currentAttemptId:item.attemptId}});
      if(item.attemptId!==attemptId) {conflict=`notification ${id} attempt identity failed: expected ${item.attemptId}; actual ${attemptId}`;return;}
      if(item.status==='DELIVERED')return;
      const failureCount=result.kind==='ACCEPTED'?item.failureCount:item.failureCount+1;
      const status=result.kind==='ACCEPTED'?'DELIVERED':result.kind==='BLOCKED'?'BLOCKED':result.kind==='UNKNOWN'?'UNKNOWN':'PENDING';
      const nextAttemptAt=result.kind==='ACCEPTED'?endedAt:new Date(Date.parse(endedAt)+retryDelayMs(failureCount,random)).toISOString();
      const cooldownUntil=result.cooldownMs===undefined?item.cooldownUntil:new Date(Date.parse(endedAt)+result.cooldownMs).toISOString();
      this.saveNotification({...item,status,completedAt:endedAt,failureCount,nextAttemptAt,cooldownUntil,diagnostic:result});
      if(result.kind==='ACCEPTED')this.saveAlert({...alert,lastDeliveredAt:endedAt});
    })();
    if(conflict!==null)throw new Error(conflict);
  }

  enqueueRiskReminders(now:string,atAllOnCritical=false,trusted:(alert:HedgeAlert)=>boolean=()=>true):void {
    this.database.transaction(()=>{
      for(const alert of this.alerts('POSITION_RISK')) {
        if(!alert.active||alert.lastDeliveredAt===null||Date.parse(now)-Date.parse(alert.lastDeliveredAt)<1800000||!trusted(alert))continue;
        const risk=validateRiskAlert(alert.evidence);
        if(risk.ruleId!=='COVERAGE'&&(risk.evidence.currentValidity!=='CURRENT'||Date.parse(now)-risk.lastObservedAtMs>=30000))continue;
        const history=this.notifications(alert.id);
        if(history.some(n=>n.supersededBy===null&&n.status!=='DELIVERED'))continue;
        this.saveNotification(newNotification(alert,'REMINDER',now,history,atAllOnCritical));
      }
    })();
  }

  coalesce(alertId:string,atAllOnCritical=false,force=false,monitoringTrusted=true):void {
    this.database.transaction(()=>{
      const alert=this.alert(alertId);
      if(!alert)return;
      const history=this.notifications(alertId);
      const queued=history.filter(n=>n.supersededBy===null&&n.status!=='DELIVERED');
      if(queued.length===0||queued.some(n=>n.status==='SENDING'))return;
      if(!force&&queued.length===1&&queued[0]!.alertRevision===alert.revision&&(queued[0]!.monitoringTrusted??true)===monitoringTrusted)return;
      const oldest=[...queued].sort((a,b)=>a.firstPendingAt.localeCompare(b.firstPendingAt))[0]!;
      const summary=newNotification(alert,'SUMMARY',this.clock(),history);
      summary.coveredThroughEventId=(this.database.prepare('SELECT coalesce(max(id),0) n FROM hedge_monitoring_events WHERE alert_id=?').get(alertId) as {n:number}).n;
      summary.retryChainId=oldest.retryChainId;
      summary.failureCount=Math.max(...queued.map(n=>n.failureCount));
      summary.firstPendingAt=oldest.firstPendingAt;
      summary.nextAttemptAt=queued.map(n=>n.nextAttemptAt).sort().at(-1)!;
      summary.cooldownUntil=queued.map(n=>n.cooldownUntil).filter((s):s is string=>s!==null).sort().at(-1)??null;
      summary.covers=[...new Set(queued.flatMap(n=>[n.id,...n.covers]))];
      summary.frozenPayload.atAll=atAllOnCritical&&monitoringTrusted&&alert.active&&alert.severity==='CRITICAL';
      summary.monitoringTrusted=monitoringTrusted;
      if(!monitoringTrusted){
        summary.frozenPayload.title=`Trade Ops ${alert.sourceKind==='POSITION_RISK'?'持仓风险':'对冲报警'}｜最后已知，当前无法核实｜${alert.ruleCode}`;
        summary.frozenPayload.text=`最后已知风险，当前无法核实。以下为最后记录的事实，不能据此推断当前已恢复。\n${summary.frozenPayload.text.replace('此前异常，现已恢复','最后记录为恢复（当前无法核实）').replace('当前仍异常','最后记录为异常（当前无法核实）')}`;
      }
      const unknown=history.some(n=>(summary.covers.includes(n.id))&&n.status==='UNKNOWN');
      summary.frozenPayload.text+=`\n汇总 ${summary.covers.length} 条历史通知。${unknown?'此前通知可能已收到，重试可能重复。':'原项未发送或明确受阻，已汇总替代。'}`;
      this.saveNotification(summary);
      for(const item of queued)this.saveNotification({...item,supersededBy:summary.id});
      this.appendEvent({sourceKind:alert.sourceKind??'HEDGE',alertId:alert.id,strategyId:alert.strategyId,occurredAt:this.clock(),kind:'notification_summary',evidence:{notificationId:summary.id,covers:summary.covers,alertRevision:alert.revision}});
    })();
  }

  recoverSending(now:string,random:()=>number):void {
    // Only the process holding the existing exclusive database ownership may invoke startup recovery.
    const items=this.notifications().filter(n=>n.status==='SENDING');
    for(const item of items) this.recordAttemptResult(item.id,item.attemptId!,{kind:'UNKNOWN',evidence:{check:'startup recovery',reason:'上次进程遗留发送意图，可能已接收，可能重复'}},
      new Date(Math.max(Date.parse(now),Date.parse(item.lastAttemptAt!)+10000)).toISOString(),random);
  }
}

interface AlertRow {id:string;strategy_id:string|null;stable_key:string;active:number;severity:string;first_seen_at:string;data_json:string;source_kind:string}
interface NotificationRow {id:string;alert_id:string;sequence:number;status:string;next_attempt_at:string;superseded_by:string|null;data_json:string}
function parseNotificationRow(row:NotificationRow):OutboxNotification {
  const item=validateOutbox(parseMonitoringJson<OutboxNotification>(row.data_json,`notification ${row.id}`));
  for(const [field,expected,actual]of [['id',row.id,item.id],['alertId',row.alert_id,item.alertId],['sequence',row.sequence,item.sequence],['status',row.status,item.status],['nextAttemptAt',row.next_attempt_at,item.nextAttemptAt],['supersededBy',row.superseded_by,item.supersededBy]])
    if(expected!==actual)throw new Error(`notification ${row.id}.${field}: expected ${String(expected)}; actual ${String(actual)}`);
  return item;
}
function parseAlertRow(row:AlertRow):HedgeAlert {
  const alert=validateHedgeAlert(parseMonitoringJson<HedgeAlert>(row.data_json,`monitoring alert ${row.id}`));
  for(const [field,expected,actual]of [
    ['id',row.id,alert.id],['strategyId',row.strategy_id,alert.strategyId],['key',row.stable_key,alert.key],
    ['active',Boolean(row.active),alert.active],['severity',row.severity,alert.severity],['firstSeenAt',row.first_seen_at,alert.firstSeenAt],
    ['sourceKind',row.source_kind,alert.sourceKind??'HEDGE']
  ])if(expected!==actual)throw new Error(`monitoring alert ${row.id}.${field}: expected ${String(expected)}; actual ${String(actual)}`);
  if(alert.sourceKind==='POSITION_RISK') {
    const risk=validateRiskAlert(alert.evidence);
    for(const [field,expected,actual]of [
      ['id',alert.id,risk.id],['key',alert.key,risk.businessKey],['ruleCode',alert.ruleCode,risk.ruleId],
      ['active',alert.active,risk.active],['severity',alert.severity,risk.severity],['highestSeverity',alert.highestSeverity,risk.highestSeverity],
      ['firstSeenAt',alert.firstSeenAt,new Date(risk.firstSeenAtMs).toISOString()],['updatedAt',alert.updatedAt,new Date(risk.lastObservedAtMs).toISOString()]
    ])if(expected!==actual)throw new Error(`risk alert ${alert.id}.${field}: expected ${String(expected)}; actual ${String(actual)}`);
  }
  return alert;
}

export interface NotificationState {
  summaryCount:number;lastFailure:DingtalkAttemptResult|null;hasHistory:boolean;pendingCount:number;retryUnknownCount:number;historicalUnknownCount:number;
  lastAcceptedAtMs:number|null;oldestPendingAtMs:number|null;nextAttemptAtMs:number|null;lastStartMs:number|null;cooldownUntilMs:number|null;
}
