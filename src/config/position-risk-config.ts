import { DEFAULT_RISK_POLICY, type RiskPolicy } from '../position-risk/risk-policy.js';
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { decimalText, record, RISK_RULES } from '../position-risk/risk-observation.js';
export function readPositionRiskConfig(env: NodeJS.ProcessEnv, readText: (path:string)=>string): {enabled:boolean;policy:RiskPolicy} {
  const flag=env.TRADING_POSITION_RISK_ENABLED??'false';
  if(flag!=='true'&&flag!=='false')throw new Error(`风险配置 TRADING_POSITION_RISK_ENABLED 检查失败：期望 true/false，实际 ${flag}`);
  const rules=structuredClone(DEFAULT_RISK_POLICY.rules);
  if(flag==='false')return {enabled:false,policy:policyWithVersion(rules)};
  if(env.TRADING_POSITION_RISK_CONFIG_PATH){
    const path=env.TRADING_POSITION_RISK_CONFIG_PATH;let parsed:unknown;
    try {parsed=JSON.parse(readText(path));}catch(error){throw new Error(`风险配置 ${path} 读取/JSON 解析失败：${error instanceof Error?error.message:String(error)}`,{cause:error});}
    const config=record(parsed);
    if(!config)invalid('root','JSON 对象',parsed);
    for(const [name,value]of Object.entries(config)){
      if(!RISK_RULES.includes(name as typeof RISK_RULES[number]))invalid(name,`已支持规则 ${RISK_RULES.join(',')}`,name);
      const rule=name as typeof RISK_RULES[number],override=record(value);
      if(!override)invalid(name,'阈值对象',value);
      for(const [field,threshold]of Object.entries(override)){
        if(!['warning','critical','downgrade','clear'].includes(field))invalid(`${name}.${field}`,'warning/critical/downgrade/clear',field);
        if(decimalText(threshold)===null)invalid(`${name}.${field}`,'有限十进制字符串',typeof threshold==='string'?threshold:typeof threshold);
        rules[rule][field as keyof typeof rules[typeof rule]]=threshold as string;
      }
    }
  }
  for(const rule of RISK_RULES){
    const r=rules[rule],values=Object.values(r).map(s=>new Decimal(s));
    if(values.some(v=>v.lt(0)))invalid(rule,'非负阈值',r);
    if((rule==='BITGET_ADL'||rule==='BITGET_ISOLATED_MARGIN'||rule==='LIQUIDATION')&&values.some(v=>v.gt(1)))invalid(rule,'阈值 <=1',r);
    if(rule==='OKX_ADL'){
      if(values.some(v=>!v.isInteger()||v.gt(5)))invalid(rule,'整数 0—5',r);
      if(!(new Decimal(r.clear).lt(r.downgrade)&&new Decimal(r.downgrade).lt(r.warning)&&new Decimal(r.warning).lt(r.critical)))invalid(rule,'clear < downgrade < warning < critical',r);
    }else if(rule==='OKX_MARGIN'){
      if(!(new Decimal(r.critical).lt(r.downgrade)&&new Decimal(r.downgrade).lt(r.warning)&&new Decimal(r.warning).lt(r.clear)))invalid(rule,'critical < downgrade < warning < clear',r);
    }else if(!(new Decimal(r.clear).lt(r.warning)&&new Decimal(r.warning).lt(r.downgrade)&&new Decimal(r.downgrade).lt(r.critical)))invalid(rule,'clear < warning < downgrade < critical',r);
  }
  return {enabled:true,policy:policyWithVersion(rules)};
}
function policyWithVersion(rules:RiskPolicy['rules']):RiskPolicy {
  return {version:createHash('sha256').update(JSON.stringify(rules)).digest('hex'),rules};
}
function invalid(field:string,expected:string,actual:unknown):never {
  throw new Error(`风险配置 ${field} 检查失败：期望 ${expected}，实际 ${JSON.stringify(actual)}`);
}
