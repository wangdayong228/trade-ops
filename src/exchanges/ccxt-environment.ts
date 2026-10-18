import type { ExchangeEnvironment } from '../config/exchange-environment.js';

// Pinned CCXT 4.5.68 classic profiles: exact method/path pairs, no account mutation or cancel endpoints.
const PUBLIC_PATHS = {
  bitget: ['/api/v2/public/time', '/api/v2/spot/public/coins', '/api/v2/spot/public/symbols', '/api/v2/mix/market/contracts', '/api/v2/spot/market/tickers', '/api/v2/mix/market/ticker', '/api/v2/mix/market/tickers'],
  okx: ['/api/v5/public/time', '/api/v5/public/instruments', '/api/v5/market/ticker']
};
const PRIVATE_GET_PATHS = {
  bitget: ['/api/v2/spot/account/assets', '/api/v2/mix/account/account', '/api/v2/mix/account/accounts', '/api/v2/mix/position/all-position', '/api/v2/mix/position/adlRank', '/api/v2/spot/trade/orderInfo', '/api/v2/mix/order/detail', '/api/v2/spot/trade/unfilled-orders', '/api/v2/mix/order/orders-pending', '/api/v2/spot/trade/history-orders', '/api/v2/mix/order/orders-history'],
  okx: ['/api/v5/asset/currencies', '/api/v5/account/config', '/api/v5/account/leverage-info', '/api/v5/account/balance', '/api/v5/account/positions', '/api/v5/trade/order', '/api/v5/trade/orders-pending', '/api/v5/trade/orders-history', '/api/v5/trade/orders-history-archive']
};
const PRIVATE_POST_PATHS = {
  bitget: ['/api/v2/spot/trade/place-order', '/api/v2/mix/order/place-order'],
  okx: ['/api/v5/trade/order', '/api/v5/trade/batch-orders']
};

// Independent demo test observer. GET-only transport is enforced by its client.
PRIVATE_GET_PATHS.bitget.push('/api/v2/spot/trade/fills', '/api/v2/mix/order/fills', '/api/v2/mix/account/bill');
PRIVATE_GET_PATHS.okx.push('/api/v5/trade/fills-history', '/api/v5/account/bills');

export function configureCcxtEnvironment(client: { setSandboxMode(enabled: boolean): void }, environment: ExchangeEnvironment): void {
  if (environment === 'demo') client.setSandboxMode(true);
}

export function assertCcxtRequestEnvironment(exchangeId: 'bitget' | 'okx', environment: ExchangeEnvironment, input: RequestInfo | URL, init?: RequestInit): void {
  const request = input instanceof Request ? input : undefined;
  const path = new URL(request?.url ?? String(input)).pathname;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers ?? request?.headers);
  const header = exchangeId === 'bitget' ? 'paptrading' : 'x-simulated-trading';
  const actual = headers.get(header);
  if (environment === 'production') {
    if (actual !== null) throw new Error(`CCXT environment check failed: ${exchangeId} ${method} ${path}; expected production without ${header}, actual ${actual}`);
    return;
  }
  const publicPath = method === 'GET' && PUBLIC_PATHS[exchangeId].includes(path);
  const privatePath = method === 'GET' && PRIVATE_GET_PATHS[exchangeId].includes(path)
    || method === 'POST' && PRIVATE_POST_PATHS[exchangeId].includes(path);
  if (!publicPath && !privatePath) throw new Error(`CCXT demo path check failed: ${exchangeId} ${method} ${path}; expected registered method/path`);
  if (privatePath && actual !== '1') throw new Error(`CCXT environment check failed: ${exchangeId} ${method} ${path}; expected ${header}=1, actual ${actual ?? 'missing'}`);
  if (publicPath && actual !== null && actual !== '1') throw new Error(`CCXT environment check failed: ${exchangeId} ${method} ${path}; expected absent or ${header}=1, actual ${actual}`);
}
