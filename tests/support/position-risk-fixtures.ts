import type { RawRiskRead, RiskPart } from '../../src/position-risk/risk-observation.js';
export const BITGET_POSITION = {
  symbol: 'BTCUSDT', marginCoin: 'USDT', total: '2', available: '0', holdSide: 'long',
  posMode: 'hedge_mode', marginMode: 'crossed', assetMode: 'single', markPrice: '100',
  liquidationPrice: '90', marginRatio: '0.1', uTime: '1700000000000'
};
export const OKX_POSITION = {
  instType: 'SWAP', instId: 'BTC-USDT-SWAP', ccy: 'USDT', pos: '-2', posSide: 'net',
  mgnMode: 'cross', markPx: '90', liqPx: '100', mgnRatio: '1.1', adl: '5', uTime: '1700000000000'
};
export function rawRead(exchangeId: 'bitget'|'okx', part: RiskPart, data: unknown, generation = 1): RawRiskRead {
  return {exchangeId, accountAlias: exchangeId, part, generation,
    startedAtMs: 1700000000000, finishedAtMs: 1700000000010,
    response: {code: exchangeId === 'bitget' ? '00000' : '0', msg: '', data}};
}
export function bitgetRawReads(position: Record<string, unknown> = {}, adl: Record<string, unknown> = {}): RawRiskRead[] {
  return [rawRead('bitget','pools',[{marginCoin:'USDT', assetMode:'single'}]),
    rawRead('bitget','positions',[{...BITGET_POSITION,...position}]),
    rawRead('bitget','adl',[{symbol:'BTCUSDT',marginCoin:'USDT',holdSide:'long',rank:'0.95',adlRank:'1',...adl}])];
}
export function okxRawReads(position: Record<string, unknown> = {}, acctLv = '2'): RawRiskRead[] {
  return [rawRead('okx','settings',[{acctLv,posMode:'net_mode'}]),
    rawRead('okx','positions',[{...OKX_POSITION,...position}]),
    rawRead('okx','pools',[{mgnRatio:'1.1',mmr:'10',details:[{ccy:'USDT',mgnRatio:'1.4',mmr:'5'}]}])];
}
