import type {SqliteHedgeMonitoringRepository} from '../storage/sqlite-hedge-monitoring-repository.js';
import type {DingtalkAttemptResult,FrozenNotificationPayload,HedgeAlert} from '../monitoring/hedge-monitoring-types.js';
import {projectErrorEvidence} from '../errors/trade-ops-error.js';
export interface DispatcherOptions {
  store:SqliteHedgeMonitoringRepository;
  sender:{send(payload:FrozenNotificationPayload):Promise<DingtalkAttemptResult>;waitForIdle?():Promise<DingtalkAttemptResult|null>};
  nowMs?:()=>number;monotonicMs?:()=>number;random?:()=>number;
  configured?:'READY'|'NOT_CONFIGURED'|'BLOCKED';atAllOnCritical?:boolean;
  configurationEvidence?:unknown;
  onFault?:(evidence:unknown)=>void;
  onHealthChange?:(health:Record<string,unknown>)=>void;
  configurationTag?:string;secretProvider?:()=>readonly string[];
  canDispatch?:()=>boolean;
  currentMonitoringTrusted?:(strategyId:string|null,alert:HedgeAlert)=>boolean;
}
export class NotificationDispatcher {
  private active:Promise<void>|null=null;
  private timer:ReturnType<typeof setInterval>|null=null;
  private stopped=false;
  private fault:unknown=null;
  private storageFault=false;
  private pendingSave:{id:string;attemptId:string;result:DingtalkAttemptResult;endedAt:string}|null=null;
  private failedClaim:{at:string;priorAttempts:Set<string|null>}|null=null;
  private readonly startupAllowedAt:number;
  private readonly nowMs:()=>number;
  private lastMonotonic:number|null=null;
  private observedMonotonic:number|null=null;
  private cooldownUntil=0;
  private lastWall:number;
  constructor(readonly options:DispatcherOptions){
    this.nowMs=options.nowMs??Date.now;
    this.lastWall=this.nowMs();
    this.startupAllowedAt=this.lastWall+(options.store.notificationState().lastStartMs!==null?60000:0);
  }
  async runOnce():Promise<void>{
    if(this.active!==null||this.stopped)return;
    this.active=this.dispatch();
    try {await this.active;} finally {this.active=null;try{this.options.onHealthChange?.(this.health());}catch{/* Diagnostics do not change delivery facts. */}}
  }
  private async dispatch():Promise<void> {
    let operation:'CLOCK'|'STORAGE'='STORAGE';
    try {
      if(this.pendingSave!==null) {this.savePending();return;}
      if(this.failedClaim!==null) {
        const candidate=this.options.store.notificationsWithStatus('SENDING').find(n=>n.status==='SENDING'&&n.lastAttemptAt===this.failedClaim!.at&&!this.failedClaim!.priorAttempts.has(n.attemptId));
        if(candidate) {this.pendingSave={id:candidate.id,attemptId:candidate.attemptId!,endedAt:new Date(this.nowMs()).toISOString(),
          result:{kind:'REJECTED',evidence:{check:'claim acknowledgement lost',actual:'control flow proved sender was not called; resume original queue'}}};this.savePending();}
        this.failedClaim=null;return;
      }
      if(this.options.canDispatch&&!this.options.canDispatch())return;
      if(this.options.configured!==undefined&&this.options.configured!=='READY')return;
      operation='CLOCK';
      const wall=this.nowMs(),monotonic=(this.options.monotonicMs??this.nowMs)();
      if(!Number.isFinite(wall)||!Number.isFinite(monotonic)||(this.observedMonotonic!==null&&monotonic<this.observedMonotonic))throw new Error(`notification clock check failed: expected finite nondecreasing times; actual wall=${wall}, monotonic=${monotonic}, previous=${this.observedMonotonic}`);
      this.observedMonotonic=monotonic;
      if(wall<this.lastWall) {this.fault={check:'notification clock',expected:'nondecreasing wall clock',actual:'clock moved backwards; dispatch paused'};return;}
      this.lastWall=wall;
      if(wall<this.startupAllowedAt || (this.lastMonotonic!==null&&monotonic-this.lastMonotonic<6100))return;
      operation='STORAGE';
      const state=this.options.store.notificationState();
      const lastStart=state.lastStartMs??0;
      const cooldown=state.cooldownUntilMs??0;
      this.cooldownUntil=cooldown;
      const blocked=this.options.store.notificationsWithStatus('BLOCKED').filter(n=>n.supersededBy===null&&n.status==='BLOCKED'&&n.diagnostic?.scope==='CHANNEL');
      for(const item of blocked) {
        if(!item.diagnostic?.repairTag||!this.options.configurationTag||item.diagnostic.repairTag===this.options.configurationTag) {this.fault=item.diagnostic;this.storageFault=false;return;}
      }
      for(const item of blocked)this.options.store.coalesce(item.alertId,this.options.atAllOnCritical,true);
      if(wall-lastStart<6100||wall<cooldown)return;
      const trusted=(alert:HedgeAlert)=>this.options.currentMonitoringTrusted?.(alert.strategyId,alert)??true;
      this.options.store.enqueueRiskReminders(new Date(wall).toISOString(),this.options.atAllOnCritical,trusted);
      for(const alert of this.options.store.dueAlerts(new Date(wall).toISOString()))this.options.store.coalesce(alert.id,this.options.atAllOnCritical,false,trusted(alert));
      this.failedClaim={at:new Date(wall).toISOString(),priorAttempts:new Set(this.options.store.notificationsWithStatus('SENDING').map(n=>n.attemptId))};
      const item=this.options.store.claimDue(new Date(wall).toISOString());
      this.failedClaim=null;
      if(item===null){this.fault=null;this.storageFault=false;return;}
      // The committed SENDING row and attempt exist before the single external call.
      this.lastMonotonic=monotonic;
      let result:DingtalkAttemptResult;
      try {result=await this.options.sender.send(item.frozenPayload);}
      catch(error){result={kind:'UNKNOWN',evidence:projectErrorEvidence(error,this.options.secretProvider?.()??[],false)};}
      // A logical deadline does not release the underlying request. Late evidence stays on this attempt.
      if(this.options.sender.waitForIdle){
        try{const late=await this.options.sender.waitForIdle();if(late&&result.kind!=='ACCEPTED')result=late;}
        catch(error){if(result.kind!=='ACCEPTED')result={kind:'UNKNOWN',evidence:projectErrorEvidence(error,this.options.secretProvider?.()??[],false)};}
      }
      if(result.kind!=='ACCEPTED'){const {repairTag:_,...evidence}=result;this.reportFault(evidence);}
      this.pendingSave={id:item.id,attemptId:item.attemptId!,result,endedAt:new Date(Math.max(wall,this.nowMs())).toISOString()};
      this.savePending();
    } catch(error){this.storageFault=operation==='STORAGE';this.fault=projectErrorEvidence(error,this.options.secretProvider?.()??[],false);this.reportFault(this.fault);}
  }
  private reportFault(evidence:unknown):void{try{this.options.onFault?.(evidence);}catch{/* Diagnostics cannot authorize another send. */}}
  private savePending():void {
    const pending=this.pendingSave!;
    this.options.store.recordAttemptResult(pending.id,pending.attemptId,pending.result,pending.endedAt,this.options.random??Math.random);
    if(pending.result.cooldownMs!==undefined)this.cooldownUntil=Math.max(this.cooldownUntil,Date.parse(pending.endedAt)+pending.result.cooldownMs);
    this.pendingSave=null;this.fault=null;this.storageFault=false;
  }
  start():void{
    if(this.timer!==null)return;
    this.stopped=false;
    this.options.store.recoverSending(new Date(this.nowMs()).toISOString(),this.options.random??Math.random);
    this.timer=setInterval(()=>{void this.runOnce();},1000);
    void this.runOnce();
  }
  async stop():Promise<void>{
    this.stopped=true;if(this.timer!==null)clearInterval(this.timer);this.timer=null;
    if(this.active!==null)await this.active;
    if(this.pendingSave!==null) {try {this.savePending();}catch(error){this.fault=projectErrorEvidence(error,this.options.secretProvider?.()??[],false);throw error;}}
  }
  health():Record<string,unknown>{return {status:this.options.configured&&this.options.configured!=='READY'?this.options.configured:this.fault?this.storageFault?'STORAGE_UNAVAILABLE':'BLOCKED':this.nowMs()<this.cooldownUntil?'COOLDOWN':'READY',evidence:this.fault??this.options.configurationEvidence??null,pendingSave:this.pendingSave!==null};}
}
