import {
  createConfiguredCcxtExchange,
  type CcxtExchangeLike,
  type CcxtMarket
} from '../../src/exchanges/ccxt-exchange-gateway.js';

export const OFFLINE_SYMBOL = 'BTC/USDT';
export const OFFLINE_SWAP_SYMBOL = 'BTC/USDT:USDT';

export interface SyntheticResponse {
  readonly status?: number;
  readonly body: string;
}

export interface SyntheticPost {
  readonly path: string;
  /** Request body as one order object; OKX wraps it in a batch array. */
  readonly order: Readonly<Record<string, unknown>>;
}

function swapMarket(exchangeId: 'bitget' | 'okx'): CcxtMarket {
  const okx = exchangeId === 'okx';
  return {
    id: okx ? 'BTC-USDT-SWAP' : 'BTCUSDT', symbol: OFFLINE_SWAP_SYMBOL,
    base: 'BTC', quote: 'USDT', settle: 'USDT', type: 'swap', spot: false, margin: false,
    swap: true, future: false, option: false, contract: true, linear: true, inverse: false,
    active: true, contractSize: okx ? 0.01 : 1,
    precision: { amount: okx ? 0.01 : 0.001, price: 0.1 },
    limits: {
      amount: { min: okx ? 0.01 : 0.001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: okx ? undefined : 5, max: undefined }
    },
    info: okx ? { instId: 'BTC-USDT-SWAP', instType: 'SWAP' } : {}
  };
}

/**
 * The production CCXT adapter (signing, HTTP parsing and handleErrors) over an
 * injected transport. Only order POSTs are answered; anything else fails closed.
 */
export function offlineCcxtExchange(
  exchangeId: 'bitget' | 'okx',
  respond: (post: SyntheticPost) => SyntheticResponse | Promise<SyntheticResponse>
): { readonly exchange: CcxtExchangeLike; readonly posts: SyntheticPost[] } {
  const posts: SyntheticPost[] = [];
  const prefix = `TRADING_${exchangeId.toUpperCase()}`;
  const exchange = createConfiguredCcxtExchange(exchangeId, {
    [`${prefix}_API_KEY`]: 'synthetic-key',
    [`${prefix}_SECRET`]: 'synthetic-secret',
    [`${prefix}_PASSWORD`]: 'synthetic-password'
  }, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== 'POST' || !/\/(?:place-order|batch-orders)$/u.test(path)) {
      throw new Error(`unexpected synthetic request: ${String(init?.method)} ${path}`);
    }
    const parsed = JSON.parse(String(init.body)) as unknown;
    const order = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown>;
    const post = { path, order };
    posts.push(post);
    const { status = 200, body } = await respond(post);
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  });
  const market = swapMarket(exchangeId);
  (exchange as unknown as { setMarkets(markets: unknown[]): void }).setMarkets([market]);
  exchange.loadMarkets = async () => ({ [OFFLINE_SWAP_SYMBOL]: market });
  exchange.fetchTicker = async () => ({ bid: '60000', ask: '60000', last: '60000' });
  return { exchange, posts };
}

export function okxRejection(sCode: string, clOrdId: unknown, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    code: '1', msg: 'All operations failed', inTime: '1', outTime: '2',
    data: [{ clOrdId, ordId: '', sCode, sMsg: `synthetic ${sCode}`, tag: '', ts: '1' }], ...overrides
  });
}

export function bitgetRejection(code: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ code, msg: `synthetic ${code}`, requestTime: 1, data: null, ...overrides });
}
