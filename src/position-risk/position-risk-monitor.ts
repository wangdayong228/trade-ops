import { AuthenticationError, PermissionDenied, BadRequest } from 'ccxt';
import type { PositionRiskSource } from './position-risk-source.js';
import type { RiskPolicy } from './risk-policy.js';
import { normalizeRiskReads, type RiskPart, type RawRiskRead } from './risk-observation.js';
import type { MonitoringRepository } from '../monitoring/monitoring-repository.js';
import { SYSTEM_RISK_CLOCK,type RiskClock } from '../exchanges/ccxt-request-control.js';
import { projectErrorEvidence } from '../errors/trade-ops-error.js';
export interface PositionRiskMonitorOptions {sources:readonly PositionRiskSource[];repository:MonitoringRepository;policy:RiskPolicy;clock?:RiskClock;secrets?:readonly string[]}
interface InFlight {promise:Promise<RawRiskRead>;abort:AbortController}
export class PositionRiskMonitor {
 private readonly clock:RiskClock;
 private readonly rounds=new Map<string,Promise<void>>();
 private readonly inFlight=new Map<string,InFlight>();
 private readonly successes=new Map<string,number>();
 private readonly responses=new Map<string,number>();
 private readonly blocked=new Map<string,string>();
 private readonly generations=new Map<string,number>();
 private readonly gaps=new Map<string,{beganAtMs:number;beganMonoMs:number;evidence:unknown}>();
 private readonly shutdown=new AbortController();
 private loops:Promise<void>[]=[];private startedAt:number;private stopped=false;private fault:unknown=null;
 constructor(readonly options:PositionRiskMonitorOptions){this.clock=options.clock??SYSTEM_RISK_CLOCK;this.startedAt=this.clock.monoMs();}
 async runOnce(accountAlias:string):Promise<void>{
  if(this.stopped)return;const active=this.rounds.get(accountAlias);if(active)return active;
  const source=this.options.sources.find(s=>s.accountAlias===accountAlias);if(!source)throw new Error(`风险采集账户检查失败：期望 ${this.options.sources.map(s=>s.accountAlias).join(',')}，实际 ${accountAlias}`);
  const promise=this.collect(source);this.rounds.set(accountAlias,promise);
  try{await promise;}finally{this.rounds.delete(accountAlias);}
 }
 private async collect(source:PositionRiskSource):Promise<void>{
  const generation=(this.generations.get(source.accountAlias)??0)+1;this.generations.set(source.accountAlias,generation);
  const roundEnd=this.clock.monoMs()+15000,reads:RawRiskRead[]=[],completed=new Map<RiskPart,number>();
  try{
   if(source.exchangeId==='okx'){
    const settings=await this.read(source,'settings',generation,roundEnd,completed);reads.push(settings);
    if(!settings.failure&&normalizeRiskReads([settings]).accountMode!==null)reads.push(...await Promise.all((['positions','pools']as const).map(p=>this.read(source,p,generation,roundEnd,completed))));
    else for(const part of ['positions','pools']as const)reads.push(this.failure(source,part,generation,'本轮设置未通过支持模式检查，依赖来源未启动'));
   }else reads.push(...await Promise.all((['positions','pools','adl']as const).map(p=>this.read(source,p,generation,roundEnd,completed))));
   if(this.stopped)return;
   const observation=normalizeRiskReads(reads);
   const gap=this.gaps.get(source.accountAlias);
   this.options.repository.applyObservation(observation,this.options.policy,gap?{
    beganAtMs:gap.beganAtMs,endedAtMs:this.clock.wallMs(),elapsedMs:this.clock.monoMs()-gap.beganMonoMs,evidence:gap.evidence
   }:undefined);
   this.gaps.delete(source.accountAlias);
   // Completeness and per-metric response freshness are independent. Only renew
   // either clock after normalization and persistence have both succeeded.
   for(const state of observation.sourceStates){
    const finished=completed.get(state.part);if(finished===undefined)continue;
    if(state.lastSuccessAtMs!==null)this.responses.set(sourceKey(source,state.part),finished);
    if(state.state==='VALID')this.successes.set(sourceKey(source,state.part),finished);
   }
   this.fault=this.gaps.size?[...this.gaps.values()][0]!.evidence:null;
  }catch(error){this.rememberGap(source.accountAlias,error);}
 }
 private rememberGap(accountAlias:string,error:unknown):void {
  this.fault=projectErrorEvidence(error,this.options.secrets??[],false);
  if(!this.gaps.has(accountAlias))this.gaps.set(accountAlias,{beganAtMs:this.clock.wallMs(),beganMonoMs:this.clock.monoMs(),evidence:this.fault});
 }
 private async read(source:PositionRiskSource,part:RiskPart,generation:number,roundEnd:number,completed:Map<RiskPart,number>):Promise<RawRiskRead>{
  if(this.stopped)return this.failure(source,part,generation,'风险采集已停止');
  const key=sourceKey(source,part);
  if(this.inFlight.has(key))return this.failure(source,part,generation,'前次真实调用尚未结束，保留来源占位');
  if(this.blocked.has(key))return this.failure(source,part,generation,this.blocked.get(key)!);
  const abort=new AbortController(),timerStop=new AbortController(),deadlineMonoMs=Math.min(roundEnd,this.clock.monoMs()+5000);
  const onStop=()=>abort.abort(new Error('风险采集已停止'));this.shutdown.signal.addEventListener('abort',onStop,{once:true});
  const startedAtMs=this.clock.wallMs();
  const promise=Promise.resolve().then(()=>{abort.signal.throwIfAborted();return source.read(part,{generation,signal:abort.signal,deadlineMonoMs});});
  const flight={promise,abort};this.inFlight.set(key,flight);
  // Keep actual invocation ownership through timeout and stop until the original promise settles.
  const result=promise.then(raw=>{
   if(abort.signal.aborted||this.clock.monoMs()>=deadlineMonoMs)return this.failure(source,part,generation,'旧调用在整体截止后结束，结果已丢弃');
   completed.set(part,this.clock.monoMs());
   return raw;
  },error=>{
   const reason=JSON.stringify(projectErrorEvidence(error,this.options.secrets??[],false));
   if(error instanceof AuthenticationError||error instanceof PermissionDenied||error instanceof BadRequest)this.blocked.set(key,reason);
   return this.failure(source,part,generation,reason);
  }).finally(()=>{this.inFlight.delete(key);});
  const timeout=this.clock.sleep(Math.max(0,deadlineMonoMs-this.clock.monoMs()),timerStop.signal).then(()=>{
   abort.abort(new Error(`风险 ${part} 整体请求超时：期望 <=5000ms，截止 ${deadlineMonoMs}`));
   return {...this.failure(source,part,generation,`风险 ${part} 整体请求超时：期望 <=5000ms`),startedAtMs};
  },()=>this.failure(source,part,generation,'风险采集已取消'));
  const stopped=new Promise<RawRiskRead>(resolve=>abort.signal.addEventListener('abort',()=>resolve(this.failure(source,part,generation,String(abort.signal.reason))),{once:true}));
  try{return await Promise.race([result,timeout,stopped]);}
  finally{timerStop.abort();this.shutdown.signal.removeEventListener('abort',onStop);}
 }
 private failure(source:PositionRiskSource,part:RiskPart,generation:number,reason:string):RawRiskRead {
  const now=this.clock.wallMs();return {exchangeId:source.exchangeId,accountAlias:source.accountAlias,part,generation,startedAtMs:now,finishedAtMs:now,response:null,failure:reason};
 }
 scanCoverage():void {
  try{const now=this.clock.monoMs();this.options.repository.applyCoverageTick(this.clock.wallMs(),this.options.sources.flatMap(source=>(source.exchangeId==='okx'?['settings','positions','pools']as const:['positions','pools','adl']as const).map(part=>{
   const key=sourceKey(source,part),last=this.successes.get(key),response=this.responses.get(key);
   return {exchangeId:source.exchangeId,accountAlias:source.accountAlias,part,ageMs:now-(last??this.startedAt),awaitingRefresh:last===undefined,responseAgeMs:response===undefined?null:now-response};
  })));}catch(error){for(const source of this.options.sources)this.rememberGap(source.accountAlias,error);}
 }
 start():void {
  if(this.loops.length||this.stopped)return;this.options.repository.resetForProcess();this.startedAt=this.clock.monoMs();
  const signal=this.shutdown.signal;
  this.loops=this.options.sources.map(async source=>{while(!signal.aborted){const start=this.clock.monoMs();await this.runOnce(source.accountAlias);try{await this.clock.sleep(this.clock.monoMs()-start>10000?10000:10000-(this.clock.monoMs()-start),signal);}catch(error){if(!signal.aborted)this.fault=projectErrorEvidence(error,this.options.secrets??[],false);return;}}});
  this.loops.push((async()=>{while(!signal.aborted){this.scanCoverage();try{await this.clock.sleep(1000,signal);}catch(error){if(!signal.aborted){this.fault=projectErrorEvidence(error,this.options.secrets??[],false);return;}}}})());
 }
 async stop():Promise<void>{
  this.stopped=true;this.shutdown.abort();for(const call of this.inFlight.values())call.abort.abort(new Error('风险采集已停止'));
  await Promise.allSettled([...this.loops,...this.rounds.values(),...[...this.inFlight.values()].map(call=>call.promise)]);
 }
 health():Record<string,unknown>{return {status:this.fault?'DEGRADED':this.stopped?'STOPPED':'READY',evidence:this.fault,inFlight:this.inFlight.size,blockedSources:this.blocked.size};}
}
function sourceKey(source:PositionRiskSource,part:RiskPart):string{return JSON.stringify([source.exchangeId,source.accountAlias,part]);}
