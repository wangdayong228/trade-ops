import { assertCcxtRequestEnvironment } from './ccxt-environment.js';
import type { ExchangeEnvironment } from '../config/exchange-environment.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ReadContext } from '../position-risk/risk-observation.js';
export interface RiskClock {wallMs():number;monoMs():number;sleep(ms:number,signal:AbortSignal):Promise<void>}
export interface RequestIdentity {exchangeId:'bitget'|'okx';accountAlias:string|null;endpoint:string;owner:'TRADING'|'RISK'|'FUNDING'}
export interface RequestControl {acquire(request:RequestIdentity,signal:AbortSignal):Promise<()=>void>}
export const SYSTEM_RISK_CLOCK:RiskClock={wallMs:Date.now,monoMs:()=>performance.now(),sleep:(ms,signal)=>new Promise((resolve,reject)=>{
 if(signal.aborted){reject(signal.reason);return;}const abort=()=>{clearTimeout(timer);reject(signal.reason);};
 const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);signal.addEventListener('abort',abort,{once:true});
})};
const readContext=new AsyncLocalStorage<ReadContext>();
export function withCcxtReadContext<T>(context:ReadContext,operation:()=>Promise<T>):Promise<T>{return readContext.run(context,operation);}
export interface CcxtHttpExchange {readonly method:string;readonly path:string;readonly query:string;readonly requestBody:string|null;sent:boolean;status:number|null;responseBody:string|null}
const httpCapture=new AsyncLocalStorage<CcxtHttpExchange[]>();
/** Collects the HTTP exchanges of one operation, isolated from concurrent ones. Headers are never captured: they carry credentials. */
export function captureCcxtHttp<T>(exchanges:CcxtHttpExchange[],operation:()=>Promise<T>):Promise<T>{return httpCapture.run(exchanges,operation);}
export const CCXT_SHARED_BUDGETS:Readonly<Record<string,{limit:number;windowMs:number}>>={
 'bitget:/api/v2/mix/position/all-position':{limit:5,windowMs:1000},
 'bitget:/api/v2/mix/position/adlRank':{limit:5,windowMs:1000},
 'bitget:/api/v2/mix/account/accounts':{limit:10,windowMs:1000},
 'okx:/api/v5/account/config':{limit:5,windowMs:2000},
 'okx:/api/v5/account/positions':{limit:10,windowMs:2000},
 'okx:/api/v5/account/balance':{limit:10,windowMs:2000},
  'bitget:/api/v2/spot/trade/fills':{limit:1,windowMs:1000},
  'bitget:/api/v2/mix/order/fills':{limit:1,windowMs:1000},
  'bitget:/api/v2/mix/account/bill':{limit:1,windowMs:1000},
  'okx:/api/v5/trade/fills-history':{limit:1,windowMs:1000},
  'okx:/api/v5/account/bills':{limit:1,windowMs:1000}
};
interface WaitingRequest {identity:RequestIdentity;signal:AbortSignal;resolve:(release:()=>void)=>void;reject:(error:unknown)=>void;abort:()=>void}
export class CcxtRequestControl implements RequestControl {
 private queue:WaitingRequest[]=[];
 private readonly starts=new Map<string,number[]>();
 private readonly riskStarts=new Map<string,number>();
 private readonly cooldowns=new Map<string,number>();
 private readonly inFlight=new Map<string,number>();
 private pumping=false;private wake:AbortController|null=null;private lastMono=0;
 constructor(readonly clock:RiskClock=SYSTEM_RISK_CLOCK){}
 async acquire(identity:RequestIdentity,signal:AbortSignal):Promise<()=>void>{
  signal.throwIfAborted();
  if(identity.owner==='RISK'&&(!identity.accountAlias||!CCXT_SHARED_BUDGETS[`${identity.exchangeId}:${identity.endpoint}`]))throw new Error(`风险请求预算检查失败：期望已登记的私有账户和 GET 来源，实际 ${identity.exchangeId}/${identity.accountAlias}/${identity.endpoint}`);
  return new Promise((resolve,reject)=>{
   const request:WaitingRequest={identity,signal,resolve,reject,abort:()=>{this.queue=this.queue.filter(q=>q!==request);reject(signal.reason);this.wake?.abort();}};
   signal.addEventListener('abort',request.abort,{once:true});this.queue.push(request);this.wake?.abort();
   if(!this.pumping){this.pumping=true;void Promise.resolve().then(()=>this.pump());}
  });
 }
 rateLimited(identity:RequestIdentity,retryAfter:string|null):void {
  const seconds=retryAfter!==null&&/^\d+(?:\.\d+)?$/.test(retryAfter)?Number(retryAfter)*1000:retryAfter===null?0:Date.parse(retryAfter)-this.clock.wallMs();
  const until=this.clock.monoMs()+Math.max(60000,Number.isFinite(seconds)?seconds:0),key=budgetKey(identity);
  this.cooldowns.set(key,Math.max(until,this.cooldowns.get(key)??0));this.wake?.abort();
 }
 private async pump():Promise<void>{
  try{
   while(this.queue.length){
    const now=this.clock.monoMs();
    if(!Number.isFinite(now)||now<this.lastMono)throw new Error(`共享请求单调时钟检查失败：期望 >=${this.lastMono}，实际 ${now}`);this.lastMono=now;
    this.queue.sort((a,b)=>Number(b.identity.owner==='TRADING')-Number(a.identity.owner==='TRADING'));
    let wait=Infinity;
    for(const request of [...this.queue]){
     if(request.signal.aborted){request.abort();continue;}
     const delay=this.delay(request.identity,now);
     if(delay>0){wait=Math.min(wait,delay);continue;}
     this.queue=this.queue.filter(q=>q!==request);request.signal.removeEventListener('abort',request.abort);
     const key=budgetKey(request.identity),rule=budgetRule(request.identity);
     if(rule)this.starts.set(key,[...(this.starts.get(key)??[]).filter(t=>now-t<rule.windowMs),now]);
     if(request.identity.owner==='RISK')this.riskStarts.set(accountKey(request.identity),now);
     this.inFlight.set(key,(this.inFlight.get(key)??0)+1);
     let released=false;request.resolve(()=>{if(!released){released=true;this.inFlight.set(key,(this.inFlight.get(key)??1)-1);}});
    }
    if(this.queue.length){this.wake=new AbortController();try{await this.clock.sleep(Math.max(1,wait),this.wake.signal);}catch(error){if(!this.wake.signal.aborted)throw error;}finally{this.wake=null;}}
   }
  }catch(error){for(const request of this.queue){request.signal.removeEventListener('abort',request.abort);request.reject(error);}this.queue=[];}
  finally{this.pumping=false;}
 }
 private delay(identity:RequestIdentity,now:number):number {
  const key=budgetKey(identity),rule=budgetRule(identity);let allowed=this.cooldowns.get(key)??0;
  if(rule){const starts=(this.starts.get(key)??[]).filter(t=>now-t<rule.windowMs);this.starts.set(key,starts);if(starts.length>=rule.limit)allowed=Math.max(allowed,starts[starts.length-rule.limit]!+rule.windowMs);}
  const last=this.riskStarts.get(accountKey(identity));if(identity.owner==='RISK'&&last!==undefined)allowed=Math.max(allowed,last+1000);
  return Math.max(0,allowed-now);
 }
}
function isPublic(identity:RequestIdentity):boolean{return identity.owner==='FUNDING'||identity.endpoint.includes('/market/')||identity.endpoint.includes('/public/');}
function accountKey(identity:RequestIdentity):string{return JSON.stringify([identity.exchangeId,identity.accountAlias]);}
function budgetKey(identity:RequestIdentity):string{return JSON.stringify([identity.exchangeId,isPublic(identity)?'PUBLIC_IP':identity.accountAlias,identity.endpoint]);}
function budgetRule(identity:RequestIdentity):{limit:number;windowMs:number}|null{return isPublic(identity)?{limit:1,windowMs:1000}:CCXT_SHARED_BUDGETS[`${identity.exchangeId}:${identity.endpoint}`]??null;}
export const sharedCcxtRequestControl=new CcxtRequestControl();
export function controlledCcxtFetch(options:{environment?:ExchangeEnvironment;exchangeId:'bitget'|'okx';accountAlias:string|null;owner:RequestIdentity['owner'];transport?:typeof fetch;control?:CcxtRequestControl;clock?:RiskClock}):typeof fetch {
 const transport=options.transport??fetch,control=options.control??sharedCcxtRequestControl,clock=options.clock??SYSTEM_RISK_CLOCK;
 return async(input,init)=>{
  const context=readContext.getStore(),deadline=context?.deadlineMonoMs;
  const request=input instanceof Request?input:undefined;
  const controller=new AbortController(),signals=[context?.signal,init?.signal,request?.signal].filter((s):s is AbortSignal=>s!==undefined&&s!==null);
  const abort=()=>controller.abort(signals.find(s=>s.aborted)?.reason??new Error('CCXT 请求整体截止已到达'));
  for(const signal of signals){if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});}
  const timerStop=new AbortController();
  const timer=deadline===undefined?null:clock.sleep(Math.max(0,deadline-clock.monoMs()),timerStop.signal).then(()=>{controller.abort(new Error(`CCXT 请求整体截止失败：deadline=${deadline}ms，当前单调时间 ${clock.monoMs()}ms`));},()=>{});
  const url=new URL(input instanceof Request ? input.url : String(input));
  const identity:RequestIdentity={exchangeId:options.exchangeId,accountAlias:options.accountAlias,owner:options.owner,endpoint:url.pathname};
  const exchange:CcxtHttpExchange={method:(init?.method??request?.method??'GET').toUpperCase(),path:url.pathname,query:url.search.slice(1),requestBody:typeof init?.body==='string'?init.body:null,sent:false,status:null,responseBody:null};
  httpCapture.getStore()?.push(exchange);
  let release:(()=>void)|undefined;
  const check=()=>{if(deadline!==undefined&&clock.monoMs()>=deadline)controller.abort(new Error(`CCXT 请求整体截止已到达：${identity.endpoint}`));controller.signal.throwIfAborted();};
  const validateRequest=()=>{
   assertCcxtRequestEnvironment(options.exchangeId,options.environment??'production',input,init);
   const method=(init?.method??request?.method??'GET').toUpperCase();
   if(options.owner==='RISK'&&method!=='GET')throw new Error(`风险请求 method 检查失败：期望 GET，实际 ${method}`);
  };
  try{
   check();validateRequest();
   release=await control.acquire(identity,controller.signal);check();
   validateRequest();
   exchange.sent=true;
   const response=await transport(input,{...init,redirect:'error',signal:controller.signal});
   exchange.status=response.status;
   if(response.status===429)control.rateLimited(identity,response.headers.get('retry-after'));
   const body=await response.text();exchange.responseBody=body;check();
   if(response.status!==429){try{const parsed=JSON.parse(body) as {code?:unknown};if(options.exchangeId==='okx'&&parsed.code==='50011')control.rateLimited(identity,response.headers.get('retry-after'));}catch{/* CCXT retains responsibility for response parsing and protocol errors. */}}
   return new Response([204,205,304].includes(response.status)?null:body,{status:response.status,statusText:response.statusText,headers:response.headers});
  }finally{
   timerStop.abort();if(timer)await timer;for(const signal of signals)signal.removeEventListener('abort',abort);release?.();
  }
 };
}
