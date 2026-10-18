import { withCcxtReadContext } from '../exchanges/ccxt-request-control.js';
import type { PositionRiskSource } from './position-risk-source.js';
import type { RawRiskRead, ReadContext, RiskPart } from './risk-observation.js';
import { Decimal } from 'decimal.js';
import { decimalText, metric, sourceRows, sourceState, subjectKey, type NormalizedRisk, type RiskSubject } from './risk-observation.js';
export interface BitgetRiskClient {
  privateMixGetV2MixPositionAllPosition(params: object): Promise<unknown>;
  privateMixGetV2MixAccountAccounts(params: object): Promise<unknown>;
  privateMixGetV2MixPositionAdlRank(params: object): Promise<unknown>;
}
export class BitgetRiskSource implements PositionRiskSource {
  readonly exchangeId = 'bitget' as const;
  constructor(private readonly client: BitgetRiskClient, public readonly accountAlias = 'bitget', private readonly now = Date.now) {}
  async read(part: RiskPart, context: ReadContext): Promise<RawRiskRead> {
    if (!['positions','pools','adl'].includes(part)) throw new Error(`Bitget 风险读取 part=${part} 不支持：期望 positions、pools、adl`);
    context.signal.throwIfAborted();
    const startedAtMs = this.now();
    const params = {productType:'USDT-FUTURES'};
    const response = await withCcxtReadContext(context, async () => part === 'positions' ? await this.client.privateMixGetV2MixPositionAllPosition(params)
      : part === 'pools' ? await this.client.privateMixGetV2MixAccountAccounts(params)
      : await this.client.privateMixGetV2MixPositionAdlRank(params));
    return {exchangeId:this.exchangeId, accountAlias:this.accountAlias, part, generation:context.generation, startedAtMs, finishedAtMs:this.now(), response};
  }
}

export function normalizeBitgetReads(reads: readonly RawRiskRead[]): NormalizedRisk {
  const get = (part: RiskPart) => reads.find(r => r.part === part);
  const pr = get('positions'), ar = get('adl'), pools = sourceRows(get('pools'));
  const rows = sourceRows(pr), adlRows = sourceRows(ar);
  const sourceStates = (['positions','pools','adl'] as const).map(p => sourceState(get(p),p));
  const fault = (part: RiskPart, reason: string) => {const s=sourceStates.find(s=>s.part===part)!; s.state='INVALID'; s.reason=reason;};
  const usdtPools = pools?.filter(r=>r.marginCoin==='USDT');
  const supported = usdtPools?.length === 1 && usdtPools[0]?.assetMode === 'single';
  if (pools && !supported) fault('pools','Bitget 账户模式检查失败：期望唯一 USDT / assetMode=single 经典账户');
  let completePositions = rows !== null && supported;
  const subjects: RiskSubject[] = [], keys = new Set<string>();
  for (const row of rows ?? []) {
    const total = decimalText(row.total);
    if (total === null || new Decimal(total).isNegative()) {fault('positions','Bitget total 检查失败：期望非负十进制字符串');completePositions=false;continue;}
    if (new Decimal(total).isZero()) continue;
    const identityValid = row.marginCoin==='USDT' && typeof row.symbol==='string' && /^[A-Z0-9]+USDT$/.test(row.symbol)
      && ['long','short'].includes(String(row.holdSide)) && ['hedge_mode','one_way_mode'].includes(String(row.posMode))
      && ['crossed','isolated'].includes(String(row.marginMode)) && row.assetMode==='single';
    if (!supported || !identityValid) {fault('positions',`Bitget 持仓身份检查失败：期望 USDT/single、合法 symbol/holdSide/posMode/marginMode，实际 ${JSON.stringify({symbol:row.symbol,holdSide:row.holdSide,posMode:row.posMode,marginMode:row.marginMode,assetMode:row.assetMode,marginCoin:row.marginCoin})}`);completePositions=false;continue;}
    const key=subjectKey(['bitget',pr!.accountAlias,'USDT-FUTURES',row.symbol as string,'USDT',row.marginMode as string,row.holdSide as string,row.posMode as string]);
    if(keys.has(key)){
      const reason=`Bitget 持仓身份重复：${key}`;
      fault('positions',reason);completePositions=false;
      for(const subject of subjects.filter(s=>s.key===key))for(const m of subject.metrics){m.state='INVALID';m.reason=reason;}
      continue;
    }keys.add(key);
    const mark=decimalText(row.markPrice), liq=decimalText(row.liquidationPrice);
    const proximity=metric(pr,'LIQUIDATION','markPrice/liquidationPrice',liq,'ratio',{remoteTime:row.uTime});
    if (!mark || !new Decimal(mark).gt(0)) {proximity.state='INVALID';proximity.reason=`markPrice 检查失败：期望正十进制字符串，实际 ${String(row.markPrice)}`;}
    else if (liq !== null && new Decimal(liq).lte(0)) {proximity.state='NOT_APPLICABLE';proximity.reason='交易所当前无估计强平价（官方低风险语义）';}
    const metrics=[proximity];
    if(row.marginMode==='isolated') {
      const m=metric(pr,'BITGET_ISOLATED_MARGIN','marginRatio',row.marginRatio,'ratio',{remoteTime:row.uTime});
      if(m.rawValue!==null && new Decimal(m.rawValue).lt(0)){m.state='INVALID';m.reason='marginRatio 检查失败：期望非负比例';}metrics.push(m);
    }
    const matches=adlRows?.filter(a=>a.symbol===row.symbol&&a.marginCoin===row.marginCoin&&a.holdSide===row.holdSide) ?? [];
    const ambiguous=(rows ?? []).filter(r=>r.symbol===row.symbol&&r.marginCoin===row.marginCoin&&r.holdSide===row.holdSide&&decimalText(r.total)!==null&&!new Decimal(r.total as string).isZero()).length>1;
    const adl=metric(ar,'BITGET_ADL','rank',matches[0]?.rank,'rank');
    if(matches.length>1||ambiguous){adl.state='INVALID';adl.reason='Bitget ADL 身份关联失败：键重复或无法区分仓位';}
    else if(adl.rawValue!==null&&(new Decimal(adl.rawValue).lt(0)||new Decimal(adl.rawValue).gt(1))){adl.state='UNSUPPORTED';adl.reason=`Bitget rank 口径检查失败：本期接受 [0,1]，实际 ${adl.rawValue}`;}
    metrics.push(adl);
    for(const m of metrics) if(!['VALID','NOT_APPLICABLE'].includes(m.state)) fault(m.ruleId==='BITGET_ADL'?'adl':'positions',m.reason!);
    subjects.push({key,scope:'POSITION',exchangeId:'bitget',accountAlias:pr!.accountAlias,product:'USDT-FUTURES',symbol:row.symbol as string,marginCoin:'USDT',mode:row.marginMode as string,side:row.holdSide as 'long'|'short',quantity:total,quantityUnit:'base',markPrice:mark,liquidationPrice:liq,metrics});
  }
  const positionModes = new Set((rows ?? []).filter(r => decimalText(r.total) !== null && new Decimal(r.total as string).gt(0)).map(r=>String(r.posMode)));
  if (positionModes.size > 1) {
    const reason=`Bitget 持仓模式冲突：期望同一账户只有一个 posMode，实际 ${JSON.stringify([...positionModes].sort())}`;
    completePositions=false; fault('positions',reason);
    for(const subject of subjects)for(const m of subject.metrics){m.state='INVALID';m.reason=reason;}
  }
  const accountMode = supported && positionModes.size <= 1 ? `single/${[...positionModes][0] ?? 'empty'}` : null;
  return {completePositions, subjects, sourceStates, accountMode};
}
