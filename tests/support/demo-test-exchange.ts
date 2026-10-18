import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from '../../src/demo-test/decimal.js';
import { appendDurable, createSubmissionTransport, type ExchangeId } from '../../src/demo-test/evidence.js';
import { DemoObserver } from '../../src/demo-test/observer.js';
import type { OrderRequest, OrderSnapshot, MarketRules } from '../../src/domain/types.js';
import { FakeExchangeGateway } from './fake-exchange-gateway.js';

interface Accepted {
  id: string; exchangeId: ExchangeId; kind: 'spot' | 'swap'; clientId: string; marketId: string;
  base: string; quote: string; side: 'buy' | 'sell'; type: 'market' | 'limit'; utc: string;
}
export function makeDurableDemoExchange(directory: string) {
  const path = join(directory, 'independent-exchange.jsonl');
  if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600 });
  const entries = (): Accepted[] => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Accepted);
  function rules(id: ExchangeId, kind: 'spot' | 'swap'): MarketRules {
    return { exchangeId: id, symbol: 'ETH/USDT', marketId: id === 'bitget' ? 'ETHUSDT' : kind === 'spot' ? 'ETH-USDT' : 'ETH-USDT-SWAP', kind, base: 'ETH', quote: 'USDT', active: true, amountStep: '0.001', contractSize: kind === 'spot' ? '1' : '0.001', minBaseAmount: '0.001', minQuoteNotional: '0.1', priceStep: '0.1' };
  }
  const transports = Object.fromEntries((['bitget', 'okx'] as const).map(id => [id, createSubmissionTransport(id, join(directory, 'submissions.jsonl'), async (input, init) => {
    const raw = JSON.parse(String(init?.body)) as Record<string, string>;
    const endpoint = new URL(String(input)).pathname, marketId = raw.symbol ?? raw.instId!;
    const kind = id === 'bitget' ? endpoint.includes('/spot/') ? 'spot' : 'swap' : marketId.endsWith('-SWAP') ? 'swap' : 'spot';
    const quantity = new Decimal(raw.size ?? raw.sz!);
    const base = id === 'okx' && kind === 'swap' ? quantity.mul('0.001') : id === 'bitget' && kind === 'spot' && raw.orderType === 'market' ? quantity.div(100) : quantity;
    const accepted: Accepted = { id: String(entries().length + 1), exchangeId: id, kind, clientId: raw.clientOid ?? raw.clOrdId!, marketId, base: base.toString(), quote: base.mul(100).toString(), side: raw.side as 'buy' | 'sell', type: (raw.orderType ?? raw.ordType) as 'market' | 'limit', utc: new Date().toISOString() };
    if (entries().some(e => e.exchangeId === id && e.clientId === accepted.clientId)) throw new Error(`independent exchange duplicate create: ${accepted.clientId}`);
    appendDurable(path, accepted);
    return new Response(JSON.stringify({ id: accepted.id }));
  })])) as Record<ExchangeId, typeof fetch>;
  function snapshot(entry: Accepted, request?: OrderRequest): OrderSnapshot {
    const shared = { exchangeId: entry.exchangeId, exchangeOrderId: entry.id, clientOrderId: entry.clientId, symbol: 'ETH/USDT', kind: entry.kind, type: entry.type, side: entry.side, filledBaseQuantity: entry.base, averagePrice: '100', status: 'closed' as const, updatedAt: entry.utc };
    if (entry.exchangeId === 'bitget' && entry.kind === 'spot' && entry.type === 'market') return { ...shared, quantityBasis: 'quote', requestedBaseQuantity: null, remainingBaseQuantity: null, requestedQuoteQuantity: entry.quote, filledQuoteQuantity: entry.quote, remainingQuoteQuantity: '0' };
    return { ...shared, requestedBaseQuantity: request?.baseQuantity ?? entry.base, remainingBaseQuantity: '0' };
  }
  const gateways = Object.fromEntries((['bitget', 'okx'] as const).map(id => {
    const gateway = new FakeExchangeGateway(id);
    for (const kind of ['spot', 'swap'] as const) { gateway.markets.set(`${kind}:ETH/USDT`, rules(id, kind)); gateway.lastPrices.set(`${kind}:ETH/USDT`, '100'); }
    gateway.createOrder = async request => {
      const market = rules(id, request.kind);
      const raw = id === 'bitget' ? { symbol: market.marketId, clientOid: request.clientOrderId, side: request.side, orderType: request.type, size: request.quoteBudget ?? request.baseQuantity, ...(request.kind === 'swap' ? { tradeSide: 'open' } : {}), ...(request.price === undefined ? {} : { price: request.price }) } : { instId: market.marketId, clOrdId: request.clientOrderId, side: request.side, ordType: request.type, sz: request.kind === 'swap' ? new Decimal(request.baseQuantity).div('0.001').toString() : request.baseQuantity, ...(request.kind === 'swap' ? { posSide: 'short' } : {}), ...(request.price === undefined ? {} : { px: request.price }) };
      const response = await transports[id](`https://synthetic.invalid${id === 'okx' ? '/api/v5/trade/order' : request.kind === 'spot' ? '/api/v2/spot/trade/place-order' : '/api/v2/mix/order/place-order'}`, { method: 'POST', body: JSON.stringify(raw) });
      const result = await response.json() as { id: string };
      return { exchangeId: id, exchangeOrderId: result.id, clientOrderId: request.clientOrderId, symbol: request.symbol, kind: request.kind, type: request.type, side: request.side };
    };
    gateway.fetchOrder = async exchangeOrderId => { await new Promise(resolve => setTimeout(resolve, 50)); const entry = entries().find(e => e.id === exchangeOrderId && e.exchangeId === id); if (!entry) throw new Error(`independent original order missing: ${id}/${exchangeOrderId}`); return snapshot(entry); };
    gateway.findOrderByClientId = async clientId => { const entry = entries().find(e => e.clientId === clientId && e.exchangeId === id); return entry ? snapshot(entry) : null; };
    return [id, gateway];
  })) as Record<ExchangeId, FakeExchangeGateway>;
  function account() {
    const wallets: Record<string, Record<string, string>> = { 'bitget:spot': { ETH: '0', USDT: '100000' }, 'bitget:swap': { USDT: '100000' }, 'okx:cash': { ETH: '0', USDT: '100000' } };
    const shorts = { bitget: new Decimal(0), okx: new Decimal(0) };
    for (const e of entries()) {
      const wallet = wallets[e.exchangeId === 'okx' ? 'okx:cash' : `bitget:${e.kind}`]!;
      if (e.kind === 'spot') { wallet.ETH = new Decimal(wallet.ETH ?? '0').plus(e.base).toString(); wallet.USDT = new Decimal(wallet.USDT!).minus(e.quote).toString(); }
      else shorts[e.exchangeId] = shorts[e.exchangeId].plus(e.base);
      wallet.USDT = new Decimal(wallet.USDT!).minus('0.001').toString();
    }
    return { wallets, shorts };
  }
  const clients = Object.fromEntries((['bitget', 'okx'] as const).map(id => [id, {
    async loadMarkets() { return Object.fromEntries((['spot', 'swap'] as const).map(kind => { const r = rules(id, kind); return [kind === 'spot' ? 'ETH/USDT' : 'ETH/USDT:USDT', { ...r, id: r.marketId, spot: kind === 'spot', swap: kind === 'swap', linear: kind === 'swap', settle: kind === 'swap' ? 'USDT' : undefined }]; })); },
    async request(endpoint: string, _api: unknown, method: string, params: Record<string, string>) {
      if (method !== 'GET') throw new Error(`independent observer write forbidden: ${method}`);
      const all = entries().filter(e => e.exchangeId === id), state = account();
      let data: unknown;
      if (endpoint.endsWith('orderInfo') || endpoint.endsWith('detail') || endpoint === 'trade/order') {
        const e = all.find(e => e.id === (params.orderId ?? params.ordId)); if (!e) throw new Error('independent original order not found');
        const raw = id === 'okx' ? { ordId: e.id, clOrdId: e.clientId, instId: e.marketId, side: e.side, ordType: e.type, state: 'filled', posSide: 'short', accFillSz: e.kind === 'swap' ? new Decimal(e.base).div('0.001').toString() : e.base } : { orderId: e.id, clientOid: e.clientId, symbol: e.marketId, side: e.side, orderType: e.type, status: 'filled', state: 'filled', posSide: 'short', tradeSide: 'open', baseVolume: e.base };
        data = id === 'bitget' && e.kind === 'swap' ? raw : [raw];
      } else if (endpoint.endsWith('/fills') || endpoint.endsWith('fills-history')) {
        const rows = all.filter(e => e.id === (params.orderId ?? params.ordId)).map(e => id === 'okx' ? { billId: e.id, tradeId: e.id, ordId: e.id, instId: e.marketId, side: e.side, fillSz: e.kind === 'swap' ? new Decimal(e.base).div('0.001').toString() : e.base, fillPx: '100', feeCcy: 'USDT', fee: '-0.001' } : { tradeId: e.id, orderId: e.id, symbol: e.marketId, side: e.side, ...(e.kind === 'spot' ? { size: e.base, amount: e.quote, feeDetail: { deduction: 'no', feeCoin: 'USDT', totalFee: '-0.001' } } : { baseVolume: e.base, quoteVolume: e.quote, feeDetail: [{ deduction: 'no', feeCoin: 'USDT', totalFee: '-0.001' }] }) });
        data = endpoint.includes('/mix/') ? { fillList: rows } : rows;
      } else if (endpoint === 'v2/spot/account/assets') data = Object.entries(state.wallets['bitget:spot']!).map(([coin, available]) => ({ coin, available, frozen: '0', locked: '0' }));
      else if (endpoint === 'v2/mix/account/accounts') data = [{ marginCoin: 'USDT', accountEquity: state.wallets['bitget:swap']!.USDT, unrealizedPL: '0', coupon: '0' }];
      else if (endpoint === 'account/balance') data = [{ details: Object.entries(state.wallets['okx:cash']!).map(([ccy, cashBal]) => ({ ccy, cashBal, eq: cashBal, upl: '0' })) }];
      else if (endpoint.endsWith('all-position') || endpoint === 'account/positions') data = state.shorts[id].isZero() ? [] : [id === 'okx' ? { instId: rules(id, 'swap').marketId, posSide: 'short', pos: state.shorts[id].div('0.001').toString() } : { symbol: 'ETHUSDT', holdSide: 'short', total: state.shorts[id].toString() }];
      else if (endpoint.endsWith('orders-pending')) data = id === 'bitget' ? { entrustedList: [] } : [];
      else if (endpoint.endsWith('unfilled-orders')) data = [];
      else if (endpoint === 'account/bills') data = all.map(e => ({ billId: e.id, ordId: e.id, subType: '4' }));
      else if (endpoint === 'v2/mix/account/bill') data = { bills: all.filter(e => e.kind === 'swap').map(e => ({ billId: e.id, businessType: 'open_short', symbol: e.marketId })) };
      else throw new Error(`unregistered independent fake GET: ${id}/${endpoint}`);
      return { code: id === 'okx' ? '0' : '00000', data };
    }
  }])) as unknown as ConstructorParameters<typeof DemoObserver>[0];
  return { gateways, observer: new DemoObserver(clients) };
}
