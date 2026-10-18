import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { LOOP_NOW } from './hedge-loop-fixture.js';
import type { OrderRequest, OrderSnapshot, OrderSubmissionReceipt } from '../../src/domain/types.js';
export type CrashCheckpoint = 'authorized' | 'planned' | 'remote-accepted' | 'gtc-partial' | 'child-hedged';
export interface DurableFakeOrderLedger {
 create(exchangeId:'bitget'|'okx',request:OrderRequest):OrderSubmissionReceipt;
 find(exchangeId:'bitget'|'okx',clientOrderId:string):OrderSnapshot|null;
 attempts():readonly {exchangeId:'bitget'|'okx';clientOrderId:string}[];
 snapshots():readonly OrderSnapshot[];
 updateSnapshot(snapshot:OrderSnapshot):void;
 close():void;
}
export function openDurableFakeOrderLedger(path:string):DurableFakeOrderLedger {
 const db=new Database(path);
 db.exec(`CREATE TABLE IF NOT EXISTS attempts(sequence INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL, client_id TEXT NOT NULL, request_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS remote_orders(exchange_id TEXT NOT NULL, client_id TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(exchange_id,client_id));`);
 const find=(exchangeId:string,clientId:string):OrderSnapshot|null=>{
  const row=db.prepare('SELECT snapshot_json FROM remote_orders WHERE exchange_id=? AND client_id=?').get(exchangeId,clientId) as {snapshot_json:string}|undefined;
  return row?JSON.parse(row.snapshot_json) as OrderSnapshot:null;
 };
 return {
  create(exchangeId,request){
   const result=db.transaction(()=>{
    db.prepare('INSERT INTO attempts(exchange_id,client_id,request_json) VALUES(?,?,?)').run(exchangeId,request.clientOrderId,JSON.stringify(request));
    const previous=find(exchangeId,request.clientOrderId);if(previous)return {duplicate:true,snapshot:previous};
    const filled=request.type==='limit'?'0.1':request.kind==='spot'?'1':'0.6';
    const snapshot:OrderSnapshot={exchangeId,exchangeOrderId:`fake-${randomUUID()}`,clientOrderId:request.clientOrderId,symbol:request.symbol,kind:request.kind,type:request.type,side:request.side,
     requestedBaseQuantity:request.baseQuantity,filledBaseQuantity:filled,remainingBaseQuantity:request.type==='limit'?'0.3':request.kind==='spot'?'0':'0.4',averagePrice:request.kind==='spot'?'101':'119',status:request.type==='limit'?'open':'closed',updatedAt:LOOP_NOW};
    db.prepare('INSERT INTO remote_orders VALUES(?,?,?)').run(exchangeId,request.clientOrderId,JSON.stringify(snapshot));return {duplicate:false,snapshot};
   })();
   if(result.duplicate)throw new Error(`duplicate fake remote create attempt: ${exchangeId}/${request.clientOrderId}; attempts=${this.attempts().length}`);
   const {exchangeOrderId,clientOrderId,symbol,kind,type,side}=result.snapshot;
   return {exchangeId,exchangeOrderId,clientOrderId,symbol,kind,type,side};
  },
  find,
  attempts(){return db.prepare('SELECT exchange_id AS exchangeId,client_id AS clientOrderId FROM attempts ORDER BY sequence').all() as {exchangeId:'bitget'|'okx';clientOrderId:string}[];},
  snapshots(){return (db.prepare('SELECT snapshot_json FROM remote_orders ORDER BY rowid').all() as {snapshot_json:string}[]).map(row=>JSON.parse(row.snapshot_json) as OrderSnapshot);},
  updateSnapshot(snapshot){const result=db.prepare('UPDATE remote_orders SET snapshot_json=? WHERE exchange_id=? AND client_id=?').run(JSON.stringify(snapshot),snapshot.exchangeId,snapshot.clientOrderId);if(result.changes!==1)throw new Error(`fake snapshot update failed: expected one original order, actual ${result.changes}; ${snapshot.clientOrderId}`);},
  close(){if(db.open)db.close();}
 };
}
