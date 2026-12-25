import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDurableFakeOrderLedger } from '../support/durable-fake-order-ledger.js';
import type { OrderRequest } from '../../src/domain/types.js';
const REQUEST:OrderRequest={symbol:'BTC/USDT',kind:'spot',side:'buy',type:'market',baseQuantity:'1',clientOrderId:'synthetic-client'};

test('durable remote ledger survives reopen and records a rejected duplicate attempt',t=>{
 const dir=mkdtempSync(join(tmpdir(),'durable-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'remote.sqlite');
 let ledger=openDurableFakeOrderLedger(path);t.after(()=>ledger.close());
 const receipt=ledger.create('okx',REQUEST);assert.notEqual(receipt.exchangeOrderId,REQUEST.clientOrderId);
 assert.throws(()=>ledger.create('okx',REQUEST),/duplicate.*synthetic-client/);assert.equal(ledger.attempts().length,2);assert.equal(ledger.snapshots().length,1);
 ledger.close();ledger=openDurableFakeOrderLedger(path);assert.equal(ledger.attempts().length,2);assert.equal(ledger.find('okx',REQUEST.clientOrderId)?.exchangeOrderId,receipt.exchangeOrderId);
 assert.equal(ledger.find('bitget',REQUEST.clientOrderId),null);
});

import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import type { CrashCheckpoint, DurableFakeOrderLedger } from '../support/durable-fake-order-ledger.js';
import type { HedgeLoopSnapshot } from '../../src/storage/hedge-loop-repository.js';
import type { OrderSnapshot } from '../../src/domain/types.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';

type ChildMessage={kind:string;call?:number;checkpoint?:CrashCheckpoint;loopId:string;snapshot:HedgeLoopSnapshot;message?:string};
function childHarness(path:string,checkpoint:CrashCheckpoint,phase:'crash'|'recover',ledger:DurableFakeOrderLedger,originalId?:string){
 const child=spawn(process.execPath,[fileURLToPath(new URL('../support/hedge-crash-child.js',import.meta.url)),path,checkpoint,phase,...originalId?[originalId]:[]],{env:{TZ:'UTC'},stdio:['ignore','pipe','pipe','ipc']});
 const queries:{method:string;id:string}[]=[];
 const queue:ChildMessage[]=[];let notify:(()=>void)|undefined;let stderr='';let fatal:Error|undefined;
 child.stderr!.on('data',chunk=>{stderr+=String(chunk);});
 child.on('message',(raw:unknown)=>{
  const message=raw as ChildMessage & {method:string;exchangeId:'bitget'|'okx';request:OrderRequest;clientOrderId:string;exchangeOrderId:string};
  if(message.kind==='rpc'){
   try{
    let value:unknown;
    if(message.method==='create'){
     value=ledger.create(message.exchangeId,message.request);
     if(checkpoint==='child-hedged'&&phase==='crash'&&message.request.timeInForce==='GTC'){
      const snapshot=ledger.find(message.exchangeId,message.request.clientOrderId)!;
      ledger.updateSnapshot({...snapshot,filledBaseQuantity:'0.4',remainingBaseQuantity:'0',status:'closed'} as OrderSnapshot);
     }
    }else if(message.method==='find'){queries.push({method:'find',id:message.clientOrderId});value=ledger.find(message.exchangeId,message.clientOrderId);}
    else{
     queries.push({method:'fetch',id:message.exchangeOrderId});
     value=ledger.snapshots().find(s=>s.exchangeId===message.exchangeId&&s.exchangeOrderId===message.exchangeOrderId);
     if(!value)throw new Error(`fake original order not found: ${message.exchangeOrderId}`);
    }
    child.send({kind:'rpc-result',call:message.call,ok:true,value});
   }catch(error){fatal=error as Error;child.send({kind:'rpc-result',call:message.call,ok:false,error:fatal.message});notify?.();}
  }else{queue.push(message);notify?.();}
 });
 child.on('error',error=>{fatal=error;notify?.();});
 child.on('exit',()=>notify?.());
 async function wait(kind:string,call?:number):Promise<ChildMessage>{
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([
   new Promise<ChildMessage>((resolve,reject)=>{
    const check=()=>{
     if(fatal){reject(fatal);return;}
     const index=queue.findIndex(m=>m.kind==='fatal'||m.kind===kind&&(call===undefined||m.call===call));
     if(index>=0){const message=queue.splice(index,1)[0]!;if(message.kind==='fatal')reject(new Error(message.message));else resolve(message);return;}
     if(child.exitCode!==null||child.signalCode!==null){reject(new Error(`child exited before ${kind}: code=${child.exitCode}, signal=${child.signalCode}; ${stderr}`));return;}
     notify=check;
    };check();
   }),
   new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error(`checkpoint/result timeout: ${checkpoint}/${kind}; ${stderr}`)),5000);})
  ]);}finally{if(timeout)clearTimeout(timeout);notify=undefined;}
 }
 let sequence=0;
 return {child,wait,queries,async command(action:'child'|'advance'|'snapshot'){const call=++sequence;const result=wait('result',call);child.send({kind:'command',call,action});return result;}};
}
async function killAndWait(child:ChildProcess){
 if(child.exitCode!==null||child.signalCode!==null)return;
 let timeout:ReturnType<typeof setTimeout>|undefined;
 const exited=once(child,'exit');child.kill('SIGKILL');
 try{const [code,signal]=await Promise.race([exited,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error('child SIGKILL exit timeout')),5000);})]);assert.equal(code,null);assert.equal(signal,'SIGKILL');}
 finally{if(timeout)clearTimeout(timeout);}
}
const localIds=(snapshot:HedgeLoopSnapshot)=>snapshot.batches[0]!.orders.map(o=>o.clientOrderId).sort();
for(const checkpoint of ['authorized','planned','remote-accepted','gtc-partial','child-hedged'] as const)test(`real SIGKILL at ${checkpoint} preserves original IDs and allows no replacement submissions`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),`hedge-crash-${checkpoint}-`));
 const ledger=openDurableFakeOrderLedger(join(dir,'remote.sqlite'));const path=join(dir,'business.sqlite');
 const children:ChildProcess[]=[];
 t.after(async()=>{for(const child of children)await killAndWait(child);ledger.close();rmSync(dir,{recursive:true,force:true});});
 const first=childHarness(path,checkpoint,'crash',ledger);children.push(first.child);
 const reached=await first.wait('checkpoint');assert.equal(reached.checkpoint,checkpoint);assert.equal(reached.snapshot.batches.length,1);
 const expected=checkpoint==='authorized'||checkpoint==='planned'?0:checkpoint==='remote-accepted'?2:3;
 assert.equal(ledger.attempts().length,expected);assert.equal(ledger.snapshots().length,expected);
 const beforeIds=localIds(reached.snapshot);const beforeRemote=ledger.snapshots().map(s=>s.exchangeOrderId).sort();
 if(checkpoint==='authorized')assert.equal(beforeIds.length,0);
 if(checkpoint==='planned'||checkpoint==='remote-accepted'){assert.equal(beforeIds.length,2);assert.ok(reached.snapshot.batches[0]!.orders.every(o=>o.status==='planned'));}
 if(checkpoint==='gtc-partial')assert.equal(reached.snapshot.batches[0]!.strategy.state,'WAITING_HEDGE');
 if(checkpoint==='child-hedged')assert.equal(reached.snapshot.batches[0]!.strategy.state,'HEDGED');
 await killAndWait(first.child);
 // The writer has actually exited before any business database is reopened.
 const reopened=new Database(path);try{const repository=new SqliteStrategyRepository(reopened);assert.deepEqual(localIds(repository.getLoop(reached.loopId)),beforeIds);}finally{reopened.close();}
 assert.deepEqual(ledger.snapshots().map(s=>s.exchangeOrderId).sort(),beforeRemote);
 const second=childHarness(path,checkpoint,'recover',ledger,reached.loopId);children.push(second.child);await second.wait('ready');
 let recovered=await second.command('child');
 for(let i=0;i<3;i++)recovered=await second.command('child');
 assert.equal(recovered.snapshot.batches.length,1);
 if(checkpoint==='planned'){
  assert.equal(ledger.attempts().length,0);assert.ok(beforeIds.every(id=>second.queries.some(q=>q.id===id)));assert.ok(second.queries.every(q=>beforeIds.includes(q.id)));assert.deepEqual(localIds(recovered.snapshot),beforeIds);assert.equal(recovered.snapshot.batches[0]!.strategy.state,'EXECUTING');
  await second.command('advance');assert.equal(ledger.attempts().length,0);return;
 }
 assert.equal(ledger.attempts().length,3);assert.equal(new Set(ledger.attempts().map(a=>a.clientOrderId)).size,3);
 assert.ok(beforeIds.every(id=>localIds(recovered.snapshot).includes(id)));
 const originalIds=localIds(recovered.snapshot);
 assert.ok(second.queries.every(q=>q.method==='find'?originalIds.includes(q.id):ledger.snapshots().some(s=>s.exchangeOrderId===q.id)));
 const gtc=ledger.snapshots().find(s=>s.kind==='swap'&&s.type==='limit')!;
 assert.equal(gtc.requestedBaseQuantity,'0.4');
 const quantities=(snapshot:HedgeLoopSnapshot,kind:'spot'|'swap')=>snapshot.batches[0]!.orders.filter(o=>o.request.kind===kind).reduce((sum,o)=>sum.plus(o.snapshot!.filledBaseQuantity),new Decimal(0)).toFixed();
 if(checkpoint!=='child-hedged'){
  assert.equal(recovered.snapshot.batches[0]!.strategy.state,'WAITING_HEDGE');
  assert.deepEqual([quantities(recovered.snapshot,'spot'),quantities(recovered.snapshot,'swap')],['1','0.7']);
  ledger.updateSnapshot({...gtc,filledBaseQuantity:'0.4',remainingBaseQuantity:'0',status:'closed'} as OrderSnapshot);
 }
 recovered=await second.command('child');assert.equal(recovered.snapshot.batches[0]!.strategy.state,'HEDGED');assert.equal(recovered.snapshot.batches.length,1);assert.equal(ledger.attempts().length,3);
 assert.deepEqual([quantities(recovered.snapshot,'spot'),quantities(recovered.snapshot,'swap')],['1','1']);
 let next=await second.command('advance');for(let i=0;i<3;i++)next=await second.command('advance');
 assert.equal(next.snapshot.batches.length,2);assert.deepEqual(next.snapshot.batches.map(b=>b.batchNumber),[1,2]);
 assert.deepEqual(localIds(next.snapshot),originalIds);assert.equal(ledger.attempts().length,6);assert.equal(new Set(ledger.attempts().map(a=>a.clientOrderId)).size,6);
 for(const id of originalIds)assert.equal(ledger.attempts().filter(a=>a.clientOrderId===id).length,1);
});
