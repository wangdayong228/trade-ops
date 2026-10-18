import { readRuntimeIdentity } from '../config/exchange-environment.js';
import { configureCcxtEnvironment } from '../exchanges/ccxt-environment.js';
import { controlledCcxtFetch, type CcxtRequestControl, type RiskClock } from '../exchanges/ccxt-request-control.js';
import type { PositionRiskSource } from './position-risk-source.js';
import { bitget, okx } from 'ccxt';
import { loadExchangeCredentials } from '../config/exchange-credentials.js';
import { BitgetRiskSource } from './bitget-risk-source.js';
import { OkxRiskSource } from './okx-risk-source.js';
export function createCcxtRiskSources(env: NodeJS.ProcessEnv, transport?: typeof fetch, controlOptions: {control?:CcxtRequestControl;clock?:RiskClock} = {}): readonly PositionRiskSource[] {
  const identity=readRuntimeIdentity(env);
  const sources:PositionRiskSource[]=[];
  for(const id of (env.TRADING_EXCHANGES??'bitget,okx').split(',').map(s=>s.trim())){
    if(id!=='bitget'&&id!=='okx')throw new Error(`风险账户检查失败：期望 bitget/okx，实际 ${id}`);
    const options={...loadExchangeCredentials(id,env),enableRateLimit:true,timeout:5000,options:{maxRetriesOnFailure:0},fetchImplementation:controlledCcxtFetch({exchangeId:id,accountAlias:identity.accountAliases[id],environment:identity.environment,owner:'RISK',...controlOptions,...transport?{transport}:{}})};
    const client=id==='bitget'?new bitget(options):new okx(options);
    configureCcxtEnvironment(client,identity.environment);
    sources.push(id==='bitget'?new BitgetRiskSource(client as bitget,identity.accountAliases[id],controlOptions.clock?.wallMs??Date.now):new OkxRiskSource(client as okx,identity.accountAliases[id],controlOptions.clock?.wallMs??Date.now));
  }
  return sources;
}
