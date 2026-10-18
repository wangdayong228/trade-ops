import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { composeService } from '../../src/main.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import { loopGateways } from '../support/hedge-loop-fixture.js';

test('runtime environment returns a nonsecret frozen projection without business writes or gateway access', async t => {
 let calls=0; const {spot,contract}=loopGateways();const db=new Database(':memory:');
 const composition=composeService({env:SYNTHETIC_DEMO_ENV,databaseFactory:()=>db,logger:false,gatewayFactory:id=>new Proxy(id===spot.exchangeId?spot:contract,{get(target,key){const value=Reflect.get(target,key);return typeof value==='function'?()=>{calls++;throw new Error('unexpected gateway read');}:value;}})});
 t.after(async()=>{await composition.server.close();db.close();});
 const before=db.prepare('SELECT total_changes() AS n').get();
 const response=await composition.server.inject({url:'/api/runtime-environment',headers:{host:'127.0.0.1'}});
 assert.equal(response.statusCode,200);assert.match(String(response.headers['cache-control']),/no-store/);
 assert.deepEqual(response.json(),{environment:'demo',accountAliases:{bitget:'demo-bitget',okx:'demo-okx'},fundingRateSyncEnabled:false,externalNotificationsEnabled:false});
 assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(),before);
 assert.equal(calls,0);
 const status=(await composition.server.inject({url:'/api/status',headers:{host:'127.0.0.1'}})).json();
 assert.equal(status.funding.status,'DISABLED');
 for(const exchange of status.funding.exchanges)assert.equal(exchange.discovery.status,'NEVER');
 for(const value of Object.values(SYNTHETIC_DEMO_ENV).filter((s):s is string=>s!==undefined&&s.startsWith('synthetic-demo')))assert.equal(response.body.includes(value),false);
});
