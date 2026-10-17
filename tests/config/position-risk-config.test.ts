import assert from 'node:assert/strict';
import test from 'node:test';
import { readPositionRiskConfig } from '../../src/config/position-risk-config.js';
test('risk collection defaults off and never reads external config unless enabled',()=>{
 const c=readPositionRiskConfig({},()=>{throw new Error('unexpected read')});assert.equal(c.enabled,false);
});
test('explicit switch loads strict decimal-string thresholds and stable configuration hash',()=>{
 const env={TRADING_POSITION_RISK_ENABLED:'true',TRADING_POSITION_RISK_CONFIG_PATH:'synthetic.json'};
 const text=JSON.stringify({OKX_MARGIN:{warning:'1.6',critical:'1.2',downgrade:'1.3',clear:'1.8'}});
 const c=readPositionRiskConfig(env,p=>{assert.equal(p,'synthetic.json');return text});
 assert.equal(c.enabled,true);assert.equal(c.policy.rules.OKX_MARGIN.warning,'1.6');assert.match(c.policy.version,/^[a-f0-9]{64}$/);
 assert.equal(c.policy.version,readPositionRiskConfig(env,()=>text).policy.version);
});
test('rejects unknown rules and keys, wrong ordering, coercion and unsupported cross-margin settings',()=>{
 const env={TRADING_POSITION_RISK_ENABLED:'true',TRADING_POSITION_RISK_CONFIG_PATH:'synthetic.json'};
 for(const value of [{BITGET_CROSS_MARGIN:{}},{OKX_MARGIN:{warning:1.5}},{OKX_MARGIN:{critical:'1.8'}},{OKX_MARGIN:{clear:'1'}},{OKX_ADL:{critical:'6'}},{BITGET_ADL:{critical:'1.1'}},{LIQUIDATION:{other:'1'}},[],null]){
  assert.throws(()=>readPositionRiskConfig(env,()=>JSON.stringify(value)),/风险配置.*(期望|要求).*实际/);
 }
 assert.throws(()=>readPositionRiskConfig({TRADING_POSITION_RISK_ENABLED:'yes'},()=>''),/TRADING_POSITION_RISK_ENABLED.*yes/);
});
test('file read and parse errors retain operation and underlying cause without file contents',()=>{
 const env={TRADING_POSITION_RISK_ENABLED:'true',TRADING_POSITION_RISK_CONFIG_PATH:'synthetic.json'};
 assert.throws(()=>readPositionRiskConfig(env,()=>{throw new Error('ENOENT synthetic.json')}),/synthetic.json.*ENOENT/);
 assert.throws(()=>readPositionRiskConfig(env,()=>'{bad json'),/JSON/);
});
