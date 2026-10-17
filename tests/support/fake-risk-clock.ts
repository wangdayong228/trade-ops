import type { RiskClock } from '../../src/exchanges/ccxt-request-control.js';
export async function flushRiskTasks():Promise<void>{for(let i=0;i<40;i++)await Promise.resolve();}
export class FakeRiskClock implements RiskClock {
 private mono=0;private wall=1700000000010;
 private sleepers:{at:number;resolve:()=>void;reject:(e:unknown)=>void;signal:AbortSignal;abort:()=>void}[]=[];
 wallMs=()=>this.wall;monoMs=()=>this.mono;
 sleep=(ms:number,signal:AbortSignal):Promise<void>=>new Promise((resolve,reject)=>{
  signal.throwIfAborted();const entry={at:this.mono+ms,resolve,reject,signal,abort:()=>{this.sleepers=this.sleepers.filter(s=>s!==entry);reject(signal.reason);}};
  this.sleepers.push(entry);signal.addEventListener('abort',entry.abort,{once:true});
 });
 async advance(ms:number):Promise<void>{
  const end=this.mono+ms;await flushRiskTasks();
  while(true){const due=this.sleepers.filter(s=>s.at<=end).sort((a,b)=>a.at-b.at)[0];if(!due)break;
   const delta=due.at-this.mono;this.mono=due.at;this.wall+=delta;this.sleepers=this.sleepers.filter(s=>s!==due);due.signal.removeEventListener('abort',due.abort);due.resolve();await flushRiskTasks();
  }
  this.wall+=end-this.mono;this.mono=end;await flushRiskTasks();
 }
 rollbackWall(ms:number):void{this.wall-=ms;}
}
