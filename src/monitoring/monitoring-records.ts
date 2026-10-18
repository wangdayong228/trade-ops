export class RiskQueryError extends Error {}
import type { RiskObservation, RiskExchangeId, RiskPart, RiskSubject } from '../position-risk/risk-observation.js';
import type { AlertState } from '../position-risk/risk-evaluator.js';
import type { RiskPolicy } from '../position-risk/risk-policy.js';
import { decimalText, record, RISK_RULES } from '../position-risk/risk-observation.js';
export interface PageQuery { accountAlias?:string;active?:boolean;cursor?:string;notificationCursor?:string;limit:number }
export interface Page<T> {items:readonly T[];nextCursor:string|null}
export interface SourceAge {
 exchangeId:RiskExchangeId;accountAlias:string;part:RiskPart;
 /** Time since the last fully valid source result; controls completeness gaps. */
 ageMs:number|null;awaitingRefresh:boolean;
 /** Parsed response age for individually valid metrics; null means never received. */
 responseAgeMs?:number|null;
}
export interface ChannelView {
 state:'NOT_CONFIGURED'|'READY'|'COOLING_DOWN'|'BLOCKED'|'STORAGE_UNAVAILABLE';pendingCount:number;retryUnknownCount:number;
 historicalUnknownCount:number;lastAcceptedAtMs:number|null;oldestPendingAtMs:number|null;nextAttemptAtMs:number|null;
}
export interface RiskOverview {
 monitor?:Readonly<Record<string,unknown>>;
 serverTimeMs:number;supportedScope:readonly string[];policy:RiskPolicy;enabled:boolean;
 accounts:readonly {accountAlias:string;sourceStates:RiskObservation['sourceStates'];stale:boolean}[];
 summary:{activeAlerts:number;criticalAlerts:number;coverageGaps:number};
 pools:Page<RiskSubject>;positions:Page<RiskSubject>;channel:ChannelView;
}
export interface MonitoringEvent {id:number;kind:string;observedAtMs:number;evidence:Readonly<Record<string,unknown>>}
export interface NotificationView {id:string;state:'PENDING'|'SENDING'|'DELIVERED'|'UNKNOWN'|'BLOCKED';supersededBy:string|null;attempts:number;firstQueuedAtMs:number;nextAttemptAtMs:number|null;lastEvidence:unknown}
export interface AlertDetail {alert:AlertState;events:Page<MonitoringEvent>;notifications:Page<NotificationView>;eventUpperBound:number}

export function requireRecord(value:unknown,context:string):Record<string,unknown> {
 const result=record(value);if(!result)throw new Error(`${context} 完整性检查失败：期望对象，实际 ${typeof value}`);return result;
}
export function requireValue(pass:boolean,field:string,expected:string,actual:unknown):void {
 if(!pass)throw new Error(`${field} 完整性检查失败：期望 ${expected}，实际 ${JSON.stringify(actual)}`);
}
function enumValue(value:unknown,field:string,values:readonly unknown[]):void {requireValue(values.includes(value),field,values.join('/'),value);}
function timestamp(value:unknown,field:string):void {requireValue(Number.isSafeInteger(value)&&Number(value)>=0,field,'非负安全整数毫秒',value);}
function text(value:unknown,field:string):void {requireValue(typeof value==='string'&&value.length>0,field,'非空字符串',value);}
export function validateRiskMetric(value:unknown):RiskSubject['metrics'][number] {
 const m=requireRecord(value,'metric');enumValue(m.ruleId,'metric.ruleId',RISK_RULES);
 enumValue(m.state,'metric.state',['VALID','UNAVAILABLE','NOT_APPLICABLE','UNSUPPORTED','INVALID']);
 enumValue(m.unit,'metric.unit',['ratio','rank','level']);text(m.sourceField,'metric.sourceField');
 requireValue(m.rawValue===null||decimalText(m.rawValue)!==null,'metric.rawValue','十进制字符串/null',m.rawValue);
 for(const field of ['observedAtMs','requestStartedAtMs','requestFinishedAtMs'])timestamp(m[field],`metric.${field}`);
 requireValue(m.remoteUpdatedAtMs===null||Number.isSafeInteger(m.remoteUpdatedAtMs),'metric.remoteUpdatedAtMs','毫秒/null',m.remoteUpdatedAtMs);
 requireValue(m.reason===null||typeof m.reason==='string','metric.reason','文本/null',m.reason);
 const {ruleId,state,rawValue,sourceField,unit,observedAtMs,reason,requestStartedAtMs,requestFinishedAtMs,remoteUpdatedAtMs}=m;
 return {ruleId,state,rawValue,sourceField,unit,observedAtMs,reason,requestStartedAtMs,requestFinishedAtMs,remoteUpdatedAtMs} as unknown as RiskSubject['metrics'][number];
}
export function validateRiskSubject(value:unknown):RiskSubject {
 const s=requireRecord(value,'subject');for(const k of ['key','accountAlias','product','marginCoin','mode'])text(s[k],`subject.${k}`);
 enumValue(s.scope,'subject.scope',['POOL','POSITION']);enumValue(s.exchangeId,'subject.exchangeId',['bitget','okx']);
 enumValue(s.side,'subject.side',['long','short',null]);enumValue(s.quantityUnit,'subject.quantityUnit',['base','contracts',null]);
 for(const k of ['quantity','markPrice','liquidationPrice'])requireValue(s[k]===null||decimalText(s[k])!==null,`subject.${k}`,'十进制字符串/null',s[k]);
 requireValue(s.symbol===null||typeof s.symbol==='string','subject.symbol','文本/null',s.symbol);
 requireValue(Array.isArray(s.metrics),'subject.metrics','数组',s.metrics);
 const {key,scope,exchangeId,accountAlias,product,symbol,marginCoin,mode,side,quantity,quantityUnit,markPrice,liquidationPrice}=s;
 return {key,scope,exchangeId,accountAlias,product,symbol,marginCoin,mode,side,quantity,quantityUnit,markPrice,liquidationPrice,metrics:(s.metrics as unknown[]).map(validateRiskMetric)} as RiskSubject;
}
export function validateRiskObservation(value:unknown):RiskObservation {
 const o=requireRecord(value,'observation');enumValue(o.exchangeId,'observation.exchangeId',['bitget','okx']);text(o.accountAlias,'observation.accountAlias');
 timestamp(o.generation,'observation.generation');timestamp(o.observedAtMs,'observation.observedAtMs');
 requireValue(typeof o.completePositions==='boolean','observation.completePositions','boolean',o.completePositions);
 requireValue(o.accountMode===null||typeof o.accountMode==='string','observation.accountMode','模式字符串/null',o.accountMode);
 requireValue(Array.isArray(o.subjects)&&Array.isArray(o.sourceStates),'observation.sources','数组',typeof o.sourceStates);
 const subjects=(o.subjects as unknown[]).map(validateRiskSubject);
 for(const subject of subjects){requireValue(subject.exchangeId===o.exchangeId,'subject.exchangeId',String(o.exchangeId),subject.exchangeId);requireValue(subject.accountAlias===o.accountAlias,'subject.accountAlias',String(o.accountAlias),subject.accountAlias);}
 const sourceStates=(o.sourceStates as unknown[]).map(v=>{
  const s=requireRecord(v,'source');enumValue(s.part,'source.part',['settings','positions','pools','adl']);enumValue(s.state,'source.state',['VALID','UNAVAILABLE','NOT_APPLICABLE','UNSUPPORTED','INVALID']);
  if(s.lastSuccessAtMs!==null)timestamp(s.lastSuccessAtMs,'source.lastSuccessAtMs');
  requireValue(s.reason===null||typeof s.reason==='string','source.reason','文本/null',s.reason);
  return {part:s.part,state:s.state,lastSuccessAtMs:s.lastSuccessAtMs,reason:s.reason};
 });
 return {exchangeId:o.exchangeId,accountAlias:o.accountAlias,generation:o.generation,observedAtMs:o.observedAtMs,accountMode:o.accountMode,completePositions:o.completePositions,subjects,sourceStates} as RiskObservation;
}
export function validateRiskAlert(value:unknown):AlertState {
 const a=requireRecord(value,'risk alert');enumValue(a.sourceKind,'alert.sourceKind',['POSITION_RISK']);enumValue(a.ruleId,'alert.ruleId',[...RISK_RULES,'COVERAGE']);
 enumValue(a.exchangeId,'alert.exchangeId',['bitget','okx']);enumValue(a.subjectScope,'alert.subjectScope',['POSITION','POOL','SOURCE']);
 for(const k of ['id','businessKey','subjectKey','accountAlias'])text(a[k],`alert.${k}`);
 for(const k of ['revision','firstSeenAtMs','lastObservedAtMs','recoveryCount','lastGeneration'])timestamp(a[k],`alert.${k}`);
 requireValue(typeof a.active==='boolean','alert.active','boolean',a.active);
 enumValue(a.severity,'alert.severity',['WARNING','CRITICAL']);enumValue(a.highestSeverity,'alert.highestSeverity',['WARNING','CRITICAL']);
 enumValue(a.recoveryTarget,'alert.recoveryTarget',[null,'DOWNGRADE','CLEAR','NO_ESTIMATED_LIQUIDATION','POSITION_ABSENT']);
 enumValue(a.endReason,'alert.endReason',[null,'THRESHOLD_CLEAR','NO_ESTIMATED_LIQUIDATION','POSITION_ABSENT']);
 const evidence=requireRecord(a.evidence,'alert.evidence');
 let projected:Record<string,unknown>;
 if(a.ruleId==='COVERAGE'){
  enumValue(evidence.part,'coverage.part',['settings','positions','pools','adl']);
  projected={part:evidence.part,reason:evidence.reason,currentValidity:evidence.currentValidity,ageMs:evidence.ageMs??null,policyVersion:evidence.policyVersion??null};
 }else{
  const metric=validateRiskMetric(evidence.metric),subject=validateRiskSubject(evidence.subject);
  for(const field of ['key','exchangeId','accountAlias','scope'] as const){const expected=field==='key'?a.subjectKey:field==='scope'?a.subjectScope:a[field];requireValue(subject[field]===expected,`alert.subject.${field}`,String(expected),subject[field]);}
  requireValue(metric.ruleId===a.ruleId,'alert.metric.ruleId',String(a.ruleId),metric.ruleId);
  const trusted=evidence.lastTrusted===null?null:requireRecord(evidence.lastTrusted,'alert.lastTrusted');
  text(evidence.policyVersion,'alert.policyVersion');
  const thresholds=requireRecord(evidence.thresholds,'alert.thresholds');
  const selectedThresholds:Record<string,string>={};
  for(const field of ['warning','critical','downgrade','clear']){requireValue(decimalText(thresholds[field])!==null,`alert.thresholds.${field}`,'有限十进制字符串',thresholds[field]);selectedThresholds[field]=thresholds[field] as string;}
  projected={subject,metric,policyVersion:evidence.policyVersion,thresholds:selectedThresholds,accountMode:evidence.accountMode,currentValidity:evidence.currentValidity,
   lastTrusted:trusted?{subject:validateRiskSubject(trusted.subject),metric:validateRiskMetric(trusted.metric)}:null};
 }
 enumValue(evidence.currentValidity,'alert.currentValidity',['CURRENT','VALID','UNAVAILABLE','NOT_APPLICABLE','UNSUPPORTED','INVALID','UNVERIFIED','STALE']);
 for(const field of ['previousInstanceId','policyChangedFrom']) {
  requireValue(evidence[field]===undefined||evidence[field]===null||typeof evidence[field]==='string',`alert.${field}`,'字符串/null',evidence[field]);
  if(evidence[field]!==undefined)projected[field]=evidence[field];
 }
 const {id,sourceKind,businessKey,ruleId,subjectKey,subjectScope,exchangeId,accountAlias,revision,active,severity,highestSeverity,firstSeenAtMs,lastObservedAtMs,recoveryCount,lastGeneration,recoveryTarget,endReason}=a;
 return {id,sourceKind,businessKey,ruleId,subjectKey,subjectScope,exchangeId,accountAlias,revision,active,severity,highestSeverity,firstSeenAtMs,lastObservedAtMs,recoveryCount,lastGeneration,recoveryTarget,endReason,evidence:projected} as AlertState;
}
