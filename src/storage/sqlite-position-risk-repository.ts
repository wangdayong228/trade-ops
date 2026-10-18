import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { RiskObservation, RiskPart, RiskSubject } from '../position-risk/risk-observation.js';
import { DEFAULT_RISK_POLICY, type RiskPolicy } from '../position-risk/risk-policy.js';
import { compatibleMode, evaluateRisk, type AlertState, type AlertTransition } from '../position-risk/risk-evaluator.js';
import type { AlertDetail,Page,PageQuery,RiskOverview,SourceAge,ChannelView } from '../monitoring/monitoring-records.js';
import { RiskQueryError, requireValue, validateRiskAlert, validateRiskObservation } from '../monitoring/monitoring-records.js';
import type { MonitoringRepository,MonitoringGap } from '../monitoring/monitoring-repository.js';
import type { HedgeAlert } from '../monitoring/hedge-monitoring-types.js';
import { newNotification } from '../monitoring/hedge-monitoring.js';
import { SqliteHedgeMonitoringRepository, parseMonitoringJson } from './sqlite-hedge-monitoring-repository.js';

interface Snapshot {observation:RiskObservation;policy:RiskPolicy}
interface Cursor {scope:string;filter:string;upper:number;after:string}
export const RISK_SCOPE = [
 'Bitget 经典 USDT-FUTURES / USDT / single；全仓：标记价与强平价接近度、ADL；逐仓另含保证金率',
 'Bitget 账户级保证金率报警未纳入本期（crossedRiskRate 暂缓）',
 'OKX USDT SWAP：保证金池风险、每仓位强平接近度与 ADL；账户级风险可能包含其他产品',
 '估计强平价与 ADL 均为风险指标，不证明已发生强平或减仓'
] as const;
export class SqlitePositionRiskRepository implements MonitoringRepository {
 readonly shared:SqliteHedgeMonitoringRepository;
 private readonly refreshed=new Set<string>();
 private readonly verifiedCoverage=new Set<string>();
 private readonly ages=new Map<string,SourceAge>();
 private moduleHealth:()=>Record<string,unknown>=()=>({status:this.enabled?'READY':'DISABLED'});
 private channelHealth:()=>ChannelView['state']=()=> 'NOT_CONFIGURED';
 constructor(readonly database:Database.Database,readonly clock=Date.now,readonly accounts:readonly string[]=[],readonly policy:RiskPolicy=DEFAULT_RISK_POLICY,readonly enabled=true,readonly atAllOnCritical=false,shared?:SqliteHedgeMonitoringRepository){
  this.shared=shared??new SqliteHedgeMonitoringRepository(database,()=>new Date(clock()).toISOString());
 }
 setModuleHealth(provider:()=>Record<string,unknown>):void {this.moduleHealth=provider;}
 isAlertTrusted(alert:HedgeAlert):boolean {
  if(alert.sourceKind!=='POSITION_RISK'){const snapshot=alert.strategyId?this.shared.snapshot(alert.strategyId):null;return snapshot?.coverage==='CURRENT'&&this.clock()-Date.parse(snapshot.observedAt)<30000;}
  const risk=validateRiskAlert(alert.evidence);if(risk.ruleId==='COVERAGE')return this.enabled&&this.verifiedCoverage.has(risk.businessKey);
  const snapshot=this.snapshot(risk.exchangeId,risk.accountAlias)?.observation;
  if(!this.enabled||!snapshot||!this.refreshed.has(keyFor(snapshot))||!compatibleMode(risk,snapshot))return false;
  const dependency=risk.exchangeId==='bitget'?'pools':'settings';
  if(snapshot.sourceStates.find(s=>s.part===dependency)?.state!=='VALID'||!this.sourceFresh(snapshot,dependency))return false;
  const subject=snapshot.subjects.find(s=>s.key===risk.subjectKey),metric=subject?.metrics.find(m=>m.ruleId===risk.ruleId);
  // An ended instance needs current proof of its specific ending, rather than
  // requiring the metric or position whose absence legitimately ended it.
  if(!risk.active&&risk.endReason==='POSITION_ABSENT')return risk.subjectScope==='POSITION'&&snapshot.completePositions&&!subject&&this.sourceFresh(snapshot,'positions',true);
  const noEstimate=!risk.active&&risk.endReason==='NO_ESTIMATED_LIQUIDATION';
  if(noEstimate&&(risk.exchangeId!=='bitget'||risk.ruleId!=='LIQUIDATION'))return false;
  if(!noEstimate&&risk.evidence.currentValidity!=='CURRENT')return false;
  return !!metric&&metric.state===(noEstimate?'NOT_APPLICABLE':'VALID')&&this.clock()>=metric.requestFinishedAtMs&&this.clock()-metric.requestFinishedAtMs<30000&&this.sourceFresh(snapshot,metricPart(risk),true);
 }
 private sourceFresh(snapshot:RiskObservation,part:RiskPart,response=false):boolean {
  const state=snapshot.sourceStates.find(s=>s.part===part);
  const age=this.ages.get(JSON.stringify([snapshot.exchangeId,snapshot.accountAlias,part]));
  if(!state||state.lastSuccessAtMs===null||this.clock()<state.lastSuccessAtMs||this.clock()-state.lastSuccessAtMs>=30000)return false;
  if(!age)return true;
  if(response&&age.responseAgeMs!==undefined)return age.responseAgeMs!==null&&age.responseAgeMs<30000;
  return !age.awaitingRefresh&&age.ageMs!==null&&age.ageMs<30000;
 }

 setChannelHealth(provider:()=>ChannelView['state']):void {this.channelHealth=provider;}
 applyObservation(input:RiskObservation,policy:RiskPolicy,gap?:MonitoringGap):void {
  const o=validateRiskObservation(input),accountKey=keyFor(o);
  this.database.transaction(()=>{
   const priorSnapshot=this.snapshot(o.exchangeId,o.accountAlias);
   if(this.refreshed.has(accountKey)&&priorSnapshot&&o.generation<=priorSnapshot.observation.generation)return;
   const previous=this.riskAlerts().filter(a=>a.active&&a.exchangeId===o.exchangeId&&a.accountAlias===o.accountAlias);
   const transitions=[...evaluateRisk(previous,o,policy)];
   for(const state of o.sourceStates){
    const businessKey=coverageKey(o.exchangeId,o.accountAlias,state.part);
    const old=previous.find(a=>a.businessKey===businessKey);
    if(state.state==='VALID'){
     if(old&&o.generation>old.lastGeneration){
      const count=old.recoveryTarget==='CLEAR'&&o.generation===old.lastGeneration+1?old.recoveryCount+1:1;
      const ended=count>=2;
      const alert={...old,lastGeneration:o.generation,lastObservedAtMs:o.observedAtMs,recoveryCount:ended?0:count,recoveryTarget:ended?null:'CLEAR' as const,
       active:!ended,endReason:ended?'THRESHOLD_CLEAR' as const:null,revision:old.revision+(ended?1:0),evidence:{...old.evidence,currentValidity:ended?'CURRENT':'UNVERIFIED',reason:ended?'连续两轮完整有效更新':old.evidence.reason}};
      transitions.push({businessKey,kind:ended?'END':'UPDATE',state:alert,endReason:alert.endReason});
     }
    }else transitions.push(this.coverageTransition(o.exchangeId,o.accountAlias,state.part,o.observedAtMs,o.generation,'WARNING',state.reason??`来源 ${state.state}`,old));
   }
   for(const transition of transitions)this.saveTransition(transition);
   if(gap){
    requireValue(Number.isFinite(gap.elapsedMs)&&gap.elapsedMs>=0,'monitoring gap.elapsedMs','非负单调时间',gap.elapsedMs);
    const evidence={...gap,accountAlias:o.accountAlias,exchangeId:o.exchangeId,reason:'故障期间没有已持久化的可信监控，不补造健康历史'};
    const alerts=this.riskAlerts().filter(a=>a.active&&a.accountAlias===o.accountAlias&&a.exchangeId===o.exchangeId);
    for(const id of alerts.length?alerts.map(a=>a.id):[null])this.shared.appendEvent({sourceKind:'POSITION_RISK',alertId:id,strategyId:null,occurredAt:new Date(gap.endedAtMs).toISOString(),kind:'monitoring_gap',evidence});
   }
   const activeKeys=new Set(this.riskAlerts().filter(a=>a.active&&a.subjectScope==='POSITION').map(a=>a.subjectKey));
   const visible=new Set(o.subjects.map(s=>s.key));
   const retained=(priorSnapshot?.observation.subjects??[]).filter(s=>!visible.has(s.key)&&(!o.completePositions||activeKeys.has(s.key)))
    .map(s=>({...s,metrics:s.metrics.map(m=>({...m,state:'UNAVAILABLE' as const,reason:'本轮未取得该对象；保留最后已知值'}))}));
   const snapshot:Snapshot={observation:{...o,subjects:[...o.subjects,...retained]},policy};
   this.database.prepare(`INSERT INTO position_risk_snapshots VALUES(?,?,?,?) ON CONFLICT(exchange_id,account_alias)
    DO UPDATE SET observed_at=excluded.observed_at,data_json=excluded.data_json`).run(o.exchangeId,o.accountAlias,new Date(o.observedAtMs).toISOString(),JSON.stringify(snapshot));
  })();
  this.refreshed.add(accountKey);
  for(const state of o.sourceStates)this.verifiedCoverage.add(coverageKey(o.exchangeId,o.accountAlias,state.part));
 }
 applyCoverageTick(nowMs:number,ages:readonly SourceAge[]):void {
  this.database.transaction(()=>{
   for(const age of ages){
    requireValue(age.ageMs===null||Number.isFinite(age.ageMs)&&age.ageMs>=0,'sourceAge.ageMs','非负单调时间/null',age.ageMs);
    requireValue(age.responseAgeMs===undefined||age.responseAgeMs===null||Number.isFinite(age.responseAgeMs)&&age.responseAgeMs>=0,'sourceAge.responseAgeMs','非负单调时间/null/未提供',age.responseAgeMs);
    if(!this.enabled||age.ageMs===null||age.ageMs<30000)continue;
    const previous=this.riskAlerts().filter(a=>a.active&&a.exchangeId===age.exchangeId&&a.accountAlias===age.accountAlias);
    const old=previous.find(a=>a.businessKey===coverageKey(age.exchangeId,age.accountAlias,age.part));
    this.saveTransition(this.coverageTransition(age.exchangeId,age.accountAlias,age.part,nowMs,old?.lastGeneration??0,age.ageMs>=120000?'CRITICAL':'WARNING',
     `${age.awaitingRefresh?'待首次可信刷新':'可信数据已过期'}；单调时间间隔 ${age.ageMs}ms`,old,age.ageMs));
    const snapshot=this.snapshot(age.exchangeId,age.accountAlias)?.observation;
    const finished=snapshot?.sourceStates.find(s=>s.part===age.part)?.lastSuccessAtMs;
    const responseFresh=age.responseAgeMs!==undefined&&age.responseAgeMs!==null&&age.responseAgeMs<30000&&finished!==undefined&&finished!==null&&nowMs>=finished&&nowMs-finished<30000;
    for(const state of previous.filter(a=>a.ruleId!=='COVERAGE'&&(age.part==='settings'||age.exchangeId==='bitget'&&age.part==='pools'||metricPart(a)===age.part)&&a.evidence.currentValidity!=='STALE')){
     const dependency=age.part==='settings'||age.exchangeId==='bitget'&&age.part==='pools';
     const metric=snapshot?.subjects.find(s=>s.key===state.subjectKey)?.metrics.find(m=>m.ruleId===state.ruleId);
     const metricFresh=metric&&(metric.state==='VALID'||metric.state==='NOT_APPLICABLE')&&nowMs>=metric.requestFinishedAtMs&&nowMs-metric.requestFinishedAtMs<30000;
     const absent=age.part==='positions'&&state.recoveryTarget==='POSITION_ABSENT'&&snapshot?.completePositions&&state.lastGeneration===snapshot.generation&&compatibleMode(state,snapshot);
     // A source completeness gap must not erase fresh metric or ending samples.
     if(!dependency&&responseFresh&&(metricFresh||absent))continue;
     this.saveTransition({businessKey:state.businessKey,kind:'UPDATE',state:{...state,revision:state.revision+1,recoveryCount:0,recoveryTarget:null,evidence:{...state.evidence,currentValidity:'STALE'}},endReason:null});
    }
   }
  })();
  for(const age of ages){
   this.ages.set(JSON.stringify([age.exchangeId,age.accountAlias,age.part]),age);
   if(this.enabled&&age.ageMs!==null&&age.ageMs>=30000)this.verifiedCoverage.add(coverageKey(age.exchangeId,age.accountAlias,age.part));
  }
 }
 resetForProcess():void {
  this.database.transaction(()=>{
   for(const state of this.riskAlerts().filter(a=>a.active))this.saveTransition({businessKey:state.businessKey,kind:'UPDATE',endReason:null,
    state:{...state,lastGeneration:0,recoveryCount:0,recoveryTarget:null,revision:state.revision+(state.evidence.currentValidity==='UNVERIFIED'?0:1),evidence:{...state.evidence,currentValidity:'UNVERIFIED'}}});
  })();this.refreshed.clear();this.verifiedCoverage.clear();this.ages.clear();
 }
 readOverview(query:PageQuery,nowMs:number):RiskOverview {
  return this.database.transaction(()=>{
   const snapshots=this.snapshots(),alerts=this.riskAlerts(),subjects=snapshots.flatMap(s=>s.observation.subjects);
   const states=this.accounts.map(accountAlias=>{
    const o=snapshots.find(s=>s.observation.accountAlias===accountAlias)?.observation;
    const stale=!this.enabled||!o||!this.refreshed.has(keyFor(o))||o.sourceStates.some(s=>s.state!=='VALID'||this.ages.get(JSON.stringify([o.exchangeId,o.accountAlias,s.part]))?.ageMs!>=30000);
    return {accountAlias,sourceStates:o?.sourceStates??[],stale};
   });
   const selected=subjects.filter(s=>(!query.accountAlias||s.accountAlias===query.accountAlias)&&(query.active!==true||alerts.some(a=>a.active&&a.subjectKey===s.key)));
   const page=this.subjectPage(selected,query);
   return {monitor:this.moduleHealth(),serverTimeMs:nowMs,supportedScope:RISK_SCOPE,policy:this.policy,enabled:this.enabled,accounts:states,
    summary:{activeAlerts:alerts.filter(a=>a.active).length,criticalAlerts:alerts.filter(a=>a.active&&a.severity==='CRITICAL').length,coverageGaps:alerts.filter(a=>a.active&&a.ruleId==='COVERAGE').length+states.filter(s=>s.stale).length},
    pools:{items:page.items.filter(s=>s.scope==='POOL'),nextCursor:page.nextCursor},positions:{items:page.items.filter(s=>s.scope==='POSITION'),nextCursor:page.nextCursor},channel:this.channelView()};
  })();
 }
 readAlerts(query:PageQuery):Page<AlertState> {
  return this.database.transaction(()=>{
   const c=decodeCursor(query,'alerts'),upper=c?.upper??this.alertUpper();
   const params:unknown[]=[upper];let where='';
   if(query.accountAlias){where+=" AND json_extract(data_json,'$.evidence.accountAlias')=?";params.push(query.accountAlias);}
   if(query.active!==undefined){where+=' AND active=?';params.push(Number(query.active));}
   if(c){let boundary:unknown;try{boundary=JSON.parse(c.after);}catch{throw new Error('风险 cursor 检查失败：实际报警边界 JSON 无效');}
    requireValue(Array.isArray(boundary)&&boundary.length===3&&[0,1].includes(boundary[0])&&typeof boundary[1]==='string'&&typeof boundary[2]==='string','cursor','报警排序三元组',boundary);
    where+=' AND (active,first_seen_at,id)<(?,?,?)';params.push(...boundary as unknown[]);
   }
   params.push(query.limit+1);
   const rows=this.database.prepare(`SELECT id FROM hedge_alerts WHERE source_kind='POSITION_RISK' AND rowid<=? ${where} ORDER BY active DESC,first_seen_at DESC,id DESC LIMIT ?`).all(...params) as {id:string}[];
   const items=rows.slice(0,query.limit).map(row=>validateRiskAlert(this.shared.alert(row.id)!.evidence)),last=items.at(-1);
   return {items,nextCursor:rows.length>query.limit&&last?encodeCursor(query,'alerts',upper,JSON.stringify([Number(last.active),new Date(last.firstSeenAtMs).toISOString(),last.id])):null};
  })();
 }
 readAlert(id:string,query:PageQuery):AlertDetail|null {
  return this.database.transaction(()=>{
   const row=this.database.prepare("SELECT data_json FROM hedge_alerts WHERE id=? AND source_kind='POSITION_RISK'").get(id) as {data_json:string}|undefined;
   if(!row)return null;
   const alert=validateRiskAlert(this.shared.alert(id)!.evidence);
   const c=decodeCursor(query,`detail:${id}`),upper=c?.upper??(this.database.prepare('SELECT coalesce(max(id),0) n FROM hedge_monitoring_events').get() as {n:number}).n;
   if(c)requireValue(/^[1-9]\d*$/.test(c.after)&&Number.isSafeInteger(Number(c.after)),'cursor','正整数事件 ID',c.after);
   const rows=this.database.prepare(`SELECT id,kind,occurred_at,evidence_json FROM hedge_monitoring_events WHERE source_kind='POSITION_RISK' AND alert_id=? AND id<=? AND id<? ORDER BY id DESC LIMIT ?`)
    .all(id,upper,c?Number(c.after):Number.MAX_SAFE_INTEGER,query.limit+1) as {id:number;kind:string;occurred_at:string;evidence_json:string}[];
   const items=rows.slice(0,query.limit).map(r=>{
    requireValue(['risk_open','risk_upgrade','risk_downgrade','risk_end','coverage_changed','monitoring_gap','notification_attempt','notification_result','notification_summary'].includes(r.kind),'risk event.kind','已定义事件',r.kind);
    const evidence=parseMonitoringJson<Record<string,unknown>>(r.evidence_json,'risk event');
    return {id:r.id,kind:r.kind,observedAtMs:Date.parse(r.occurred_at),evidence:r.kind.startsWith('risk_')||r.kind==='coverage_changed'?{alert:validateRiskAlert(evidence.alert)}:r.kind==='monitoring_gap'?Object.fromEntries(['beganAtMs','endedAtMs','elapsedMs','accountAlias','exchangeId','reason','evidence'].map(k=>[k,evidence[k]])):notificationEvidence(evidence)};
   });
   const last=items.at(-1);
   const {cursor:_eventCursor,...notificationBase}=query;
   const notificationQuery={...notificationBase,...query.notificationCursor===undefined?{}:{cursor:query.notificationCursor}};
   const nc=decodeCursor(notificationQuery,`notifications:${id}`),nu=nc?.upper??(this.database.prepare('SELECT coalesce(max(sequence),0) n FROM hedge_notification_outbox WHERE alert_id=?').get(id)as{n:number}).n;
   if(nc)requireValue(/^[1-9]\d*$/.test(nc.after),'notificationCursor','正整数序号',nc.after);
   const notifications=this.database.prepare('SELECT id,sequence FROM hedge_notification_outbox WHERE alert_id=? AND sequence<=? AND sequence<? ORDER BY sequence DESC LIMIT ?').all(id,nu,nc?Number(nc.after):Number.MAX_SAFE_INTEGER,query.limit+1) as {id:string;sequence:number}[];
   const views=notifications.slice(0,query.limit).map(r=>{
    const n=this.shared.notification(r.id)!;
    return {id:n.id,state:n.status,supersededBy:n.supersededBy,attempts:n.attemptCount,firstQueuedAtMs:Date.parse(n.firstPendingAt),nextAttemptAtMs:n.status==='DELIVERED'?null:Date.parse(n.nextAttemptAt),lastEvidence:n.diagnostic};
   });
   const lastNotification=notifications.slice(0,query.limit).at(-1);
   return {alert,events:{items,nextCursor:rows.length>query.limit&&last?encodeCursor(query,`detail:${id}`,upper,String(last.id)):null},notifications:{items:views,nextCursor:notifications.length>query.limit&&lastNotification?encodeCursor(notificationQuery,`notifications:${id}`,nu,String(lastNotification.sequence)):null},eventUpperBound:upper};
  })();
 }
 private riskAlerts():AlertState[] {return this.shared.alerts('POSITION_RISK').map(a=>validateRiskAlert(a.evidence));}
 private saveTransition(t:AlertTransition):void {
  const history=this.shared.alerts('POSITION_RISK');
  const prior=t.kind==='OPEN'?history.filter(a=>a.key===t.businessKey&&!a.active).at(-1):undefined;
  const state=validateRiskAlert(t.kind==='OPEN'?{...t.state,id:randomUUID(),evidence:{...t.state.evidence,previousInstanceId:prior?.id??null}}:t.state),old=history.find(a=>a.id===state.id),now=new Date(state.lastObservedAtMs).toISOString();
  const alert:HedgeAlert={sourceKind:'POSITION_RISK',id:state.id,strategyId:null,ruleCode:state.ruleId,key:state.businessKey,severity:state.severity,highestSeverity:state.highestSeverity,active:state.active,
   firstSeenAt:new Date(state.firstSeenAtMs).toISOString(),updatedAt:now,recoveredAt:state.active?null:now,revision:state.revision,evidence:state,lastDeliveredAt:old?.lastDeliveredAt??null};
  this.shared.saveAlert(alert);
  if(t.kind!=='UPDATE')this.shared.appendEvent({sourceKind:'POSITION_RISK',alertId:state.id,strategyId:null,occurredAt:now,kind:state.ruleId==='COVERAGE'?'coverage_changed':`risk_${t.kind.toLowerCase()}`,evidence:{alert:state}});
  if(['OPEN','UPGRADE','END'].includes(t.kind))this.shared.saveNotification(newNotification(alert,t.kind==='OPEN'?'FIRST':t.kind==='UPGRADE'?'UPGRADE':'RECOVERY',now,this.shared.notifications(state.id),this.atAllOnCritical));
 }
 private coverageTransition(exchangeId:RiskObservation['exchangeId'],accountAlias:string,part:RiskPart,now:number,generation:number,severity:AlertState['severity'],reason:string,old?:AlertState,ageMs:number|null=null):AlertTransition {
  const businessKey=coverageKey(exchangeId,accountAlias,part),evidence={part,reason,currentValidity:'UNVERIFIED',ageMs,policyVersion:this.policy.version};
  const state:AlertState=old?{...old,evidence,lastObservedAtMs:now,lastGeneration:generation,recoveryCount:0,recoveryTarget:null,severity:old.severity==='CRITICAL'?'CRITICAL':severity,
   highestSeverity:old.highestSeverity==='CRITICAL'?'CRITICAL':severity,revision:old.revision+(old.evidence.currentValidity!=='UNVERIFIED'||old.severity!==severity?1:0)}:
   {id:randomUUID(),sourceKind:'POSITION_RISK',businessKey,ruleId:'COVERAGE',subjectKey:part,subjectScope:'SOURCE',exchangeId,accountAlias,revision:1,active:true,severity,highestSeverity:severity,firstSeenAtMs:now,lastObservedAtMs:now,recoveryCount:0,lastGeneration:generation,recoveryTarget:null,endReason:null,evidence};
  return {businessKey,kind:!old?'OPEN':state.severity!==old.severity?'UPGRADE':'UPDATE',state,endReason:null};
 }
 private snapshot(exchangeId:string,alias:string):Snapshot|null {
  const row=this.database.prepare('SELECT observed_at,data_json FROM position_risk_snapshots WHERE exchange_id=? AND account_alias=?').get(exchangeId,alias) as {observed_at:string;data_json:string}|undefined;
  if(!row)return null;
  const value=parseMonitoringJson<Snapshot>(row.data_json,'risk snapshot'),observation=validateRiskObservation(value.observation);
  requireValue(observation.exchangeId===exchangeId,'snapshot.exchangeId',exchangeId,observation.exchangeId);
  requireValue(observation.accountAlias===alias,'snapshot.accountAlias',alias,observation.accountAlias);
  requireValue(new Date(observation.observedAtMs).toISOString()===row.observed_at,'snapshot.observedAt',row.observed_at,observation.observedAtMs);
  return {...value,observation};
 }
 private snapshots():Snapshot[] {
  const rows=this.database.prepare('SELECT exchange_id,account_alias FROM position_risk_snapshots ORDER BY exchange_id,account_alias').all() as {exchange_id:string;account_alias:string}[];
  return rows.map(r=>this.snapshot(r.exchange_id,r.account_alias)!);
 }
 private alertUpper():number{return (this.database.prepare('SELECT coalesce(max(rowid),0) n FROM hedge_alerts').get() as {n:number}).n;}
 private subjectPage(subjects:RiskSubject[],query:PageQuery):Page<RiskSubject>{
  const c=decodeCursor(query,'subjects'),all=subjects.sort((a,b)=>a.key.localeCompare(b.key)).filter(s=>!c||s.key>c.after),items=all.slice(0,query.limit),last=items.at(-1);
  return {items,nextCursor:all.length>query.limit&&last?encodeCursor(query,'subjects',0,last.key):null};
 }
 private channelView():ChannelView {
  const {hasHistory:_history,lastStartMs:_last,cooldownUntilMs:_cooldown,...state}=this.shared.notificationState();
  return {state:this.channelHealth(),...state};
 }
}
function keyFor(o:RiskObservation):string{return JSON.stringify([o.exchangeId,o.accountAlias]);}
function coverageKey(exchange:string,account:string,part:RiskPart):string{return JSON.stringify(['POSITION_RISK',exchange,account,'COVERAGE',part]);}
function metricPart(a:AlertState):RiskPart{return a.ruleId==='BITGET_ADL'?'adl':a.subjectScope==='POOL'?'pools':'positions';}
function filterKey(q:PageQuery):string{return JSON.stringify([q.accountAlias??null,q.active??null]);}
function encodeCursor(q:PageQuery,scope:string,upper:number,after:string):string{return Buffer.from(JSON.stringify({scope,filter:filterKey(q),upper,after})).toString('base64url');}
function decodeCursor(q:PageQuery,scope:string):Cursor|null {
 requireValue(Number.isSafeInteger(q.limit)&&q.limit>=1&&q.limit<=100,'limit','整数 1—100',q.limit);
 if(!q.cursor)return null;
 try {
 let c:Cursor;try{c=JSON.parse(Buffer.from(q.cursor,'base64url').toString()) as Cursor;}catch{throw new Error('风险 cursor 检查失败：实际编码或 JSON 无效');}
 requireValue(/^[A-Za-z0-9_-]+$/.test(q.cursor)&&c!==null&&typeof c==='object'&&c.scope===scope&&c.filter===filterKey(q)&&Number.isSafeInteger(c.upper)&&c.upper>=0&&typeof c.after==='string','cursor','绑定当前过滤条件和路由的有效游标',q.cursor);return c;
 }catch(error){throw new RiskQueryError(error instanceof Error?error.message:String(error),{cause:error});}
}
function notificationEvidence(e:Record<string,unknown>):Record<string,unknown>{
 return Object.fromEntries(['notificationId','attemptId','attempt','result','conflict','currentAttemptId','covers','alertRevision'].filter(k=>Object.hasOwn(e,k)).map(k=>[k,e[k]]));
}
