import { withCcxtReadContext } from '../exchanges/ccxt-request-control.js';
import type { PositionRiskSource } from './position-risk-source.js';
import type { RawRiskRead, ReadContext, RiskPart } from './risk-observation.js';
import { Decimal } from 'decimal.js';
import { decimalText, metric, sourceRows, sourceState, subjectKey, type NormalizedRisk, type RiskSubject } from './risk-observation.js';
export interface OkxRiskClient {
  privateGetAccountConfig(params: object): Promise<unknown>;
  privateGetAccountPositions(params: object): Promise<unknown>;
  privateGetAccountBalance(params: object): Promise<unknown>;
}
export class OkxRiskSource implements PositionRiskSource {
  readonly exchangeId = 'okx' as const;
  constructor(private readonly client: OkxRiskClient, public readonly accountAlias = 'okx', private readonly now = Date.now) {}
  async read(part: RiskPart, context: ReadContext): Promise<RawRiskRead> {
    if (!['settings','positions','pools'].includes(part)) throw new Error(`OKX 风险读取 part=${part} 不支持：期望 settings、positions、pools`);
    context.signal.throwIfAborted();const startedAtMs=this.now();
    const response=await withCcxtReadContext(context,async()=>part==='settings'?await this.client.privateGetAccountConfig({}):part==='positions'?await this.client.privateGetAccountPositions({instType:'SWAP'}):await this.client.privateGetAccountBalance({}));
    return {exchangeId:this.exchangeId,accountAlias:this.accountAlias,part,generation:context.generation,startedAtMs,finishedAtMs:this.now(),response};
  }
}

export function normalizeOkxReads(reads: readonly RawRiskRead[]): NormalizedRisk {
  const get=(part:RiskPart)=>reads.find(r=>r.part===part),pr=get('positions'),br=get('pools'),cr=get('settings');
  const sourceStates=(['settings','positions','pools'] as const).map(p=>sourceState(get(p),p));
  const fault=(part:RiskPart,reason:string)=>{const s=sourceStates.find(s=>s.part===part)!;s.state='INVALID';s.reason=reason;};
  const configs=sourceRows(cr),config=configs?.[0],acctLv=config?.acctLv;
  const supported=configs?.length===1 && typeof acctLv==='string' && ['2','3','4'].includes(acctLv) && ['net_mode','long_short_mode'].includes(String(config?.posMode));
  const rows=sourceRows(pr);let completePositions=rows!==null&&supported;
  const subjects:RiskSubject[]=[],keys=new Set<string>();
  if(!supported)fault('settings',`OKX 模式检查失败：期望 acctLv=2/3/4 与 net_mode/long_short_mode，实际 ${JSON.stringify({acctLv,posMode:config?.posMode})}`);
  for(const row of rows??[]){
    if(typeof row.instId==='string' && /-USD-SWAP$/.test(row.instId))continue;
    const pos=decimalText(row.pos);
    if(pos===null){fault('positions','OKX pos 检查失败：期望十进制字符串');completePositions=false;continue;}
    if(new Decimal(pos).isZero())continue;
    const valid=supported && row.instType==='SWAP' && typeof row.instId==='string' && /^[A-Z0-9]+-USDT-SWAP$/.test(row.instId)
      && (row.ccy===undefined||row.ccy===''||row.ccy==='USDT') && ['cross','isolated'].includes(String(row.mgnMode))
      && (config?.posMode==='net_mode'?row.posSide==='net':['long','short'].includes(String(row.posSide))&&!new Decimal(pos).isNegative());
    if(!valid){fault('positions',`OKX 持仓身份检查失败：期望 USDT SWAP 与账户方向/保证金模式一致，实际 ${JSON.stringify({instId:row.instId,instType:row.instType,ccy:row.ccy,posSide:row.posSide,pos,mgnMode:row.mgnMode})}`);completePositions=false;continue;}
    const side=row.posSide==='net'?(new Decimal(pos).isNegative()?'short':'long'):row.posSide as 'long'|'short';
    const key=subjectKey(['okx',pr!.accountAlias,'SWAP',row.instId as string,'USDT',row.mgnMode as string,side,String(config?.posMode)]);
    if(keys.has(key)){
      const reason=`OKX 持仓身份重复：${key}`;
      fault('positions',reason);completePositions=false;
      for(const subject of subjects.filter(s=>s.key===key))for(const m of subject.metrics){m.state='INVALID';m.reason=reason;}
      continue;
    }keys.add(key);
    const mark=decimalText(row.markPx),liq=decimalText(row.liqPx);
    const proximity=metric(pr,'LIQUIDATION','markPx/liqPx',row.liqPx,'ratio',{remoteTime:row.uTime});
    if(mark===null||!new Decimal(mark).gt(0)){proximity.state='INVALID';proximity.reason=`markPx 检查失败：期望正数，实际 ${String(row.markPx)}`;}
    else if(liq!==null&&!new Decimal(liq).gt(0)){proximity.state='INVALID';proximity.reason=`liqPx 检查失败：期望正数，实际 ${liq}`;}
    const adl=metric(pr,'OKX_ADL','adl',row.adl,'level',{remoteTime:row.uTime});
    if(adl.rawValue!==null&&(!/^\d+$/.test(adl.rawValue)||new Decimal(adl.rawValue).gt(5))){adl.state='INVALID';adl.reason=`OKX adl 检查失败：期望整数 0—5，实际 ${adl.rawValue}`;}
    const metrics=[proximity,adl];
    if(row.mgnMode==='isolated')metrics.push(metric(pr,'OKX_MARGIN','mgnRatio',row.mgnRatio,'ratio',{remoteTime:row.uTime}));
    for(const m of metrics)if(!['VALID','NOT_APPLICABLE'].includes(m.state))fault('positions',m.reason!);
    subjects.push({key,scope:'POSITION',exchangeId:'okx',accountAlias:pr!.accountAlias,product:'SWAP',symbol:row.instId as string,marginCoin:'USDT',mode:row.mgnMode as string,side,quantity:new Decimal(pos).abs().toFixed(),quantityUnit:'contracts',markPrice:mark,liquidationPrice:liq,metrics});
  }
  if(supported){
    const balances=sourceRows(br),balance=balances?.length===1?balances[0]:undefined;
    const details=Array.isArray(balance?.details)?balance.details.filter(x=>x!==null&&typeof x==='object'&&(x as Record<string,unknown>).ccy==='USDT') as Record<string,unknown>[]:[];
    const pool=acctLv==='2'?(details.length===1?details[0]:undefined):balance;
    const m=metric(br,'OKX_MARGIN',acctLv==='2'?'details[USDT].mgnRatio':'mgnRatio',pool?.mgnRatio,'ratio',{remoteTime:pool?.uTime??balance?.uTime});
    if(m.state==='UNAVAILABLE'&&decimalText(pool?.mmr)!==null&&new Decimal(pool!.mmr as string).isZero()){m.state='NOT_APPLICABLE';m.reason='无维持保证金需求，比例不适用';}
    else if(acctLv==='2'&&!pool&&completePositions&&!subjects.some(s=>s.mode==='cross')){m.state='NOT_APPLICABLE';m.reason='完整支持范围内无 USDT 全仓持仓；不能推论其他产品无风险';}
    if(!['VALID','NOT_APPLICABLE'].includes(m.state))fault('pools',m.reason!);
    const accountAlias=reads[0]!.accountAlias;
    subjects.push({key:subjectKey(['okx',accountAlias,'POOL',String(acctLv),acctLv==='2'?'USDT':'ACCOUNT']),scope:'POOL',exchangeId:'okx',accountAlias,product:'SWAP',symbol:null,marginCoin:acctLv==='2'?'USDT':'ACCOUNT',mode:`acctLv=${String(acctLv)}`,side:null,quantity:null,quantityUnit:null,markPrice:null,liquidationPrice:null,metrics:[m]});
  }
  return {completePositions,subjects,sourceStates,accountMode:supported?`${String(acctLv)}/${String(config?.posMode)}`:null};
}
