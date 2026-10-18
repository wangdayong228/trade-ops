import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { composeService, resolveRuntimeEnvironment, run } from '../src/main.js';
import { runDemo } from '../src/demo-main.js';
import { FakeExchangeGateway } from './support/fake-exchange-gateway.js';
import { SYNTHETIC_DEMO_ENV } from './support/demo-environment.js';
import { SqliteStrategyRepository } from '../src/storage/sqlite-strategy-repository.js';

function temp(t: { after(fn: () => void): void }) {
 const dir=mkdtempSync(join(tmpdir(),'demo-runtime-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;
}

test('all demo composition paths disable funding sources, dispatchers and inherited credentials', async t => {
 let constructed=0; const gateways:FakeExchangeGateway[]=[];
 const started=await runDemo({env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:join(temp(t),'demo.sqlite'),TRADING_BITGET_API_KEY:'synthetic-production',TRADING_DINGTALK_ACCESS_TOKEN:'synthetic-notification',TRADING_DINGTALK_SECRET:'synthetic-signing'},logger:false,
  gatewayFactory:(id,_credentials,env)=>{assert.equal(env.TRADING_BITGET_API_KEY,undefined);assert.equal(env.TRADING_DINGTALK_ACCESS_TOKEN,undefined);const gateway=new FakeExchangeGateway(id);gateways.push(gateway);return gateway;},
  fundingRateSourceFactory:()=>{constructed++;throw new Error('demo must not construct funding sources');},
  fundingRateSyncFactory:()=>{constructed++;throw new Error('demo must not construct funding sync');},
  notificationDispatcherFactory:()=>{constructed++;throw new Error('demo must not construct notification dispatcher');},
  riskSourceFactory:()=>{constructed++;throw new Error('risk is disabled by default');},listen:async()=>{}});
 t.after(()=>started.shutdown());
 assert.equal(constructed,0);assert.equal(started.composition.runtimeStatus.snapshot().funding.status,'DISABLED');
 assert.equal(started.composition.notificationDispatcher.health().status,'DISABLED');
 assert.equal(started.composition.riskMonitoring.health().status,'DISABLED');
 assert.equal(started.composition.config.port,3100);
});

test('binding rejection happens before factories, monitoring, recovery and listen', async t => {
 const path=join(temp(t),'unbound.sqlite');const db=new Database(path);new SqliteStrategyRepository(db);db.close();let calls=0;
 const options={env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:path},logger:false as const,
  gatewayFactory:()=>{calls++;throw new Error('gateway called');},fundingRateSourceFactory:()=>{calls++;throw new Error('funding called');},
  hedgeMonitoringFactory:()=>{calls++;throw new Error('monitor called');},listen:async()=>{calls++;}};
 await assert.rejects(runDemo(options),/unbound/);assert.equal(calls,0);
 assert.throws(()=>composeService(options),/unbound/);assert.equal(calls,0);
 await assert.rejects(run(options),/unbound/);assert.equal(calls,0);
});

test('matching demo restarts; production and changed aliases cannot open bound database', async t => {
 const path=join(temp(t),'bound.sqlite');const options={env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:path},gatewayFactory:(id:'bitget'|'okx')=>new FakeExchangeGateway(id),logger:false as const};
 const first=composeService(options);await first.server.close();first.database.close();
 const second=composeService(options);await second.server.close();second.database.close();
 assert.throws(()=>composeService({...options,env:{...options.env,TRADING_DEMO_OKX_ACCOUNT_ALIAS:'changed'}}),/alias mismatch/);
 const prod:NodeJS.ProcessEnv={TRADING_DATABASE_PATH:path,TRADING_EXCHANGES:'bitget,okx'};
 for(const id of ['BITGET','OKX'])for(const key of ['API_KEY','SECRET','PASSWORD'])prod[`TRADING_${id}_${key}`]='synthetic-production';
 assert.throws(()=>composeService({...options,env:prod}),/demo/);
});

test('dedicated entrypoint never loads a dotenv file from its working directory', t => {
 const directory=temp(t);writeFileSync(join(directory,'.env'),'TRADING_ENVIRONMENT=demo\n');
 const entry=fileURLToPath(new URL('../src/demo-main.js',import.meta.url));
 const result=spawnSync(process.execPath,[entry],{cwd:directory,env:{},encoding:'utf8',timeout:5000});
 assert.equal(result.status,1);assert.match(result.stdout+result.stderr,/TRADING_ENVIRONMENT/);assert.match(result.stdout+result.stderr,/missing/);
});

test('explicit demo config bypasses dotenv and normal entrypoint rejects declared demo before loading', () => {
 let reads=0;
 assert.equal(resolveRuntimeEnvironment(SYNTHETIC_DEMO_ENV,()=>{reads++;throw new Error('unexpected dotenv read');}).fileStatus,'skipped');
 assert.equal(reads,0);
});

test('second demo process cannot reach gateway construction, monitoring, recovery or listen', async t => {
 const path=join(temp(t),'owned.sqlite');const composition=composeService({env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:path},gatewayFactory:id=>new FakeExchangeGateway(id),logger:false});
 t.after(async()=>{await composition.server.close();composition.database.close();});
 const main=new URL('../src/main.js',import.meta.url).href;
 const fixture=new URL('./support/demo-environment.js',import.meta.url).href;
 const script=`import {run} from ${JSON.stringify(main)};import {SYNTHETIC_DEMO_ENV} from ${JSON.stringify(fixture)};let calls=0;try{await run({env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:process.argv[1]},logger:false,gatewayFactory:()=>{calls++;throw Error('gateway');},fundingRateSourceFactory:()=>{calls++;throw Error('funding');},hedgeMonitoringFactory:()=>{calls++;throw Error('monitor');},listen:async()=>{calls++;}});}catch(error){console.log(JSON.stringify({calls,code:error.detail?.code,message:error.message}));}`;
 const result=spawnSync(process.execPath,['--input-type=module','-e',script,path],{env:{},encoding:'utf8',timeout:5000});
 assert.equal(result.status,0);const observed=JSON.parse(result.stdout);assert.equal(observed.calls,0);assert.equal(observed.code,'DATABASE_OWNERSHIP_BUSY');assert.match(observed.message,/sqlite-contention/);
});

for(const declared of [false,true])test(`ordinary implicit entrypoint refuses demo ${declared?'before':'after'} dotenv loading`,()=>{
 const main=new URL('../src/main.js',import.meta.url).href;
 const script=`import {resolveRuntimeEnvironment} from ${JSON.stringify(main)};let reads=0;try{resolveRuntimeEnvironment(undefined,()=>{reads++;process.env.TRADING_ENVIRONMENT='demo';return 'loaded';});}catch(error){console.log(JSON.stringify({reads,message:error.message}));}`;
 const result=spawnSync(process.execPath,['--input-type=module','-e',script],{env:declared?{TRADING_ENVIRONMENT:'demo'}:{},encoding:'utf8',timeout:5000});
 assert.equal(result.status,0);const observed=JSON.parse(result.stdout);assert.equal(observed.reads,declared?0:1);assert.match(observed.message,/start:demo/);
});

test('explicit demo risk monitoring receives only demo identity and shows the same account aliases',async t=>{
 let constructed=0,started=0;
 const service=await runDemo({env:{...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:join(temp(t),'risk.sqlite'),TRADING_POSITION_RISK_ENABLED:'true',TRADING_OKX_API_KEY:'synthetic-production-key'},logger:false,gatewayFactory:id=>new FakeExchangeGateway(id),
  riskSourceFactory:env=>{constructed++;assert.equal(env.TRADING_ENVIRONMENT,'demo');assert.equal(env.TRADING_OKX_API_KEY,undefined);assert.equal(env.TRADING_DEMO_OKX_ACCOUNT_ALIAS,'demo-okx');return [];},
  positionRiskMonitorFactory:()=>({start(){started++;},async stop(){},health:()=>({status:'READY'})}),listen:async()=>{}});
 t.after(()=>service.shutdown());assert.equal(constructed,1);assert.equal(started,1);
 const overview=await service.composition.server.inject({url:'/api/position-risk',headers:{host:'127.0.0.1'}});
 assert.equal(overview.statusCode,200,overview.body);assert.deepEqual(overview.json().accounts.map((account:{accountAlias:string})=>account.accountAlias),['demo-bitget','demo-okx']);
});
