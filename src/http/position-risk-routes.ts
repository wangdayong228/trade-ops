import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import type { MonitoringRepository } from '../monitoring/monitoring-repository.js';
import type { PageQuery } from '../monitoring/monitoring-records.js';
import { publicMonitoringEvidence } from '../monitoring/hedge-monitoring-read-model.js';
import { RiskQueryError } from '../monitoring/monitoring-records.js';
type SendError=(request:FastifyRequest,reply:FastifyReply,status:number,error:unknown)=>unknown;
export function registerPositionRiskRoutes(app:FastifyInstance,repository:MonitoringRepository|undefined,nowMs:()=>number=Date.now,sendError?:SendError,secretProvider:()=>readonly string[]=()=>[]):void {
 const read=(operation:(request:FastifyRequest,query:PageQuery)=>unknown)=>async(request:FastifyRequest,reply:FastifyReply)=>{
  try {
   const query=parseQuery(request.query);
   if(!repository)throw new Error('持仓风险存储不可用：本次服务未装配监控仓储');
   const result=operation(request,query);
   if(result===null)return reply.code(404).send({message:'报警不存在',id:(request.params as {id:string}).id});
   return publicMonitoringEvidence(result,secretProvider());
  }catch(error){
   const status=error instanceof RiskQueryError?400:503;
   if(sendError)return sendError(request,reply,status,error);
   throw error;
  }
 };
 app.get('/api/position-risk',read((_request,query)=>repository!.readOverview(query,nowMs())));
 app.get('/api/position-risk/alerts',read((_request,query)=>repository!.readAlerts(query)));
 app.get('/api/position-risk/alerts/:id',read((request,query)=>repository!.readAlert((request.params as {id:string}).id,query)));
}
function parseQuery(value:unknown):PageQuery {
 const q=value as Record<string,unknown>;
 for(const key of Object.keys(q))if(!['accountAlias','active','limit','cursor','notificationCursor'].includes(key))throw new RiskQueryError(`风险查询字段检查失败：期望 accountAlias/active/limit/cursor/notificationCursor，实际 ${key}`);
 if(q.limit!==undefined&&(typeof q.limit!=='string'||! /^(?:[1-9]|[1-9]\d|100)$/.test(q.limit)))throw new RiskQueryError(`风险 limit 检查失败：期望整数 1—100，实际 ${JSON.stringify(q.limit)}`);
 if(q.active!==undefined&&q.active!=='true'&&q.active!=='false')throw new RiskQueryError(`风险 active 检查失败：期望 true/false，实际 ${JSON.stringify(q.active)}`);
 for(const field of ['accountAlias','cursor','notificationCursor'])if(q[field]!==undefined&&(typeof q[field]!=='string'||(q[field] as string).length===0||(q[field] as string).length>8192))throw new RiskQueryError(`风险 ${field} 检查失败：期望非空字符串且 <=8192 字符，实际类型 ${typeof q[field]}`);
 return {limit:Number(q.limit??50),...q.accountAlias===undefined?{}:{accountAlias:q.accountAlias as string},...q.active===undefined?{}:{active:q.active==='true'},...q.cursor===undefined?{}:{cursor:q.cursor as string},...q.notificationCursor===undefined?{}:{notificationCursor:q.notificationCursor as string}};
}
