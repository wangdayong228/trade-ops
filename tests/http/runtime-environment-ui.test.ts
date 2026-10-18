import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

async function render(value:unknown,fail=false){
 const node={textContent:'环境未知',dataset:{} as Record<string,string>};
 const source=await readFile('public/runtime-environment.js','utf8');
 runInNewContext(source,{document:{getElementById:(id:string)=>{assert.equal(id,'runtime-environment');return node;}},fetch:async(url:string)=>{assert.equal(url,'/api/runtime-environment');if(fail)throw new Error('synthetic read failure');return {ok:true,json:async()=>value};},AbortController,setTimeout,clearTimeout});
 await new Promise(resolve=>setImmediate(resolve));return node;
}
const identity={environment:'demo',accountAliases:{bitget:'demo-bitget',okx:'demo-okx'},fundingRateSyncEnabled:false,externalNotificationsEnabled:false};
test('four pages load the shared banner and initially show unknown environment',async()=>{
 for(const page of ['index','hedges','status','position-risk']){
  const html=await readFile(`public/${page}.html`,'utf8');assert.match(html,/runtime-environment.js/);assert.match(html,/id="runtime-environment"/);assert.match(html,/环境未知/);
 }
});
test('demo and production display explicit environment, accounts and disabled background activities',async()=>{
 const demo=await render(identity);assert.match(demo.textContent,/模拟盘/);assert.match(demo.textContent,/demo-bitget/);assert.match(demo.textContent,/资金费率采集已关闭/);assert.match(demo.textContent,/外部通知已关闭/);
 const production=await render({...identity,environment:'production',fundingRateSyncEnabled:true});assert.match(production.textContent,/正式盘/);
});
test('failed or malformed environment reads show unknown and never trust markup aliases',async()=>{
 for(const value of [{}, {...identity,environment:'staging'}, {...identity,accountAliases:{bitget:'<img onerror=x>',okx:'okx'}}])assert.match((await render(value)).textContent,/环境未知/);
 assert.match((await render(identity,true)).textContent,/环境未知/);
});
