import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { normalizeRiskReads } from '../../src/position-risk/risk-observation.js';
import { bitgetRawReads } from '../support/position-risk-fixtures.js';
import { notificationFixture } from '../support/notification-fixture.js';
class Element {
 children:Element[]=[];dataset:Record<string,string>={};value='';disabled=false;open=false;className='';private text='';listeners=new Map<string,()=>unknown>();
 set textContent(value:string){this.text=value;this.children=[];}get textContent():string{return this.text+this.children.map(c=>c.textContent).join(' ');}
 append(...values:Element[]){this.children.push(...values);}replaceChildren(...values:Element[]){this.text='';this.children=values;}
 addEventListener(name:string,cb:()=>unknown){this.listeners.set(name,cb);}setAttribute(){}
}
async function browser(){
 const f=notificationFixture();const overview=f.repo.readOverview({limit:50},f.now()),alerts=f.repo.readAlerts({limit:50});f.close();
 const html=await readFile('public/position-risk.html','utf8').catch(()=>'');const elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1]!,new Element()]));
 const timers=new Map<number,{cb:()=>unknown;ms:number}>(),events=new Map<string,()=>unknown>();let n=0,calls=0;
 let fetcher=async(url:string):Promise<unknown>=>({ok:true,status:200,json:async()=>url.includes('/alerts')?alerts:overview});
 const document={hidden:false,getElementById:(id:string)=>elements.get(id),createElement:()=>new Element(),addEventListener:(name:string,cb:()=>unknown)=>events.set(name,cb)};
 runInNewContext(await readFile('public/position-risk.js','utf8').catch(()=>''),{document,window:{addEventListener:(name:string,cb:()=>unknown)=>events.set(name,cb)},fetch:(url:string)=>{calls++;return fetcher(url);},AbortController,URLSearchParams,Date,setTimeout:(cb:()=>unknown,ms:number)=>{timers.set(++n,{cb,ms});return n;},clearTimeout:(id:number)=>timers.delete(id)});
 const settle=()=>new Promise<void>(r=>setImmediate(r));await settle();return {elements,timers,events,document,overview,alerts,settle,calls:()=>calls,setFetch:(fn:typeof fetcher)=>{fetcher=fn;},text:(id:string)=>elements.get(id)?.textContent??'',refresh:async()=>{await elements.get('risk-refresh')?.listeners.get('click')?.();await settle();}};
}
test('risk page separates pools and positions, displays coverage and notification state, and uses a five-second timer',async()=>{
 const p=await browser();assert.ok(p.elements.has('risk-pools'));assert.ok(p.elements.has('risk-positions'));assert.match(p.text('risk-pools'),/USDT.*ratio/s);assert.match(p.text('risk-channel'),/未配置/);assert.match(p.text('risk-scope'),/账户级保证金率/);assert.equal([...p.timers.values()][0]?.ms,5000);
 const source=await readFile('public/position-risk.js','utf8');assert.doesNotMatch(source,/innerHTML|outerHTML|insertAdjacentHTML/);
});
test('failed refresh retains last data and marks it stale; visibility pauses and immediately resumes',async()=>{
 const p=await browser();const before=p.text('risk-pools');p.setFetch(async()=>{throw new Error('synthetic offline');});await p.refresh();assert.equal(p.text('risk-pools'),before);assert.match(p.text('risk-message'),/offline/);assert.equal(p.elements.get('risk-content')?.dataset.stale,'true');
 p.document.hidden=true;p.events.get('visibilitychange')?.();assert.equal(p.timers.size,0);const calls=p.calls();p.document.hidden=false;p.events.get('visibilitychange')?.();await p.settle();assert.ok(p.calls()>calls);
});
test('late response cannot overwrite a newer account filter',async()=>{
 const p=await browser();let release!:(v:unknown)=>void;let first=true;
 p.setFetch(async url=>{if(first){first=false;return new Promise(r=>{release=r;});}return {ok:true,status:200,json:async()=>url.includes('/alerts')?{items:[],nextCursor:null}:{...p.overview,pools:{items:[],nextCursor:null}}};});
 const pending=p.refresh();await p.settle();p.elements.get('risk-account')!.value='bitget';p.elements.get('risk-account')!.listeners.get('change')?.();await p.settle();release({ok:true,status:200,json:async()=>p.overview});await pending;assert.equal(p.text('risk-pools').includes('USDT'),false);
});
test('malformed combined response retains the entire previous visible snapshot',async()=>{
 const p=await browser(),before=p.text('risk-pools');p.setFetch(async url=>({ok:true,status:200,json:async()=>url.includes('/alerts')?{items:null}:{...p.overview,pools:{items:[],nextCursor:null}}}));await p.refresh();assert.equal(p.text('risk-pools'),before);assert.equal(p.elements.get('risk-content')?.dataset.stale,'true');
});
test('a local read that never resolves times out and schedules the next refresh',async()=>{
 const p=await browser();p.setFetch(async()=>new Promise(()=>{}));const pending=p.refresh();await p.settle();const timeout=[...p.timers.values()].find(t=>t.ms===10000);assert.ok(timeout);timeout.cb();await pending;assert.match(p.text('risk-message'),/超时/);assert.ok([...p.timers.values()].some(t=>t.ms===5000));
});


function riskRows(p: Awaited<ReturnType<typeof browser>>) {
 const source=normalizeRiskReads(bitgetRawReads());
 const original=source.subjects[0]!;
 const quiet={...original,key:'quiet',symbol:'ETHUSDT'};
 const danger={...original,key:'danger',symbol:'BTCUSDT'};
 const alert={...p.alerts.items[0]!,subjectKey:danger.key,subjectScope:'POSITION',accountAlias:danger.accountAlias,exchangeId:danger.exchangeId,ruleId:'LIQUIDATION',active:true,severity:'CRITICAL',evidence:{subject:danger,metric:danger.metrics[0],thresholds:p.overview.policy.rules.LIQUIDATION,currentValidity:'CURRENT'}};
 return {quiet,danger,alert,overview:{...p.overview,accounts:[{accountAlias:'bitget',sourceStates:source.sourceStates,stale:false}],positions:{items:[quiet,danger],nextCursor:'next-subject'},pools:{items:[],nextCursor:'next-subject'}}};
}
test('compact risk rows prioritize the server alarm and preserve liquidation inputs and exchange-specific ADL units',async()=>{
 const p=await browser(),data=riskRows(p);
 p.setFetch(async url=>({ok:true,status:200,json:async()=>url.includes('/alerts')?{items:[data.alert],nextCursor:null}:data.overview}));await p.refresh();
 const rows=p.elements.get('risk-positions')!.children;
 assert.equal(rows[0]?.children[0]?.children[0]?.textContent.includes('BTCUSDT'),true);
 assert.match(p.text('risk-positions'),/强平接近度.*90 \/ 100.*ratio/s);
 assert.match(p.text('risk-positions'),/0.95 rank/);
 assert.doesNotMatch(p.text('risk-positions'),/90%|0.95%|5 档/);
 assert.match(p.text('risk-positions'),/0.90/);
 assert.match(p.text('risk-focus'),/严重/);
});
test('risk pagination reorders loaded subjects, deduplicates keys and never claims an unloaded subject is safe',async()=>{
 const p=await browser(),data=riskRows(p);let appended=false;
 p.setFetch(async url=>({ok:true,status:200,json:async()=>url.includes('/alerts')?{items:[data.alert],nextCursor:null}:{...data.overview,positions:{items:appended?[data.quiet,data.danger]:[data.quiet],nextCursor:appended?null:'next-subject'}}}));
 await p.refresh();appended=true;await p.elements.get('risk-more-subjects')!.listeners.get('click')?.();await p.settle();
 assert.equal(p.elements.get('risk-positions')!.children.length,2);
 assert.match(p.elements.get('risk-positions')!.children[0]!.textContent,/BTCUSDT/);
 assert.doesNotMatch(p.text('risk-positions'),/全部安全|风险正常/);
 assert.match(p.text('risk-positions'),/本页|已加载/);
});
test('same symbol in another account does not inherit an unrelated alarm',async()=>{
 const p=await browser(),data=riskRows(p);
 const other={...data.danger,key:'other-account',accountAlias:'other'};
 p.setFetch(async url=>({ok:true,status:200,json:async()=>url.includes('/alerts')?{items:[data.alert],nextCursor:null}:{...data.overview,positions:{items:[other],nextCursor:null}}}));await p.refresh();
 assert.doesNotMatch(p.elements.get('risk-positions')!.children[0]!.className,/critical/);
 assert.match(p.text('risk-positions'),/本页未见活动报警/);
});

test('risk refresh preserves expanded subject and alarm evidence while updating its values',async()=>{
 const p=await browser(),data=riskRows(p);
 let quantity='2';
 p.setFetch(async url=>({ok:true,status:200,json:async()=>url.includes('/alerts')?{items:[data.alert],nextCursor:null}:{...data.overview,positions:{items:[{...data.danger,quantity}],nextCursor:null}}}));
 await p.refresh();
 const row=p.elements.get('risk-positions')!.children[0]!;
 row.open=true;
 const proof=row.children[1]!;
 proof.children[proof.children.length-1]!.open=true;
 quantity='3';await p.refresh();
 const updated=p.elements.get('risk-positions')!.children[0]!;
 assert.equal(updated.open,true);
 const updatedProof=updated.children[1]!;
 assert.equal(updatedProof.children[updatedProof.children.length-1]!.open,true);
 assert.match(updated.children[0]!.textContent,/3 基础币/);
 assert.equal(p.elements.get('risk-content')!.dataset.stale,'false');
});


test('risk monitoring resumes after cached-page return without duplicate timers',async()=>{
 const p=await browser();p.events.get('pagehide')?.();assert.equal(p.timers.size,0);
 const calls=p.calls();p.events.get('pageshow')?.();await p.settle();
 assert.ok(p.calls()>calls);assert.equal([...p.timers.values()].filter(t=>t.ms===5000).length,1);
});
