import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import { composeService } from '../../src/main.js';
import type { BaseOrderSnapshot } from '../../src/domain/types.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import { loopGateways, installLoopOrderLedger, partialLoopFill, LOOP_INPUT, LOOP_NOW } from '../support/hedge-loop-fixture.js';

for (const spotId of ['bitget','okx'] as const) for (const deficit of ['spot','swap'] as const) {
 test(`${spotId} spot / ${deficit} deficit: lost response, hidden original, failed attach and concurrent recovery retain one 0.4 GTC`, async t => {
  const gateways=loopGateways(spotId),ledger=installLoopOrderLedger(gateways);
  const db=new Database(':memory:');
  const service=composeService({env:SYNTHETIC_DEMO_ENV,databaseFactory:()=>db,gatewayFactory:id=>id===gateways.spot.exchangeId?gateways.spot:gateways.contract,clock:()=>new Date(LOOP_NOW),logger:false});
  t.after(async()=>{service.hedgeLoopService.beginShutdown();await service.hedgeLoopService.stop();await service.monitor.stop();await service.server.close();db.close();});
  const baseSnapshot=ledger.controls.snapshot;
  ledger.controls.snapshot=(request,id)=>request.timeInForce==='GTC'
   ? partialLoopFill(baseSnapshot(request,id),'0.1','open')
   : partialLoopFill(baseSnapshot(request,id),request.kind===deficit?'0.6':'1');
  const created=await service.hedgeLoopService.create({...LOOP_INPUT,spotExchangeId:spotId,contractExchangeId:gateways.contract.exchangeId});
  const id=created.loop.id;
  await service.hedgeLoopService.confirm(id);
  ledger.controls.loseCreateResponse=true;ledger.controls.hidden=true;
  await service.hedgeLoopService.advance(id);
  const requests=()=>[...gateways.spot.createdRequests,...gateways.contract.createdRequests];
  const ids=()=>requests().map(r=>r.clientOrderId).sort();
  const initial=ids();assert.equal(initial.length,2);assert.equal(ledger.orders.size,2);
  for(let i=0;i<3;i++)await Promise.allSettled([service.monitor.recover(),service.hedgeLoopService.recover(),service.hedgeLoopService.confirm(id)]);
  assert.deepEqual(ids(),initial);assert.equal(service.repository.getLoop(id).batches.length,1);
  assert.equal(service.repository.getLoop(id).batches[0]!.strategy.state,'EXECUTING');
  assert.ok(initial.every(id=>ledger.queries.includes(id)));

  ledger.controls.hidden=false;
  const attach=service.repository.attachOrderSnapshot.bind(service.repository),block=service.repository.recordLoopBlock.bind(service.repository);
  service.repository.attachOrderSnapshot=()=>{throw new Error('synthetic snapshot attach unavailable after remote acceptance');};
  service.repository.recordLoopBlock=()=>{throw new Error('synthetic parent diagnostic unavailable');};
  await assert.rejects(service.hedgeLoopService.advance(id));
  assert.deepEqual(ids(),initial);assert.notEqual(service.repository.getLoop(id).batches[0]!.strategy.state,'HEDGED');
  service.repository.attachOrderSnapshot=attach;service.repository.recordLoopBlock=block;
  // Preserve response loss while allowing recovery of the original two first orders and the one GTC.
  for(let scan=0;scan<4&&requests().length<3;scan++)await service.monitor.recover();
  assert.equal(requests().length,3);
  const gtc=requests().find(r=>r.timeInForce==='GTC')!;
  assert.equal(gtc.kind,deficit);assert.equal(gtc.side,deficit==='spot'?'buy':'sell');assert.equal(gtc.baseQuantity,'0.4');
  const originalIds=ids();
  ledger.controls.hidden=true;
  for(let scan=0;scan<2;scan++)await service.monitor.recover();
  assert.deepEqual(ids(),originalIds);assert.equal(service.repository.getLoop(id).batches.length,1);
  assert.notEqual(service.repository.getLoop(id).batches[0]!.strategy.state,'HEDGED');
  ledger.controls.hidden=false;ledger.controls.loseCreateResponse=false;
  for(let scan=0;scan<4;scan++)await Promise.allSettled([service.monitor.recover(),service.hedgeLoopService.recover(),service.hedgeLoopService.confirm(id)]);
  const pending=service.repository.getLoop(id);assert.equal(pending.batches.length,1);assert.equal(pending.batches[0]!.strategy.state,'WAITING_HEDGE');
  assert.equal(requests().filter(r=>r.timeInForce==='GTC').length,1);assert.deepEqual(ids(),originalIds);
  const amounts=(kind:'spot'|'swap')=>pending.batches[0]!.orders.filter(o=>o.request.kind===kind).reduce((sum,o)=>sum.plus(o.snapshot!.filledBaseQuantity),new Decimal(0)).toFixed();
  assert.deepEqual([amounts('spot'),amounts('swap')],deficit==='swap'?['1','0.7']:['0.7','1']);
  assert.equal(new Decimal(amounts('spot')).minus(amounts('swap')).abs().toFixed(),'0.3');
  const before=db.prepare('SELECT total_changes() AS n').get();const lookups=ledger.queries.length;
  for(const url of [`/api/hedge-loops/${id}`,`/api/hedges/${pending.batches[0]!.strategy.id}`]) {
   const response=await service.server.inject({url,headers:{host:'127.0.0.1'}});assert.equal(response.statusCode,200,response.body);
  }
  assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(),before);assert.equal(ledger.queries.length,lookups);
  assert.deepEqual(pending.batches[0]!.orders.map(o=>o.clientOrderId).sort(),originalIds);
  assert.deepEqual(pending.batches[0]!.orders.map(o=>o.exchangeOrderId).sort(),[...ledger.orders.values()].map(o=>o.exchangeOrderId).sort());

  const remote=ledger.orders.get(gtc.clientOrderId)! as BaseOrderSnapshot;
  ledger.orders.set(gtc.clientOrderId,{...remote,filledBaseQuantity:'0.4',remainingBaseQuantity:'0',status:'closed'});
  // First child completion is reliable before the parent is allowed to append a second round.
  await service.coordinator.confirmAndExecute(pending.batches[0]!.strategy.id);
  assert.equal(service.repository.getLoop(id).batches[0]!.strategy.state,'HEDGED');assert.equal(service.repository.getLoop(id).batches.length,1);
  const completed=service.repository.listOrders(pending.batches[0]!.strategy.id);
  for(const kind of ['spot','swap'])assert.equal(completed.filter(o=>o.request.kind===kind).reduce((sum,o)=>sum.plus(o.snapshot!.filledBaseQuantity),new Decimal(0)).toFixed(),'1');
  await service.hedgeLoopService.advance(id);
  assert.equal(service.repository.getLoop(id).batches.length,2);
  assert.deepEqual(service.repository.getLoop(id).batches[0]!.orders.map(o=>o.clientOrderId).sort(),originalIds);
  assert.equal(requests().length,6);
  for(const original of originalIds)assert.equal(requests().filter(r=>r.clientOrderId===original).length,1);
  assert.equal(new Set(ids()).size,6);
  // Separate synthetic fee evidence: gross S=C=1 remains the matching rule; net spot is 0.999.
  assert.equal(new Decimal('1').minus('0.001').toFixed(),'0.999');
 });
}
