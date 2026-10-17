import type { PositionRiskSource } from './position-risk-source.js';
import { bitget, okx } from 'ccxt';
import { loadExchangeCredentials } from '../config/exchange-credentials.js';
import { BitgetRiskSource } from './bitget-risk-source.js';
import { OkxRiskSource } from './okx-risk-source.js';
export function createCcxtRiskSources(env: NodeJS.ProcessEnv, transport?: typeof fetch): readonly PositionRiskSource[] {
  const sources:PositionRiskSource[]=[];
  for(const id of (env.TRADING_EXCHANGES??'bitget,okx').split(',').map(s=>s.trim())){
    if(id!=='bitget'&&id!=='okx')throw new Error(`风险账户检查失败：期望 bitget/okx，实际 ${id}`);
    const options={...loadExchangeCredentials(id,env),enableRateLimit:true,timeout:5000,options:{maxRetriesOnFailure:0},...(transport?{fetchImplementation:transport}:{})};
    sources.push(id==='bitget'?new BitgetRiskSource(new bitget(options)):new OkxRiskSource(new okx(options)));
  }
  return sources;
}
