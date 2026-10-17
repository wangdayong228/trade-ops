import { createTradeOpsError } from '../errors/trade-ops-error.js';
import { redactEvidenceText, isSensitiveKey } from '../errors/error-evidence.js';
import { evidenceRevision, orderQuantities, reportApplies, STATE_LABELS } from './hedge-monitoring-projection.js';
import type { HedgeMonitoring } from './hedge-monitoring.js';
import type { StrategyState } from '../domain/types.js';

export interface MonitoringQuery {limit?:string;cursor?:string;state?:string;hasAlert?:string;query?:string;active?:string;severity?:string;kind?:string}
function bad(field:string,expected:string,actual:string):never {
  throw createTradeOpsError({code:'REQUEST_FIELD_INVALID',phase:'request',subject:{type:'request',field},expected,actual});
}
function parameters(query:MonitoringQuery,keys:string[]) {
  for(const key of Object.keys(query)) if(!keys.includes(key))bad(key,'recognized query parameter','unsupported parameter');
  for(const [key,value] of Object.entries(query))if(typeof value!=='string'||value.length>4096)bad(key,'bounded query string',typeof value);
  const limit=query.limit===undefined?50:Number(query.limit);
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||query.limit!==undefined&&!/^[1-9]\d*$/.test(query.limit))bad('limit','integer 1..100',query.limit??'missing');
  if(query.query!==undefined&&query.query.length>100)bad('query','at most 100 characters',`length ${query.query.length}`);
  if(query.state!==undefined&&!Object.hasOwn(STATE_LABELS,query.state))bad('state','known strategy state',query.state);
  for(const key of ['active','hasAlert'] as const)if(query[key]!==undefined&&!['true','false'].includes(query[key]!))bad(key,'true/false',query[key]!);
  if(query.severity!==undefined&&!['WARNING','CRITICAL'].includes(query.severity))bad('severity','WARNING/CRITICAL',query.severity);
  return limit;
}
interface Cursor {version:1;scope:string;filter:string;upper:unknown;after:unknown}
function cursor(query:MonitoringQuery,scope:string):Cursor|null {
  if(!query.cursor)return null;
  try {
    if(!/^[A-Za-z0-9_-]+$/.test(query.cursor))throw new Error('encoding');
    const parsed=JSON.parse(Buffer.from(query.cursor,'base64url').toString()) as Cursor;
    if(parsed===null||typeof parsed!=='object'||parsed.version!==1||parsed.scope!==scope||parsed.filter!==filter(query))throw new Error('binding');
    return parsed;
  } catch {return bad('cursor','valid cursor bound to this route and filters','invalid encoding, shape or binding');}
}
function filter(query:MonitoringQuery):string {return JSON.stringify(Object.fromEntries(Object.entries(query).filter(([key])=>!['cursor','limit'].includes(key)).sort(([a],[b])=>a.localeCompare(b))));}
function encode(query:MonitoringQuery,scope:string,upper:unknown,after:unknown):string {
  return Buffer.from(JSON.stringify({version:1,scope,filter:filter(query),upper,after})).toString('base64url');
}
function tuple(value:unknown,length:number):Array<string|number> {
  if(!Array.isArray(value)||value.length!==length||value.some(v=>typeof v!=='string'&&typeof v!=='number'))bad('cursor','valid tuple','invalid boundary');
  return value as Array<string|number>;
}
export function publicMonitoringEvidence(value:unknown,secrets:readonly string[]=[]):unknown {
  if(typeof value==='string')return redactEvidenceText(value,secrets);
  if(Array.isArray(value))return value.map(v=>publicMonitoringEvidence(v,secrets));
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>key!=='stack')
    .map(([key,item])=>[key,isSensitiveKey(key)?'[Redacted]':publicMonitoringEvidence(item,secrets)]));
  return value;
}
export function notificationOverview(m:HedgeMonitoring) {
  const history=m.store.notifications(),current=history.filter(n=>n.supersededBy===null&&n.status!=='DELIVERED');
  return {...m.notificationHealth(),currentPending:current.filter(n=>n.status==='PENDING').length,sending:current.filter(n=>n.status==='SENDING').length,
    unknownRetry:current.filter(n=>n.status==='UNKNOWN').length,blocked:current.filter(n=>n.status==='BLOCKED').length,
    historicalUnknown:history.filter(n=>n.status==='UNKNOWN'&&n.supersededBy!==null).length,summaries:history.filter(n=>n.kind==='SUMMARY').length,
    oldestPendingAt:current.map(n=>n.firstPendingAt).sort()[0]??null,nextAttemptAt:current.filter(n=>['PENDING','UNKNOWN'].includes(n.status)).map(n=>n.nextAttemptAt).sort()[0]??null,
    failureCount:Math.max(0,...current.map(n=>n.failureCount)),lastDeliveredAt:history.filter(n=>n.status==='DELIVERED').map(n=>n.completedAt!).sort().at(-1)??null,
    lastFailure:history.filter(n=>n.diagnostic&&n.diagnostic.kind!=='ACCEPTED').at(-1)?.diagnostic??null};
}
export function monitoringDetail(m:HedgeMonitoring,id:string) {
  const strategy=m.repository.getStrategy(id),orders=m.repository.listOrders(id),snapshot=m.store.snapshot(id);
  const applicable=snapshot?.report?reportApplies(snapshot.report,strategy,orders):false;
  const integrityVerified=strategy.state==='HEDGED'&&applicable&&snapshot?.report?.complete===true&&snapshot.coverage==='CURRENT';
  const quantities=applicable?snapshot!.report!.quantities:orderQuantities(orders,false);
  const actions=m.currentActions(id).map(action=>({...action,elapsedMs:Math.max(0,Date.parse(m.clock())-Date.parse(action.startedAt))}));
  const report=snapshot?.report??null;
  const notifications=m.store.notifications().filter(n=>m.store.alerts('HEDGE').some(a=>a.id===n.alertId&&a.strategyId===id));
  return {generatedAt:m.clock(),strategyId:id,state:strategy.state,stateLabel:STATE_LABELS[strategy.state],mode:strategy.mode,symbol:strategy.symbol,
    spotExchangeId:strategy.spotExchangeId,contractExchangeId:strategy.contractExchangeId,createdAt:strategy.createdAt,updatedAt:strategy.updatedAt,
    targetBase:strategy.effectiveBaseQuantity,requestedBase:strategy.requestedBaseQuantity,failureCode:strategy.failureCode,preflightFailure:strategy.preflightFailure,
    stateSince:snapshot?.waitingSince??strategy.updatedAt,currentActions:actions,quantities,integrityVerified,reportApplicable:applicable,report,
    coverage:snapshot?.coverage??'GAP',lastCheckAt:snapshot?.lastCompleteCheckAt??null,lastProgressAt:snapshot?.lastProgressAt??null,guard:snapshot?.guard??null,
    orders:orders.map(o=>({id:o.id,role:o.role,exchangeId:o.exchangeId,clientOrderId:o.clientOrderId,exchangeOrderId:o.exchangeOrderId,
      request:o.request,snapshot:o.snapshot,status:o.status,submissionDisposition:o.submissionDisposition,submissionFailureCode:o.submissionFailureCode,createdAt:o.createdAt,updatedAt:o.updatedAt})),
    reconciliationProgress:{expected:orders.length,verified:new Set(report?.checks.filter(c=>c.check==='orderIdentity'&&c.status==='PASSED').map(c=>c.role)).size,
      running:actions.some(a=>a.step==='RECONCILING'),reportId:report?.id??null},
    alerts:m.store.alerts('HEDGE').filter(a=>a.strategyId===id),notificationHistory:notifications.slice(-50),health:m.health()};
}
export function monitoringList(m:HedgeMonitoring,query:MonitoringQuery) {
  const limit=parameters(query,['state','hasAlert','query','limit','cursor']),c=cursor(query,'tasks');
  const all=m.store.database.prepare('SELECT id,created_at FROM strategies ORDER BY created_at DESC,id DESC').all() as Array<{id:string;created_at:string}>;
  // Read only task/order projections. Event history is never read to calculate list counts.
  const rows=all.map(({id})=>monitoringDetail(m,id));
  const summary={total:rows.length,pending:rows.filter(r=>r.state==='PENDING_CONFIRMATION').length,executing:rows.filter(r=>r.state==='EXECUTING').length,
    waiting:rows.filter(r=>r.state==='WAITING_HEDGE').length,verified:rows.filter(r=>r.integrityVerified).length,needsAttention:rows.filter(r=>r.alerts.some(a=>a.active)||['FAILED','HEDGE_INCOMPLETE'].includes(r.state)).length};
  const upper=c?tuple(c.upper,2):rows[0]?[rows[0].createdAt,rows[0].strategyId]:null;
  const after=c?tuple(c.after,2):null;
  const before=(r:typeof rows[number],t:Array<string|number>,equal:boolean)=>r.createdAt<t[0]!||(r.createdAt===t[0]&&(equal?r.strategyId<=t[1]!:r.strategyId<t[1]!));
  const filtered=rows.filter(r=>(!query.state||r.state===query.state)&&(!query.hasAlert||r.alerts.some(a=>a.active)===(query.hasAlert==='true'))&&
    (!query.query||`${r.strategyId} ${r.symbol}`.toLowerCase().includes(query.query.toLowerCase()))&&(!upper||before(r,upper,true))&&(!after||before(r,after,false)));
  const items=filtered.slice(0,limit).map(r=>({strategyId:r.strategyId,state:r.state,stateLabel:r.stateLabel,mode:r.mode,symbol:r.symbol,spotExchangeId:r.spotExchangeId,
    contractExchangeId:r.contractExchangeId,createdAt:r.createdAt,currentActions:r.currentActions,quantities:r.quantities,integrityVerified:r.integrityVerified,
    reportApplicable:r.reportApplicable,reportResult:r.report?.result??null,lastCheckAt:r.lastCheckAt,alertCount:r.alerts.filter(a=>a.active).length}));
  const last=items.at(-1);
  return {generatedAt:m.clock(),health:m.health(),notifications:notificationOverview(m),policy:m.policy,summary,items,
    nextCursor:filtered.length>limit&&last?encode(query,'tasks',upper,[last.createdAt,last.strategyId]):null};
}
export function monitoringEvents(m:HedgeMonitoring,id:string,query:MonitoringQuery) {
  m.repository.getStrategy(id);
  const limit=parameters(query,['limit','cursor','kind']),scope=`events:${id}`,c=cursor(query,scope);
  const upper=c?tuple(c.upper,2):[
    (m.store.database.prepare('SELECT coalesce(max(id),0) AS n FROM hedge_monitoring_events').get() as {n:number}).n,
    (m.store.database.prepare('SELECT coalesce(max(id),0) AS n FROM order_events').get() as {n:number}).n];
  const after=c?tuple(c.after,3):null;
  const args:unknown[]=[id,upper[0],id,upper[1]];
  let where='';
  if(query.kind){where+=' AND kind=?';args.push(query.kind);}
  if(after){where+=' AND (recordedAt,source,id)<(?,?,?)';args.push(...after);}
  args.push(limit+1);
  const rows=m.store.database.prepare(`SELECT * FROM (
    SELECT 'monitoring' AS source,id,occurred_at AS recordedAt,kind,evidence_json AS evidence FROM hedge_monitoring_events WHERE strategy_id=? AND id<=?
    UNION ALL SELECT 'order' AS source,e.id,e.recorded_at AS recordedAt,'order_snapshot' AS kind,e.snapshot_json AS evidence
    FROM order_events e JOIN strategy_orders o ON o.id=e.strategy_order_id WHERE o.strategy_id=? AND e.id<=?
  ) WHERE 1=1 ${where} ORDER BY recordedAt DESC,source DESC,id DESC LIMIT ?`).all(...args) as Array<{source:string;id:number;recordedAt:string;kind:string;evidence:string}>;
  const items=rows.slice(0,limit).map(r=>({...r,evidence:JSON.parse(r.evidence)})),last=items.at(-1);
  return {generatedAt:m.clock(),items,nextCursor:rows.length>limit&&last?encode(query,scope,upper,[last.recordedAt,last.source,last.id]):null};
}
export function monitoringAlerts(m:HedgeMonitoring,query:MonitoringQuery) {
  const limit=parameters(query,['active','severity','limit','cursor']),c=cursor(query,'alerts'),all=m.store.alerts('HEDGE').sort((a,b)=>b.firstSeenAt.localeCompare(a.firstSeenAt)||b.id.localeCompare(a.id));
  const upper=c?tuple(c.upper,2):all[0]?[all[0].firstSeenAt,all[0].id]:null,after=c?tuple(c.after,2):null;
  const before=(r:typeof all[number],t:Array<string|number>,equal:boolean)=>r.firstSeenAt<t[0]!||(r.firstSeenAt===t[0]&&(equal?r.id<=t[1]!:r.id<t[1]!));
  const selected=all.filter(a=>(query.active===undefined||a.active===(query.active==='true'))&&(!query.severity||a.severity===query.severity)&&(!upper||before(a,upper,true))&&(!after||before(a,after,false)));
  const items=selected.slice(0,limit).map(a=>({...a,notifications:m.store.notifications(a.id).slice(-50)})),last=items.at(-1);
  return {generatedAt:m.clock(),health:m.health(),counts:{active:all.filter(a=>a.active).length,critical:all.filter(a=>a.active&&a.severity==='CRITICAL').length,recovered:all.filter(a=>!a.active).length},items,
    nextCursor:selected.length>limit&&last?encode(query,'alerts',upper,[last.firstSeenAt,last.id]):null};
}
