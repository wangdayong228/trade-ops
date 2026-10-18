import { Decimal } from './decimal.js';
import { createConfiguredCcxtExchange, type CcxtMarket } from '../exchanges/ccxt-exchange-gateway.js';
import type { MarketRules } from '../domain/types.js';
import { check, object } from './config.js';
import type { ExchangeId } from './evidence.js';
import type { AccountFact, FillFact, LocalCase, RemoteOrderFact } from './accounting.js';

interface ObservedMarket { kind: 'spot' | 'swap'; marketId: string; contractSize: string; baseCurrency?: string }
interface RawClient {
  loadMarkets(): Promise<Record<string, CcxtMarket>>;
  request(path: string, api: string | string[], method: string, params: Record<string, unknown>): Promise<unknown>;
}
export function numberString(value: unknown, field: string, signed = false): string {
  check(typeof value === 'string' && value.length <= 128 && /^-?\d+(?:\.\d+)?$/.test(value) && (signed || !value.startsWith('-')), field, signed ? 'signed raw decimal string <=128 characters' : 'nonnegative raw decimal string <=128 characters', 'missing-or-invalid');
  return new Decimal(value).toString();
}
function text(value: unknown, field: string): string {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value), field, 'nonempty safe identifier', 'missing-or-invalid');
  return value;
}
function list(value: unknown, field: string): Record<string, unknown>[] {
  check(Array.isArray(value), field, 'explicit list', 'missing-or-invalid');
  return value.map(v => object(v, field));
}
function fee(currency: unknown, delta: unknown) { return { currency: text(currency, 'fee currency'), delta: numberString(delta, 'fee delta', true) }; }
export function decodeFill(id: ExchangeId, market: ObservedMarket, raw: Record<string, unknown>): FillFact {
  const orderId = text(raw[id === 'okx' ? 'ordId' : 'orderId'], 'fill order ID');
  check(raw[id === 'okx' ? 'instId' : 'symbol'] === market.marketId, 'fill market', market.marketId, raw.symbol ?? raw.instId);
  check(raw.side === (market.kind === 'spot' ? 'buy' : 'sell'), 'fill side', market.kind === 'spot' ? 'buy' : 'sell', raw.side);
  const amount = numberString(raw[id === 'okx' ? 'fillSz' : market.kind === 'spot' ? 'size' : 'baseVolume'], 'fill quantity');
  const base = id === 'okx' && market.kind === 'swap' ? new Decimal(amount).mul(market.contractSize).toString() : amount;
  const quote = id === 'okx' ? new Decimal(base).mul(numberString(raw.fillPx, 'fill price')).toString() : numberString(raw[market.kind === 'spot' ? 'amount' : 'quoteVolume'], 'fill quote');
  let fees: FillFact['fees'];
  if (id === 'okx') fees = [fee(raw.feeCcy, raw.fee)];
  else {
    const rows = market.kind === 'spot' ? [object(raw.feeDetail, 'fill feeDetail')] : list(raw.feeDetail, 'fill feeDetail');
    check(rows.length > 0, 'fill fees', 'explicit fees', 'empty');
    fees = rows.map(row => {
      check(row.deduction === 'no', 'fill fee deduction', 'no (coupon/discount unsupported)', row.deduction);
      return fee(row.feeCoin, row.totalFee);
    });
  }
  return { id: text(raw.tradeId, 'fill trade ID'), orderId, exchangeId: id, kind: market.kind, baseCurrency: market.baseCurrency ?? market.marketId.split('-')[0]!, base, quote, fees };
}
export async function readPages<T>(getPage: (cursor?: string) => Promise<T[]>, cursorOf: (row: T) => string, limit = 100): Promise<T[]> {
  const all: T[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const rows = await getPage(cursor);
    check(rows.length <= limit, 'pagination page size', `<=${limit}`, rows.length);
    for (const row of rows) {
      const key = cursorOf(row);
      check(!seen.has(key), 'pagination duplicate', 'strictly new IDs on every page', key);
      seen.add(key); all.push(row);
    }
    if (rows.length < limit) return all;
    const next = cursorOf(rows.at(-1)!);
    check(next !== cursor && next !== '', 'pagination cursor', 'advancing nonempty cursor', next);
    cursor = next;
  }
  throw new Error('pagination completeness check failed: expected terminal short page; actual 100 full pages');
}

export class DemoObserver {
  constructor(private readonly clients: Record<ExchangeId, RawClient>) {}
  static fromEnvironment(env: NodeJS.ProcessEnv): DemoObserver {
    const readOnly: typeof fetch = (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      check(method === 'GET', 'observer method', 'GET', method);
      return fetch(input, init);
    };
    return new DemoObserver(Object.fromEntries((['bitget', 'okx'] as const).map(id => [id, createConfiguredCcxtExchange(id, env, readOnly)])) as unknown as Record<ExchangeId, RawClient>);
  }
  private async get(id: ExchangeId, path: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const api = id === 'okx' ? 'private' : ['private', path.includes('/spot/') ? 'spot' : 'mix'];
    const response = object(await this.clients[id].request(path, api, 'GET', params), `${id} ${path}`);
    check(response.code === (id === 'okx' ? '0' : '00000'), `${id} ${path} response`, 'success code', response.code);
    check(response.data !== undefined, `${id} ${path} data`, 'present', 'missing');
    return response.data;
  }
  private async market(id: ExchangeId, symbol: string, kind: 'spot' | 'swap', bound?: MarketRules): Promise<ObservedMarket> {
    const all = await this.clients[id].loadMarkets();
    const candidate = all[kind === 'spot' ? symbol : `${symbol}:USDT`];
    check(candidate && candidate.active === true && candidate.quote === 'USDT' && candidate[kind] === true && (kind === 'spot' || candidate.linear === true && candidate.settle === 'USDT'), 'observer market', `${id} active linear ${symbol}/${kind}`, candidate?.id ?? 'missing');
    const contractSize = kind === 'spot' ? '1' : String(candidate.contractSize);
    check(new Decimal(contractSize).gt(0), 'observer contractSize', '>0', contractSize);
    if (bound) check(candidate.id === bound.marketId && new Decimal(contractSize).eq(bound.contractSize), 'observer market binding', `${bound.marketId}/${bound.contractSize}`, `${candidate.id}/${contractSize}`);
    return { kind, marketId: candidate.id, contractSize, baseCurrency: candidate.base };
  }
  async observeOrders(local: LocalCase): Promise<RemoteOrderFact[]> {
    const result: RemoteOrderFact[] = [];
    for (const order of local.orders) {
      const id = order.exchangeId as ExchangeId, kind = order.request.kind;
      const market = await this.market(id, order.request.symbol, kind, kind === 'spot' ? local.spotMarket : local.contractMarket);
      check(order.exchangeOrderId !== null, 'observer original exchange ID', 'known ID', 'null');
      const params = id === 'okx' ? { instId: market.marketId, ordId: order.exchangeOrderId } : { symbol: market.marketId, orderId: order.exchangeOrderId, ...(kind === 'swap' ? { productType: 'USDT-FUTURES' } : {}) };
      const data = await this.get(id, id === 'okx' ? 'trade/order' : kind === 'spot' ? 'v2/spot/trade/orderInfo' : 'v2/mix/order/detail', params);
      const rows = id === 'okx' || kind === 'spot' ? list(data, 'order detail') : [object(data, 'order detail')];
      check(rows.length === 1, 'order detail count', '1', rows.length);
      const raw = rows[0]!;
      const fills = await readPages(async cursor => {
        const data = await this.get(id, id === 'okx' ? 'trade/fills-history' : kind === 'spot' ? 'v2/spot/trade/fills' : 'v2/mix/order/fills', { ...params, limit: 100, ...(cursor === undefined ? {} : { [id === 'okx' ? 'after' : 'idLessThan']: cursor }) });
        return id === 'bitget' && kind === 'swap' ? list(object(data, 'fills').fillList, 'fillList') : list(data, 'fills');
      }, row => text(row[id === 'okx' ? 'billId' : 'tradeId'], 'fill cursor'));
      const statusValue = raw[id === 'okx' || kind === 'swap' ? 'state' : 'status'];
      const status = ['filled', 'full_fill'].includes(String(statusValue)) ? 'closed' : ['cancelled', 'canceled', 'cancel', 'mmp_canceled'].includes(String(statusValue)) ? 'canceled' : ['live', 'new', 'partially_filled', 'partial_fill'].includes(String(statusValue)) ? 'open' : 'unknown';
      const filled = numberString(raw[id === 'okx' ? 'accFillSz' : 'baseVolume'], 'order cumulative fill');
      if (kind === 'swap') check(id === 'okx' ? raw.posSide === 'short' : raw.tradeSide === 'open' && raw.posSide === 'short', 'remote position side', 'opening short', `${String(raw.posSide)}/${String(raw.tradeSide)}`);
      result.push({ exchangeId: id, exchangeOrderId: text(raw[id === 'okx' ? 'ordId' : 'orderId'], 'order ID'), clientOrderId: text(raw[id === 'okx' ? 'clOrdId' : 'clientOid'], 'order client ID'), marketId: text(raw[id === 'okx' ? 'instId' : 'symbol'], 'order market'), kind, side: text(raw.side, 'order side'), type: text(raw[id === 'okx' ? 'ordType' : 'orderType'], 'order type'), status, positionSide: kind === 'swap' ? 'short' : 'spot', filledBase: id === 'okx' && kind === 'swap' ? new Decimal(filled).mul(market.contractSize).toString() : filled, fills: fills.map(row => decodeFill(id, market, row)) });
    }
    return result;
  }
  async baseline(symbol: string): Promise<AccountFact> { return this.account(symbol); }
  async finalize(symbol: string, since: number, knownOrderIds: string[]): Promise<AccountFact> { return this.account(symbol, since, knownOrderIds); }
  private async account(symbol: string, since?: number, knownOrderIds: string[] = []): Promise<AccountFact> {
    const valuation: NonNullable<AccountFact['valuation']> = {};
    const facts: AccountFact = { wallets: {}, positions: { bitget: { short: '0', long: '0' }, okx: { short: '0', long: '0' } }, openOrders: [], funding: [], valuation };
    for (const id of ['bitget', 'okx'] as const) {
      const spot = await this.market(id, symbol, 'spot'), swap = await this.market(id, symbol, 'swap');
      if (id === 'bitget') {
        const assets = list(await this.get(id, 'v2/spot/account/assets', { assetType: 'all' }), 'spot assets');
        facts.wallets['bitget:spot'] = Object.fromEntries(assets.map(a => [text(a.coin, 'asset coin'), new Decimal(numberString(a.available, 'asset available')).plus(numberString(a.frozen, 'asset frozen')).plus(numberString(a.locked, 'asset locked')).toString()]));
        const accounts = list(await this.get(id, 'v2/mix/account/accounts', { productType: 'USDT-FUTURES' }), 'swap accounts');
        const usdt = accounts.find(a => a.marginCoin === 'USDT'); check(usdt, 'swap cash', 'USDT account', 'missing');
        check(numberString(usdt.coupon, 'swap coupon') === '0', 'swap coupon', '0', usdt.coupon);
        facts.wallets['bitget:swap'] = { USDT: new Decimal(numberString(usdt.accountEquity, 'account equity', true)).minus(numberString(usdt.unrealizedPL, 'unrealized PnL', true)).toString() };
        valuation['bitget:swap:USDT'] = { equity: numberString(usdt.accountEquity, 'account equity', true), unrealizedPnl: numberString(usdt.unrealizedPL, 'unrealized PnL', true) };
      } else {
        const balances = list(await this.get(id, 'account/balance'), 'cash accounts'); check(balances.length === 1, 'cash account count', '1', balances.length);
        facts.wallets['okx:cash'] = Object.fromEntries(list(balances[0]!.details, 'cash details').map(a => {
          const currency = text(a.ccy, 'cash currency');
          valuation[`okx:cash:${currency}`] = { equity: numberString(a.eq, `${currency} equity`, true), unrealizedPnl: numberString(a.upl, `${currency} unrealized PnL`, true) };
          return [currency, numberString(a.cashBal, 'cash balance', true)];
        }));
      }
      const positions = list(await this.get(id, id === 'okx' ? 'account/positions' : 'v2/mix/position/all-position', id === 'okx' ? { instType: 'SWAP' } : { productType: 'USDT-FUTURES', marginCoin: 'USDT' }), 'positions');
      for (const p of positions) {
        const quantity = numberString(p[id === 'okx' ? 'pos' : 'total'], 'position quantity');
        if (quantity === '0') continue;
        check(p[id === 'okx' ? 'instId' : 'symbol'] === swap.marketId, 'position market', swap.marketId, p.instId ?? p.symbol);
        const side = p[id === 'okx' ? 'posSide' : 'holdSide']; check(side === 'short' || side === 'long', 'position side', 'hedged short or long', side);
        facts.positions[id][side] = new Decimal(facts.positions[id][side]).plus(new Decimal(quantity).mul(id === 'okx' ? swap.contractSize : '1')).toString();
      }
      for (const market of [spot, swap]) {
        const data = await this.get(id, id === 'okx' ? 'trade/orders-pending' : market.kind === 'spot' ? 'v2/spot/trade/unfilled-orders' : 'v2/mix/order/orders-pending', id === 'okx' ? { instId: market.marketId, limit: 100 } : { symbol: market.marketId, limit: 100, ...(market.kind === 'swap' ? { productType: 'USDT-FUTURES' } : {}) });
        const rows = id === 'bitget' && market.kind === 'swap' ? list(object(data, 'open orders').entrustedList, 'open orders') : list(data, 'open orders');
        for (const row of rows) facts.openOrders.push(`${id}:${text(row[id === 'okx' ? 'ordId' : 'orderId'], 'open order ID')}`);
      }
      if (since !== undefined) {
        const bills = await readPages(async cursor => {
          const data = await this.get(id, id === 'okx' ? 'account/bills' : 'v2/mix/account/bill', { ...(id === 'okx' ? { begin: since } : { startTime: since, productType: 'USDT-FUTURES' }), limit: 100, ...(cursor === undefined ? {} : { [id === 'okx' ? 'after' : 'idLessThan']: cursor }) });
          return id === 'okx' ? list(data, 'bills') : list(object(data, 'bills').bills, 'bills');
        }, b => text(b.billId, 'bill ID'));
        for (const bill of bills) {
          const funding = id === 'okx' ? ['173', '174'].includes(String(bill.subType)) : bill.businessType === 'contract_settle_fee';
          if (funding) facts.funding.push({ id: text(bill.billId, 'funding bill ID'), exchangeId: id, currency: text(bill[id === 'okx' ? 'ccy' : 'coin'], 'funding currency'), delta: numberString(bill[id === 'okx' ? 'balChg' : 'amount'], 'funding delta', true) });
          else {
            // Classic Bitget bills do not expose an order ID: only known opening-short bills are eligible;
            // exact independent wallet/fill equality below still rejects unexplained movements.
            const known = id === 'okx' ? knownOrderIds.includes(`${id}:${String(bill.ordId)}`) : bill.businessType === 'open_short' && bill.symbol === swap.marketId;
            check(known, 'account activity', 'this run trade or funding', `${id}/${String(bill.type ?? bill.businessType)}/${String(bill.billId)}`);
          }
        }
      }
    }
    return facts;
  }
}
