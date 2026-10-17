import type { RiskObservation } from '../position-risk/risk-observation.js';
import type { RiskPolicy } from '../position-risk/risk-policy.js';
import type { AlertState } from '../position-risk/risk-evaluator.js';
import type { AlertDetail,Page,PageQuery,RiskOverview,SourceAge } from './monitoring-records.js';
export interface MonitoringRepository {
 applyObservation(observation:RiskObservation,policy:RiskPolicy,gap?:MonitoringGap):void;
 applyCoverageTick(nowMs:number,ages:readonly SourceAge[]):void;
 resetForProcess():void;
 readOverview(query:PageQuery,nowMs:number):RiskOverview;
 readAlerts(query:PageQuery):Page<AlertState>;
 readAlert(id:string,query:PageQuery):AlertDetail|null;
}
export interface MonitoringGap { beganAtMs:number;endedAtMs:number;elapsedMs:number;evidence:unknown }
