import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { RiskExchangeId, RiskMetric, RiskObservation, RiskRuleId, RiskSubject } from './risk-observation.js';
import type { RiskPolicy, RiskSeverity } from './risk-policy.js';
export type EndReason = 'THRESHOLD_CLEAR' | 'NO_ESTIMATED_LIQUIDATION' | 'POSITION_ABSENT';
export interface AlertState {
  id:string; sourceKind:'POSITION_RISK'; businessKey:string; ruleId:RiskRuleId|'COVERAGE';
  subjectKey:string; subjectScope:'POOL'|'POSITION'|'SOURCE'; exchangeId:RiskExchangeId; accountAlias:string;
  revision:number; active:boolean; severity:RiskSeverity; highestSeverity:RiskSeverity;
  firstSeenAtMs:number; lastObservedAtMs:number; recoveryCount:number; lastGeneration:number;
  recoveryTarget:'DOWNGRADE'|'CLEAR'|'NO_ESTIMATED_LIQUIDATION'|'POSITION_ABSENT'|null;
  endReason:EndReason|null; evidence:Readonly<Record<string,unknown>>;
}
export interface AlertTransition {
  businessKey:string;kind:'OPEN'|'UPDATE'|'UPGRADE'|'DOWNGRADE'|'END';state:AlertState;endReason:EndReason|null;
}
export function evaluateRisk(previous: readonly AlertState[], observation: RiskObservation, policy: RiskPolicy): readonly AlertTransition[] {
  const transitions: AlertTransition[] = [];
  const remaining = new Map(previous.filter(s => s.active && s.exchangeId === observation.exchangeId && s.accountAlias === observation.accountAlias && s.ruleId !== 'COVERAGE').map(s => [s.businessKey,s]));
  for (const subject of observation.subjects) for (const metric of subject.metrics) {
    const key = JSON.stringify(['POSITION_RISK',observation.exchangeId,observation.accountAlias,metric.ruleId,subject.key]);
    const old = remaining.get(key);
    remaining.delete(key);
    if (old && observation.generation <= old.lastGeneration) continue;
    const modeMatches = observation.accountMode !== null && (!old || compatibleMode(old,observation));
    const fresh = observation.observedAtMs - metric.requestFinishedAtMs < 30_000 && observation.observedAtMs >= metric.requestFinishedAtMs;
    const valid = metric.state === 'VALID' && fresh && modeMatches;
    const evidence = {
      subject, metric, policyVersion:policy.version, thresholds:policy.rules[metric.ruleId],
      previousInstanceId:old?.evidence.previousInstanceId??null,
      policyChangedFrom:old&&old.evidence.policyVersion!==policy.version?old.evidence.policyVersion:old?.evidence.policyChangedFrom??null,
      accountMode:observation.accountMode??old?.evidence.accountMode??null, currentValidity:valid ? 'CURRENT' : fresh && modeMatches ? metric.state : 'UNVERIFIED',
      lastTrusted: valid ? {subject,metric} : old?.evidence.lastTrusted ?? null
    };
    const compare = (threshold:string) => compareMetric(subject,metric,threshold);
    const limits = policy.rules[metric.ruleId];
    const lowerDanger = metric.ruleId === 'OKX_MARGIN';
    const hit = (threshold:string) => lowerDanger ? compare(threshold) <= 0 : compare(threshold) >= 0;
    const severity = valid ? hit(limits.critical) ? 'CRITICAL' : hit(limits.warning) ? 'WARNING' : null : null;
    if (!old) {
      if (severity === null) continue;
      const id = `risk-${createHash('sha256').update(JSON.stringify([key,observation.generation,observation.observedAtMs])).digest('hex')}`;
      const state:AlertState={id,sourceKind:'POSITION_RISK',businessKey:key,ruleId:metric.ruleId,subjectKey:subject.key,subjectScope:subject.scope,exchangeId:subject.exchangeId,accountAlias:subject.accountAlias,revision:1,active:true,severity,highestSeverity:severity,firstSeenAtMs:observation.observedAtMs,lastObservedAtMs:observation.observedAtMs,recoveryCount:0,lastGeneration:observation.generation,recoveryTarget:null,endReason:null,evidence};
      transitions.push({businessKey:key,kind:'OPEN',state,endReason:null});continue;
    }
    let target:AlertState['recoveryTarget']=null;
    if (valid) {
      const clear = metric.ruleId === 'OKX_ADL' ? compare(limits.clear)<=0 : lowerDanger ? compare(limits.clear)>0 : compare(limits.clear)<0;
      const downgrade = metric.ruleId === 'OKX_ADL' ? compare(limits.downgrade)<=0 : lowerDanger ? compare(limits.downgrade)>0 : compare(limits.downgrade)<0;
      if(clear) target='CLEAR'; else if(old.severity==='CRITICAL'&&downgrade) target='DOWNGRADE';
    } else if (fresh && modeMatches && subject.exchangeId==='bitget' && metric.ruleId==='LIQUIDATION' && metric.state==='NOT_APPLICABLE') target='NO_ESTIMATED_LIQUIDATION';
    const transition=advance(old,observation,evidence,target,severity);
    transitions.push(transition);
  }
  for (const old of remaining.values()) {
    if (observation.generation <= old.lastGeneration) continue;
    const absent = old.subjectScope === 'POSITION' && observation.completePositions && compatibleMode(old,observation);
    transitions.push(advance(old,observation,{...old.evidence,currentValidity:'UNVERIFIED'},absent?'POSITION_ABSENT':null,null));
  }
  return transitions;
}

export function compatibleMode(old:AlertState,observation:RiskObservation):boolean {
  return observation.accountMode !== null && (old.evidence.accountMode === observation.accountMode || observation.exchangeId==='bitget' && observation.accountMode==='single/empty' && typeof old.evidence.accountMode==='string' && old.evidence.accountMode.startsWith('single/'));
}

function compareMetric(subject:RiskSubject,metric:RiskMetric,threshold:string):number {
  const inputs = [metric.rawValue ?? '0',threshold,subject.markPrice ?? '0',subject.liquidationPrice ?? '0'];
  const Exact = Decimal.clone({precision:inputs.reduce((n,s)=>n+s.length,20),rounding:Decimal.ROUND_DOWN});
  if (metric.ruleId !== 'LIQUIDATION') return new Exact(metric.rawValue!).cmp(threshold);
  const numerator = subject.side === 'long' ? subject.liquidationPrice! : subject.markPrice!;
  const denominator = subject.side === 'long' ? subject.markPrice! : subject.liquidationPrice!;
  return new Exact(numerator).cmp(new Exact(denominator).mul(threshold));
}

function advance(old:AlertState, observation:RiskObservation,evidence:AlertState['evidence'],target:AlertState['recoveryTarget'],severity:RiskSeverity|null):AlertTransition {
  const recoveryCount = target === null ? 0 : target === old.recoveryTarget && evidence.policyVersion === old.evidence.policyVersion && observation.generation === old.lastGeneration+1 ? old.recoveryCount+1 : 1;
  const state:AlertState={...old,evidence,lastObservedAtMs:observation.observedAtMs,lastGeneration:observation.generation,recoveryCount,recoveryTarget:target};
  let kind:AlertTransition['kind']='UPDATE';
  if (severity === 'CRITICAL' && old.severity === 'WARNING') {kind='UPGRADE';state.severity='CRITICAL';state.highestSeverity='CRITICAL';state.recoveryCount=0;state.recoveryTarget=null;}
  else if (recoveryCount >= 2) {
    state.recoveryCount=0;state.recoveryTarget=null;
    if (target === 'DOWNGRADE') {kind='DOWNGRADE';state.severity='WARNING';}
    else {kind='END';state.active=false;state.endReason=target==='CLEAR'?'THRESHOLD_CLEAR':target as EndReason;}
  }
  const changed = kind !== 'UPDATE' || factSignature(old.evidence) !== factSignature(evidence);
  if(changed)state.revision++;
  return {businessKey:old.businessKey,kind,state,endReason:state.endReason};
}

function factSignature(evidence:AlertState['evidence']):string {
  const subject=evidence.subject as RiskSubject|undefined,metric=evidence.metric as RiskMetric|undefined;
  return JSON.stringify({validity:evidence.currentValidity,policyVersion:evidence.policyVersion,mode:evidence.accountMode,
    rawValue:metric?.rawValue,metricState:metric?.state,markPrice:subject?.markPrice,liquidationPrice:subject?.liquidationPrice,quantity:subject?.quantity});
}
