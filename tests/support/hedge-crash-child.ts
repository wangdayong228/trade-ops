import { composeService, type ServiceComposition } from '../../src/main.js';
import type { OrderRequest, OrderSnapshot, OrderSubmissionReceipt } from '../../src/domain/types.js';
import type { CrashCheckpoint } from './durable-fake-order-ledger.js';
import { SYNTHETIC_DEMO_ENV } from './demo-environment.js';
import { loopGateways, LOOP_INPUT, LOOP_NOW } from './hedge-loop-fixture.js';

// Any dependency accidentally using un-injected fetch fails locally before network access.
globalThis.fetch=async()=>{throw new Error('un-injected fetch forbidden in crash fixture');};
const [path,checkpoint,phase,originalId]=process.argv.slice(2) as [string,CrashCheckpoint,'crash'|'recover',string?];
if(!path||!process.send)throw new Error('crash child requires a temporary path and IPC');
const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();let sequence=0;
function send(message:object){process.send!(message);}
function rpc<T>(method:'create'|'find'|'fetch',exchangeId:string,payload:object):Promise<T>{
 const call=++sequence;return new Promise((resolve,reject)=>{pending.set(call,{resolve:value=>resolve(value as T),reject});send({kind:'rpc',call,method,exchangeId,...payload});});
}
const freeze=()=>new Promise<never>(()=>{});
let service:ServiceComposition;let loopId=originalId??'';let checkpointSent=false;let accepted=0;
function facts(){return service.repository.getLoop(loopId);}
function report(){if(checkpointSent)return;checkpointSent=true;send({kind:'checkpoint',checkpoint,loopId,snapshot:facts()});}
const gateways=loopGateways();
for(const gateway of [gateways.spot,gateways.contract]){
 gateway.createOrder=async(request:OrderRequest)=>{
  if(phase==='crash'&&checkpoint==='planned'){report();return freeze();}
  const receipt=await rpc<OrderSubmissionReceipt>('create',gateway.exchangeId,{request});
  if(phase==='crash'&&checkpoint==='remote-accepted'){
   accepted++;if(accepted===2)report();return freeze();
  }
  return receipt;
 };
 gateway.findOrderByClientId=clientOrderId=>rpc<OrderSnapshot|null>('find',gateway.exchangeId,{clientOrderId});
 gateway.fetchOrder=exchangeOrderId=>rpc<OrderSnapshot>('fetch',gateway.exchangeId,{exchangeOrderId});
}
async function command(message:{kind:string;call:number;action:string}){
 if(message.action==='child')await service.coordinator.confirmAndExecute(facts().batches[0]!.strategy.id);
 else if(message.action==='advance')await service.hedgeLoopService.advance(loopId);
 else if(message.action!=='snapshot')throw new Error(`unknown crash fixture action: ${message.action}`);
 send({kind:'result',call:message.call,loopId,snapshot:facts()});
}
process.on('message',(raw:unknown)=>{
 const message=raw as {kind:string;call:number;ok:boolean;value:unknown;error:string;action:string};
 if(message.kind==='rpc-result'){
  const waiter=pending.get(message.call);if(!waiter)return;pending.delete(message.call);
  if(message.ok)waiter.resolve(message.value);else waiter.reject(new Error(message.error));
 }else if(message.kind==='command')void command(message).catch(error=>send({kind:'fatal',message:error instanceof Error?error.message:String(error)}));
});
try{
 service=composeService({env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:path},gatewayFactory:id=>id===gateways.spot.exchangeId?gateways.spot:gateways.contract,clock:()=>new Date(LOOP_NOW),logger:false});
 if(phase==='recover')send({kind:'ready',loopId,snapshot:facts()});
 else{
  loopId=(await service.hedgeLoopService.create(LOOP_INPUT)).loop.id;
  await service.hedgeLoopService.confirm(loopId);
  if(checkpoint==='authorized'){report();await freeze();}
  if(checkpoint==='child-hedged'){
   const execute=service.coordinator.confirmAndExecute.bind(service.coordinator);
   service.coordinator.confirmAndExecute=async id=>{await execute(id);if(service.repository.getStrategy(id).state==='HEDGED'){report();await freeze();}};
  }
  await service.hedgeLoopService.advance(loopId);
  if(checkpoint==='gtc-partial'){
   if(facts().batches[0]!.strategy.state!=='WAITING_HEDGE')throw new Error(`gtc-partial checkpoint expected WAITING_HEDGE, actual ${facts().batches[0]!.strategy.state}`);
   report();await freeze();
  }
  throw new Error(`checkpoint was not triggered: ${checkpoint}`);
 }
}catch(error){send({kind:'fatal',message:error instanceof Error?error.message:String(error)});process.exitCode=1;process.disconnect?.();}
