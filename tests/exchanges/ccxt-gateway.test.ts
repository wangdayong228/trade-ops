import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteStrategyRepository } from '../../src/storage/sqlite-strategy-repository.js';
import { ConfirmationService } from '../../src/strategy/confirmation-service.js';
import { HedgeCoordinator } from '../../src/strategy/hedge-coordinator.js';
import { HedgeReconciliation } from '../../src/strategy/hedge-reconciliation.js';
import {
  AuthenticationError,
  NetworkError,
  OrderNotFound,
  PermissionDenied,
  bitget as BitgetCcxtAdapter,
  okx as OkxCcxtAdapter,
  functions
} from 'ccxt';
import {
  loadExchangeCredentials
} from '../../src/config/exchange-credentials.js';
import { makeClientOrderId } from '../../src/domain/client-order-id.js';
import type {
  AccountSettings,
  MarketKind,
  OrderRequest,
  OrderSnapshot
} from '../../src/domain/types.js';
import {
  TradeOpsError,
  withErrorPhase,
  type ErrorCode,
  type ErrorDetail
} from '../../src/errors/trade-ops-error.js';
import {
  CcxtExchangeGateway,
  createConfiguredCcxtExchange,
  type CcxtExchangeLike,
  type CcxtMarket,
  type CcxtOrder
} from '../../src/exchanges/ccxt-exchange-gateway.js';
import {
  NoOrderSubmittedError
} from '../../src/exchanges/exchange-gateway.js';
import {
  buildCreateOrderParams
} from '../../src/exchanges/exchange-profile.js';
import { ExchangeRegistry } from '../../src/exchanges/exchange-registry.js';
import { PreflightService } from '../../src/strategy/preflight-service.js';
import { publicErrorDetail } from '../../src/http/public-error.js';

function market(overrides: Partial<CcxtMarket> = {}): CcxtMarket {
  return {
    id: 'BTCUSDT',
    symbol: 'BTC/USDT',
    base: 'BTC',
    quote: 'USDT',
    settle: undefined,
    type: 'spot',
    spot: true,
    margin: false,
    swap: false,
    future: false,
    option: false,
    contract: false,
    linear: undefined,
    inverse: undefined,
    active: true,
    contractSize: undefined,
    precision: {
      amount: 0.000001,
      price: 0.1
    },
    limits: {
      amount: { min: 0.000001, max: 1000 },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 1, max: 100000000 }
    },
    info: {},
    ...overrides
  };
}

function swapMarket(overrides: Partial<CcxtMarket> = {}): CcxtMarket {
  return market({
    id: 'BTC-USDT-SWAP',
    symbol: 'BTC/USDT:USDT',
    settle: 'USDT',
    type: 'swap',
    spot: false,
    swap: true,
    contract: true,
    linear: true,
    inverse: false,
    contractSize: 0.001,
    precision: {
      amount: 1,
      price: 0.1
    },
    limits: {
      amount: { min: 1, max: undefined },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 1, max: 100000000 }
    },
    ...overrides
  });
}

function bitgetSwapMarket(
  overrides: Partial<CcxtMarket> = {}
): CcxtMarket {
  return swapMarket({
    id: 'BTCUSDT',
    contractSize: 1,
    precision: {
      amount: 0.001,
      price: 0.1
    },
    limits: {
      amount: { min: 0.001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 5, max: undefined }
    },
    ...overrides
  });
}

function okxSpotMarket(
  overrides: Partial<CcxtMarket> = {}
): CcxtMarket {
  return market({
    id: 'BTC-USDT',
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: undefined, max: 100000000 }
    },
    ...overrides
  });
}

function classicBitgetSpotMarket(
  rawMinimum: unknown = '0',
  unifiedMinimum: unknown = 0,
  amountStep: unknown = 0.000001,
  costMinimum: unknown = 1
): CcxtMarket {
  return market({
    info: { minTradeAmount: rawMinimum },
    precision: {
      amount: amountStep as CcxtMarket['precision']['amount'],
      price: 0.1
    },
    limits: {
      amount: {
        min: unifiedMinimum as CcxtMarket['limits']['amount']['min'],
        max: 1000
      },
      price: { min: 0.1, max: 10000000 },
      cost: {
        min: costMinimum as CcxtMarket['limits']['cost']['min'],
        max: 100000000
      }
    }
  });
}

function ccxtOrder(overrides: Partial<CcxtOrder> = {}): CcxtOrder {
  return {
    id: 'exchange-order-1',
    clientOrderId: 'clientorderid0000000000000000001',
    timestamp: 1785024000000,
    datetime: '2026-07-26T00:00:00.000Z',
    lastTradeTimestamp: undefined,
    lastUpdateTimestamp: 1785024000000,
    status: 'open',
    symbol: 'BTC/USDT',
    type: 'limit',
    timeInForce: 'GTC',
    side: 'buy',
    price: 60000,
    average: 60000,
    amount: 0.01,
    filled: 0,
    remaining: 0.01,
    cost: 0,
    trades: [],
    fees: [],
    fee: undefined,
    info: {},
    ...overrides
  };
}

interface CreateCall {
  symbol: string;
  type: string;
  side: string;
  amount: string;
  price: string | undefined;
  params: Record<string, unknown>;
}

interface FetchOrderCall {
  id: string;
  symbol: string | undefined;
  params: Record<string, unknown>;
}

class CcxtDouble implements CcxtExchangeLike {
  readonly has = {
    fetchOpenOrders: true,
    fetchClosedOrders: true,
    fetchPositionMode: true,
    fetchLeverage: true,
    fetchPositions: true
  };
  precisionMode = functions.TICK_SIZE;
  readonly markets: Record<string, CcxtMarket> = {};
  readonly events: string[] = [];
  readonly createCalls: CreateCall[] = [];
  readonly fetchOrderCalls: FetchOrderCall[] = [];
  readonly balanceCalls: Array<Record<string, unknown>> = [];
  readonly leverageCalls: Array<{ symbol: string; params: Record<string, unknown> }> = [];
  readonly setMarginModeCalls: Array<{
    marginMode: string;
    symbol: string | undefined;
  }> = [];
  readonly openOrderCalls: string[] = [];
  readonly closedOrderCalls: string[] = [];
  amountPrecisionResult: string | undefined;
  pricePrecisionResult: string | undefined;
  costPrecisionResult: string | undefined;
  ticker: {
    ask?: number | string;
    bid?: number | string;
    last?: number | string;
  } = {
    ask: 60001,
    bid: 59999,
    last: 60000
  };
  balance: Record<string, unknown> = {
    free: { USDT: 1234.5 },
    used: { USDT: 0 },
    total: { USDT: 1234.5 },
    USDT: { free: 1234.5, used: 0, total: 1234.5 },
    info: {}
  };
  balanceError: unknown;
  tickerError: unknown;
  createResult: CcxtOrder = ccxtOrder();
  createError: Error | undefined;
  fetchOrderResult: CcxtOrder = ccxtOrder();
  fetchOrderError: unknown;
  openOrders: CcxtOrder[] = [];
  closedOrders: CcxtOrder[] = [];
  positions: Array<Record<string, unknown>> = [];
  leverage: Record<string, unknown> = {
    info: {
      marginMode: 'crossed',
      posMode: 'one_way_mode'
    },
    symbol: 'BTC/USDT:USDT',
    marginMode: 'cross',
    longLeverage: 3,
    shortLeverage: 3
  };
  positionMode: Record<string, unknown> = {
    info: { posMode: 'net_mode' },
    hedged: false
  };
  loadMarketsErrorOnReload: unknown;

  constructor(readonly id: 'bitget' | 'okx') {
    if (id === 'bitget') {
      this.balance.info = [{ marginCoin: 'USDT', available: '1234.5', maxTransferOut: '1234.5', accountEquity: '1234.5', locked: '0' }];
    }
    if (id === 'okx') {
      this.leverage.info = [{
        instId: 'BTC-USDT-SWAP', mgnMode: 'cross', posSide: 'net', lever: '3'
      }];
    }
  }

  async loadMarkets(reload = false): Promise<Record<string, CcxtMarket>> {
    this.events.push(reload ? 'loadMarkets:true' : 'loadMarkets');
    if (reload && this.loadMarketsErrorOnReload !== undefined) {
      throw this.loadMarketsErrorOnReload;
    }
    return this.markets;
  }

  amountToPrecision(symbol: string, amount: number): string {
    const value = String(amount);
    this.events.push(`amountToPrecision:${symbol}:${value}`);
    return this.amountPrecisionResult ?? value;
  }

  priceToPrecision(symbol: string, price: number): string {
    const value = String(price);
    this.events.push(`priceToPrecision:${symbol}:${value}`);
    return this.pricePrecisionResult ?? value;
  }

  costToPrecision(symbol: string, cost: number): string {
    const value = String(cost);
    this.events.push(`costToPrecision:${symbol}:${value}`);
    return this.costPrecisionResult ?? value;
  }

  async fetchBalance(
    params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    this.events.push('fetchBalance');
    this.balanceCalls.push(structuredClone(params));
    if (this.balanceError !== undefined) {
      throw this.balanceError;
    }
    return this.balance;
  }

  async fetchTicker(
    symbol: string
  ): Promise<{
    ask?: number | string;
    bid?: number | string;
    last?: number | string;
  }> {
    this.events.push(`fetchTicker:${symbol}`);
    if (this.tickerError !== undefined) {
      throw this.tickerError;
    }
    return this.ticker;
  }

  async createOrder(
    symbol: string,
    type: string,
    side: string,
    amount: number,
    price: number | undefined,
    params: Record<string, unknown>
  ): Promise<CcxtOrder> {
    const call = {
      symbol,
      type,
      side,
      amount: String(amount),
      price: price === undefined ? undefined : String(price),
      params: structuredClone(params)
    };
    this.events.push(`createOrder:${symbol}`);
    this.createCalls.push(call);
    if (this.createError !== undefined) {
      throw this.createError;
    }
    return structuredClone(this.createResult);
  }

  async fetchOrder(
    id: string,
    symbol?: string,
    params: Record<string, unknown> = {}
  ): Promise<CcxtOrder> {
    this.events.push(`fetchOrder:${symbol ?? ''}`);
    this.fetchOrderCalls.push({
      id,
      symbol,
      params: structuredClone(params)
    });
    if (this.fetchOrderError !== undefined) {
      throw this.fetchOrderError;
    }
    return structuredClone(this.fetchOrderResult);
  }

  async fetchOpenOrders(symbol?: string): Promise<CcxtOrder[]> {
    this.events.push(`fetchOpenOrders:${symbol ?? ''}`);
    this.openOrderCalls.push(symbol ?? '');
    return structuredClone(this.openOrders);
  }

  async fetchClosedOrders(symbol?: string): Promise<CcxtOrder[]> {
    this.events.push(`fetchClosedOrders:${symbol ?? ''}`);
    this.closedOrderCalls.push(symbol ?? '');
    return structuredClone(this.closedOrders);
  }

  async fetchPositions(
    symbols?: string[]
  ): Promise<Array<Record<string, unknown>>> {
    this.events.push(`fetchPositions:${symbols?.join(',') ?? ''}`);
    return structuredClone(this.positions);
  }

  async fetchLeverage(
    symbol: string, params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    this.events.push(`fetchLeverage:${symbol}`);
    this.leverageCalls.push({ symbol, params: structuredClone(params) });
    return structuredClone(this.leverage);
  }

  async fetchPositionMode(symbol?: string): Promise<Record<string, unknown>> {
    this.events.push(`fetchPositionMode:${symbol ?? ''}`);
    return structuredClone(this.positionMode);
  }

  async setMarginMode(
    marginMode: string,
    symbol?: string
  ): Promise<Record<string, unknown>> {
    this.setMarginModeCalls.push({ marginMode, symbol });
    return {};
  }
}

class CachedCcxtDouble extends CcxtDouble {
  private cachedMarkets: Record<string, CcxtMarket> | undefined;

  primeCache(): void {
    this.cachedMarkets = structuredClone(this.markets);
  }

  override async loadMarkets(
    reload = false
  ): Promise<Record<string, CcxtMarket>> {
    this.events.push(reload ? 'loadMarkets:true' : 'loadMarkets');
    if (reload && this.loadMarketsErrorOnReload !== undefined) {
      throw this.loadMarketsErrorOnReload;
    }
    if (reload || this.cachedMarkets === undefined) {
      this.cachedMarkets = structuredClone(this.markets);
    }
    return structuredClone(this.cachedMarkets);
  }
}

interface SnapshotLike {
  readonly identity: Readonly<{
    exchangeId: string;
    symbol: string;
    marketId: string;
    kind: MarketKind;
    base: string;
    quote: 'USDT';
    active: boolean;
  }>;
  quantityRules(): Readonly<{
    amountStep: string;
    contractSize: string;
    minBaseAmount: string;
    maxBaseAmount?: string;
    priceStep: string;
  }>;
  notionalRules(): Readonly<{
    minQuoteNotional?: string;
    maxQuoteNotional?: string;
  }>;
  fetchAccountSettings(): Promise<AccountSettings>;
  fetchLastPrice(): Promise<string>;
}

interface SnapshotGatewayLike {
  loadMarketSnapshot(
    symbol: string,
    kind: MarketKind,
    options?: { readonly reload?: boolean }
  ): Promise<SnapshotLike>;
}

function snapshotGateway(
  gateway: CcxtExchangeGateway
): SnapshotGatewayLike {
  const candidate = gateway as unknown as Partial<SnapshotGatewayLike>;
  assert.equal(
    typeof candidate.loadMarketSnapshot,
    'function',
    'CcxtExchangeGateway must expose loadMarketSnapshot'
  );
  return candidate as SnapshotGatewayLike;
}

function isTradeOpsFailure(
  code: ErrorCode,
  exchangeId?: string,
  field?: string
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert(error instanceof TradeOpsError);
    assert.equal(error.detail.code, code);
    assert.equal(error.detail.phase, 'preflight');
    if (exchangeId !== undefined) {
      assert.equal('exchangeId' in error.detail.subject
        ? error.detail.subject.exchangeId
        : undefined, exchangeId);
    }
    if (field !== undefined) {
      assert.equal('field' in error.detail.subject
        ? error.detail.subject.field
        : undefined, field);
    }
    assert.match(error.detail.message, /期望 .*实际为/);
    return true;
  };
}

function isPreciseTradeOpsFailure(
  code: ErrorCode,
  options: {
    phase?: 'preflight' | 'confirmation';
    subjectType: string;
    exchangeId?: string;
    symbol?: string;
    kind?: string;
    field?: string;
    expected: unknown;
    actual: unknown;
    forbidden?: readonly string[];
  }
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert(error instanceof TradeOpsError);
    assert.equal(error.detail.code, code);
    assert.equal(error.detail.phase, options.phase ?? 'preflight');
    assert.equal(error.detail.subject.type, options.subjectType);
    const subject = error.detail.subject as unknown as Record<string, unknown>;
    for (const [key, expected] of [
      ['exchangeId', options.exchangeId],
      ['symbol', options.symbol],
      ['kind', options.kind],
      ['field', options.field]
    ] as const) {
      if (expected !== undefined) {
        assert.equal(
          subject[key],
          expected
        );
      }
    }
    assert.deepEqual(error.detail.expected, options.expected);
    assert.deepEqual(error.detail.actual, options.actual);
    const rendered = JSON.stringify(error);
    for (const forbidden of options.forbidden ?? []) {
      assert.doesNotMatch(rendered, new RegExp(forbidden));
    }
    assert.equal('cause' in error.detail, false);
    assert.equal('stack' in error.detail, false);
    return true;
  };
}

function isRedactedLeverageFailure(
  forbidden: readonly string[]
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'ACCOUNT_LEVERAGE_MISMATCH');
    assert.equal(error.detail.phase, 'preflight');
    assert.deepEqual(error.detail.subject, {
      type: 'account',
      exchangeId: 'okx',
      symbol: 'BTC/USDT:USDT',
      field: 'leverage'
    });
    assert.equal(
      error.detail.expected,
      'finite decimal greater than zero'
    );
    assert.equal(typeof error.detail.actual, 'string');
    assert.notEqual(error.detail.actual, '');
    const rendered = JSON.stringify(publicErrorDetail(error, forbidden));
    for (const value of forbidden) {
      assert.equal(rendered.includes(value), false);
    }
    assert.equal('cause' in error.detail, false);
    assert.equal('stack' in error.detail, false);
    return true;
  };
}

function assertNoCcxtCalls(
  exchanges: readonly CcxtDouble[],
  forbiddenEventPrefixes: readonly string[]
): void {
  const unexpectedEvents = exchanges.flatMap((exchange) => (
    exchange.events.filter((event) => (
      forbiddenEventPrefixes.some((prefix) => event.startsWith(prefix))
    ))
  ));
  assert.deepEqual(unexpectedEvents, []);
  for (const exchange of exchanges) {
    assert.deepEqual(exchange.createCalls, []);
    assert.deepEqual(exchange.setMarginModeCalls, []);
  }
}

function makeGateway(
  exchangeId: 'bitget' | 'okx',
  markets: CcxtMarket[] = exchangeId === 'bitget'
    ? [market(), bitgetSwapMarket()]
    : [okxSpotMarket(), swapMarket()]
): { gateway: CcxtExchangeGateway; ccxt: CcxtDouble } {
  const ccxt = new CcxtDouble(exchangeId);
  for (const configuredMarket of markets) {
    ccxt.markets[configuredMarket.symbol] = configuredMarket;
  }
  return {
    gateway: new CcxtExchangeGateway(exchangeId, ccxt),
    ccxt
  };
}

function configuredCcxtParser(exchangeId: 'bitget' | 'okx'): BitgetCcxtAdapter | OkxCcxtAdapter {
  const client = createConfiguredCcxtExchange(exchangeId, {
    TRADING_ENVIRONMENT: 'production',
    TRADING_BITGET_API_KEY: 'fake-key',
    TRADING_BITGET_SECRET: 'fake-secret',
    TRADING_BITGET_PASSWORD: 'fake-password',
    TRADING_OKX_API_KEY: 'fake-key',
    TRADING_OKX_SECRET: 'fake-secret',
    TRADING_OKX_PASSWORD: 'fake-password'
  }, async () => { throw new Error('synthetic network access forbidden'); });
  assert.ok(client instanceof BitgetCcxtAdapter || client instanceof OkxCcxtAdapter);
  return client;
}

function makeCcxtPreflight(options: {
  spotMarket?: Partial<CcxtMarket>;
  contractMarket?: Partial<CcxtMarket>;
  positionMode?: Record<string, unknown>;
  positions?: Array<Record<string, unknown>>;
} = {}): {
  service: PreflightService;
  registry: ExchangeRegistry;
  spotCcxt: CcxtDouble;
  contractCcxt: CcxtDouble;
} {
  const spotCcxt = new CcxtDouble('bitget');
  const contractCcxt = new CcxtDouble('okx');
  const configuredSpot = market(options.spotMarket);
  const configuredContract = swapMarket(options.contractMarket);
  spotCcxt.markets[configuredSpot.symbol] = configuredSpot;
  contractCcxt.markets[configuredContract.symbol] = configuredContract;
  contractCcxt.positionMode = options.positionMode ?? {
    info: { posMode: 'long_short_mode' },
    hedged: true
  };
  contractCcxt.positions = options.positions ?? [{
    symbol: 'BTC/USDT:USDT',
    side: 'short',
    contracts: 1,
    contractSize: 0.001,
    marginMode: 'isolated',
    hedged: true,
    leverage: 2,
    info: {}
  }];
  const spot = new CcxtExchangeGateway('bitget', spotCcxt);
  const contract = new CcxtExchangeGateway('okx', contractCcxt);
  const registry = new ExchangeRegistry(new Map([
    ['bitget', spot],
    ['okx', contract]
  ]));
  return {
    service: new PreflightService(registry),
    registry,
    spotCcxt,
    contractCcxt
  };
}

const preflightInput = {
  spotExchangeId: 'bitget',
  contractExchangeId: 'okx',
  symbol: 'BTC/USDT',
  requestedBaseQuantity: '0.01',
  mode: 'CONTRACT_FIRST' as const
};

function isNoOrderSubmitted(error: unknown): boolean {
  assert(error instanceof NoOrderSubmittedError);
  assert.equal(error.message, 'order was not submitted');
  assert.equal(error.code, 'NO_ORDER_SUBMITTED');
  return true;
}

function isNoOrderSubmittedWithReason(
  expectedReason: 'UNCLASSIFIED' | 'UNTRADABLE_REQUEST'
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert(error instanceof NoOrderSubmittedError);
    assert.equal(error.code, 'NO_ORDER_SUBMITTED');
    assert.equal(error.reason, expectedReason);
    assert.equal(error.message, 'order was not submitted');
    assert(error.cause instanceof Error);
    return true;
  };
}

function hasVisibleOrderEvidence(
  field: RegExp,
  expected: string,
  actual: string,
  options: { readonly submitted?: boolean } = {}
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert(error instanceof Error);
    assert.match(error.message, field);
    assert.equal(error.message.includes(expected), true);
    assert.equal(error.message.includes(actual), true);
    if (options.submitted === true) {
      assert.equal(error instanceof NoOrderSubmittedError, false);
    }
    return true;
  };
}

function swapRequest(
  overrides: Partial<OrderRequest> = {}
): OrderRequest {
  return {
    symbol: 'BTC/USDT',
    kind: 'swap',
    type: 'limit',
    side: 'sell',
    baseQuantity: '0.01',
    price: '60000',
    timeInForce: 'GTC',
    clientOrderId: 'clientorderid0000000000000000001',
    marginMode: 'cross',
    ...overrides
  };
}

function spotRequest(
  overrides: Partial<OrderRequest> = {}
): OrderRequest {
  return {
    symbol: 'BTC/USDT',
    kind: 'spot',
    type: 'limit',
    side: 'buy',
    baseQuantity: '0.01',
    price: '60000',
    timeInForce: 'GTC',
    clientOrderId: 'clientorderid0000000000000000001',
    ...overrides
  };
}

function spotMarketRequest(
  side: 'buy' | 'sell' = 'buy'
): OrderRequest {
  return {
    symbol: 'BTC/USDT',
    kind: 'spot',
    type: 'market',
    side,
    baseQuantity: '0.01',
    clientOrderId: 'clientorderid0000000000000000001'
  };
}

function bitgetQuoteOrder(
  overrides: Partial<CcxtOrder> = {},
  rawOverrides: Record<string, unknown> = {}
): CcxtOrder {
  const order = ccxtOrder({
    symbol: 'BTC/USDT',
    type: 'market',
    side: 'buy',
    status: 'open',
    ...overrides
  });
  const rawStatus = order.status === 'closed'
    ? 'full_fill'
    : order.status === 'canceled'
      ? 'cancel'
      : 'new';
  return {
    ...order,
    info: {
      symbol: 'BTCUSDT',
      orderId: order.id,
      clientOid: order.clientOrderId,
      orderType: 'market',
      side: 'buy',
      status: rawStatus,
      uTime: '1785024000000',
      size: '600',
      baseVolume: '0',
      quoteVolume: '0',
      ...rawOverrides
    }
  };
}

test('loads exchange credentials only from the supplied environment', () => {
  const credentials = loadExchangeCredentials('bitget', {
    TRADING_BITGET_API_KEY: 'api-key-value',
    TRADING_BITGET_SECRET: 'secret-value',
    TRADING_BITGET_PASSWORD: 'password-value'
  });

  assert.deepEqual(credentials, {
    apiKey: 'api-key-value',
    secret: 'secret-value',
    password: 'password-value'
  });
});

test('credential errors never include credential values', () => {
  const secret = 'do-not-leak-this-secret';
  assert.throws(
    () => loadExchangeCredentials('okx', {
      TRADING_OKX_API_KEY: secret
    }),
    (error: unknown) => {
      const detail: ErrorDetail = withErrorPhase(
        error as TradeOpsError,
        'startup'
      ).detail;
      assert.equal(detail.code, 'CONFIG_FIELD_MISSING');
      assert.deepEqual(detail.subject, {
        type: 'configuration',
        field: 'TRADING_OKX_SECRET'
      });
      assert.equal(detail.actual, 'missing');
      assert.doesNotMatch(JSON.stringify(detail), new RegExp(secret));
      return true;
    }
  );
});

for (const exchangeId of ['bitget', 'okx'] as const) {
  test(`${exchangeId} requires a non-empty exchange password`, () => {
    const apiKey = `${exchangeId}-api-key-do-not-leak`;
    const secret = `${exchangeId}-secret-do-not-leak`;
    const prefix = `TRADING_${exchangeId.toUpperCase()}`;
    const env = {
      [`${prefix}_API_KEY`]: apiKey,
      [`${prefix}_SECRET`]: secret
    };

    for (const password of [undefined, '   ']) {
      assert.throws(
        () => loadExchangeCredentials(exchangeId, {
          ...env,
          ...(password === undefined
            ? {}
            : { [`${prefix}_PASSWORD`]: password })
        }),
        (error: unknown) => {
          const detail: ErrorDetail = withErrorPhase(
            error as TradeOpsError,
            'startup'
          ).detail;
          assert.equal(
            detail.code,
            password === undefined
              ? 'CONFIG_FIELD_MISSING'
              : 'CONFIG_FIELD_INVALID'
          );
          assert.deepEqual(detail.subject, {
            type: 'configuration',
            field: `${prefix}_PASSWORD`
          });
          assert.equal(
            detail.actual,
            password === undefined ? 'missing' : 'present-but-invalid'
          );
          assert.doesNotMatch(JSON.stringify(detail), new RegExp(apiKey));
          assert.doesNotMatch(JSON.stringify(detail), new RegExp(secret));
          return true;
        }
      );
    }
  });
}

test('loads an evidenced Bitget Classic spot zero minimum as one amount step', async () => {
  const { gateway } = makeGateway('bitget', [classicBitgetSpotMarket()]);

  const rules = await gateway.loadMarket('BTC/USDT', 'spot');

  assert.equal(rules.amountStep, '0.000001');
  assert.equal(rules.minBaseAmount, '0.000001');
  assert.equal(rules.minQuoteNotional, '1');
  assert.equal(rules.maxBaseAmount, '1000');
  assert.equal(rules.maxQuoteNotional, '100000000');
});

for (const [name, rawMinimum, unifiedMinimum] of [
  ['number zero', 0, 0],
  ['negative zero', -0, -0],
  ['decimal string zero', '0.0', '0.000'],
  ['exponent string zero', ' 0e10 ', ' -0e-3 ']
] as const) {
  test(`accepts Classic exact decimal zero representation: ${name}`, async () => {
    const { gateway } = makeGateway('bitget', [
      classicBitgetSpotMarket(rawMinimum, unifiedMinimum)
    ]);
    const rules = await gateway.loadMarket('BTC/USDT', 'spot');
    assert.equal(rules.minBaseAmount, '0.000001');
    assert.equal(rules.minQuoteNotional, '1');
  });
}

test('keeps a positive unified Bitget spot minimum without raw compatibility evidence', async () => {
  const configured = classicBitgetSpotMarket('not-a-decimal', '0.01');
  const { gateway } = makeGateway('bitget', [configured]);

  const rules = await gateway.loadMarket('BTC/USDT', 'spot');

  assert.equal(rules.minBaseAmount, '0.01');
  assert.equal(rules.minQuoteNotional, '1');
});

test('does not apply Bitget compatibility to OKX spot', async () => {
  const forged = okxSpotMarket({
    info: { minTradeAmount: '0' },
    limits: {
      amount: { min: 0, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 1, max: 100000000 }
    }
  });
  const { gateway } = makeGateway('okx', [forged]);

  await assert.rejects(
    gateway.loadMarket('BTC/USDT', 'spot'),
    /minimum amount limit/
  );
});

test('does not apply Classic spot compatibility to Bitget swap', async () => {
  const configured = bitgetSwapMarket({
    info: { minTradeAmount: '0' },
    limits: {
      amount: { min: 0, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 5, max: undefined }
    }
  });
  const { gateway } = makeGateway('bitget', [configured]);

  await assert.rejects(
    gateway.loadMarket('BTC/USDT', 'swap'),
    /minimum amount limit/
  );
});

for (const [name, info] of [
  ['undefined', undefined],
  ['null', null],
  ['array', []],
  ['string', 'classic'],
  ['number', 0]
] as const) {
  test(`rejects Classic zero minimum when info is ${name}`, async () => {
    const configured = classicBitgetSpotMarket();
    configured.info = info;
    const { gateway } = makeGateway('bitget', [configured]);
    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'spot'),
      /minimum amount limit/
    );
  });
}

for (const [name, rawMinimum] of [
  ['missing', undefined],
  ['null', null],
  ['empty', ''],
  ['whitespace', '   '],
  ['boolean', false],
  ['object', {}],
  ['array', []],
  ['negative', -1],
  ['positive', 1],
  ['NaN number', Number.NaN],
  ['infinite number', Number.POSITIVE_INFINITY],
  ['NaN string', 'NaN'],
  ['infinite string', 'Infinity'],
  ['malformed string', 'zero']
] as const) {
  test(`rejects Classic unified zero with raw minimum ${name}`, async () => {
    const configured = classicBitgetSpotMarket(rawMinimum);
    if (name === 'missing') {
      delete (configured.info as Record<string, unknown>).minTradeAmount;
    }
    const { gateway } = makeGateway('bitget', [configured]);
    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'spot'),
      /minimum amount limit/
    );
  });
}

const invalidDecimalMetadata: ReadonlyArray<[string, unknown]> = [
  ['missing', undefined],
  ['empty', ''],
  ['negative', -1],
  ['NaN number', Number.NaN],
  ['infinite number', Number.POSITIVE_INFINITY],
  ['NaN string', 'NaN'],
  ['infinite string', 'Infinity'],
  ['malformed string', 'invalid']
];

for (const [name, unifiedMinimum] of invalidDecimalMetadata) {
  test(`rejects invalid unified Classic amount minimum: ${name}`, async () => {
    const configured = classicBitgetSpotMarket('0', unifiedMinimum);
    if (name === 'missing') {
      configured.limits.amount.min = undefined;
    }
    const { gateway } = makeGateway('bitget', [configured]);
    await assert.rejects(gateway.loadMarket('BTC/USDT', 'spot'));
  });
}

for (const [name, amountStep] of [
  ...invalidDecimalMetadata,
  ['zero', 0] as const
]) {
  test(`rejects Classic compatibility with invalid amount step: ${name}`, async () => {
    const configured = classicBitgetSpotMarket('0', 0, amountStep);
    if (name === 'missing') {
      configured.precision.amount = undefined;
    }
    const { gateway } = makeGateway('bitget', [configured]);
    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'spot'),
      /amount precision/
    );
  });
}

for (const [name, costMinimum] of [
  ...invalidDecimalMetadata,
  ['zero', 0] as const
]) {
  test(`rejects Classic compatibility with invalid quote minimum: ${name}`, async () => {
    const configured = classicBitgetSpotMarket(
      '0',
      0,
      0.000001,
      costMinimum
    );
    if (name === 'missing') {
      configured.limits.cost.min = undefined;
    }
    const { gateway } = makeGateway('bitget', [configured]);
    if (name === 'missing') {
      await assert.rejects(gateway.loadMarket('BTC/USDT', 'spot'));
    } else {
      await assert.rejects(
        gateway.loadMarket('BTC/USDT', 'spot'),
        /minimum quote notional/
      );
    }
  });
}

test('rejects a compatible Classic minimum when maximum amount is below its step', async () => {
  const configured = classicBitgetSpotMarket();
  configured.limits.amount.max = '0.0000001';
  const { gateway } = makeGateway('bitget', [configured]);

  await assert.rejects(
    gateway.loadMarket('BTC/USDT', 'spot'),
    /invalid base amount range/
  );
});

test('creates deterministic 32-character lowercase alphanumeric client ids', () => {
  const id = makeClientOrderId('strategy-uuid', 'CONTRACT_HEDGE_GTC');
  assert.match(id, /^[a-z0-9]{32}$/);
  assert.equal(
    id,
    makeClientOrderId('strategy-uuid', 'CONTRACT_HEDGE_GTC')
  );
  assert.notEqual(
    id,
    makeClientOrderId('strategy-uuid', 'SPOT_HEDGE_GTC')
  );
  assert.notEqual(id, 'strategy-uuid:CONTRACT_HEDGE_GTC');
});

test('buildCreateOrderParams has the prescribed pure unified behavior', () => {
  assert.deepEqual(buildCreateOrderParams(swapRequest({
    positionSide: 'SHORT'
  })), {
    clientOrderId: 'clientorderid0000000000000000001',
    timeInForce: 'GTC',
    reduceOnly: false,
    marginMode: 'cross',
    positionSide: 'SHORT'
  });
});

for (const exchangeId of ['bitget', 'okx'] as const) {
  test(`${exchangeId} normalizes a linear swap amount into base quantity`, async () => {
    const { gateway } = makeGateway(exchangeId);

    const rules = await gateway.loadMarket('BTC/USDT', 'swap');

    assert.deepEqual(rules, {
      exchangeId,
      symbol: 'BTC/USDT',
      marketId: exchangeId === 'bitget'
        ? 'BTCUSDT'
        : 'BTC-USDT-SWAP',
      kind: 'swap',
      base: 'BTC',
      quote: 'USDT',
      active: true,
      amountStep: exchangeId === 'bitget' ? '0.001' : '1',
      contractSize: exchangeId === 'bitget' ? '1' : '0.001',
      minBaseAmount: '0.001',
      priceStep: '0.1',
      minQuoteNotional: exchangeId === 'bitget' ? '5' : '1',
      ...(exchangeId === 'okx'
        ? { maxQuoteNotional: '100000000' }
        : {})
    });
  });

  test(`${exchangeId} normalizes a spot market without inventing a contract multiplier`, async () => {
    const { gateway } = makeGateway(exchangeId);

    const rules = await gateway.loadMarket('BTC/USDT', 'spot');

    assert.equal(rules.amountStep, '0.000001');
    assert.equal(rules.contractSize, '1');
    assert.equal(rules.minBaseAmount, '0.000001');
    assert.equal(
      rules.maxBaseAmount,
      exchangeId === 'bitget' ? '1000' : undefined
    );
    assert.equal(
      rules.minQuoteNotional,
      exchangeId === 'bitget' ? '1' : undefined
    );
  });

  test(`${exchangeId} converts swap order contracts and fills back to base quantity`, async () => {
    const { gateway, ccxt } = makeGateway(exchangeId);
    const amount = exchangeId === 'bitget' ? 0.01 : 10;
    const filled = exchangeId === 'bitget' ? 0.004 : 4;
    const remaining = exchangeId === 'bitget' ? 0.006 : 6;
    ccxt.fetchOrderResult = ccxtOrder({
      symbol: 'BTC/USDT:USDT',
      type: 'limit',
      side: 'sell',
      amount,
      filled,
      remaining,
      average: 60001.5,
      status: 'open'
    });

    const snapshot = await gateway.fetchOrder(
      'exchange-order-1',
      'BTC/USDT',
      'swap'
    );

    assert.deepEqual(snapshot, {
      exchangeId,
      exchangeOrderId: 'exchange-order-1',
      clientOrderId: 'clientorderid0000000000000000001',
      symbol: 'BTC/USDT',
      kind: 'swap',
      type: 'limit',
      side: 'sell',
      requestedBaseQuantity: '0.01',
      filledBaseQuantity: '0.004',
      remainingBaseQuantity: '0.006',
      averagePrice: '60001.5',
      status: 'open',
      updatedAt: '2026-07-26T00:00:00.000Z'
    });
  });

  test(`${exchangeId} preserves a zero spot fill and full remaining base quantity`, async () => {
    const { gateway, ccxt } = makeGateway(exchangeId);
    ccxt.fetchOrderResult = ccxtOrder({
      amount: 0.01,
      filled: 0,
      remaining: 0.01,
      average: undefined
    });

    const snapshot = await gateway.fetchOrder(
      'exchange-order-1',
      'BTC/USDT',
      'spot'
    );

    assert.equal(snapshot.filledBaseQuantity, '0');
    assert.equal(snapshot.remainingBaseQuantity, '0.01');
    assert.equal(snapshot.averagePrice, null);
  });

  test(`${exchangeId} uses direct client-id fetch and never scans or submits`, async () => {
    const { gateway, ccxt } = makeGateway(exchangeId);
    const amount = exchangeId === 'bitget' ? 0.01 : 10;
    ccxt.fetchOrderResult = ccxtOrder({
      symbol: 'BTC/USDT:USDT',
      side: 'sell',
      amount,
      filled: 0,
      remaining: amount
    });

    const snapshot = await gateway.findOrderByClientId(
      'clientorderid0000000000000000001',
      'BTC/USDT',
      'swap'
    );

    assert(snapshot);
    assert.deepEqual(ccxt.fetchOrderCalls, [{
      id: 'clientorderid0000000000000000001',
      symbol: 'BTC/USDT:USDT',
      params: {
        clientOrderId: 'clientorderid0000000000000000001'
      }
    }]);
    assert.equal(ccxt.openOrderCalls.length, 0);
    assert.equal(ccxt.closedOrderCalls.length, 0);
    assert.equal(ccxt.createCalls.length, 0);
  });

  test(`${exchangeId} returns null only for CCXT OrderNotFound`, async () => {
    const { gateway, ccxt } = makeGateway(exchangeId);
    ccxt.fetchOrderError = new OrderNotFound(`${exchangeId} missing`);

    assert.equal(await gateway.findOrderByClientId(
      'clientorderid0000000000000000001',
      'BTC/USDT',
      'spot'
    ), null);
  });

  for (const exchangeError of [
    new AuthenticationError('auth failed'),
    new PermissionDenied('permission failed'),
    new NetworkError('network failed')
  ]) {
    test(`${exchangeId} propagates ${exchangeError.name} from direct client-id fetch`, async () => {
      const { gateway, ccxt } = makeGateway(exchangeId);
      ccxt.fetchOrderError = exchangeError;

      await assert.rejects(
        gateway.findOrderByClientId(
          'clientorderid0000000000000000001',
          'BTC/USDT',
          'spot'
        ),
        (error: unknown) => error === exchangeError
      );
    });
  }
}

test('reloads a cached CCXT market only when the snapshot requests reload', async () => {
  const ccxt = new CachedCcxtDouble('bitget');
  const upstream = market({
    precision: { amount: 0.1, price: 0.1 }
  });
  ccxt.markets[upstream.symbol] = upstream;
  ccxt.primeCache();
  upstream.precision.amount = 0.01;
  const gateway = new CcxtExchangeGateway('bitget', ccxt);

  assert.equal(
    (await gateway.loadMarket('BTC/USDT', 'spot')).amountStep,
    '0.1'
  );
  const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
    'BTC/USDT',
    'spot',
    { reload: true }
  );

  assert.equal(snapshot.quantityRules().amountStep, '0.01');
  assert.deepEqual(ccxt.events, ['loadMarkets', 'loadMarkets:true']);
});

test('does not fall back to a completed market cache when reload rejects', async () => {
  const ccxt = new CachedCcxtDouble('bitget');
  const configured = market();
  ccxt.markets[configured.symbol] = configured;
  ccxt.primeCache();
  const reloadFailure = new Error('synthetic reload failure');
  ccxt.loadMarketsErrorOnReload = reloadFailure;
  const gateway = new CcxtExchangeGateway('bitget', ccxt);

  await assert.rejects(
    snapshotGateway(gateway).loadMarketSnapshot(
      'BTC/USDT',
      'spot',
      { reload: true }
    )
  );
  assert.deepEqual(ccxt.events, ['loadMarkets:true']);
});

test('captures staged market rules and bound readers from one reload', async () => {
  const configured = swapMarket({
    contractSize: '0.01',
    precision: { amount: '2', price: '0.5' },
    limits: {
      amount: { min: '2', max: '20' },
      price: { min: undefined, max: undefined },
      cost: { min: '10', max: '1000' }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [configured]);
  ccxt.positionMode = {
    info: { posMode: 'long_short_mode' },
    hedged: true
  };
  ccxt.positions = [{
    symbol: configured.symbol,
    side: 'short',
    contracts: 1,
    marginMode: 'isolated',
    leverage: 4,
    info: {}
  }];

  const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
    'BTC/USDT',
    'swap',
    { reload: true }
  );
  configured.id = 'MUTATED';
  configured.contractSize = '9';
  configured.precision.amount = '7';
  configured.limits.amount.min = '8';
  configured.limits.cost.min = '999';
  ccxt.precisionMode = functions.SIGNIFICANT_DIGITS;

  assert.equal(snapshot.identity.marketId, 'BTC-USDT-SWAP');
  assert.deepEqual(snapshot.quantityRules(), {
    amountStep: '2',
    contractSize: '0.01',
    minBaseAmount: '0.02',
    maxBaseAmount: '0.2',
    priceStep: '0.5'
  });
  assert.deepEqual(snapshot.notionalRules(), {
    minQuoteNotional: '10',
    maxQuoteNotional: '1000'
  });
  assert.equal(await snapshot.fetchLastPrice(), '60000');
  assert.deepEqual(await snapshot.fetchAccountSettings(), {
    marginMode: 'isolated',
    positionMode: 'hedged',
    leverage: '4'
  });
  assert.equal(
    ccxt.events.filter((event) => event.startsWith('loadMarkets')).length,
    1
  );
});

test('preflight rejects an invalid CCXT selected market id before later reads', async () => {
  const spotCcxt = new CcxtDouble('bitget');
  const contractCcxt = new CcxtDouble('okx');
  const configuredSpot = market({ id: '' });
  const configuredContract = swapMarket();
  spotCcxt.markets[configuredSpot.symbol] = configuredSpot;
  contractCcxt.markets[configuredContract.symbol] = configuredContract;
  contractCcxt.positionMode = {
    info: { posMode: 'long_short_mode' },
    hedged: true
  };
  contractCcxt.positions = [{
    symbol: configuredContract.symbol,
    side: 'short',
    contracts: 1,
    contractSize: 0.001,
    marginMode: 'isolated',
    hedged: true,
    leverage: 2,
    info: {}
  }];
  const spotGateway = new CcxtExchangeGateway('bitget', spotCcxt);
  const contractGateway = new CcxtExchangeGateway('okx', contractCcxt);
  const snapshot = await snapshotGateway(spotGateway).loadMarketSnapshot(
    'BTC/USDT',
    'spot',
    { reload: true }
  );
  assert.equal(snapshot.identity.marketId, '');
  spotCcxt.events.length = 0;
  const service = new PreflightService(new ExchangeRegistry(new Map([
    ['bitget', spotGateway],
    ['okx', contractGateway]
  ])));

  await assert.rejects(
    service.run(preflightInput),
    isTradeOpsFailure('MARKET_IDENTITY_MISMATCH', 'bitget', 'marketId')
  );

  assert.deepEqual(spotCcxt.events, ['loadMarkets:true']);
  assert.deepEqual(contractCcxt.events, []);
  assert.deepEqual(spotCcxt.balanceCalls, []);
  assert.deepEqual(contractCcxt.balanceCalls, []);
  assert.deepEqual(spotCcxt.createCalls, []);
  assert.deepEqual(contractCcxt.createCalls, []);
});

test('bound snapshot readers do not parse malformed later-stage rules', async () => {
  const configured = swapMarket({
    contractSize: 0,
    limits: {
      amount: { min: 1, max: undefined },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 'bad-notional', max: 100000000 }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [configured]);
  ccxt.positionMode = { info: { posMode: 'net_mode' }, hedged: false };
  const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
    'BTC/USDT',
    'swap',
    { reload: true }
  );

  const { evidence, ...settings } = await snapshot.fetchAccountSettings();
  assert.deepEqual(settings, {
    marginMode: 'unknown',
    positionMode: 'one-way',
    leverage: null
  });
  assert.match(evidence?.message ?? '', /hedged=boolean false/);
  assert.equal(await snapshot.fetchLastPrice(), '60000');
  assert.throws(() => snapshot.quantityRules());
  assert.throws(() => snapshot.notionalRules());
  assert.equal(
    ccxt.events.filter((event) => event.startsWith('loadMarkets')).length,
    1
  );
});

test('reports one-way mode before a malformed contract multiplier', async () => {
  const configured = makeCcxtPreflight({
    contractMarket: { contractSize: 0 },
    positionMode: { info: { posMode: 'net_mode' }, hedged: false }
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isTradeOpsFailure(
      'ACCOUNT_POSITION_MODE_MISMATCH',
      'okx',
      'positionMode'
    )
  );
  assert.equal(
    configured.contractCcxt.events.some(
      (event) => event.startsWith('fetchPositions:')
    ),
    false
  );
  assert.deepEqual(configured.spotCcxt.createCalls, []);
  assert.deepEqual(configured.contractCcxt.createCalls, []);
});

test('reports an out-of-range quantity before malformed notional metadata', async () => {
  const configured = makeCcxtPreflight({
    spotMarket: {
      limits: {
        amount: { min: 1, max: 1000 },
        price: { min: 0.1, max: 10000000 },
        cost: { min: 'bad-notional', max: 100000000 }
      }
    }
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isTradeOpsFailure('QUANTITY_OUT_OF_RANGE', 'bitget', 'amount')
  );
  assert.deepEqual(configured.spotCcxt.createCalls, []);
  assert.deepEqual(configured.contractCcxt.createCalls, []);
});

test('reports the spot notional rule before a malformed contract rule', async () => {
  const configured = makeCcxtPreflight({
    spotMarket: {
      limits: {
        amount: { min: 0.000001, max: 1000 },
        price: { min: 0.1, max: 10000000 },
        cost: { min: 'bad-spot-notional', max: 100000000 }
      }
    },
    contractMarket: {
      limits: {
        amount: { min: 1, max: undefined },
        price: { min: 0.1, max: 10000000 },
        cost: { min: 'bad-contract-notional', max: 100000000 }
      }
    }
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isTradeOpsFailure('MARKET_RULE_INVALID', 'bitget', 'minQuoteNotional')
  );
  assert.deepEqual(configured.spotCcxt.createCalls, []);
  assert.deepEqual(configured.contractCcxt.createCalls, []);
});

test('repair: staged preflight reports an exact base mismatch instead of using fallback', async () => {
  const configured = makeCcxtPreflight({
    contractMarket: { base: 'ETH' }
  });
  const fallback = swapMarket({
    id: 'BTC-USDT-SWAP-FALLBACK',
    symbol: 'BTC/USDT:USDT-FALLBACK'
  });
  configured.contractCcxt.markets[fallback.symbol] = fallback;

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('MARKET_IDENTITY_MISMATCH', {
      subjectType: 'market',
      exchangeId: 'okx',
      symbol: 'BTC/USDT',
      kind: 'swap',
      field: 'base',
      expected: 'BTC',
      actual: 'ETH'
    })
  );
  assert.equal(
    configured.contractCcxt.events.some(
      (event) => event.startsWith('fetchPositionMode:')
    ),
    false
  );
});

test('repair: staged preflight reports an inactive exact market before fallback', async () => {
  const configured = makeCcxtPreflight({
    contractMarket: { active: false }
  });
  const fallback = swapMarket({
    id: 'BTC-USDT-SWAP-FALLBACK',
    symbol: 'BTC/USDT:USDT-FALLBACK'
  });
  configured.contractCcxt.markets[fallback.symbol] = fallback;

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('MARKET_INACTIVE', {
      subjectType: 'market',
      exchangeId: 'okx',
      symbol: 'BTC/USDT',
      kind: 'swap',
      field: 'active',
      expected: true,
      actual: false
    })
  );
  assert.equal(
    configured.contractCcxt.events.some(
      (event) => event.startsWith('fetchPositionMode:')
    ),
    false
  );
});

for (const { name, field, expected, actual, spotMarket } of [
  {
    name: 'spot=false',
    field: 'spot',
    expected: true,
    actual: false,
    spotMarket: { type: 'spot', spot: false }
  },
  {
    name: 'contract=true',
    field: 'contract',
    expected: false,
    actual: true,
    spotMarket: { type: 'spot', contract: true }
  }
] satisfies Array<{
  name: string;
  field: string;
  expected: boolean;
  actual: boolean;
  spotMarket: Partial<CcxtMarket>;
}>) {
  test(`final repair: staged spot rejects contradictory ${name} flag`, async () => {
    const configured = makeCcxtPreflight({ spotMarket });

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('MARKET_IDENTITY_MISMATCH', {
        subjectType: 'market',
        exchangeId: 'bitget',
        symbol: 'BTC/USDT',
        kind: 'spot',
        field,
        expected,
        actual
      })
    );
    assert.deepEqual(configured.contractCcxt.events, []);
    assertNoCcxtCalls(
      [configured.spotCcxt, configured.contractCcxt],
      [
        'fetchPositionMode:',
        'fetchPositions:',
        'fetchTicker:',
        'fetchBalance',
        'createOrder:'
      ]
    );
  });
}

for (const { name, field, expected, actual, contractMarket } of [
  {
    name: 'swap=false',
    field: 'swap',
    expected: true,
    actual: false,
    contractMarket: { type: 'swap', swap: false }
  },
  {
    name: 'future=true',
    field: 'future',
    expected: false,
    actual: true,
    contractMarket: { type: 'swap', future: true }
  },
  {
    name: 'contract=false',
    field: 'contract',
    expected: true,
    actual: false,
    contractMarket: { type: 'swap', contract: false }
  }
] satisfies Array<{
  name: string;
  field: string;
  expected: boolean;
  actual: boolean;
  contractMarket: Partial<CcxtMarket>;
}>) {
  test(`final repair: staged swap rejects contradictory ${name} flag`, async () => {
    const configured = makeCcxtPreflight({ contractMarket });

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('MARKET_IDENTITY_MISMATCH', {
        subjectType: 'market',
        exchangeId: 'okx',
        symbol: 'BTC/USDT',
        kind: 'swap',
        field,
        expected,
        actual
      })
    );
    assertNoCcxtCalls(
      [configured.spotCcxt, configured.contractCcxt],
      [
        'fetchPositionMode:',
        'fetchPositions:',
        'fetchTicker:',
        'fetchBalance',
        'createOrder:'
      ]
    );
  });
}

for (const { name, leverage, actual } of [
  { name: 'zero', leverage: 0, actual: '0' },
  { name: 'negative', leverage: -2, actual: '-2' },
  { name: 'NaN', leverage: Number.NaN, actual: 'non-finite number' },
  {
    name: 'Infinity',
    leverage: Number.POSITIVE_INFINITY,
    actual: 'non-finite number'
  }
] satisfies Array<{
  name: string;
  leverage: number;
  actual: string;
}>) {
  test(`final repair: OKX reports precise ${name} leverage evidence`, async () => {
    const configured = makeCcxtPreflight({
      positions: [{
        symbol: 'BTC/USDT:USDT',
        side: 'short',
        contracts: 1,
        marginMode: 'isolated',
        leverage,
        info: {}
      }]
    });

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('ACCOUNT_LEVERAGE_MISMATCH', {
        subjectType: 'account',
        exchangeId: 'okx',
        symbol: 'BTC/USDT:USDT',
        field: 'leverage',
        expected: 'finite decimal greater than zero',
        actual
      })
    );
    assertNoCcxtCalls(
      [configured.spotCcxt, configured.contractCcxt],
      ['fetchTicker:', 'fetchBalance', 'createOrder:']
    );
  });
}

for (const { name, leverage, secret } of [
  {
    name: 'non-numeric string',
    leverage: 'malformed-leverage-private-value',
    secret: 'malformed-leverage-private-value'
  },
  {
    name: 'object',
    leverage: { privateValue: 'object-leverage-private-value' },
    secret: 'object-leverage-private-value'
  }
] satisfies Array<{
  name: string;
  leverage: unknown;
  secret: string;
}>) {
  test(`final repair: OKX redacts invalid ${name} leverage evidence`, async () => {
    const configured = makeCcxtPreflight({
      positions: [{
        symbol: 'BTC/USDT:USDT',
        side: 'short',
        contracts: 1,
        marginMode: 'isolated',
        leverage,
        info: {}
      }]
    });

    await assert.rejects(
      configured.service.run(preflightInput),
      isRedactedLeverageFailure([secret])
    );
    assertNoCcxtCalls(
      [configured.spotCcxt, configured.contractCcxt],
      ['fetchTicker:', 'fetchBalance', 'createOrder:']
    );
  });
}

for (const { name, ticker, code, actual } of [
  {
    name: 'missing',
    ticker: {},
    code: 'PRICE_UNAVAILABLE',
    actual: 'missing'
  },
  {
    name: 'malformed',
    ticker: { last: 'not-a-price' },
    code: 'PRICE_INVALID',
    actual: 'malformed decimal string'
  }
] satisfies Array<{
  name: string;
  ticker: CcxtDouble['ticker'];
  code: ErrorCode;
  actual: string;
}>) {
  test(`repair: real adapter preserves ${name} ticker evidence`, async () => {
    const configured = makeCcxtPreflight();
    configured.spotCcxt.ticker = ticker;

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure(code, {
        subjectType: 'market',
        exchangeId: 'bitget',
        symbol: 'BTC/USDT',
        kind: 'spot',
        field: 'price',
        expected: 'finite decimal greater than zero',
        actual
      })
    );
    assert.equal(
      configured.contractCcxt.events.some(
        (event) => event.startsWith('fetchTicker:')
      ),
      false
    );
    assert.equal(
      configured.spotCcxt.events.includes('fetchBalance'),
      false
    );
  });
}

test('repair: unknown ticker rejection remains a safe failure category', async () => {
  const configured = makeCcxtPreflight();
  const secret = 'unknown-ticker-rejection-secret';
  configured.spotCcxt.tickerError = new Error(secret);

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('PRICE_UNAVAILABLE', {
      subjectType: 'market',
      exchangeId: 'bitget',
      symbol: 'BTC/USDT',
      kind: 'spot',
      field: 'price',
      expected: 'successful reference price read',
      actual: 'object-failure',
      forbidden: [secret]
    })
  );
});

test('repair: OKX margin conflict wins before malformed leverage', async () => {
  const secret = 'malformed-leverage-secret';
  const configured = makeCcxtPreflight({
    positions: [{
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 1,
      marginMode: 'cross',
      leverage: 2,
      info: {}
    }, {
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 2,
      marginMode: 'isolated',
      leverage: secret,
      info: {}
    }]
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('ACCOUNT_SETTINGS_CONFLICT', {
      subjectType: 'account',
      exchangeId: 'okx',
      symbol: 'BTC/USDT:USDT',
      field: 'marginMode',
      expected: 'one consistent margin mode',
      actual: ['cross', 'isolated'],
      forbidden: [secret]
    })
  );
  assert.equal(
    configured.spotCcxt.events.some((event) => event.startsWith('fetchTicker:')),
    false
  );
});

test('repair: OKX unknown margin wins before malformed leverage', async () => {
  const secret = 'malformed-leverage-before-margin-secret';
  const configured = makeCcxtPreflight({
    positions: [{
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 1,
      marginMode: 'portfolio',
      leverage: secret,
      info: {}
    }]
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('ACCOUNT_MARGIN_MODE_MISMATCH', {
      subjectType: 'account',
      exchangeId: 'okx',
      symbol: 'BTC/USDT',
      field: 'marginMode',
      expected: ['isolated', 'cross'],
      actual: 'unknown',
      forbidden: [secret]
    })
  );
  assert.equal(
    configured.spotCcxt.events.some((event) => event.startsWith('fetchTicker:')),
    false
  );
});

test('repair: OKX leverage conflict preserves both observed values', async () => {
  const configured = makeCcxtPreflight({
    positions: [{
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 1,
      marginMode: 'isolated',
      leverage: 2,
      info: {}
    }, {
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 2,
      marginMode: 'isolated',
      leverage: 3,
      info: {}
    }]
  });

  await assert.rejects(
    configured.service.run(preflightInput),
    isPreciseTradeOpsFailure('ACCOUNT_SETTINGS_CONFLICT', {
      subjectType: 'account',
      exchangeId: 'okx',
      symbol: 'BTC/USDT:USDT',
      field: 'leverage',
      expected: 'one consistent positive leverage',
      actual: ['2', '3']
    })
  );
  assert.equal(
    configured.spotCcxt.events.some((event) => event.startsWith('fetchTicker:')),
    false
  );
});

for (const { name, leg, value, actual } of [
  {
    name: 'missing spot balance',
    leg: 'spot',
    value: undefined,
    actual: 'missing'
  },
  {
    name: 'malformed contract balance',
    leg: 'contract',
    value: 'malformed-balance-secret',
    actual: 'malformed decimal string'
  }
] as const) {
  test(`repair: real adapter preserves ${name} evidence`, async () => {
    const configured = makeCcxtPreflight();
    const target = leg === 'spot'
      ? configured.spotCcxt
      : configured.contractCcxt;
    target.balance = value === undefined
      ? { free: {}, USDT: {}, info: {} }
      : { free: { USDT: value }, USDT: { free: value }, info: {} };

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('BALANCE_UNAVAILABLE', {
        subjectType: 'exchange',
        exchangeId: leg === 'spot' ? 'bitget' : 'okx',
        expected: 'finite non-negative USDT balance',
        actual,
        forbidden: value === undefined ? [] : [value]
      })
    );
    assert.deepEqual(configured.spotCcxt.createCalls, []);
    assert.deepEqual(configured.contractCcxt.createCalls, []);
  });
}

for (const container of ['precision', 'limits'] as const) {
  test(`repair: missing ${container} container does not precede one-way mode`, async () => {
    const configured = makeCcxtPreflight({
      positionMode: { info: { posMode: 'net_mode' }, hedged: false }
    });
    const contractMarket = configured.contractCcxt.markets['BTC/USDT:USDT'];
    assert(contractMarket);
    delete (contractMarket as Partial<CcxtMarket>)[container];

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('ACCOUNT_POSITION_MODE_MISMATCH', {
        subjectType: 'account',
        exchangeId: 'okx',
        symbol: 'BTC/USDT',
        field: 'positionMode',
        expected: 'hedged',
        actual: 'one-way'
      })
    );
    assert.equal(
      configured.contractCcxt.events.some(
        (event) => event.startsWith('fetchPositionMode:')
      ),
      true
    );
    assert.equal(
      configured.contractCcxt.events.some(
        (event) => event.startsWith('fetchPositions:')
      ),
      false
    );
  });
}

for (const { container, field } of [
  { container: 'precision', field: 'amountStep' },
  { container: 'limits', field: 'minBaseAmount' }
] as const) {
  test(`repair: missing ${container} container fails in quantity stage`, async () => {
    const configured = makeCcxtPreflight();
    const contractMarket = configured.contractCcxt.markets['BTC/USDT:USDT'];
    assert(contractMarket);
    delete (contractMarket as Partial<CcxtMarket>)[container];

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('MARKET_RULE_INVALID', {
        subjectType: 'market',
        exchangeId: 'okx',
        symbol: 'BTC/USDT',
        kind: 'swap',
        field,
        expected: 'finite decimal greater than zero',
        actual: 'missing'
      })
    );
    assert.equal(
      configured.contractCcxt.events.some(
        (event) => event.startsWith('fetchPositions:')
      ),
      true
    );
    assert.equal(
      configured.spotCcxt.events.some((event) => event.startsWith('fetchTicker:')),
      false
    );
  });
}

for (const leg of ['spot', 'contract'] as const) {
  test(`repair: missing ${leg} notional container fails in its notional stage`, async () => {
    const configured = makeCcxtPreflight();
    const target = leg === 'spot'
      ? configured.spotCcxt.markets['BTC/USDT']
      : configured.contractCcxt.markets['BTC/USDT:USDT'];
    assert(target);
    delete (target.limits as Partial<CcxtMarket['limits']>).cost;

    await assert.rejects(
      configured.service.run(preflightInput),
      isPreciseTradeOpsFailure('MARKET_RULE_INVALID', {
        subjectType: 'market',
        exchangeId: leg === 'spot' ? 'bitget' : 'okx',
        symbol: 'BTC/USDT',
        kind: leg === 'spot' ? 'spot' : 'swap',
        field: 'notionalRules',
        expected: 'limits.cost object',
        actual: 'missing'
      })
    );
    assert.equal(
      configured.spotCcxt.events.some((event) => event.startsWith('fetchTicker:')),
      true
    );
    assert.equal(
      configured.contractCcxt.events.some(
        (event) => event.startsWith('fetchTicker:')
      ),
      leg === 'contract'
    );
    assert.equal(configured.spotCcxt.events.includes('fetchBalance'), false);
    assert.equal(configured.contractCcxt.events.includes('fetchBalance'), false);
  });
}

test('fails closed for unsupported precision mode', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.precisionMode = functions.SIGNIFICANT_DIGITS;
  await assert.rejects(
    gateway.loadMarket('BTC/USDT', 'swap'),
    /unsupported precision mode/
  );
});

for (const [label, brokenMarket] of [
  ['amount precision', swapMarket({
    precision: { amount: 0, price: 0.1 }
  })],
  ['price precision', swapMarket({
    precision: { amount: 1, price: undefined }
  })],
  ['minimum amount limit', swapMarket({
    limits: {
      amount: { min: undefined, max: undefined },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 1, max: 100000000 }
    }
  })],
  ['maximum amount limit', swapMarket({
    limits: {
      amount: { min: 1, max: 0 },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 1, max: 100000000 }
    }
  })],
  ['contract size', swapMarket({ contractSize: 0 })]
] as const) {
  test(`fails closed for invalid ${label}`, async () => {
    const { gateway } = makeGateway('okx', [brokenMarket]);
    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'swap'),
      new RegExp(label)
    );
  });
}

for (const [label, cost] of [
  ['minimum quote notional', { min: 0, max: undefined }],
  ['maximum quote notional', { min: 1, max: 0 }],
  ['quote notional range', { min: 10, max: 5 }]
] as const) {
  test(`fails closed for invalid ${label} metadata`, async () => {
    const brokenMarket = swapMarket({
      limits: {
        amount: { min: 1, max: undefined },
        price: { min: 0.1, max: 10000000 },
        cost
      }
    });
    const { gateway } = makeGateway('okx', [brokenMarket]);

    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'swap'),
      /quote notional/
    );
  });
}

test('reports exact CCXT quantity and notional range operands', async (t) => {
  await t.test('base quantity range', async () => {
    const brokenMarket = okxSpotMarket({
      limits: {
        amount: { min: '0.02', max: '0.01' },
        price: { min: 0.1, max: 10000000 },
        cost: { min: 1, max: 100000000 }
      }
    });
    const { gateway } = makeGateway('okx', [brokenMarket]);
    const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
      'BTC/USDT',
      'spot'
    );

    assert.throws(
      () => snapshot.quantityRules(),
      isPreciseTradeOpsFailure('MARKET_RULE_INVALID', {
        subjectType: 'market',
        exchangeId: 'okx',
        symbol: 'BTC/USDT',
        kind: 'spot',
        field: 'baseAmountRange',
        expected: 'minimum less than or equal to maximum',
        actual: 'minimum 0.02 exceeds maximum 0.01'
      })
    );
  });

  await t.test('quote notional range', async () => {
    const brokenMarket = okxSpotMarket({
      limits: {
        amount: { min: 0.000001, max: 1000 },
        price: { min: 0.1, max: 10000000 },
        cost: { min: '10', max: '5' }
      }
    });
    const { gateway } = makeGateway('okx', [brokenMarket]);
    const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
      'BTC/USDT',
      'spot'
    );

    assert.throws(
      () => snapshot.notionalRules(),
      isPreciseTradeOpsFailure('MARKET_RULE_INVALID', {
        subjectType: 'market',
        exchangeId: 'okx',
        symbol: 'BTC/USDT',
        kind: 'spot',
        field: 'quoteNotionalRange',
        expected: 'minimum less than or equal to maximum',
        actual: 'minimum 10 exceeds maximum 5'
      })
    );
  });
});

test('reports the actual unsupported CCXT precision mode', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.precisionMode = functions.SIGNIFICANT_DIGITS;
  const snapshot = await snapshotGateway(gateway).loadMarketSnapshot(
    'BTC/USDT',
    'spot'
  );

  assert.throws(
    () => snapshot.quantityRules(),
    isPreciseTradeOpsFailure('MARKET_RULE_INVALID', {
      subjectType: 'market',
      exchangeId: 'bitget',
      symbol: 'BTC/USDT',
      kind: 'spot',
      field: 'precisionMode',
      expected: 'TICK_SIZE',
      actual: functions.SIGNIFICANT_DIGITS
    })
  );
});

for (const [label, rejectedMarket] of [
  ['inactive', swapMarket({ active: false })],
  ['inverse', swapMarket({ linear: false, inverse: true })],
  ['non-swap', swapMarket({ swap: false, future: true, type: 'future' })],
  ['non-USDT settled', swapMarket({ settle: 'BTC' })]
] as const) {
  test(`rejects ${label} swap candidates`, async () => {
    const { gateway } = makeGateway('bitget', [rejectedMarket]);
    await assert.rejects(
      gateway.loadMarket('BTC/USDT', 'swap'),
      /supported active linear USDT-settled swap/
    );
  });
}

for (const { name, exactOverrides } of [
  {
    name: 'inactive exact candidate',
    exactOverrides: { active: false }
  },
  {
    name: 'identity-invalid exact candidate',
    exactOverrides: { linear: false, inverse: true }
  }
] satisfies Array<{
  name: string;
  exactOverrides: Partial<CcxtMarket>;
}>) {
  test(`repair: strict wrapper ignores ${name} for one valid fallback`, async () => {
    const exact = swapMarket(exactOverrides);
    const fallback = swapMarket({
      id: 'BTC-USDT-SWAP-FALLBACK',
      symbol: 'BTC/USDT:USDT-FALLBACK'
    });
    const { gateway, ccxt } = makeGateway('okx', [exact, fallback]);
    ccxt.fetchOrderResult = ccxtOrder({
      symbol: fallback.symbol,
      type: 'limit',
      side: 'sell',
      amount: 10,
      filled: 1,
      remaining: 9
    });

    const rules = await gateway.loadMarket('BTC/USDT', 'swap');
    const order = await gateway.fetchOrder(
      'exchange-order-1',
      'BTC/USDT',
      'swap'
    );

    assert.equal(rules.marketId, fallback.id);
    assert.equal(order.requestedBaseQuantity, '0.01');
    assert.equal(ccxt.fetchOrderCalls.length, 1);
    assert.equal(ccxt.fetchOrderCalls[0]?.symbol, fallback.symbol);
  });
}

test('quantizes a GTC price through the resolved exchange market', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.pricePrecisionResult = '60000.1';

  assert.equal(
    await gateway.quantizePrice('BTC/USDT', 'swap', '60000.19'),
    '60000.1'
  );
  assert.equal(
    ccxt.events.at(-1),
    'priceToPrecision:BTC/USDT:USDT:60000.19'
  );
});

test('omits an unavailable maximum amount instead of inventing one', async () => {
  const { gateway } = makeGateway('okx');

  const rules = await gateway.loadMarket('BTC/USDT', 'swap');

  assert.equal(rules.maxBaseAmount, undefined);
  assert.equal('maxBaseAmount' in rules, false);
});

function buildLockedAdapterOrderRequest(
  exchangeId: 'bitget' | 'okx',
  amount: number,
  params: Record<string, unknown>
): Record<string, unknown> {
  const adapter = exchangeId === 'bitget'
    ? new BitgetCcxtAdapter()
    : new OkxCcxtAdapter();
  const exchangeMarket = {
    ...swapMarket({
      id: exchangeId === 'bitget' ? 'BTCUSDT' : 'BTC-USDT-SWAP',
      contractSize: exchangeId === 'bitget' ? 1 : 0.001,
      precision: {
        amount: exchangeId === 'bitget' ? 0.001 : 1,
        price: 0.1
      }
    }),
    baseId: 'BTC',
    quoteId: 'USDT',
    settleId: 'USDT'
  };
  adapter.setMarkets([exchangeMarket as never]);
  return adapter.createOrderRequest(
    exchangeMarket.symbol,
    'limit',
    'sell',
    amount,
    60000,
    params
  ) as Record<string, unknown>;
}

for (const exchangeId of ['bitget', 'okx'] as const) {
  for (const marginMode of ['cross', 'isolated'] as const) {
    test(`${exchangeId} preserves ${marginMode} margin for a hedged opening short`, async () => {
        const { gateway, ccxt } = makeGateway(exchangeId);
        const exchangeAmount = exchangeId === 'bitget' ? 0.01 : 10;
        ccxt.createResult = ccxtOrder({
          symbol: 'BTC/USDT:USDT',
          type: 'limit',
          side: 'sell',
          amount: exchangeAmount,
          filled: 0,
          remaining: exchangeAmount
        });

        await gateway.createOrder(swapRequest({
          marginMode,
          positionSide: 'SHORT'
        }));

        const params = ccxt.createCalls[0]?.params;
        assert.deepEqual(params, {
          clientOrderId: 'clientorderid0000000000000000001',
          ...(exchangeId === 'bitget' ? { timeInForce: 'GTC' } : {}),
          reduceOnly: false,
          marginMode,
          ...(exchangeId === 'bitget'
            ? { hedged: true }
            : { positionSide: 'short' })
        });
        assert.equal(ccxt.setMarginModeCalls.length, 0);

        const lockedRequest = buildLockedAdapterOrderRequest(
          exchangeId,
          exchangeAmount,
          params ?? {}
        );
        if (exchangeId === 'bitget') {
          assert.equal(
            lockedRequest.marginMode,
            marginMode === 'cross' ? 'crossed' : 'isolated'
          );
          assert.equal(lockedRequest.force, 'GTC');
          assert.equal(
            lockedRequest.tradeSide,
            'Open'
          );
        } else {
          assert.equal(lockedRequest.tdMode, marginMode);
          assert.equal(lockedRequest.ordType, 'limit');
          assert.equal(
            lockedRequest.posSide,
            'short'
          );
        }
      });
  }
}

test('swap orders fail closed without a confirmed margin mode', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  const request = swapRequest();
  delete request.marginMode;

  await assert.rejects(
    gateway.createOrder(request),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
  assert.equal(ccxt.setMarginModeCalls.length, 0);
});

test('spot orders reject a contract margin mode instead of forwarding it', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  const request = {
    symbol: 'BTC/USDT',
    kind: 'spot',
    type: 'limit',
    side: 'buy',
    baseQuantity: '0.01',
    price: '60000',
    clientOrderId: 'clientorderid0000000000000000001',
    marginMode: 'isolated'
  } as const;

  await assert.rejects(
    gateway.createOrder(request),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('classifies a base minimum rejection as untradable before create', async () => {
  const constrained = okxSpotMarket({
    precision: { amount: 0.001, price: 0.1 },
    limits: {
      amount: { min: 0.01, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: undefined, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);

  await assert.rejects(
    gateway.createOrder(spotRequest({ baseQuantity: '0.005' })),
    isNoOrderSubmittedWithReason('UNTRADABLE_REQUEST')
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('classifies changed whole-contract precision as untradable before create', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.amountPrecisionResult = '9';

  await assert.rejects(
    gateway.createOrder(swapRequest()),
    isNoOrderSubmittedWithReason('UNTRADABLE_REQUEST')
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('classifies quote-notional rejection as untradable before create', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 650, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.pricePrecisionResult = '60000';

  await assert.rejects(
    gateway.createOrder(spotRequest({ price: '65000' })),
    isNoOrderSubmittedWithReason('UNTRADABLE_REQUEST')
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('keeps market resolution failure unclassified before create', async () => {
  const { gateway, ccxt } = makeGateway('okx');

  await assert.rejects(
    gateway.createOrder(spotRequest({ symbol: 'ETH/USDT' })),
    isNoOrderSubmittedWithReason('UNCLASSIFIED')
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('keeps missing account parameters unclassified before create', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  const request = swapRequest();
  delete request.marginMode;

  await assert.rejects(
    gateway.createOrder(request),
    isNoOrderSubmittedWithReason('UNCLASSIFIED')
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('keeps price preparation failure unclassified before create', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.ticker = {};

  await assert.rejects(
    gateway.prepareOrder(spotMarketRequest()),
    /finite positive ticker/u
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('preserves the native pre-create failure through no-order-submitted evidence', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  const nativeFailure = Object.assign(
    new Error('synthetic ticker endpoint unavailable', {
      cause: new Error('synthetic socket reset')
    }),
    { code: 'SYNTHETIC_TICKER_FAILURE' }
  );
  ccxt.tickerError = nativeFailure;

  await assert.rejects(
    gateway.prepareOrder(spotMarketRequest()),
    (error: unknown) => {
      assert.equal(error, nativeFailure);
      return true;
    }
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('reports required exchange-amount precision before create', async () => {
  const extremeSwap = swapMarket({
    contractSize: '1e-1000001',
    limits: {
      amount: { min: 1, max: undefined },
      price: { min: 0.1, max: 10000000 },
      cost: { min: undefined, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [extremeSwap]);

  await assert.rejects(
    gateway.createOrder(swapRequest({ baseQuantity: '1e1000001' })),
    (error: unknown) => {
      assert(error instanceof NoOrderSubmittedError);
      assert.equal(error.reason, 'UNCLASSIFIED');
      assert(error.cause instanceof Error);
      assert.match(error.cause.message, /required precision 2000008/u);
      assert.match(error.cause.message, /(?:maximum|at most) 1000000/u);
      return true;
    }
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('all failures before the CCXT create call use the safe no-order-submitted type', async (t) => {
  const assertSafePreCallFailure = async (
    action: () => Promise<unknown>,
    ccxt: CcxtDouble
  ): Promise<void> => {
    await assert.rejects(action, isNoOrderSubmitted);
    assert.equal(ccxt.createCalls.length, 0);
  };

  await t.test('request validation', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    const request = swapRequest();
    delete request.marginMode;
    await assertSafePreCallFailure(
      () => gateway.createOrder(request),
      ccxt
    );
  });

  await t.test('market resolution', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    await assertSafePreCallFailure(
      () => gateway.createOrder(spotRequest({ symbol: 'ETH/USDT' })),
      ccxt
    );
  });

  await t.test('precision conversion', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.amountPrecisionResult = '9';
    await assertSafePreCallFailure(
      () => gateway.createOrder(swapRequest()),
      ccxt
    );
  });

  await t.test('minimum amount', async () => {
    const constrained = okxSpotMarket({
      precision: { amount: 0.001, price: 0.1 },
      limits: {
        amount: { min: 0.01, max: undefined },
        price: { min: undefined, max: undefined },
        cost: { min: undefined, max: undefined }
      }
    });
    const { gateway, ccxt } = makeGateway('okx', [constrained]);
    await assertSafePreCallFailure(
      () => gateway.createOrder(spotRequest({ baseQuantity: '0.005' })),
      ccxt
    );
  });

  await t.test('ticker lookup', async () => {
    const { gateway, ccxt } = makeGateway('bitget');
    ccxt.ticker = {};
    await assert.rejects(
      gateway.prepareOrder(spotMarketRequest()),
      /finite positive ticker/u
    );
    assert.equal(ccxt.createCalls.length, 0);
  });
});

test('actual CCXT create exceptions and post-call normalization failures remain uncertain', async (t) => {
  await t.test('create exception', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    const createError = new NetworkError('uncertain network create');
    ccxt.createError = createError;

    await assert.rejects(
      gateway.createOrder(swapRequest()),
      (error: unknown) => error === createError
    );
    assert.equal(ccxt.createCalls.length, 1);
  });

  await t.test('normalization exception', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.createResult = ccxtOrder({ id: undefined });

    await assert.rejects(gateway.createOrder(swapRequest()), (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error instanceof NoOrderSubmittedError, false);
      return true;
    });
    assert.equal(ccxt.createCalls.length, 1);
  });
});

test('formats amount and price immediately before submission', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.amountPrecisionResult = '10';
  ccxt.pricePrecisionResult = '60000';
  ccxt.createResult = ccxtOrder({
    symbol: 'BTC/USDT:USDT',
    type: 'limit',
    side: 'sell',
    amount: 10,
    filled: 0,
    remaining: 10
  });

  await gateway.createOrder(swapRequest());

  assert.deepEqual(ccxt.events.slice(-3), [
    'amountToPrecision:BTC/USDT:USDT:10',
    'priceToPrecision:BTC/USDT:USDT:60000',
    'createOrder:BTC/USDT:USDT'
  ]);
});

test('rejects precision output that changes the pre-normalized base quantity', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.amountPrecisionResult = '9';

  await assert.rejects(
    gateway.createOrder(swapRequest()),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('keeps pre-submit amount and notional guards for compatible Classic spot', async (t) => {
  await t.test('below one amount step', async () => {
    const { gateway, ccxt } = makeGateway('bitget', [
      classicBitgetSpotMarket()
    ]);

    await assert.rejects(
      gateway.createOrder(spotRequest({
        baseQuantity: '0.0000001',
        price: '10000000'
      })),
      isNoOrderSubmitted
    );
    assert.equal(ccxt.createCalls.length, 0);
  });

  await t.test('not exactly representable at the amount step', async () => {
    const { gateway, ccxt } = makeGateway('bitget', [
      classicBitgetSpotMarket()
    ]);
    ccxt.amountPrecisionResult = '0.000001';

    await assert.rejects(
      gateway.createOrder(spotRequest({
        baseQuantity: '0.0000015',
        price: '1000000'
      })),
      isNoOrderSubmitted
    );
    assert.equal(ccxt.createCalls.length, 0);
  });

  await t.test('at one step but below minimum quote notional', async () => {
    const { gateway, ccxt } = makeGateway('bitget', [
      classicBitgetSpotMarket()
    ]);

    await assert.rejects(
      gateway.createOrder(spotRequest({
        baseQuantity: '0.000001',
        price: '100'
      })),
      isNoOrderSubmitted
    );
    assert.equal(ccxt.createCalls.length, 0);
  });
});

test('submits an eligible compatible Classic spot order with unchanged parameters', async () => {
  const { gateway, ccxt } = makeGateway('bitget', [
    classicBitgetSpotMarket()
  ]);
  ccxt.createResult = ccxtOrder({
    symbol: 'BTC/USDT',
    type: 'limit',
    side: 'buy',
    amount: '0.00002',
    filled: '0',
    remaining: '0.00002'
  });

  await gateway.createOrder(spotRequest({
    baseQuantity: '0.00002',
    price: '60000'
  }));

  assert.deepEqual(ccxt.createCalls, [{
    symbol: 'BTC/USDT',
    type: 'limit',
    side: 'buy',
    amount: '0.00002',
    price: '60000',
    params: {
      clientOrderId: 'clientorderid0000000000000000001',
      timeInForce: 'GTC'
    }
  }]);
});

test('submits exactly one compatible Classic spot amount step at the quote minimum', async () => {
  const { gateway, ccxt } = makeGateway('bitget', [
    classicBitgetSpotMarket()
  ]);
  ccxt.createResult = ccxtOrder({
    symbol: 'BTC/USDT',
    type: 'limit',
    side: 'buy',
    price: '1000000',
    amount: '0.000001',
    filled: '0',
    remaining: '0.000001'
  });

  await gateway.createOrder(spotRequest({
    baseQuantity: '0.000001',
    price: '1000000'
  }));

  assert.deepEqual(ccxt.createCalls, [{
    symbol: 'BTC/USDT',
    type: 'limit',
    side: 'buy',
    amount: '0.000001',
    price: '1000000',
    params: {
      clientOrderId: 'clientorderid0000000000000000001',
      timeInForce: 'GTC'
    }
  }]);
});

for (const [label, baseQuantity] of [
  ['minimum', '0.005'],
  ['maximum', '0.03']
] as const) {
  test(`blocks a create below or above the base ${label}`, async () => {
    const constrained = okxSpotMarket({
      precision: { amount: 0.001, price: 0.1 },
      limits: {
        amount: { min: 0.01, max: 0.02 },
        price: { min: undefined, max: undefined },
        cost: { min: undefined, max: undefined }
      }
    });
    const { gateway, ccxt } = makeGateway('okx', [constrained]);

    await assert.rejects(
      gateway.createOrder(spotRequest({ baseQuantity })),
      isNoOrderSubmitted
    );
    assert.equal(ccxt.createCalls.length, 0);
  });
}

test('uses the formatted limit price to block a sub-minimum quote notional', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 650, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.pricePrecisionResult = '60000';

  await assert.rejects(
    gateway.createOrder(spotRequest({ price: '65000' })),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('blocks a Bitget spot market buy below quote minimum using its conversion ask', async () => {
  const constrained = market({
    limits: {
      amount: { min: 0.000001, max: 1000 },
      price: { min: 0.1, max: 10000000 },
      cost: { min: 700, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('bitget', [constrained]);
  ccxt.ticker = { ask: 60000, last: 80000 };

  await assert.rejects(
    gateway.prepareOrder(spotMarketRequest()),
    /quote budget below minimum/u
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('uses bid before last to block a market sell below quote minimum', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 650, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.ticker = { bid: 60000, last: 70000 };

  await assert.rejects(
    gateway.createOrder(spotMarketRequest('sell')),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('uses ask for market-buy quote validation without forwarding a fill price', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 650, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.ticker = { ask: 70000, last: 50000 };
  ccxt.createResult = ccxtOrder({
    type: 'market',
    side: 'buy',
    amount: 0.01,
    filled: 0,
    remaining: 0.01,
    average: undefined
  });

  const receipt = await gateway.createOrder(spotMarketRequest());

  assert.equal(ccxt.createCalls[0]?.price, undefined);
  assert.equal(receipt.exchangeOrderId, 'exchange-order-1');
  assert(ccxt.events.includes('fetchTicker:BTC/USDT'));
});

test('falls back to last for market quote validation without forwarding it', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 650, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.ticker = { last: 70000 };
  ccxt.createResult = ccxtOrder({
    type: 'market',
    side: 'sell',
    amount: 0.01,
    filled: 0,
    remaining: 0.01,
    average: undefined
  });

  await gateway.createOrder(spotMarketRequest('sell'));

  assert.equal(ccxt.createCalls[0]?.price, undefined);
  assert(ccxt.events.includes('fetchTicker:BTC/USDT'));
});

test('blocks a create above the maximum quote notional', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: undefined, max: 500 }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);

  await assert.rejects(
    gateway.createOrder(spotRequest()),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('blocks a constrained market order when no usable quote is available', async () => {
  const constrained = okxSpotMarket({
    limits: {
      amount: { min: 0.000001, max: undefined },
      price: { min: undefined, max: undefined },
      cost: { min: 1, max: undefined }
    }
  });
  const { gateway, ccxt } = makeGateway('okx', [constrained]);
  ccxt.ticker = {};

  await assert.rejects(
    gateway.createOrder(spotMarketRequest('sell')),
    isNoOrderSubmitted
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('Bitget spot market buy prepares its quote budget then submits that exact budget', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.ticker = { ask: '60001.19', last: '60000' };
  ccxt.createResult = ccxtOrder({
    symbol: 'BTC/USDT',
    type: 'market',
    side: 'buy',
    amount: 0.01,
    filled: 0,
    remaining: 0.01,
    average: undefined,
    status: 'open'
  });

  const prepared = await gateway.prepareOrder({
    symbol: 'BTC/USDT',
    kind: 'spot',
    type: 'market',
    side: 'buy',
    baseQuantity: '0.01',
    clientOrderId: 'clientorderid0000000000000000001'
  });
  const receipt = await gateway.createOrder(prepared);

  assert.equal(prepared.quoteBudget, '600.0119');
  assert.deepEqual(receipt, {
    exchangeId: 'bitget',
    exchangeOrderId: 'exchange-order-1',
    clientOrderId: 'clientorderid0000000000000000001',
    symbol: 'BTC/USDT', kind: 'spot', type: 'market', side: 'buy'
  });
  assert.equal(ccxt.createCalls[0]?.amount, '600.0119');
  assert.equal(ccxt.createCalls[0]?.price, undefined);
  assert.equal(
    ccxt.createCalls[0]?.params.createMarketBuyOrderRequiresPrice,
    false
  );
  assert(ccxt.events.includes('fetchTicker:BTC/USDT'));
  assert(ccxt.events.includes('costToPrecision:BTC/USDT:600.0119'));
});

test('Bitget spot market buy falls back to last when ask is unavailable', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.ticker = { last: 59999 };
  ccxt.createResult = ccxtOrder({
    type: 'market',
    amount: 0.01,
    remaining: 0.01
  });

  const prepared = await gateway.prepareOrder({
    symbol: 'BTC/USDT',
    kind: 'spot',
    type: 'market',
    side: 'buy',
    baseQuantity: '0.01',
    clientOrderId: 'clientorderid0000000000000000001'
  });
  await gateway.createOrder(prepared);

  assert.equal(prepared.quoteBudget, '599.99');
  assert.equal(ccxt.createCalls[0]?.amount, '599.99');
  assert.equal(ccxt.createCalls[0]?.price, undefined);
});

test('Bitget reports both rejected ticker candidates before create', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.ticker = {
    ask: 'invalid-ask-sentinel',
    last: 'invalid-last-sentinel'
  };

  await assert.rejects(
    gateway.prepareOrder(spotMarketRequest()),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /ask.*invalid-ask-sentinel/u);
      assert.match(error.message, /last.*invalid-last-sentinel/u);
      return true;
    }
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('Bitget reports the rejected formatted conversion price before create', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.ticker = { ask: '60001.19', last: '60000' };
  ccxt.pricePrecisionResult = 'invalid-formatted-price-sentinel';

  await assert.rejects(
    gateway.prepareOrder(spotMarketRequest()),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(
        error.message,
        /formatted.*invalid-formatted-price-sentinel/u
      );
      return true;
    }
  );
  assert.equal(ccxt.createCalls.length, 0);
});

for (const ticker of [
  {},
  { ask: 0, last: -1 },
  { ask: Number.NaN, last: Number.POSITIVE_INFINITY }
]) {
  test('Bitget blocks a spot market buy without a finite positive reference price', async () => {
    const { gateway, ccxt } = makeGateway('bitget');
    ccxt.ticker = ticker;

    await assert.rejects(
      gateway.prepareOrder({
        symbol: 'BTC/USDT',
        kind: 'spot',
        type: 'market',
        side: 'buy',
        baseQuantity: '0.01',
        clientOrderId: 'clientorderid0000000000000000001'
      }),
      /finite positive ticker/u
    );
    assert.equal(ccxt.createCalls.length, 0);
  });
}

test('normalizes open and closed order lists with the same identity and unit rules', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.openOrders = [ccxtOrder({
    symbol: 'BTC/USDT:USDT',
    side: 'sell',
    amount: 10,
    filled: 1,
    remaining: 9
  })];
  ccxt.closedOrders = [ccxtOrder({
    id: 'exchange-order-2',
    clientOrderId: 'clientorderid0000000000000000002',
    symbol: 'BTC/USDT:USDT',
    side: 'sell',
    amount: 10,
    filled: 10,
    remaining: 0,
    average: 60000,
    status: 'closed'
  })];

  const [open] = await gateway.fetchOpenOrders('BTC/USDT', 'swap');
  const [closed] = await gateway.fetchClosedOrders('BTC/USDT', 'swap');

  assert.equal(open?.filledBaseQuantity, '0.001');
  assert.equal(open?.remainingBaseQuantity, '0.009');
  assert.equal(closed?.exchangeOrderId, 'exchange-order-2');
  assert.equal(closed?.filledBaseQuantity, '0.01');
  assert.equal(closed?.remainingBaseQuantity, '0');
  assert.equal(closed?.status, 'closed');
});

test('malformed client-id lookup responses are propagated instead of treated as missing', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.fetchOrderResult = ccxtOrder({ id: undefined });

  await assert.rejects(
    gateway.findOrderByClientId(
      'clientorderid0000000000000000001',
      'BTC/USDT',
      'spot'
    ),
    /missing exchange order id/
  );
});

test('rejects inconsistent normalized order arithmetic', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.fetchOrderResult = ccxtOrder({
    amount: 0.01,
    filled: 0.004,
    remaining: 0.007
  });

  await assert.rejects(
    gateway.fetchOrder('exchange-order-1', 'BTC/USDT', 'spot'),
    hasVisibleOrderEvidence(
      /(?:filled.*remaining|quantity sum)/iu,
      '0.01',
      '0.011'
    )
  );
  assert.equal(ccxt.createCalls.length, 0);
});

test('reports exact lookup snapshot identity evidence without submitting', async (t) => {
  await t.test('exchange order id', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.fetchOrderResult = ccxtOrder({
      id: 'unexpected-exchange-order-id'
    });

    await assert.rejects(
      gateway.fetchOrder('expected-exchange-order-id', 'BTC/USDT', 'spot'),
      hasVisibleOrderEvidence(
        /exchange(?: order id|OrderId)/iu,
        'expected-exchange-order-id',
        'unexpected-exchange-order-id'
      )
    );
    assert.equal(ccxt.createCalls.length, 0);
  });

  await t.test('market symbol', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.fetchOrderResult = ccxtOrder({ symbol: 'ETH/USDT' });

    await assert.rejects(
      gateway.fetchOrder('exchange-order-1', 'BTC/USDT', 'spot'),
      hasVisibleOrderEvidence(/symbol/iu, 'BTC/USDT', 'ETH/USDT')
    );
    assert.equal(ccxt.createCalls.length, 0);
  });

  await t.test('client order id', async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.fetchOrderResult = ccxtOrder({
      clientOrderId: 'unexpected-client-order-id'
    });

    await assert.rejects(
      gateway.findOrderByClientId(
        'expected-client-order-id',
        'BTC/USDT',
        'spot'
      ),
      hasVisibleOrderEvidence(
        /client(?: order id|OrderId)/iu,
        'expected-client-order-id',
        'unexpected-client-order-id'
      )
    );
    assert.equal(ccxt.createCalls.length, 0);
  });
});

test('reports exact create snapshot evidence without a second submission', async (t) => {
  for (const failureCase of [
    {
      name: 'type',
      response: { type: 'market' },
      field: /type/iu,
      expected: 'limit',
      actual: 'market'
    },
    {
      name: 'side',
      response: { side: 'sell' },
      field: /side/iu,
      expected: 'buy',
      actual: 'sell'
    },
    {
      name: 'requested quantity',
      response: { amount: '0.02', filled: '0', remaining: '0.02' },
      field: /requested/iu,
      expected: '0.01',
      actual: '0.02'
    },
    {
      name: 'delegated requested quantity',
      response: { amount: '0.02', filled: undefined, remaining: undefined },
      field: /requested/iu,
      expected: '0.01',
      actual: '0.02'
    },
    {
      name: 'filled quantity',
      response: { amount: '0.01', filled: '0.011', remaining: '0' },
      field: /filled/iu,
      expected: '0.01',
      actual: '0.011'
    },
    {
      name: 'remaining quantity',
      response: { amount: '0.01', filled: '0', remaining: '0.011' },
      field: /remaining/iu,
      expected: '0.01',
      actual: '0.011'
    }
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly response: Partial<CcxtOrder>;
    readonly field: RegExp;
    readonly expected: string;
    readonly actual: string;
  }>) {
    await t.test(failureCase.name, async () => {
      const { gateway, ccxt } = makeGateway('okx');
      ccxt.createResult = ccxtOrder(failureCase.response);

      await assert.rejects(
        gateway.createOrder(spotRequest()),
        hasVisibleOrderEvidence(
          failureCase.field,
          failureCase.expected,
          failureCase.actual,
          { submitted: true }
        )
      );
      assert.equal(ccxt.createCalls.length, 1);
    });
  }
});

test('rejects a conflicting Bitget raw receipt identity without treating it as a snapshot', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  const request = await gateway.prepareOrder({
    ...spotMarketRequest(),
    quoteBudget: '600'
  });
  ccxt.createResult = bitgetQuoteOrder({}, {
    clientOid: 'unexpected-client-order-id'
  });

  await assert.rejects(
    gateway.createOrder(request),
    hasVisibleOrderEvidence(
      /clientOid/iu,
      request.clientOrderId,
      'unexpected-client-order-id',
      { submitted: true }
    )
  );
  assert.equal(ccxt.createCalls.length, 1);
  assert.equal(ccxt.fetchOrderCalls.length, 0);
});

for (const [exchangeId, kind, expectedParams] of [
  ['bitget', 'spot', { type: 'spot' }],
  ['bitget', 'swap', {
    type: 'swap',
    productType: 'USDT-FUTURES'
  }],
  ['okx', 'spot', { type: 'spot' }],
  ['okx', 'swap', { type: 'swap' }]
] as const) {
  test(`${exchangeId} explicitly routes ${kind} free balance`, async () => {
    const { gateway, ccxt } = makeGateway(exchangeId);

    assert.equal(await gateway.fetchFreeBalance('USDT', kind), '1234.5');
    assert.deepEqual(ccxt.balanceCalls, [expectedParams]);
  });
}

const sharedBalanceBoundaries = [
  { name: 'below', raw: '159.999999999999999999', sufficient: false },
  { name: 'at', raw: '160', sufficient: true },
  { name: 'above', raw: '160.000000000000000001', sufficient: true }
] as const;

for (const exchangeId of ['bitget', 'okx'] as const) {
  for (const kind of ['spot', 'swap'] as const) {
    for (const boundary of sharedBalanceBoundaries) {
      test(`${exchangeId} configured parser preserves ${kind} balance ${boundary.name} 160 USDT`, async () => {
        const parser = configuredCcxtParser(exchangeId);
        const { gateway, ccxt } = makeGateway(exchangeId);
        ccxt.balance = parser instanceof OkxCcxtAdapter
          ? parser.parseTradingBalance({ data: [{ details: [{
            ccy: 'USDT', eq: '999', availEq: boundary.raw, availBal: '999'
          }] }] }) as Record<string, unknown>
          : parser.parseBalance([kind === 'spot'
            ? { coin: 'USDT', available: boundary.raw, frozen: '0', locked: '0' }
            : { marginCoin: 'USDT', available: '999', maxTransferOut: boundary.raw, accountEquity: '999', locked: '0' }
          ]) as Record<string, unknown>;

        assert.equal(await gateway.fetchFreeBalance('USDT', kind), boundary.raw);
        assert.deepEqual(ccxt.createCalls, []);
      });
    }
  }
}

for (const kind of ['spot', 'swap'] as const) {
  test(`OKX configured parser preserves ${kind} availBal when availEq is absent`, async () => {
    const parser = configuredCcxtParser('okx');
    assert.ok(parser instanceof OkxCcxtAdapter);
    const { gateway, ccxt } = makeGateway('okx');
    const raw = '159.999999999999999999';
    ccxt.balance = parser.parseTradingBalance({ data: [{ details: [{
      ccy: 'USDT', eq: '999', availBal: raw, frozenBal: '0'
    }] }] }) as Record<string, unknown>;

    assert.equal(await gateway.fetchFreeBalance('USDT', kind), raw);
    assert.deepEqual(ccxt.createCalls, []);
  });
}

for (const mode of ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST'] as const) {
  for (const boundary of sharedBalanceBoundaries) {
    test(`OKX configured parser ${mode} shared preflight enforces balance ${boundary.name} 160 USDT`, async () => {
      const parser = configuredCcxtParser('okx');
      assert.ok(parser instanceof OkxCcxtAdapter);
      const { gateway, ccxt } = makeGateway('okx');
      ccxt.balance = parser.parseTradingBalance({ data: [{ details: [{
        ccy: 'USDT', eq: boundary.raw, availEq: boundary.raw, availBal: boundary.raw
      }] }] }) as Record<string, unknown>;
      ccxt.positionMode = { info: { posMode: 'long_short_mode' }, hedged: true };
      ccxt.positions = [{
        symbol: 'BTC/USDT:USDT', side: 'short', contracts: '1', contractSize: '0.001',
        marginMode: 'isolated', hedged: true, leverage: '2', info: {}
      }];
      ccxt.fetchTicker = async (symbol) => ({ last: symbol === 'BTC/USDT' ? '100' : '120' });
      const service = new PreflightService(new ExchangeRegistry(new Map([['okx', gateway]])));
      const input = {
        spotExchangeId: 'okx', contractExchangeId: 'okx', symbol: 'BTC/USDT',
        requestedBaseQuantity: '1', mode
      };

      if (boundary.sufficient) {
        const result = await service.run(input);
        assert.equal(result.spotReferencePrice, '100');
        assert.equal(result.contractReferencePrice, '120');
        assert.equal(result.accountSettings.leverage, '2');
      } else {
        await assert.rejects(service.run(input), error => {
          assert.ok(error instanceof TradeOpsError);
          assert.equal(error.detail.code, 'BALANCE_INSUFFICIENT');
          assert.equal(error.detail.expected, 'shared OKX USDT capacity at least 320');
          assert.ok(String(error.detail.actual).includes(`sharedFreeUsdt=${boundary.raw}`));
          assert.ok(String(error.detail.actual).includes('sharedCapacity=319.999999999999999998;'));
          return true;
        });
      }
      assert.deepEqual(ccxt.balanceCalls, [{ type: 'spot' }, { type: 'swap' }]);
      assert.deepEqual(ccxt.createCalls, []);
      assert.deepEqual(ccxt.setMarginModeCalls, []);
    });
  }
}

for (const exchangeId of ['bitget', 'okx'] as const) {
  for (const kind of ['spot', 'swap'] as const) {
    test(`${exchangeId} configured parser preserves ${kind} ticker price through the gateway`, async () => {
      const parser = configuredCcxtParser(exchangeId);
      const { gateway, ccxt } = makeGateway(exchangeId);
      parser.setMarkets(Object.values(ccxt.markets) as never);
      const symbol = kind === 'spot' ? 'BTC/USDT' : 'BTC/USDT:USDT';
      const exchangeMarket = parser.market(symbol);
      const price = '100.000000000000000001';
      const ticker = parser.parseTicker(parser instanceof OkxCcxtAdapter
        ? { instId: exchangeMarket.id, instType: kind === 'spot' ? 'SPOT' : 'SWAP', last: price }
        : { symbol: exchangeMarket.id, lastPr: price }, exchangeMarket);
      assert.ok(ticker.last !== undefined);
      ccxt.ticker = { last: ticker.last };

      assert.equal(await gateway.fetchLastPrice('BTC/USDT', kind), price);
      assert.deepEqual(ccxt.createCalls, []);
    });

    test(`${exchangeId} configured parser preserves ${kind} filled base quantity through the gateway`, async () => {
      const parser = configuredCcxtParser(exchangeId);
      const { gateway, ccxt } = makeGateway(exchangeId);
      parser.setMarkets(Object.values(ccxt.markets) as never);
      const symbol = kind === 'spot' ? 'BTC/USDT' : 'BTC/USDT:USDT';
      const exchangeMarket = parser.market(symbol);
      const clientOrderId = makeClientOrderId('synthetic-precision-strategy', kind === 'spot' ? 'SPOT_MARKET' : 'CONTRACT_MARKET');
      const isOkxSwap = exchangeId === 'okx' && kind === 'swap';
      const amount = isOkxSwap ? '10' : '0.01';
      const filled = isOkxSwap ? '5.000000000000000001' : '0.005000000000000000001';
      ccxt.fetchOrderResult = parser.parseOrder(parser instanceof OkxCcxtAdapter
        ? {
          instId: exchangeMarket.id, instType: kind === 'spot' ? 'SPOT' : 'SWAP',
          ordId: 'synthetic-order', clOrdId: clientOrderId, ordType: 'limit',
          side: 'sell', state: 'partially_filled', sz: amount, accFillSz: filled,
          px: '100', avgPx: '100', cTime: '1785024000000', uTime: '1785024000000'
        }
        : {
          symbol: exchangeMarket.id, orderId: 'synthetic-order', clientOid: clientOrderId,
          orderType: 'limit', side: 'sell', status: 'partially_filled', size: amount,
          baseVolume: filled, price: '100', priceAvg: '100',
          cTime: '1785024000000', uTime: '1785024000000'
        }, exchangeMarket) as unknown as CcxtOrder;

      const order = await gateway.fetchOrder('synthetic-order', 'BTC/USDT', kind);
      assert.equal(order.requestedBaseQuantity, '0.01');
      assert.equal(order.filledBaseQuantity, '0.005000000000000000001');
      assert.equal(order.remainingBaseQuantity, '0.004999999999999999999');
      assert.equal(order.averagePrice, '100');
      assert.equal(order.status, 'open');
      assert.deepEqual(ccxt.createCalls, []);
    });
  }
}

test('Bitget configured parser still refuses unified swap balance provenance', async () => {
  const parser = configuredCcxtParser('bitget');
  assert.ok(parser instanceof BitgetCcxtAdapter);
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.balance = parser.parseUtaBalance([
    { coin: 'USDT', available: '160.000000000000000001', balance: '999', locked: '0', debt: '0', equity: '999' }
  ]) as Record<string, unknown>;

  await assert.rejects(gateway.fetchFreeBalance('USDT', 'swap'), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'BALANCE_UNAVAILABLE');
    assert.match(String(error.detail.actual), /coin.*USDT/);
    return true;
  });
  assert.deepEqual(ccxt.createCalls, []);
});

test('Bitget swap balance accepts the pinned parser classic account provenance', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  const parser = new BitgetCcxtAdapter();
  ccxt.balance = parser.parseBalance([
    { marginCoin: 'USDT', available: '1400', maxTransferOut: '1234.5', accountEquity: '1400', locked: '0' }
  ]) as Record<string, unknown>;
  assert.equal(await gateway.fetchFreeBalance('USDT', 'swap'), '1234.5');
  assert.deepEqual(ccxt.balanceCalls, [{ type: 'swap', productType: 'USDT-FUTURES' }]);
  assert.equal(ccxt.createCalls.length, 0);
});

test('Bitget swap balance refuses the pinned parser unified account provenance', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  const parser = new BitgetCcxtAdapter();
  ccxt.balance = parser.parseUtaBalance([
    { coin: 'USDT', available: '1234.5', balance: '1234.5', locked: '0', debt: '0', equity: '1234.5' }
  ]) as Record<string, unknown>;
  await assert.rejects(gateway.fetchFreeBalance('USDT', 'swap'), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'BALANCE_UNAVAILABLE');
    assert.match(String(error.detail.expected), /classic.*marginCoin.*USDT/i);
    assert.match(String(error.detail.actual), /coin.*USDT/);
    return true;
  });
  assert.equal(ccxt.createCalls.length, 0);
});

for (const [name, info] of [
  ['missing', undefined], ['not an array', {}], ['empty', []],
  ['wrong currency', [{ marginCoin: 'USDC' }]],
  ['duplicate USDT', [{ marginCoin: 'USDT' }, { marginCoin: 'USDT' }]],
  ['mixed classic and unified USDT', [{ marginCoin: 'USDT' }, { coin: 'USDT' }]]
] as const) test(`Bitget swap balance fails closed for ${name} classic source`, async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.balance.info = info;
  await assert.rejects(gateway.fetchFreeBalance('USDT', 'swap'), error => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'BALANCE_UNAVAILABLE');
    assert.equal(error.detail.subject.type, 'exchange');
    assert.match(String(error.detail.actual), /info|marginCoin/);
    assert.ok(!String(error.detail.actual).includes('accountEquity'));
    return true;
  });
});

test('Bitget swap provenance never invokes an info accessor', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  let reads = 0;
  Object.defineProperty(ccxt.balance, 'info', { get() { reads++; throw new Error('synthetic unexpected getter'); } });
  await assert.rejects(gateway.fetchFreeBalance('USDT', 'swap'), TradeOpsError);
  assert.equal(reads, 0);
});

test('fetches last price as a finite positive decimal string', async () => {
  const { gateway } = makeGateway('bitget');
  assert.equal(await gateway.fetchLastPrice('BTC/USDT', 'spot'), '60000');
});

test('reads Bitget margin, position mode, and short leverage without changing them', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.leverage = {
    info: {
      marginMode: 'isolated',
      posMode: 'hedge_mode',
      isolatedShortLever: 3
    },
    symbol: 'BTC/USDT:USDT',
    marginMode: 'isolated',
    longLeverage: 2,
    shortLeverage: 3
  };

  assert.deepEqual(await gateway.fetchAccountSettings('BTC/USDT'), {
    marginMode: 'isolated',
    positionMode: 'hedged',
    leverage: '3'
  });
  assert.deepEqual(ccxt.events.slice(-2), [
    'loadMarkets',
    'fetchLeverage:BTC/USDT:USDT'
  ]);
});

test('reads OKX position mode and an existing short position without changing them', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.positionMode = {
    info: { posMode: 'long_short_mode' },
    hedged: true
  };
  ccxt.positions = [{
    symbol: 'BTC/USDT:USDT',
    side: 'short',
    contracts: 4,
    contractSize: 0.001,
    marginMode: 'cross',
    hedged: true,
    leverage: 5,
    info: {}
  }];

  assert.deepEqual(await gateway.fetchAccountSettings('BTC/USDT'), {
    marginMode: 'cross',
    positionMode: 'hedged',
    leverage: '5'
  });
  assert.equal(
    ccxt.events.some((event) => event.startsWith('set')),
    false
  );
  assert.equal(
    ccxt.events.filter((event) => event.startsWith('fetchPositions:')).length,
    1
  );
});

for (const { name, positionMode, expectedMode } of [
  {
    name: 'one-way',
    positionMode: { info: { posMode: 'net_mode' }, hedged: false },
    expectedMode: 'one-way'
  },
  {
    name: 'unknown',
    positionMode: { info: {} },
    expectedMode: 'unknown'
  }
] as const) {
  test(`does not fetch OKX positions when position mode is ${name}`, async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.positionMode = positionMode;
    ccxt.positions = [{
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      contracts: 1,
      marginMode: 'isolated',
      leverage: 5,
      info: {}
    }];

    const { evidence, ...settings } = await gateway.fetchAccountSettings('BTC/USDT');
    assert.deepEqual(settings, {
      marginMode: 'unknown',
      positionMode: expectedMode,
      leverage: null
    });
    assert.match(evidence?.message ?? '', /hedged=/);
    assert.equal(
      ccxt.events.some((event) => event.startsWith('fetchPositions:')),
      false
    );
  });
}

test('uses the OKX short-side settings when hedged sides differ', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.positionMode = {
    info: { posMode: 'long_short_mode' },
    hedged: true
  };
  ccxt.positions = [{
    symbol: 'BTC/USDT:USDT',
    side: 'long',
    contracts: 2,
    marginMode: 'cross',
    leverage: 3,
    info: {}
  }, {
    symbol: 'BTC/USDT:USDT',
    side: 'short',
    contracts: 1,
    marginMode: 'isolated',
    leverage: 5,
    info: {}
  }];

  assert.deepEqual(await gateway.fetchAccountSettings('BTC/USDT'), {
    marginMode: 'isolated',
    positionMode: 'hedged',
    leverage: '5'
  });
});

const evidenceShortPosition = {
  symbol: 'BTC/USDT:USDT', side: 'short', contracts: 1,
  marginMode: 'cross', leverage: 3, info: { password: 'ignored-raw-info' }
};

for (const scenario of [
  { name: 'empty positions', positions: [] },
  { name: 'only long', positions: [{ ...evidenceShortPosition, side: 'long', marginMode: 'isolated', leverage: 99 }] },
  { name: 'other symbol', positions: [{ ...evidenceShortPosition, symbol: 'ETH/USDT:USDT', marginMode: 'isolated', leverage: 99 }] },
  ...[undefined, null, '', ' ', 0, '0', -1, '-1', Number.NaN, Infinity, -Infinity, 'NaN', 'Infinity', 'bad-quantity', true].map((contracts) => ({
    name: `non-positive or invalid contracts ${String(contracts)}`,
    positions: [{ ...evidenceShortPosition, contracts, marginMode: 'isolated', leverage: 99 }]
  })),
  ...[undefined, 'net', 'SHORT'].map((side) => ({
    name: `non-short side ${String(side)}`,
    positions: [{ ...evidenceShortPosition, side }]
  }))
]) {
  test(`OKX cross fallback: ${scenario.name} reads cross leverage and continues preflight`, async () => {
    const context = makeCcxtPreflight({ positions: scenario.positions });
    const result = await context.service.run(preflightInput);
    assert.deepEqual(result.accountSettings, {
      marginMode: 'cross', positionMode: 'hedged', leverage: '3'
    });
    assert.deepEqual(context.contractCcxt.leverageCalls, [{
      symbol: 'BTC/USDT:USDT', params: { marginMode: 'cross' }
    }]);
    const events = context.contractCcxt.events;
    assert(events.indexOf('fetchPositionMode:BTC/USDT:USDT') < events.indexOf('fetchPositions:BTC/USDT:USDT'));
    assert(events.indexOf('fetchPositions:BTC/USDT:USDT') < events.indexOf('fetchLeverage:BTC/USDT:USDT'));
    assert(events.indexOf('fetchLeverage:BTC/USDT:USDT') < events.indexOf('fetchTicker:BTC/USDT:USDT'));
    assert(events.includes('fetchBalance'));
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['set']);
  });
}

for (const contracts of [1, '0.0001']) {
  for (const marginMode of ['cross', 'isolated']) {
    test(`OKX cross fallback: valid ${contracts} short retains ${marginMode} without a leverage query`, async () => {
      const context = makeCcxtPreflight({ positions: [
        { ...evidenceShortPosition, side: 'long', marginMode: 'portfolio', leverage: 99 },
        { ...evidenceShortPosition, symbol: 'ETH/USDT:USDT', marginMode: 'portfolio', leverage: 99 },
        { ...evidenceShortPosition, contracts: 0, marginMode: 'portfolio', leverage: 99 },
        { ...evidenceShortPosition, contracts, marginMode, leverage: '5.0' }
      ] });
      const result = await context.service.run(preflightInput);
      assert.deepEqual(result.accountSettings, { marginMode, positionMode: 'hedged', leverage: '5' });
      assert.deepEqual(context.contractCcxt.leverageCalls, []);
    });
  }
}

for (const scenario of [
  { field: 'symbol', value: 'ETH/USDT:USDT', code: 'ACCOUNT_SETTINGS_CONFLICT', fragment: 'ETH/USDT:USDT' },
  { field: 'symbol', value: undefined, code: 'ACCOUNT_SETTINGS_CONFLICT', fragment: 'undefined' },
  ...[undefined, 'isolated', 'portfolio'].map((value) => ({
    field: 'marginMode', value, code: 'ACCOUNT_MARGIN_MODE_MISMATCH', fragment: String(value)
  })),
  ...[undefined, null, '', 'bad-leverage', 0, -1, Number.NaN, Infinity, 'Infinity', false].map((value) => ({
    field: 'shortLeverage', value, code: 'ACCOUNT_LEVERAGE_MISMATCH', fragment: value === '' ? 'string ""' : String(value)
  }))
]) {
  test(`OKX cross fallback: rejects ${scenario.field}=${String(scenario.value)} before price and balance`, async () => {
    const context = makeCcxtPreflight({ positions: [] });
    context.contractCcxt.leverage = {
      symbol: 'BTC/USDT:USDT', marginMode: 'cross', shortLeverage: 3,
      [scenario.field]: scenario.value,
      info: [{ instId: 'BTC-USDT-SWAP', mgnMode: 'cross', posSide: 'net', lever: '3', password: 'OMIT-SECRET' }]
    };
    await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
      const detail = publicErrorDetail(error, []);
      assert.equal(detail?.code, scenario.code);
      assert.ok(detail?.message.includes(scenario.fragment), detail?.message);
      assert.match(detail?.message ?? '', /BTC\/USDT/);
      if (scenario.field === 'shortLeverage') {
        assert.match(detail?.message ?? '', /shortLeverage/);
        assert.match(detail?.message ?? '', /info\.0\.lever.*string "3"/);
      }
      assert.doesNotMatch(JSON.stringify(detail), /OMIT-SECRET/);
      return true;
    });
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:', 'set']);
  });
}

test('OKX cross fallback: a read failure retains its cause and stops without retry', async () => {
  const context = makeCcxtPreflight({ positions: [] });
  let calls = 0;
  context.contractCcxt.fetchLeverage = async () => {
    calls += 1;
    throw new NetworkError('offline leverage-info read failed');
  };
  await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
    assert.equal(publicErrorDetail(error, [])?.code, 'ACCOUNT_SETTINGS_UNAVAILABLE');
    assert.match(publicErrorDetail(error, [])?.message ?? '', /offline leverage-info read failed/);
    return true;
  });
  assert.equal(calls, 1);
  assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:', 'set']);
});

for (const hedged of [false, undefined, 'true']) {
  test(`OKX cross fallback: unconfirmed hedged=${String(hedged)} never reads positions or leverage`, async () => {
    const context = makeCcxtPreflight({ positions: [], positionMode: { hedged } });
    await assert.rejects(context.service.run(preflightInput), isTradeOpsFailure('ACCOUNT_POSITION_MODE_MISMATCH'));
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchPositions:', 'fetchLeverage:', 'fetchTicker:', 'fetchBalance']);
  });
}

for (const posSide of ['net', '']) {
  test(`OKX cross fallback: pinned CCXT reads explicit cross and parses shared leverage (${posSide}) offline`, async () => {
    const context = makeCcxtPreflight({ positions: [] });
    const adapter = new OkxCcxtAdapter({ options: { defaultMarginMode: 'isolated' } });
    adapter.setMarkets([{ ...swapMarket(), baseId: 'BTC', quoteId: 'USDT', settleId: 'USDT' } as never]);
    adapter.fetch = async () => { throw new Error('network forbidden in offline test'); };
    const requests: unknown[] = [];
    adapter.privateGetAccountLeverageInfo = async (params = {}) => {
      requests.push(params);
      return { code: '0', data: [{ instId: 'BTC-USDT-SWAP', mgnMode: 'cross', posSide, lever: '5.00000000' }], msg: '' };
    };
    context.contractCcxt.fetchLeverage = async (symbol, params) => ({ ...await adapter.fetchLeverage(symbol, params) });
    const result = await context.service.run(preflightInput);
    assert.deepEqual(requests, [{ instId: 'BTC-USDT-SWAP', mgnMode: 'cross' }]);
    assert.deepEqual(result.accountSettings, { marginMode: 'cross', positionMode: 'hedged', leverage: '5' });
  });
}

for (const rawIds of [
  [undefined], ['UNLISTED-USDT-SWAP'], ['ETH-USDT-SWAP'],
  ['UNLISTED-USDT-SWAP', 'BTC-USDT-SWAP']
]) {
  test(`OKX cross fallback: rejects raw instrument ${rawIds.join(',')} hidden by CCXT symbol fallback`, async () => {
    const context = makeCcxtPreflight({ positions: [] });
    const adapter = new OkxCcxtAdapter();
    adapter.setMarkets([{ ...swapMarket(), baseId: 'BTC', quoteId: 'USDT', settleId: 'USDT' } as never]);
    adapter.fetch = async () => { throw new Error('network forbidden in offline test'); };
    adapter.privateGetAccountLeverageInfo = async () => ({
      code: '0', data: rawIds.map((instId) => ({
        instId, mgnMode: 'cross', posSide: 'net', lever: '7.00000000'
      })), msg: ''
    });
    context.contractCcxt.fetchLeverage = async (symbol, params) => {
      const normalized = await adapter.fetchLeverage(symbol, params);
      assert.equal(normalized.symbol, 'BTC/USDT:USDT');
      assert.equal(normalized.shortLeverage, 7);
      return { ...normalized };
    };
    await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
      const detail = publicErrorDetail(error, []);
      assert.equal(detail?.code, 'ACCOUNT_SETTINGS_CONFLICT');
      assert.match(detail?.message ?? '', /BTC-USDT-SWAP/);
      assert.ok(detail?.message.includes(String(rawIds[0])), detail?.message);
      return true;
    });
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:', 'set']);
  });
}

for (const info of [undefined, null, {}, []]) {
  test(`OKX cross fallback: requires raw instrument evidence ${JSON.stringify(info)}`, async () => {
    const context = makeCcxtPreflight({ positions: [] });
    context.contractCcxt.leverage.info = info;
    await assert.rejects(context.service.run(preflightInput), isTradeOpsFailure('ACCOUNT_SETTINGS_CONFLICT'));
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:']);
  });
}

test('OKX cross fallback: raw instrument check uses the captured market ID', async () => {
  const context = makeCcxtPreflight({ positions: [], contractMarket: { id: 'BOUND-BTC-USDT-SWAP' } });
  context.contractCcxt.leverage.info = [{
    instId: 'BOUND-BTC-USDT-SWAP', mgnMode: 'cross', posSide: 'net', lever: '3'
  }];
  const result = await context.service.run(preflightInput);
  assert.equal(result.accountSettings.leverage, '3');
  assert.equal(context.contractCcxt.events.filter((event) => event.startsWith('loadMarkets')).length, 1);
});

function useFilledOrders(ccxt: CcxtDouble): void {
  const create = ccxt.createOrder.bind(ccxt);
  ccxt.createOrder = async (symbol, type, side, amount, price, params) => {
    ccxt.createResult = ccxtOrder({
      id: `${ccxt.id}-filled-${ccxt.createCalls.length}`,
      clientOrderId: String(params.clientOrderId),
      symbol, type, side, amount, filled: amount, remaining: 0,
      price: price ?? 60000, average: 60000, status: 'closed'
    });
    ccxt.fetchOrderResult = ccxt.createResult;
    return create(symbol, type, side, amount, price, params);
  };
}

test('OKX cross fallback: flat preflight and confirmation submit a cross SHORT through the coordinator', async (t) => {
  const context = makeCcxtPreflight({ positions: [] });
  const database = new Database(':memory:');
  t.after(() => database.close());
  const repository = new SqliteStrategyRepository(database);
  const created = repository.createPending(await context.service.run(preflightInput));
  await new ConfirmationService(repository, context.service).confirm(created.id);
  assert.deepEqual(repository.getStrategy(created.id).preflight.accountSettings, {
    marginMode: 'cross', positionMode: 'hedged', leverage: '3'
  });
  useFilledOrders(context.spotCcxt);
  useFilledOrders(context.contractCcxt);
  const coordinator = new HedgeCoordinator(context.registry, repository, new HedgeReconciliation(context.registry, repository));
  await coordinator.confirmAndExecute(created.id);
  assert.equal(repository.getStrategy(created.id).state, 'HEDGED');
  assert.equal(context.contractCcxt.createCalls.length, 1);
  assert.equal(context.spotCcxt.createCalls.length, 1);
  const call = context.contractCcxt.createCalls[0]!;
  assert.equal(call.side, 'sell');
  assert.equal(call.params.marginMode, 'cross');
  assert.equal(call.params.positionSide, 'short');
  const request = buildLockedAdapterOrderRequest('okx', Number(call.amount), call.params);
  assert.equal(request.tdMode, 'cross');
  assert.equal(request.posSide, 'short');
  assert.equal(request.reduceOnly, false);
  assert.deepEqual(context.contractCcxt.setMarginModeCalls, []);
  assert.equal(context.contractCcxt.events.some((event) => event.startsWith('set')), false);
});

for (const phase of ['confirmation', 'execution'] as const) {
  for (const drift of ['marginMode', 'leverage'] as const) {
    test(`OKX cross fallback: ${phase} rejects ${drift} drift when a valid short appears`, async (t) => {
      const context = makeCcxtPreflight({ positions: [] });
      const database = new Database(':memory:');
      t.after(() => database.close());
      const repository = new SqliteStrategyRepository(database);
      const created = repository.createPending(await context.service.run(preflightInput));
      const confirmation = new ConfirmationService(repository, context.service);
      if (phase === 'execution') await confirmation.confirm(created.id);
      context.contractCcxt.positions = [{
        ...evidenceShortPosition, [drift]: drift === 'marginMode' ? 'isolated' : 4
      }];
      if (phase === 'confirmation') {
        await assert.rejects(confirmation.confirm(created.id), (error: unknown) => {
          assert.equal(publicErrorDetail(error, [])?.code, 'PREFLIGHT_INVALIDATED');
          return true;
        });
        assert.equal(repository.getStrategy(created.id).state, 'PREFLIGHT_INVALIDATED');
      } else {
        const warnings: string[] = [];
        const coordinator = new HedgeCoordinator(
          context.registry, repository, new HedgeReconciliation(context.registry, repository),
          undefined, { info() {}, warn(event) { warnings.push(event); }, error() {}, fatal() {} }
        );
        await coordinator.confirmAndExecute(created.id);
        assert.equal(repository.getStrategy(created.id).state, 'EXECUTING');
        assert.equal(repository.getStrategy(created.id).failureCode, null);
        assert.deepEqual(warnings, ['hedge_submission_guard_changed']);
      }
      assert.deepEqual(repository.listOrders(created.id), []);
      assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['createOrder:', 'set']);
    });
  }
}

for (const scenario of [
  ...[
    { value: undefined, text: 'undefined' },
    { value: null, text: 'null' },
    { value: '', text: 'string ""' },
    { value: 'portfolio', text: 'string "portfolio"' },
    { value: 'x'.repeat(3_000) + 'MARGIN-TAIL', text: 'MARGIN-TAIL' }
  ].map(({ value, text }) => ({
    name: `invalid margin ${text}`,
    positions: [{ ...evidenceShortPosition, marginMode: value }],
    fragments: ['marginMode', text]
  }))
]) {
  test(`account evidence: OKX identifies ${scenario.name}`, async () => {
    const context = makeCcxtPreflight({ positions: scenario.positions });
    await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
      assert(error instanceof TradeOpsError);
      assert.equal(error.detail.code, 'ACCOUNT_MARGIN_MODE_MISMATCH');
      const detail = publicErrorDetail(error, []);
      assert.ok(detail?.evidence, 'the caller must receive the normalization evidence');
      for (const fragment of scenario.fragments) {
        assert.ok(detail.message.includes(fragment), `missing ${fragment}: ${detail.message}`);
      }
      assert.doesNotMatch(JSON.stringify(detail), /ignored-raw-info/);
      return true;
    });
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:']);
  });
}

for (const value of [undefined, null, '', 'not-a-number', 0, -1, Number.NaN, Infinity]) {
  test(`account evidence: OKX preserves leverage ${String(value)}`, async () => {
    const context = makeCcxtPreflight({
      positions: [{ ...evidenceShortPosition, leverage: value }]
    });
    await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
      assert(error instanceof TradeOpsError);
      assert.equal(error.detail.code, 'ACCOUNT_LEVERAGE_MISMATCH');
      const detail = publicErrorDetail(error, []);
      assert.ok(detail?.evidence);
      assert.match(detail.message, /leverage/);
      assert.ok(detail.message.includes(value === '' ? 'string ""' : String(value)));
      return true;
    });
    assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchTicker:', 'fetchBalance', 'createOrder:']);
  });
}

test('account evidence: OKX unknown position mode retains both source fields and stops', async () => {
  const context = makeCcxtPreflight({ positionMode: { hedged: 'unexpected', info: { posMode: 'raw-unrecognized-mode', password: 'ignored-mode-secret' } } });
  await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
    assert(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'ACCOUNT_POSITION_MODE_MISMATCH');
    const detail = publicErrorDetail(error, []);
    assert.ok(detail?.evidence);
    assert.match(detail.message, /hedged.*unexpected/);
    assert.match(detail.message, /posMode.*raw-unrecognized-mode/);
    assert.doesNotMatch(JSON.stringify(detail), /ignored-mode-secret/);
    return true;
  });
  assertNoCcxtCalls([context.spotCcxt, context.contractCcxt], ['fetchPositions:', 'fetchTicker:', 'fetchBalance']);
});

for (const scenario of [
  { name: 'position mode', leverage: { info: { posMode: 'unrecognized-position' }, marginMode: 'cross', shortLeverage: 3 }, code: 'ACCOUNT_POSITION_MODE_MISMATCH', fragment: 'unrecognized-position' },
  { name: 'margin mode', leverage: { info: { posMode: 'hedge_mode', marginMode: 'raw-unrecognized-margin' }, shortLeverage: 3 }, code: 'ACCOUNT_MARGIN_MODE_MISMATCH', fragment: 'raw-unrecognized-margin' },
  { name: 'missing margin', leverage: { info: { posMode: 'hedge_mode' }, shortLeverage: 3 }, code: 'ACCOUNT_MARGIN_MODE_MISMATCH', fragment: 'undefined' },
  ...[undefined, null, '', 'bad-leverage', 0, -1, Number.NaN, Infinity].map((value) => ({
    name: `leverage ${String(value)}`,
    leverage: {
      info: {
        posMode: 'hedge_mode', marginMode: 'crossed',
        crossedMarginLeverage: value
      },
      marginMode: 'cross', shortLeverage: value
    },
    code: 'ACCOUNT_LEVERAGE_MISMATCH', fragment: value === '' ? 'string ""' : String(value)
  }))
]) {
  test(`account evidence: Bitget identifies ${scenario.name}`, async () => {
    const contract = makeGateway('bitget');
    const spot = makeGateway('okx');
    contract.ccxt.leverage = scenario.leverage;
    const service = new PreflightService(new ExchangeRegistry(new Map([
      ['bitget', contract.gateway], ['okx', spot.gateway]
    ])));
    await assert.rejects(service.run({ ...preflightInput, spotExchangeId: 'okx', contractExchangeId: 'bitget' }), (error: unknown) => {
      assert(error instanceof TradeOpsError);
      assert.equal(error.detail.code, scenario.code);
      const detail = publicErrorDetail(error, []);
      assert.ok(detail?.evidence);
      assert.ok(detail.message.includes(scenario.fragment), detail.message);
      return true;
    });
    assertNoCcxtCalls([spot.ccxt, contract.ccxt], ['fetchTicker:', 'fetchBalance']);
  });
}

test('account evidence: Bitget stops inspecting fields after the first invalid setting', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  let laterReads = 0;
  ccxt.fetchLeverage = async () => ({
    info: { posMode: 'not-hedged' },
    get marginMode() { laterReads += 1; return 'cross'; },
    get shortLeverage() { laterReads += 1; return 3; }
  });
  const settings = await gateway.fetchAccountSettings('BTC/USDT');
  assert.equal(settings.positionMode, 'unknown');
  assert.equal(laterReads, 0);
});

test('account evidence: Bitget margin failure stops before leverage access', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  let laterReads = 0;
  ccxt.fetchLeverage = async () => ({
    info: { posMode: 'hedge_mode' }, marginMode: 'portfolio',
    get shortLeverage() { laterReads += 1; throw new Error('later leverage read'); }
  });
  const settings = await gateway.fetchAccountSettings('BTC/USDT');
  assert.equal(settings.marginMode, 'unknown');
  assert.match(settings.evidence?.message ?? '', /portfolio/);
  assert.equal(laterReads, 0);
});

test('account evidence: margin rejection keeps configured secrets redacted through confirmation', async () => {
  const secret = 'SYNTHETIC-ACCOUNT-SECRET';
  const context = makeCcxtPreflight({ positions: [{
    ...evidenceShortPosition, marginMode: `portfolio ${secret} apiKey=KEY-SENTINEL`
  }] });
  await assert.rejects(context.service.run(preflightInput, 'confirmation'), (error: unknown) => {
    assert(error instanceof TradeOpsError);
    const detail = publicErrorDetail(error, [secret]);
    assert.equal(detail?.phase, 'confirmation');
    assert.match(detail?.message ?? '', /portfolio/);
    assert.doesNotMatch(JSON.stringify(detail), /SYNTHETIC-ACCOUNT-SECRET|KEY-SENTINEL|ignored-raw-info/);
    return true;
  });
});

test('account evidence: pinned Bitget normalization retains the failing raw leverage', async () => {
  const adapter = new BitgetCcxtAdapter();
  const contract = makeGateway('bitget');
  const spot = makeGateway('okx');
  contract.ccxt.leverage = { ...adapter.parseLeverage({
    posMode: 'hedge_mode', marginMode: 'crossed',
    crossedMarginLeverage: 'RAW-BITGET-BAD-LEVERAGE', password: 'RAW-SECRET-EXCLUDED'
  }) };
  const service = new PreflightService(new ExchangeRegistry(new Map([
    ['bitget', contract.gateway], ['okx', spot.gateway]
  ])));
  await assert.rejects(service.run({ ...preflightInput, spotExchangeId: 'okx', contractExchangeId: 'bitget' }), (error: unknown) => {
    const detail = publicErrorDetail(error, []);
    assert.equal(detail?.code, 'ACCOUNT_LEVERAGE_MISMATCH');
    assert.match(detail?.message ?? '', /info\.crossedMarginLeverage.*RAW-BITGET-BAD-LEVERAGE/);
    assert.doesNotMatch(JSON.stringify(detail), /RAW-SECRET-EXCLUDED/);
    return true;
  });
});

for (const scenario of [
  { field: 'marginMode', position: { ...evidenceShortPosition, marginMode: undefined, info: { mgnMode: 'RAW-MARGIN-MODE' } }, fragment: 'info.mgnMode=string "RAW-MARGIN-MODE"' },
  { field: 'missing leverage', position: { ...evidenceShortPosition, leverage: undefined, info: { lever: 'RAW-MISSING-LEVERAGE' } }, fragment: 'info.lever=string "RAW-MISSING-LEVERAGE"' },
  { field: 'invalid leverage', position: { ...evidenceShortPosition, leverage: Number.NaN, info: { lever: 'RAW-INVALID-LEVERAGE' } }, fragment: 'info.lever=string "RAW-INVALID-LEVERAGE"' }
]) {
  test(`account evidence: OKX retains raw ${scenario.field} after CCXT normalization`, async () => {
    const context = makeCcxtPreflight({ positions: [scenario.position] });
    await assert.rejects(context.service.run(preflightInput), (error: unknown) => {
      const detail = publicErrorDetail(error, []);
      assert.ok(detail?.message.includes(scenario.fragment), detail?.message ?? 'missing error detail');
      return true;
    });
  });
}

test('account evidence: OKX mode diagnostics never execute an info accessor', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  let reads = 0;
  ccxt.fetchPositionMode = async () => ({
    hedged: false,
    get info() { reads += 1; throw new Error('evidence accessor must not execute'); }
  });
  const settings = await gateway.fetchAccountSettings('BTC/USDT');
  assert.equal(settings.positionMode, 'one-way');
  assert.equal(reads, 0);
  assert.match(settings.evidence?.message ?? '', /info.*accessor/);
  assertNoCcxtCalls([ccxt], ['fetchPositions:']);
});

test('OKX cross fallback: discarded rows do not execute unrelated getters', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.positionMode = { hedged: true };
  let reads = 0;
  ccxt.fetchPositions = async () => [{
    symbol: 'ETH/USDT:USDT',
    get side() { reads += 1; throw new Error('side diagnostic must not execute'); },
    get contracts() { reads += 1; throw new Error('contracts diagnostic must not execute'); }
  }];
  const settings = await gateway.fetchAccountSettings('BTC/USDT');
  assert.equal(settings.marginMode, 'cross');
  assert.equal(settings.leverage, '3');
  assert.equal(reads, 0);
  assert.equal(settings.evidence, undefined);
});

test('account evidence: raw diagnostic fields do not execute proxy traps or getters', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  let reads = 0;
  for (const info of [
    { get posMode() { reads += 1; throw new Error('raw getter'); } },
    new Proxy({}, {
      get() { reads += 1; throw new Error('raw get trap'); },
      getOwnPropertyDescriptor() { reads += 1; throw new Error('raw descriptor trap'); }
    })
  ]) {
    ccxt.fetchPositionMode = async () => ({ hedged: false, info });
    const settings = await gateway.fetchAccountSettings('BTC/USDT');
    assert.equal(settings.positionMode, 'one-way');
    assert.match(settings.evidence?.message ?? '', /accessor|Proxy/);
  }
  assert.equal(reads, 0);
});

for (const method of ['map', 'indexOf'] as const) {
  test(`account evidence: OKX diagnostics do not call an external array ${method} getter`, async () => {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.positionMode = { hedged: true };
    const positions = [{ ...evidenceShortPosition, marginMode: 'portfolio' }];
    let reads = 0;
    Object.defineProperty(positions, method, {
      get() { reads += 1; throw new Error(`external array ${method} getter`); }
    });
    ccxt.fetchPositions = async () => positions;
    const settings = await gateway.fetchAccountSettings('BTC/USDT');
    assert.equal(settings.marginMode, 'unknown');
    assert.ok(settings.evidence);
    assert.equal(reads, 0);
  });
}

test('registry exposes only configured Bitget and OKX gateways', () => {
  const bitget = makeGateway('bitget').gateway;
  const okx = makeGateway('okx').gateway;
  const registry = new ExchangeRegistry(new Map([
    ['okx', okx],
    ['bitget', bitget]
  ]));

  assert.equal(registry.get('bitget'), bitget);
  assert.equal(registry.get('okx'), okx);
  assert.deepEqual(registry.ids(), ['bitget', 'okx']);
  assert.throws(() => registry.get('kraken'), /unsupported exchange: kraken/);
});

test('registry rejects unsupported ids before accepting their gateway', () => {
  let unsupportedGatewayAccessed = false;
  const unsupported = {
    get exchangeId(): string {
      unsupportedGatewayAccessed = true;
      return 'kraken';
    }
  };

  assert.throws(
    () => new ExchangeRegistry(new Map([
      ['kraken', unsupported as never]
    ])),
    /unsupported exchange: kraken/
  );
  assert.equal(unsupportedGatewayAccessed, false);
});

test('registry snapshots its configured gateways against source-map mutation', () => {
  const originalBitget = makeGateway('bitget').gateway;
  const replacementOkx = makeGateway('okx').gateway;
  const configured = new Map<string, typeof originalBitget>([
    ['bitget', originalBitget]
  ]);
  const registry = new ExchangeRegistry(configured);

  configured.set('bitget', replacementOkx);
  configured.set('okx', replacementOkx);
  configured.delete('bitget');

  assert.deepEqual(registry.ids(), ['bitget']);
  assert.equal(registry.get('bitget'), originalBitget);
  assert.throws(
    () => registry.get('okx'),
    /exchange is not configured: okx/
  );
});

test('registry revalidates gateway identity on every get', () => {
  let currentIdentity = 'bitget';
  const gateway = {
    get exchangeId(): string {
      return currentIdentity;
    }
  };
  const registry = new ExchangeRegistry(new Map([
    ['bitget', gateway as never]
  ]));

  currentIdentity = 'okx';
  assert.throws(
    () => registry.get('bitget'),
    /gateway identity mismatch.*bitget.*actual okx/
  );
});

test('gateway rejects an injected adapter whose identity does not match', () => {
  const ccxt = new CcxtDouble('okx');
  assert.throws(
    () => new CcxtExchangeGateway('bitget', ccxt),
    /adapter identity mismatch/
  );
});

test('order snapshot status maps rejected and unknown CCXT statuses without losing identity', async () => {
  const statuses: Array<[string | undefined, OrderSnapshot['status']]> = [
    ['rejected', 'rejected'],
    ['expired', 'unknown'],
    [undefined, 'unknown']
  ];
  for (const [ccxtStatus, normalizedStatus] of statuses) {
    const { gateway, ccxt } = makeGateway('okx');
    ccxt.fetchOrderResult = ccxtOrder({ status: ccxtStatus });
    const snapshot = await gateway.fetchOrder(
      'exchange-order-1',
      'BTC/USDT',
      'spot'
    );
    assert.equal(snapshot.status, normalizedStatus);
    assert.equal(snapshot.exchangeOrderId, 'exchange-order-1');
  }
});

test('derives Bitget spot actual average from Classic quote and base execution volumes', async () => {
  const { gateway, ccxt } = makeGateway('bitget');
  ccxt.fetchOrderResult = bitgetQuoteOrder({
    id: 'spot-market-cost',
    amount: '0.01',
    filled: '0.01',
    remaining: '0',
    status: 'closed'
  }, {
    status: 'full_fill',
    size: '600.01234567890123456789',
    baseVolume: '0.01',
    quoteVolume: '600.01234567890123456789'
  });
  const snapshot = await gateway.fetchOrder(
    'spot-market-cost', 'BTC/USDT', 'spot'
  );

  assert.equal(snapshot.quantityBasis, 'quote');
  if (snapshot.quantityBasis !== 'quote') assert.fail('expected quote snapshot');
  assert.equal(snapshot.averagePrice, '60001.234567890123456789');
  assert.equal(snapshot.requestedQuoteQuantity, '600.01234567890123456789');
  assert.equal(snapshot.filledQuoteQuantity, '600.01234567890123456789');
  assert.equal(snapshot.remainingQuoteQuantity, '0');
  assert.equal(snapshot.requestedBaseQuantity, null);
  assert.equal(snapshot.remainingBaseQuantity, null);
  assert.equal(ccxt.createCalls.length, 0);
});

test('derives USDT-linear swap actual average using contract-size-adjusted filled base', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.fetchOrderResult = ccxtOrder({
    id: 'swap-market-cost',
    clientOrderId: 'clientorderid0000000000000000001',
    symbol: 'BTC/USDT:USDT',
    type: 'market',
    side: 'sell',
    amount: '10',
    filled: '4',
    remaining: '6',
    average: undefined,
    cost: '240.004',
    status: 'canceled'
  });

  const snapshot = await gateway.fetchOrder(
    'swap-market-cost', 'BTC/USDT', 'swap'
  );

  assert.equal(snapshot.filledBaseQuantity, '0.004');
  assert.equal(snapshot.averagePrice, '60001');
});

test('derives an exact weighted actual average from complete identity-consistent trades', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.fetchOrderResult = ccxtOrder({
    id: 'spot-market-trades',
    clientOrderId: 'clientorderid0000000000000000001',
    symbol: 'BTC/USDT',
    type: 'market',
    side: 'buy',
    amount: '0.01',
    filled: '0.01',
    remaining: '0',
    average: undefined,
    cost: undefined,
    trades: [
      {
        order: 'spot-market-trades',
        symbol: 'BTC/USDT',
        side: 'buy',
        amount: '0.004',
        cost: '240.00000000000000000004'
      },
      {
        order: 'spot-market-trades',
        symbol: 'BTC/USDT',
        side: 'buy',
        amount: '0.006',
        cost: '360.01234567890123456786'
      }
    ]
  });

  const snapshot = await gateway.fetchOrder(
    'spot-market-trades', 'BTC/USDT', 'spot'
  );

  assert.equal(snapshot.averagePrice, '60001.23456789012345679');
});

test('treats zero average as unavailable and derives the actual average from reliable evidence', async (t) => {
  for (const [name, order, expected] of [
    ['cost', {
      average: 0,
      cost: '600.01234567890123456789',
      trades: []
    }, '60001.234567890123456789'],
    ['trades', {
      average: '0',
      cost: undefined,
      trades: [{
        order: 'spot-market-zero-average',
        symbol: 'BTC/USDT',
        side: 'buy',
        amount: '0.01',
        cost: '600.02'
      }]
    }, '60002']
  ] as const) {
    await t.test(name, async () => {
      const { gateway, ccxt } = makeGateway('okx');
      ccxt.fetchOrderResult = ccxtOrder({
        id: 'spot-market-zero-average',
        clientOrderId: 'clientorderid0000000000000000001',
        symbol: 'BTC/USDT',
        type: 'market',
        side: 'buy',
        amount: '0.01',
        filled: '0.01',
        remaining: '0',
        status: 'closed',
        ...structuredClone(order),
        trades: [...structuredClone(order.trades)] as unknown[]
      });

      const snapshot = await gateway.fetchOrder(
        'spot-market-zero-average', 'BTC/USDT', 'spot'
      );

      assert.equal(snapshot.averagePrice, expected);
    });
  }
});

test('preserves a missing actual average when zero sentinel has no reliable fallback', async () => {
  const { gateway, ccxt } = makeGateway('okx');
  ccxt.fetchOrderResult = ccxtOrder({
    symbol: 'BTC/USDT',
    type: 'market',
    side: 'buy',
    amount: '0.01',
    filled: '0.01',
    remaining: '0',
    average: 0,
    cost: undefined,
    trades: [],
    status: 'closed'
  });

  const snapshot = await gateway.fetchOrder(
    'exchange-order-1', 'BTC/USDT', 'spot'
  );

  assert.equal(snapshot.averagePrice, null);
});

test('rejects negative or non-numeric average instead of falling back', async (t) => {
  for (const average of [-1, 'not-a-decimal'] as const) {
    await t.test(String(average), async () => {
      const { gateway, ccxt } = makeGateway('okx');
      ccxt.fetchOrderResult = ccxtOrder({
        symbol: 'BTC/USDT',
        type: 'market',
        side: 'buy',
        amount: '0.01',
        filled: '0.01',
        remaining: '0',
        average,
        cost: '600',
        status: 'closed'
      });

      await assert.rejects(
        gateway.fetchOrder('exchange-order-1', 'BTC/USDT', 'spot'),
        /average price/
      );
    });
  }
});

test('leaves actual average missing for incomplete or identity-mismatched trades', async (t) => {
  for (const [name, trades] of [
    ['incomplete', [{
      order: 'spot-market-trades',
      symbol: 'BTC/USDT',
      side: 'buy',
      amount: '0.009',
      cost: '540'
    }]],
    ['wrong-order', [{
      order: 'different-order',
      symbol: 'BTC/USDT',
      side: 'buy',
      amount: '0.01',
      cost: '600'
    }]],
    ['malformed', [{
      order: 'spot-market-trades',
      symbol: 'BTC/USDT',
      side: 'buy',
      amount: '0.01',
      cost: 'not-a-decimal'
    }]]
  ] as const) {
    await t.test(name, async () => {
      const { gateway, ccxt } = makeGateway('okx');
      ccxt.fetchOrderResult = ccxtOrder({
        id: 'spot-market-trades',
        clientOrderId: 'clientorderid0000000000000000001',
        symbol: 'BTC/USDT',
        type: 'market',
        side: 'buy',
        amount: '0.01',
        filled: '0.01',
        remaining: '0',
        average: undefined,
        cost: undefined,
        trades: [...structuredClone(trades)] as unknown[]
      });

      const snapshot = await gateway.fetchOrder(
        'spot-market-trades', 'BTC/USDT', 'spot'
      );

      assert.equal(snapshot.averagePrice, null);
    });
  }
});

test('loadMarket rejects unsupported market kinds without falling back', async () => {
  const { gateway } = makeGateway('okx');
  await assert.rejects(
    gateway.loadMarket('BTC/USDT', 'future' as MarketKind),
    /unsupported market kind/
  );
});
