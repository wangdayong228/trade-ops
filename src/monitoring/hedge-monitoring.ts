import { randomUUID } from 'node:crypto';
import { riskNotificationPayload } from '../notifications/notification-summary.js';
import { evaluateAlerts, DEFAULT_MONITORING_POLICY, type MonitoringPolicy } from './hedge-alert-policy.js';
import { reportApplies } from './hedge-monitoring-projection.js';
import type { HedgeAlert, OutboxNotification, FrozenNotificationPayload } from './hedge-monitoring-types.js';
import type { StrategyRepository } from '../storage/strategy-repository.js';
import type { SqliteHedgeMonitoringRepository } from '../storage/sqlite-hedge-monitoring-repository.js';
import type { CurrentAction, HedgeObserver, MonitoringSnapshot, MonitoringEvent } from './hedge-monitoring-types.js';
import { evidenceRevision } from './hedge-monitoring-projection.js';
import { TradeOpsError, projectErrorEvidence } from '../errors/trade-ops-error.js';
import { monitoringList,monitoringDetail,monitoringAlerts,monitoringEvents,publicMonitoringEvidence,type MonitoringQuery } from './hedge-monitoring-read-model.js';
import type {ErrorEvidence} from '../errors/error-evidence.js';

export interface HedgeMonitoringOptions {
  secretProvider?:()=>readonly string[];
  atAllOnCritical?:boolean;
  onFault?:(evidence:ErrorEvidence)=>void;
}

export class HedgeMonitoring {
  private readonly actions=new Map<string,Map<string,CurrentAction>>();
  private readonly eventRevisions=new Map<string,string>();
  private fault:unknown=null;
  private readonly gaps=new Set<string>();
  private highWater=0;
  private clockFault:unknown=null;
  private timer:ReturnType<typeof setInterval>|null=null;
  private notificationHealthProvider:()=>Record<string,unknown>=()=>({status:'NOT_CONFIGURED',reason:'钉钉未配置，外部报警不可用'});
  constructor(readonly repository: StrategyRepository, readonly store: SqliteHedgeMonitoringRepository,
    readonly clock: () => string = () => new Date().toISOString(), readonly policy:MonitoringPolicy=DEFAULT_MONITORING_POLICY,
    readonly options:HedgeMonitoringOptions={}) { this.observe.now=()=>this.observationNow(); }
  private observationNow():string {
    const wall=Date.parse(this.clock());
    if(wall<this.highWater)this.clockFault={check:'monitoring clock',expected:'nondecreasing observation time',actual:'时钟回拨，保留已有计时和报警'};
    else this.clockFault=null;
    this.highWater=Math.max(this.highWater,wall);
    return new Date(this.highWater).toISOString();
  }
  private degrade(error:unknown):void {
    const evidence=projectErrorEvidence(error,this.options.secretProvider?.()??[],false);
    this.fault=evidence;
    try{this.options.onFault?.(evidence);}catch{/* Fault reporting cannot change trade control flow. */}
  }
  readonly observe: HedgeObserver = observation => {
    observation=publicMonitoringEvidence(observation,this.options.secretProvider?.()??[]) as typeof observation;
    const id=observation.strategyId;
    const now=this.observationNow();
    if(id!==null && observation.kind==='action_started') {
      const actions=this.actions.get(id) ?? new Map();
      actions.set(observation.actionId,{id:observation.actionId,step:observation.step,role:observation.role,startedAt:now,observedAt:now});
      this.actions.set(id,actions);
    } else if(id!==null && observation.kind==='action_finished') this.actions.get(id)?.delete(observation.actionId);
    try {
      const events:Array<Omit<MonitoringEvent,'id'>>=[];
      if(this.fault!==null) events.push({strategyId:null,occurredAt:now,kind:'gap',evidence:{recoveredAt:now,previousFault:this.fault}});
      let snapshot:MonitoringSnapshot|undefined;
      if(id!==null) {
        const strategy=this.repository.getStrategy(id), orders=this.repository.listOrders(id);
        const revision=evidenceRevision(strategy,orders);
        snapshot=this.store.snapshot(id) ?? {strategyId:id,observedAt:now,report:null,lastCompleteCheckAt:null,lastProgressAt:now,
          progressRevision:revision,blockedSince:null,waitingSince:null,coverage:'CURRENT',actions:[],guard:null};
        if(snapshot.progressRevision!==revision) {snapshot.lastProgressAt=now;snapshot.progressRevision=revision;}
        snapshot.observedAt=now;snapshot.actions=[...this.currentActions(id)];
        if(observation.kind==='gap'||this.gaps.has(id)) snapshot.coverage='GAP';
        if(observation.kind==='reconciliation') {
          if(observation.report.result.kind!=='observed_state') {
            snapshot.report=observation.report;snapshot.lastCompleteCheckAt=now;
            if(observation.report.complete) snapshot.coverage='CURRENT';
            if(observation.report.result.kind==='pending') snapshot.blockedSince ??=now;
            else snapshot.blockedSince=null;
            if(observation.report.result.kind==='waiting_gtc') snapshot.waitingSince ??=now;
            else if(strategy.state!=='WAITING_HEDGE') snapshot.waitingSince=null;
          }
        }
        if(observation.kind==='action_finished' && ['ACCOUNT_GUARD','GTC_PRICE','PREPARING','EXECUTION'].includes(observation.step)) {
          if(observation.outcome!=='SUCCEEDED') snapshot.guard={step:observation.step,evidence:observation.evidence ?? observation.outcome,since:snapshot.guard?.since ?? now};
          else if(snapshot.guard?.step===observation.step) snapshot.guard=null;
        }
      }
      const key=`${id}:${observation.kind}:${'step' in observation?observation.step:''}:${'role' in observation?observation.role:''}`;
      const {occurredAt:_,...fact}=observation;
      const stable={...fact,...('actionId' in fact?{actionId:undefined}:{}),...('report' in fact?{report:{result:fact.report.result,evidenceRevision:fact.report.evidenceRevision}}:{})};
      const revision=JSON.stringify(stable);
      if(this.eventRevisions.get(key)!==revision) events.push({strategyId:id,occurredAt:now,kind:observation.kind,evidence:observation});
      this.store.commitObservation({...snapshot?{snapshot}:{},events});
      this.eventRevisions.set(key,revision);if(id!==null)this.gaps.delete(id);this.fault=null;
      if(observation.kind==='reconciliation'||observation.kind==='gap'||observation.kind==='action_finished'&&observation.outcome!=='SUCCEEDED')this.scanOnce();
    } catch(error) {if(id!==null)this.gaps.add(id);this.degrade(error);}
  };
  currentActions(strategyId: string): readonly CurrentAction[] { return [...(this.actions.get(strategyId)?.values() ?? [])].map(a=>({...a})); }
  health(): {status:'READY'|'DEGRADED'; evidence?:unknown} {return this.fault===null&&this.clockFault===null?{status:'READY'}:{status:'DEGRADED',evidence:this.fault??this.clockFault};}
  notificationHealth():Record<string,unknown> {return this.notificationHealthProvider();}
  setNotificationHealthProvider(provider:()=>Record<string,unknown>):void {this.notificationHealthProvider=provider;}
  private read<T>(operation:()=>T):T {
    try {return this.store.database.transaction(()=>publicMonitoringEvidence(operation(),this.options.secretProvider?.()??[]) as T)();}
    catch(error){if(!(error instanceof TradeOpsError&&error.detail.phase==='request')&&!(error instanceof Error&&error.name==='StrategyNotFoundError'))this.degrade(error);throw error;}
  }
  list(query:MonitoringQuery={}) {return this.read(()=>monitoringList(this,query));}
  detail(id:string) {return this.read(()=>monitoringDetail(this,id));}
  events(id:string,query:MonitoringQuery={}) {return this.read(()=>monitoringEvents(this,id,query));}
  alerts(query:MonitoringQuery={}) {return this.read(()=>monitoringAlerts(this,query));}

  scanOnce():void {
    try {
      const now=this.observationNow(), changes:HedgeAlert[]=[],notifications:OutboxNotification[]=[],events:Array<Omit<MonitoringEvent,'id'>>=[];
      if(this.fault!==null)events.push({strategyId:null,occurredAt:now,kind:'gap',evidence:{previousFault:this.fault,recoveredAt:now}});
      const previous=this.store.alerts('HEDGE');
      const ids=this.store.database.prepare('SELECT id FROM strategies').all() as Array<{id:string}>;
      for(const {id} of ids) {
        const strategy=this.repository.getStrategy(id),orders=this.repository.listOrders(id),snapshot=this.store.snapshot(id);
        const applicable=snapshot?.report ? reportApplies(snapshot.report,strategy,orders):false;
        const old=previous.filter(a=>a.strategyId===id);
        const desired=evaluateAlerts({strategy,snapshot,reportApplicable:applicable,now},old,this.policy);
        for(const mutation of desired) {
          const key=`${id}:${mutation.ruleCode}`;
          const existing=old.find(a=>a.key===key&&a.active);
          const changed=existing===undefined||existing.severity!==mutation.severity||JSON.stringify(existing.evidence)!==JSON.stringify(mutation.evidence);
          if(!changed) continue;
          const alert:HedgeAlert=existing?{...existing,severity:mutation.severity,highestSeverity:mutation.severity==='CRITICAL'?'CRITICAL':existing.highestSeverity,
            evidence:mutation.evidence,updatedAt:now,revision:existing.revision+1}:
            {id:randomUUID(),strategyId:id,ruleCode:mutation.ruleCode,key,severity:mutation.severity,highestSeverity:mutation.severity,active:true,
              firstSeenAt:now,updatedAt:now,recoveredAt:null,revision:1,evidence:mutation.evidence,lastDeliveredAt:null};
          changes.push(alert);
          events.push({strategyId:id,occurredAt:now,kind:'alert_changed',evidence:alert});
          if(!existing || existing.severity!==alert.severity) notifications.push(newNotification(alert,existing?'UPGRADE':'FIRST',now,this.store.notifications(alert.id),this.options.atAllOnCritical));
        }
        for(const existing of old.filter(a=>a.active&&!desired.some(m=>m.ruleCode===a.ruleCode))) {
          // Failed terminal tasks have no disposition proof. A fresh unrelated observation cannot clear them.
          const fresh=snapshot?.lastCompleteCheckAt && snapshot.lastCompleteCheckAt>=existing.updatedAt;
          const proof=existing.ruleCode==='CHECK_STALE'?fresh:(fresh&&applicable&&snapshot?.report?.complete&&snapshot.guard===null);
          if(!proof || ['FAILED','HEDGE_INCOMPLETE'].includes(existing.ruleCode)) continue;
          const alert={...existing,active:false,recoveredAt:now,updatedAt:now,revision:existing.revision+1,evidence:{recoveredBy:snapshot?.report?.id,lastCheckAt:snapshot?.lastCompleteCheckAt}};
          changes.push(alert);events.push({strategyId:id,occurredAt:now,kind:'alert_recovered',evidence:alert});
          notifications.push(newNotification(alert,'RECOVERY',now,this.store.notifications(alert.id),this.options.atAllOnCritical));
        }
      }
      for(const alert of previous.filter(a=>a.active&&a.lastDeliveredAt!==null&&Date.parse(now)-Date.parse(a.lastDeliveredAt!)>=this.policy.reminderMs)) {
        const chain=this.store.notifications(alert.id);
        if(!changes.some(a=>a.id===alert.id) && !chain.some(n=>n.supersededBy===null&&n.status!=='DELIVERED'))
          notifications.push(newNotification(alert,'REMINDER',now,chain,this.options.atAllOnCritical));
      }
      this.store.commitObservation({alerts:changes,notifications,events});
      this.fault=null;
    } catch(error) {this.degrade(error);}
  }

  start():void {
    if(this.timer!==null)return;
    this.recoverInterruptedActions();this.scanOnce();
    this.timer=setInterval(()=>this.scanOnce(),this.policy.scanMs);
  }
  async stop():Promise<void> {if(this.timer!==null)clearInterval(this.timer);this.timer=null;}

  private recoverInterruptedActions():void {
    try {
      const ids=this.store.database.prepare('SELECT strategy_id AS id FROM hedge_monitoring_snapshots').all() as Array<{id:string}>;
      for(const {id} of ids) {
        const snapshot=this.store.snapshot(id)!;
        if(snapshot.actions.length===0)continue;
        this.store.commitObservation({snapshot:{...snapshot,actions:[],coverage:'GAP'},events:[{strategyId:id,occurredAt:this.clock(),kind:'actions_interrupted',
          evidence:{actions:snapshot.actions.map(a=>({...a,outcome:'INTERRUPTED'})),reason:'上次进程中断，待恢复核实'}}]});
      }
    } catch(error) {this.degrade(error);}
  }

}

export function notificationPayload(alert:HedgeAlert):FrozenNotificationPayload {
  if(alert.sourceKind==='POSITION_RISK')return riskNotificationPayload(alert.evidence);
  return {title:`Trade Ops 对冲报警｜${alert.active?alert.severity==='CRITICAL'?'严重':'警告':'已恢复'}｜${alert.ruleCode}`,
    text:[alert.active?'当前仍异常':'此前异常，现已恢复',`任务：${alert.strategyId??'监控服务'}`,`报警：${alert.id}`,
      `发生：${alert.firstSeenAt}；证据：${alert.updatedAt}`,`当前级别：${alert.severity}；历史最高：${alert.highestSeverity}`,
      alert.recoveredAt?`恢复：${alert.recoveredAt}`:'系统未验证处置结果',JSON.stringify(alert.evidence),
      '请在对冲监控页按任务 ID 查看订单与完整证据。'].join('\n'),atAll:false};
}

export function newNotification(alert:HedgeAlert,kind:OutboxNotification['kind'],now:string,existing:OutboxNotification[],atAllOnCritical=false):OutboxNotification {
  const id=randomUUID(),frozenPayload=notificationPayload(alert);
  frozenPayload.text+=`\n通知：${id}`;
  frozenPayload.atAll=atAllOnCritical&&alert.active&&alert.severity==='CRITICAL';
  return {id,alertId:alert.id,kind,sequence:Math.max(0,...existing.map(n=>n.sequence))+1,alertRevision:alert.revision,frozenPayload,
    status:'PENDING',attemptId:null,attemptCount:0,retryChainId:randomUUID(),failureCount:0,firstPendingAt:now,nextAttemptAt:now,supersededBy:null,
    covers:[],lastAttemptAt:null,completedAt:null,cooldownUntil:null,diagnostic:null};
}
