import assert from 'node:assert/strict';
import test from 'node:test';
import { buildServer } from '../../src/http/server.js';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { notificationFixture } from '../support/notification-fixture.js';
const headers={host:'127.0.0.1:3000'};
test('three local risk GETs preserve business tables and expose independent detail pagination',async t=>{
 const f=notificationFixture();t.after(f.close);let outbound=0;
 const server=buildServer(Object.assign({registry:{ids:()=>[]},repository:new SqliteStrategyRepository(f.db),preflightService:{run:async()=>{outbound++;throw new Error('forbidden');}},confirmationService:{confirm:async()=>{outbound++;throw new Error('forbidden');}},coordinator:{confirmAndExecute:async()=>{outbound++;throw new Error('forbidden');}},logger:false as const},{monitoringRepository:f.repo,monitoringNowMs:f.now}));
 t.after(()=>server.close());const before=f.db.prepare('SELECT * FROM strategies').all();
 const overview=await server.inject({url:'/api/position-risk',headers});assert.equal(overview.statusCode,200);assert.equal(overview.json().pools.items.length,1);assert.equal(overview.json().channel.state,'NOT_CONFIGURED');
 const list=await server.inject({url:'/api/position-risk/alerts?limit=1',headers});assert.equal(list.statusCode,200);const id=list.json().items[0].id;
 assert.equal((await server.inject({url:`/api/position-risk/alerts/${id}?limit=1`,headers})).json().alert.id,id);
 assert.equal((await server.inject({url:'/api/position-risk/alerts/missing',headers})).statusCode,404);
 for(const q of ['limit=0','limit=101','limit=1.5','cursor=bad','active=maybe','unknown=x','notificationCursor=bad']){
  const path=q.startsWith('notification')?`/api/position-risk/alerts/${id}`:'/api/position-risk/alerts';
  assert.equal((await server.inject({url:`${path}?${q}`,headers})).statusCode,400,q);
 }
 assert.equal(outbound,0);assert.equal(f.sender.calls.length,0);assert.deepEqual(f.db.prepare('SELECT * FROM strategies').all(),before);
 f.db.exec("UPDATE hedge_alerts SET data_json=json_set(data_json,'$.evidence.ruleId','BROKEN_RULE')");
 const corrupt=await server.inject({url:'/api/position-risk/alerts',headers});assert.equal(corrupt.statusCode,503);assert.match(corrupt.body,/BROKEN_RULE/);
});
