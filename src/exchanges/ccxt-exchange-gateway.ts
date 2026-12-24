import { readRuntimeIdentity } from '../config/exchange-environment.js';
import { configureCcxtEnvironment } from './ccxt-environment.js';
import {
  captureCcxtHttp,
  controlledCcxtFetch,
  type CcxtHttpExchange
} from './ccxt-request-control.js';
import { diagnosticValue } from '../errors/error-evidence.js';
import { isProxy } from 'node:util/types';
import { Decimal } from 'decimal.js';
import {
  OrderNotFound,
  bitget,
  functions,
  okx
} from 'ccxt';
import {
  loadExchangeCredentials
} from '../config/exchange-credentials.js';
import { decimal } from '../domain/decimal.js';
import type {
  AccountSettings,
  MarketKind,
  MarketRules,
  OrderRequest,
  OrderSide,
  OrderSnapshot,
  OrderSubmissionReceipt,
  QuoteOrderSnapshot,
  OrderType
} from '../domain/types.js';
import {
  createTradeOpsError,
  type ErrorCode,
  type SafeDiagnosticValue
} from '../errors/trade-ops-error.js';
import {
  exchangeAmountToBase,
  type LoadedMarketSnapshot,
  type MarketIdentity,
  type MarketLoadOptions,
  type MarketNotionalRules,
  type MarketQuantityRules,
  NoOrderSubmittedError,
  type ExchangeGateway
} from './exchange-gateway.js';
import { ownDataArray, ownDataProperty, type ExchangeProfile } from './exchange-profile.js';
import { BitgetProfile } from './profiles/bitget-profile.js';
import { OkxProfile } from './profiles/okx-profile.js';

type SupportedExchangeId = 'bitget' | 'okx';
type Numeric = number | string;

export interface CcxtMarket {
  id: string;
  symbol: string;
  base: string;
  quote: string;
  settle: string | undefined;
  type: string;
  spot: boolean;
  margin: boolean;
  swap: boolean;
  future: boolean;
  option: boolean;
  contract: boolean;
  linear: boolean | undefined;
  inverse: boolean | undefined;
  active: boolean | undefined;
  contractSize: Numeric | undefined;
  precision: {
    amount: Numeric | undefined;
    price: Numeric | undefined;
  };
  limits: {
    amount: {
      min: Numeric | undefined;
      max: Numeric | undefined;
    };
    price: {
      min: Numeric | undefined;
      max: Numeric | undefined;
    };
    cost: {
      min: Numeric | undefined;
      max: Numeric | undefined;
    };
  };
  info: unknown;
}

export interface CcxtOrder {
  id: string | undefined;
  clientOrderId: string | undefined;
  timestamp: number | undefined;
  datetime: string | undefined;
  lastTradeTimestamp: number | undefined;
  lastUpdateTimestamp: number | undefined;
  status: string | undefined;
  symbol: string | undefined;
  type: string | undefined;
  timeInForce: string | undefined;
  side: string | undefined;
  price: Numeric | undefined;
  average: Numeric | undefined;
  amount: Numeric | undefined;
  filled: Numeric | undefined;
  remaining: Numeric | undefined;
  cost: Numeric | undefined;
  trades: unknown[];
  fees: unknown[];
  fee: unknown;
  info: unknown;
}

export interface CcxtExchangeLike {
  readonly id: string;
  precisionMode: number;
  readonly has: Record<string, boolean | string | undefined>;
  readonly enableRateLimit?: boolean;
  loadMarkets(reload?: boolean): Promise<Record<string, CcxtMarket>>;
  amountToPrecision(symbol: string, amount: number): string;
  priceToPrecision(symbol: string, price: number): string;
  costToPrecision?(symbol: string, cost: number): string;
  fetchBalance(
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  fetchTicker(
    symbol: string
  ): Promise<{ ask?: Numeric; bid?: Numeric; last?: Numeric }>;
  createOrder(
    symbol: string,
    type: string,
    side: string,
    amount: number,
    price: number | undefined,
    params: Record<string, unknown>
  ): Promise<CcxtOrder>;
  fetchOrder(
    id: string,
    symbol?: string,
    params?: Record<string, unknown>
  ): Promise<CcxtOrder>;
  fetchOpenOrders(symbol?: string): Promise<CcxtOrder[]>;
  fetchClosedOrders(symbol?: string): Promise<CcxtOrder[]>;
  fetchPositions(
    symbols?: string[]
  ): Promise<Array<Record<string, unknown>>>;
  fetchLeverage(
    symbol: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  fetchPositionMode(symbol?: string): Promise<Record<string, unknown>>;
}

interface ResolvedMarket {
  market: CcxtMarket;
  rules: MarketRules;
}

interface CapturedMarket {
  readonly market: CcxtMarket;
  readonly exchangeSymbol: string;
  readonly requestedSymbol: string;
  readonly requestedKind: MarketKind;
  readonly identity: Readonly<MarketIdentity>;
  readonly precisionMode: number;
  readonly amountPrecision: Numeric | undefined;
  readonly pricePrecision: Numeric | undefined;
  readonly minimumAmount: Numeric | undefined;
  readonly maximumAmount: Numeric | undefined;
  readonly minimumQuoteNotional: Numeric | undefined;
  readonly maximumQuoteNotional: Numeric | undefined;
  readonly notionalRulesContainerActual: SafeDiagnosticValue | undefined;
  readonly contractSize: Numeric | undefined;
  readonly hasStructuredInfo: boolean;
  readonly rawMinimumAmount: unknown;
  readonly spot: boolean;
  readonly swap: boolean;
  readonly future: boolean;
  readonly contract: boolean;
  readonly linear: boolean | undefined;
  readonly inverse: boolean | undefined;
  readonly settle: string | undefined;
}

interface NormalizationContext {
  request?: OrderRequest;
  exchangeOrderId?: string;
  clientOrderId?: string;
}

interface PreparedCcxtOrder {
  readonly market: CcxtMarket;
  readonly rules: MarketRules;
  readonly formattedAmount: string;
  readonly submissionPrice: string | undefined;
  readonly params: Record<string, unknown>;
}

class UntradableOrderRequestError extends Error {
  readonly name = 'UntradableOrderRequestError';

  constructor(check: string) {
    super(check);
  }
}

/**
 * Adds the HTTP request and response of an order submission to its failure. The
 * original error stays the cause; without any HTTP exchange it is returned as is.
 */
function orderRequestFailure(
  exchangeId: SupportedExchangeId,
  error: unknown,
  exchanges: readonly CcxtHttpExchange[]
): unknown {
  if (exchanges.length === 0) return error;
  const originalMessage = error instanceof Error ? error.message : '';
  const details = exchanges.map((http) => {
    const outcome = http.status !== null
      ? `HTTP ${http.status}`
      : http.sent ? 'no HTTP response' : 'request not sent';
    const response = http.responseBody === null
      || originalMessage.includes(http.responseBody)
      ? ''
      : `; response: ${exchangeId} ${http.responseBody}`;
    return `${http.method} ${http.path} query=${http.query || 'none'}: ${outcome}`
      + `; request body: ${http.requestBody ?? 'none'}${response}`;
  });
  const failure = new Error(
    `${exchangeId} order request failed: ${details.join(' | ')}`,
    { cause: error }
  );
  if (error instanceof Error) failure.name = error.name;
  return failure;
}

function supportedExchangeId(exchangeId: string): SupportedExchangeId {
  if (exchangeId === 'bitget' || exchangeId === 'okx') {
    return exchangeId;
  }
  throw new Error(`unsupported exchange: ${exchangeId}`);
}

function profileFor(exchangeId: SupportedExchangeId): ExchangeProfile {
  return exchangeId === 'bitget'
    ? new BitgetProfile()
    : new OkxProfile();
}

export function createConfiguredCcxtExchange(
  exchangeId: SupportedExchangeId,
  env: NodeJS.ProcessEnv,
  transport?: typeof fetch
): CcxtExchangeLike {
  const identity = readRuntimeIdentity(env);
  const credentials = loadExchangeCredentials(exchangeId, env);
  const options = {
    ...credentials,
    // Preserve decimal evidence before CCXT normalization can round it through Number.
    number: String,
    fetchImplementation: controlledCcxtFetch({exchangeId,accountAlias:identity.accountAliases[exchangeId],environment:identity.environment,owner:'TRADING', ...(transport === undefined ? {} : { transport })}),
    enableRateLimit: true,
    options: { maxRetriesOnFailure: 0 }
  };
  const exchange = exchangeId === 'bitget'
    ? new bitget(options)
    : new okx(options);
  configureCcxtEnvironment(exchange, identity.environment);
  return exchange as unknown as CcxtExchangeLike;
}

function decimalString(
  value: unknown,
  field: string,
  minimum: 'positive' | 'non-negative' = 'positive'
): string {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || String(value).trim() === ''
  ) {
    throw new Error(`invalid ${field}: missing decimal value; actual ${diagnosticValue(value)}`);
  }
  let parsed: Decimal;
  try {
    parsed = decimal(String(value));
  } catch (error) {
    throw new Error(`invalid ${field}: malformed decimal value; actual ${diagnosticValue(value)}`, { cause: error });
  }
  const wrongSign = minimum === 'positive'
    ? parsed.lte(0)
    : parsed.lt(0);
  if (!parsed.isFinite() || wrongSign) {
    throw new Error(
      `invalid ${field}: must be finite and ${minimum}; actual ${diagnosticValue(value)}`
    );
  }
  return parsed.toFixed();
}

function exactFiniteDecimalZero(value: unknown): boolean {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return false;
  }
  const text = String(value).trim();
  if (text === '') {
    return false;
  }
  try {
    const parsed = decimal(text);
    return parsed.isFinite() && parsed.eq(0);
  } catch {
    return false;
  }
}

function classicBitgetSpotMinimumAmount(
  exchangeId: SupportedExchangeId,
  kind: MarketKind,
  quote: string,
  unifiedMinimumAmount: unknown,
  hasStructuredInfo: boolean,
  rawMinimumAmount: unknown,
  amountStep: string,
  minQuoteNotional: string | undefined
): string | undefined {
  if (
    exchangeId !== 'bitget'
    || kind !== 'spot'
    || quote !== 'USDT'
    || minQuoteNotional === undefined
    || !exactFiniteDecimalZero(unifiedMinimumAmount)
    || !hasStructuredInfo
  ) {
    return undefined;
  }
  return exactFiniteDecimalZero(rawMinimumAmount)
    ? amountStep
    : undefined;
}

function safeRuleActual(value: unknown): SafeDiagnosticValue {
  if (value === undefined) {
    return 'missing';
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 'non-finite number';
    }
    return String(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') {
      return 'empty string';
    }
    try {
      const parsed = decimal(text);
      return parsed.isFinite() ? parsed.toFixed() : 'non-finite decimal';
    } catch {
      return 'malformed decimal string';
    }
  }
  return `${typeof value} value`;
}

function marketRuleError(
  exchangeId: string,
  captured: Readonly<CapturedMarket>,
  field: string,
  expected: SafeDiagnosticValue,
  actual: SafeDiagnosticValue,
  options?: ErrorOptions
): Error {
  return marketError(
    'MARKET_RULE_INVALID',
    exchangeId,
    captured.requestedSymbol,
    captured.requestedKind,
    field,
    expected,
    actual,
    options
  );
}

function marketError(
  code: ErrorCode,
  exchangeId: string,
  symbol: string,
  kind: MarketKind,
  field: string | undefined,
  expected: SafeDiagnosticValue,
  actual: SafeDiagnosticValue,
  options?: ErrorOptions
): Error {
  return createTradeOpsError({
    code,
    phase: 'preflight',
    subject: {
      type: 'market',
      exchangeId,
      symbol,
      kind,
      ...(field === undefined ? {} : { field })
    },
    expected,
    actual
  }, undefined, options);
}

function safeIdentityActual(value: unknown): SafeDiagnosticValue {
  if (value === undefined) {
    return 'missing';
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return /^[A-Z0-9:/_-]{1,64}$/u.test(value)
      ? value
      : 'unrecognized string';
  }
  return `${typeof value} value`;
}

function nestedRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function missingContainerActual(value: unknown): SafeDiagnosticValue | undefined {
  if (nestedRecord(value) !== undefined) {
    return undefined;
  }
  return value === undefined ? 'missing' : `${typeof value} value`;
}

function optionalDecimalString(
  value: unknown,
  field: string
): string | undefined {
  return value === undefined
    ? undefined
    : decimalString(value, field, 'non-negative');
}

function parseUnifiedSymbol(symbol: string): {
  base: string;
  quote: 'USDT';
} {
  const parts = symbol.split('/');
  const base = parts[0];
  const quote = parts[1];
  if (
    parts.length !== 2
    || base === undefined
    || base === ''
    || quote !== 'USDT'
  ) {
    throw new Error(
      `unsupported symbol: expected BASE/USDT, received ${symbol}`
    );
  }
  return { base, quote };
}

function isSupportedSwap(
  candidate: CcxtMarket,
  base: string
): boolean {
  return hasSupportedSwapIdentity(candidate, base)
    && candidate.active === true;
}

function hasSupportedSwapIdentity(
  candidate: CcxtMarket,
  base: string
): boolean {
  return candidate.base === base
    && candidate.quote === 'USDT'
    && candidate.settle === 'USDT'
    && candidate.swap === true
    && candidate.future === false
    && candidate.contract === true
    && candidate.linear === true
    && candidate.inverse === false;
}

function timestampToIso(order: CcxtOrder): string {
  const timestamp = order.lastUpdateTimestamp ?? order.timestamp;
  if (
    timestamp !== undefined
    && Number.isSafeInteger(timestamp)
    && timestamp >= 0
  ) {
    const result = new Date(timestamp).toISOString();
    if (result !== 'Invalid Date') {
      return result;
    }
  }
  if (order.datetime !== undefined) {
    const parsed = new Date(order.datetime);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizedStatus(
  status: string | undefined
): OrderSnapshot['status'] {
  switch (status) {
    case 'open':
    case 'closed':
    case 'canceled':
    case 'rejected':
      return status;
    default:
      return 'unknown';
  }
}

function normalizedType(
  type: string | undefined,
  fallback: OrderType | undefined
): OrderType {
  const value = type ?? fallback;
  if (value === 'market' || value === 'limit') {
    return value;
  }
  throw new Error(`malformed order response: invalid order type; expected market or limit; actual ${diagnosticValue(value)}`);
}

function normalizedSide(
  side: string | undefined,
  fallback: OrderSide | undefined
): OrderSide {
  const value = side ?? fallback;
  if (value === 'buy' || value === 'sell') {
    return value;
  }
  throw new Error(`malformed order response: invalid order side; expected buy or sell; actual ${diagnosticValue(value)}`);
}

function exactSum(left: string, right: string): string {
  const leftValue = decimal(left);
  const rightValue = decimal(right);
  const requiredPrecision = leftValue.sd() + rightValue.sd() + 4;
  if (!Number.isSafeInteger(requiredPrecision) || requiredPrecision > 1_000_000) {
    throw new Error(`order quantity required precision ${requiredPrecision} exceeds supported maximum 1000000; left=${left}, right=${right}`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  return new ExactDecimal(left).add(right).toFixed();
}

function exactDifference(left: string, right: string): string {
  const leftValue = decimal(left);
  const rightValue = decimal(right);
  const highestExponent = Math.max(leftValue.e, rightValue.e);
  const lowestSignificantExponent = Math.min(
    leftValue.e - leftValue.sd() + 1,
    rightValue.e - rightValue.sd() + 1
  );
  const requiredPrecision = highestExponent - lowestSignificantExponent + 5;
  if (!Number.isSafeInteger(requiredPrecision) || requiredPrecision > 1_000_000) {
    throw new Error(`order quantity required precision ${requiredPrecision} exceeds supported maximum 1000000; left=${left}, right=${right}`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  return new ExactDecimal(left).sub(right).toFixed();
}

function exactProduct(
  left: string,
  right: string,
  field: string
): string {
  const leftValue = decimalString(left, `${field} left operand`);
  const rightValue = decimalString(right, `${field} right operand`);
  const leftDecimal = decimal(leftValue);
  const rightDecimal = decimal(rightValue);
  const requiredPrecision = leftDecimal.sd() + rightDecimal.sd() + 4;
  if (!Number.isSafeInteger(requiredPrecision) || requiredPrecision > 1_000_000) {
    throw new Error(`${field} required precision ${requiredPrecision} exceeds supported maximum 1000000`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  const product = new ExactDecimal(leftValue).mul(rightValue);
  if (!product.isFinite() || product.lte(0)) {
    throw new Error(`${field} must be finite and positive; actual ${product.toString()}; left=${left}, right=${right}`);
  }
  return product.toFixed();
}

function exactAggregate(
  values: readonly string[],
  field: string
): string | null {
  if (values.length === 0) {
    return null;
  }
  const parsed = values.map((value) => decimal(value));
  const highestExponent = Math.max(...parsed.map((value) => value.e));
  const lowestSignificantExponent = Math.min(...parsed.map(
    (value) => value.e - value.sd() + 1
  ));
  const carryDigits = Math.ceil(Math.log10(values.length + 1));
  const requiredPrecision =
    highestExponent - lowestSignificantExponent + carryDigits + 4;
  if (
    !Number.isSafeInteger(requiredPrecision)
    || requiredPrecision <= 0
    || requiredPrecision > 1_000_000
  ) {
    throw new Error(`${field} required precision ${requiredPrecision} exceeds supported maximum 1000000`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  let total = new ExactDecimal(0);
  for (const value of values) {
    total = total.plus(value);
  }
  return total.isFinite() && total.gt(0) ? total.toFixed() : null;
}

function exactPositiveQuotient(
  numerator: string,
  denominator: string,
  field: string
): string | null {
  const numeratorValue = decimal(numerator);
  const denominatorValue = decimal(denominator);
  const requiredPrecision = Math.max(
    80,
    numeratorValue.sd() + denominatorValue.sd() + 40
  );
  if (
    !Number.isSafeInteger(requiredPrecision)
    || requiredPrecision > 1_000_000
  ) {
    throw new Error(`${field} required precision ${requiredPrecision} exceeds supported maximum 1000000`);
  }
  const ExactDecimal = Decimal.clone({
    precision: requiredPrecision,
    rounding: Decimal.ROUND_DOWN
  });
  const quotient = new ExactDecimal(numerator).div(denominator);
  return quotient.isFinite() && quotient.gt(0) ? quotient.toFixed() : null;
}

function tradeRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function averageFromTrades(
  order: Readonly<CcxtOrder>,
  market: Readonly<CcxtMarket>,
  rules: Readonly<MarketRules>,
  side: OrderSide,
  filledExchangeAmount: string,
  filledBaseQuantity: string
): string | null {
  if (!Array.isArray(order.trades) || order.trades.length === 0) {
    return null;
  }
  const amounts: string[] = [];
  const costs: string[] = [];
  try {
    for (const value of order.trades) {
      const trade = tradeRecord(value);
      if (
        trade === null
        || trade.order !== order.id
        || trade.symbol !== market.symbol
        || trade.side !== side
      ) {
        return null;
      }
      amounts.push(decimalString(trade.amount, 'trade amount'));
      costs.push(decimalString(trade.cost, 'trade cost'));
    }
    const totalAmount = exactAggregate(amounts, 'trade amount total');
    const totalCost = exactAggregate(costs, 'trade cost total');
    if (
      totalAmount === null
      || totalCost === null
      || !decimal(totalAmount).eq(filledExchangeAmount)
      || (
        rules.kind === 'swap'
        && !decimal(
          exchangeAmountToBase(totalAmount, rules.contractSize)
        ).eq(filledBaseQuantity)
      )
    ) {
      return null;
    }
    return exactPositiveQuotient(
      totalCost,
      filledBaseQuantity,
      'trade average price'
    );
  } catch {
    return null;
  }
}

function fallbackActualAverage(
  order: Readonly<CcxtOrder>,
  market: Readonly<CcxtMarket>,
  rules: Readonly<MarketRules>,
  side: OrderSide,
  filledExchangeAmount: string,
  filledBaseQuantity: string
): string | null {
  if (!decimal(filledBaseQuantity).gt(0)) {
    return null;
  }
  try {
    const cost = decimalString(order.cost, 'order cost');
    const fromCost = exactPositiveQuotient(
      cost,
      filledBaseQuantity,
      'order average price'
    );
    if (fromCost !== null) {
      return fromCost;
    }
  } catch {
    // A missing or invalid aggregate cost can still be recovered from trades.
  }
  return averageFromTrades(
    order,
    market,
    rules,
    side,
    filledExchangeAmount,
    filledBaseQuantity
  );
}

function validateBaseAmount(
  baseQuantity: string,
  rules: MarketRules
): void {
  const base = decimal(baseQuantity);
  if (base.lt(rules.minBaseAmount)) {
    throw new UntradableOrderRequestError(`base quantity below minimum: expected at least ${rules.minBaseAmount}; actual ${baseQuantity}`);
  }
  if (
    rules.maxBaseAmount !== undefined
    && base.gt(rules.maxBaseAmount)
  ) {
    throw new UntradableOrderRequestError(`base quantity above maximum: expected at most ${rules.maxBaseAmount}; actual ${baseQuantity}`);
  }
}

function validateQuoteNotional(
  baseQuantity: string,
  referencePrice: string,
  rules: MarketRules
): void {
  const quoteNotional = exactProduct(
    baseQuantity,
    referencePrice,
    'quote notional'
  );
  if (
    rules.minQuoteNotional !== undefined
    && decimal(quoteNotional).lt(rules.minQuoteNotional)
  ) {
    throw new UntradableOrderRequestError(`quote notional below minimum: expected at least ${rules.minQuoteNotional}; actual ${quoteNotional}`);
  }
  if (
    rules.maxQuoteNotional !== undefined
    && decimal(quoteNotional).gt(rules.maxQuoteNotional)
  ) {
    throw new UntradableOrderRequestError(`quote notional above maximum: expected at most ${rules.maxQuoteNotional}; actual ${quoteNotional}`);
  }
}

function positiveTickerValue(value: unknown): string | undefined {
  try {
    return value === undefined
      ? undefined
      : decimalString(value, 'ticker reference price');
  } catch {
    return undefined;
  }
}

function baseToCcxtAmount(
  baseQuantity: string,
  contractSize: string
): string {
  const base = decimalString(baseQuantity, 'base quantity');
  const size = decimalString(contractSize, 'contract size');
  const baseValue = decimal(base);
  const sizeValue = decimal(size);
  const integerDigits = Math.max(1, baseValue.e - sizeValue.e + 1);
  const requiredPrecision = Math.max(
    baseValue.sd() + sizeValue.sd() + 4,
    integerDigits + baseValue.decimalPlaces() + sizeValue.sd() + 4
  );
  if (
    !Number.isSafeInteger(requiredPrecision)
    || requiredPrecision > 1_000_000
  ) {
    throw new Error(`exchange amount required precision ${requiredPrecision} exceeds supported maximum 1000000; baseQuantity=${baseQuantity}, contractSize=${contractSize}`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  const exchangeAmount = new ExactDecimal(base).div(size).toFixed();
  if (!decimal(exchangeAmountToBase(exchangeAmount, size)).eq(base)) {
    throw new UntradableOrderRequestError(`exchange amount round trip mismatch: expected baseQuantity=${base}; actual ${exchangeAmountToBase(exchangeAmount, size)}; exchangeAmount=${exchangeAmount}, contractSize=${size}`);
  }
  return exchangeAmount;
}

export class CcxtExchangeGateway implements ExchangeGateway {
  readonly exchangeId: SupportedExchangeId;
  private readonly exchange: CcxtExchangeLike;
  private readonly profile: ExchangeProfile;

  constructor(
    exchangeId: string,
    exchange?: CcxtExchangeLike,
    env: NodeJS.ProcessEnv = process.env
  ) {
    this.exchangeId = supportedExchangeId(exchangeId);
    this.exchange = exchange
      ?? createConfiguredCcxtExchange(this.exchangeId, env);
    if (this.exchange.id !== this.exchangeId) {
      throw new Error(
        `CCXT adapter identity mismatch: expected ${this.exchangeId}`
      );
    }
    this.profile = profileFor(this.exchangeId);
  }

  private async captureMarket(
    symbol: string,
    kind: MarketKind,
    options: MarketLoadOptions = {},
    selection: 'staged' | 'strict' = 'staged'
  ): Promise<CapturedMarket> {
    if (kind !== 'spot' && kind !== 'swap') {
      throw new Error(`unsupported market kind: ${String(kind)}`);
    }
    const { base } = parseUnifiedSymbol(symbol);
    const markets = await this.exchange.loadMarkets(options.reload === true);

    let selected: CcxtMarket | undefined;
    if (kind === 'spot') {
      selected = markets[symbol];
      if (selected === undefined) {
        if (selection === 'staged') {
          throw marketError(
            'MARKET_UNAVAILABLE',
            this.exchangeId,
            symbol,
            kind,
            undefined,
            'market present in refreshed market set',
            'missing'
          );
        }
        throw new Error(`missing supported active spot market for ${symbol}`);
      }
    } else {
      const candidates = Object.values(markets)
        .filter((candidate) => isSupportedSwap(candidate, base));
      const exactSymbol = `${symbol}:USDT`;
      selected = selection === 'strict'
        ? candidates.find((candidate) => candidate.symbol === exactSymbol)
        : Object.values(markets).find(
          (candidate) => candidate.symbol === exactSymbol
        );
      if (selected === undefined && candidates.length === 1) {
        selected = candidates[0];
      }
      if (selected === undefined) {
        if (selection === 'staged') {
          throw marketError(
            'MARKET_UNAVAILABLE',
            this.exchangeId,
            symbol,
            kind,
            undefined,
            'one unambiguous supported active linear USDT-settled swap',
            candidates.length === 0
              ? 'missing'
              : `${candidates.length} supported candidates`
          );
        }
        throw new Error(
          `missing supported active linear USDT-settled swap for ${symbol}`
        );
      }
    }

    if (selection === 'staged') {
      const identityChecks: ReadonlyArray<readonly [
        string,
        SafeDiagnosticValue,
        unknown
      ]> = kind === 'spot'
        ? [
            ['symbol', symbol, selected.symbol],
            ['base', base, selected.base],
            ['quote', 'USDT', selected.quote],
            ['spot', true, selected.spot],
            ['contract', false, selected.contract]
          ]
        : [
            ['base', base, selected.base],
            ['quote', 'USDT', selected.quote],
            ['settle', 'USDT', selected.settle],
            ['swap', true, selected.swap],
            ['future', false, selected.future],
            ['contract', true, selected.contract],
            ['linear', true, selected.linear],
            ['inverse', false, selected.inverse]
          ];
      for (const [field, expected, actual] of identityChecks) {
        if (actual !== expected) {
          throw marketError(
            'MARKET_IDENTITY_MISMATCH',
            this.exchangeId,
            symbol,
            kind,
            field,
            expected,
            safeIdentityActual(actual)
          );
        }
      }
      if (selected.active !== true) {
        throw marketError(
          'MARKET_INACTIVE',
          this.exchangeId,
          symbol,
          kind,
          'active',
          true,
          safeIdentityActual(selected.active)
        );
      }
    }

    const structuredInfo = typeof selected.info === 'object'
      && selected.info !== null
      && !Array.isArray(selected.info);
    const rawMinimumAmount = structuredInfo
      ? (selected.info as Record<string, unknown>).minTradeAmount
      : undefined;
    const precision = nestedRecord(selected.precision);
    const limits = nestedRecord(selected.limits);
    const amountLimits = nestedRecord(limits?.amount);
    const costLimits = nestedRecord(limits?.cost);
    return Object.freeze({
      market: selected,
      exchangeSymbol: selected.symbol,
      requestedSymbol: symbol,
      requestedKind: kind,
      identity: Object.freeze({
        exchangeId: this.exchangeId,
        symbol,
        marketId: selected.id,
        kind,
        base: selected.base,
        quote: selected.quote as 'USDT',
        active: selected.active === true
      }),
      precisionMode: this.exchange.precisionMode,
      amountPrecision: precision?.amount as Numeric | undefined,
      pricePrecision: precision?.price as Numeric | undefined,
      minimumAmount: amountLimits?.min as Numeric | undefined,
      maximumAmount: amountLimits?.max as Numeric | undefined,
      minimumQuoteNotional: costLimits?.min as Numeric | undefined,
      maximumQuoteNotional: costLimits?.max as Numeric | undefined,
      notionalRulesContainerActual: missingContainerActual(limits?.cost),
      contractSize: selected.contractSize,
      hasStructuredInfo: structuredInfo,
      rawMinimumAmount,
      spot: selected.spot,
      swap: selected.swap,
      future: selected.future,
      contract: selected.contract,
      linear: selected.linear,
      inverse: selected.inverse,
      settle: selected.settle
    });
  }

  private assertStrictMarket(captured: Readonly<CapturedMarket>): void {
    const { identity } = captured;
    if (captured.requestedKind === 'spot') {
      if (
        identity.symbol !== captured.requestedSymbol
        || identity.base !== parseUnifiedSymbol(captured.requestedSymbol).base
        || identity.quote !== 'USDT'
        || captured.spot !== true
        || captured.contract !== false
        || identity.active !== true
      ) {
        throw new Error(
          `missing supported active spot market for ${captured.requestedSymbol}`
        );
      }
      return;
    }
    if (
      !hasSupportedSwapIdentity(
        captured.market,
        parseUnifiedSymbol(captured.requestedSymbol).base
      )
      || identity.active !== true
    ) {
      throw new Error(
        `missing supported active linear USDT-settled swap for ${captured.requestedSymbol}`
      );
    }
  }

  private capturedDecimal(
    captured: Readonly<CapturedMarket>,
    value: unknown,
    parseField: string,
    publicField: string,
    preciseErrors: boolean,
    minimum: 'positive' | 'non-negative' = 'positive'
  ): string {
    try {
      return decimalString(value, parseField, minimum);
    } catch (error) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          publicField,
          minimum === 'positive'
            ? 'finite decimal greater than zero'
            : 'finite non-negative decimal',
          safeRuleActual(value)
        );
      }
      throw error;
    }
  }

  private quantityRules(
    captured: Readonly<CapturedMarket>,
    preciseErrors: boolean
  ): Readonly<MarketQuantityRules> {
    if (captured.precisionMode !== functions.TICK_SIZE) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'precisionMode',
          'TICK_SIZE',
          Number.isFinite(captured.precisionMode)
            ? captured.precisionMode
            : 'non-finite number'
        );
      }
      throw new Error(`unsupported precision mode for ${this.exchangeId}: expected TICK_SIZE (${functions.TICK_SIZE}); actual ${diagnosticValue(captured.precisionMode)}`);
    }
    const amountStep = this.capturedDecimal(
      captured,
      captured.amountPrecision,
      'amount precision',
      'amountStep',
      preciseErrors
    );
    const priceStep = this.capturedDecimal(
      captured,
      captured.pricePrecision,
      'price precision',
      'priceStep',
      preciseErrors
    );
    let compatibleMinimumAmount: string | undefined;
    if (
      this.exchangeId === 'bitget'
      && captured.requestedKind === 'spot'
      && exactFiniteDecimalZero(captured.minimumAmount)
    ) {
      const minimumQuoteNotional = captured.minimumQuoteNotional === undefined
        ? undefined
        : this.capturedDecimal(
          captured,
          captured.minimumQuoteNotional,
          'minimum quote notional',
          'minQuoteNotional',
          preciseErrors
        );
      compatibleMinimumAmount = classicBitgetSpotMinimumAmount(
        this.exchangeId,
        captured.requestedKind,
        captured.identity.quote,
        captured.minimumAmount,
        captured.hasStructuredInfo,
        captured.rawMinimumAmount,
        amountStep,
        minimumQuoteNotional
      );
    }
    const minimumAmount = compatibleMinimumAmount ?? this.capturedDecimal(
      captured,
      captured.minimumAmount,
      'minimum amount limit',
      'minBaseAmount',
      preciseErrors
    );
    const contractSize = captured.requestedKind === 'swap'
      ? this.capturedDecimal(
        captured,
        captured.contractSize,
        'contract size',
        'contractSize',
        preciseErrors
      )
      : '1';
    let minBaseAmount: string;
    try {
      minBaseAmount = exchangeAmountToBase(minimumAmount, contractSize);
    } catch (error) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'minBaseAmount',
          'finite non-negative base amount',
          'unrepresentable derived value',
          { cause: error }
        );
      }
      throw error;
    }
    const maximumAmount = captured.maximumAmount === undefined
      ? undefined
      : this.capturedDecimal(
        captured,
        captured.maximumAmount,
        'maximum amount limit',
        'maxBaseAmount',
        preciseErrors
      );
    let maxBaseAmount: string | undefined;
    try {
      maxBaseAmount = maximumAmount === undefined
        ? undefined
        : exchangeAmountToBase(maximumAmount, contractSize);
    } catch (error) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'maxBaseAmount',
          'finite positive base amount',
          'unrepresentable derived value',
          { cause: error }
        );
      }
      throw error;
    }
    if (
      maxBaseAmount !== undefined
      && decimal(minBaseAmount).gt(maxBaseAmount)
    ) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'baseAmountRange',
          'minimum less than or equal to maximum',
          `minimum ${minBaseAmount} exceeds maximum ${maxBaseAmount}`
        );
      }
      throw new Error(`invalid base amount range: minimum ${minBaseAmount} exceeds maximum ${maxBaseAmount}`);
    }
    return Object.freeze({
      amountStep,
      contractSize,
      minBaseAmount,
      ...(maxBaseAmount === undefined ? {} : { maxBaseAmount }),
      priceStep
    });
  }

  private notionalRules(
    captured: Readonly<CapturedMarket>,
    preciseErrors: boolean
  ): Readonly<MarketNotionalRules> {
    if (captured.notionalRulesContainerActual !== undefined) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'notionalRules',
          'limits.cost object',
          captured.notionalRulesContainerActual
        );
      }
      throw new Error('invalid quote notional rules: expected limits.cost object');
    }
    const minQuoteNotional = captured.minimumQuoteNotional === undefined
      ? undefined
      : this.capturedDecimal(
        captured,
        captured.minimumQuoteNotional,
        'minimum quote notional',
        'minQuoteNotional',
        preciseErrors
      );
    const maxQuoteNotional = captured.maximumQuoteNotional === undefined
      ? undefined
      : this.capturedDecimal(
        captured,
        captured.maximumQuoteNotional,
        'maximum quote notional',
        'maxQuoteNotional',
        preciseErrors
      );
    if (
      minQuoteNotional !== undefined
      && maxQuoteNotional !== undefined
      && decimal(minQuoteNotional).gt(maxQuoteNotional)
    ) {
      if (preciseErrors) {
        throw marketRuleError(
          this.exchangeId,
          captured,
          'quoteNotionalRange',
          'minimum less than or equal to maximum',
          `minimum ${minQuoteNotional} exceeds maximum ${maxQuoteNotional}`
        );
      }
      throw new Error(`invalid quote notional range: minimum ${minQuoteNotional} exceeds maximum ${maxQuoteNotional}`);
    }
    return Object.freeze({
      ...(minQuoteNotional === undefined ? {} : { minQuoteNotional }),
      ...(maxQuoteNotional === undefined ? {} : { maxQuoteNotional })
    });
  }

  private async resolveMarket(
    symbol: string,
    kind: MarketKind,
    options: MarketLoadOptions = {}
  ): Promise<ResolvedMarket> {
    const captured = await this.captureMarket(symbol, kind, options, 'strict');
    this.assertStrictMarket(captured);
    return {
      market: captured.market,
      rules: {
        ...captured.identity,
        ...this.quantityRules(captured, false),
        ...this.notionalRules(captured, false)
      }
    };
  }

  async loadMarket(
    symbol: string,
    kind: MarketKind,
    options: MarketLoadOptions = {}
  ): Promise<MarketRules> {
    return (await this.resolveMarket(symbol, kind, options)).rules;
  }

  async loadMarketSnapshot(
    symbol: string,
    kind: MarketKind,
    options: MarketLoadOptions = {}
  ): Promise<LoadedMarketSnapshot> {
    const captured = await this.captureMarket(symbol, kind, options);
    return Object.freeze({
      identity: captured.identity,
      quantityRules: () => this.quantityRules(captured, true),
      notionalRules: () => this.notionalRules(captured, true),
      fetchAccountSettings: () => this.profile.fetchAccountSettings(
        this.exchange,
        captured.exchangeSymbol,
        captured.identity.marketId
      ),
      fetchLastPrice: async () => {
        const ticker = await this.exchange.fetchTicker(captured.exchangeSymbol);
        const value = ticker.last;
        if (value === undefined || value === null || String(value).trim() === '') {
          throw marketError(
            'PRICE_UNAVAILABLE',
            this.exchangeId,
            captured.requestedSymbol,
            captured.requestedKind,
            'price',
            'finite decimal greater than zero',
            safeRuleActual(value)
          );
        }
        try {
          return decimalString(value, 'ticker reference price');
        } catch {
          throw marketError(
            'PRICE_INVALID',
            this.exchangeId,
            captured.requestedSymbol,
            captured.requestedKind,
            'price',
            'finite decimal greater than zero',
            safeRuleActual(value)
          );
        }
      }
    });
  }

  async quantizePrice(
    symbol: string,
    kind: MarketKind,
    price: string
  ): Promise<string> {
    const { market } = await this.resolveMarket(symbol, kind);
    const validPrice = decimalString(price, 'price');
    const formatted = this.exchange.priceToPrecision(
      market.symbol,
      validPrice as unknown as number
    );
    return decimalString(formatted, 'quantized price');
  }

  async fetchFreeBalance(
    asset: 'USDT',
    kind: MarketKind
  ): Promise<string> {
    const balance = await this.exchange.fetchBalance(
      this.profile.balanceParams(kind)
    );
    const free = balance.free;
    const freeByCurrency = typeof free === 'object' && free !== null
      ? free as Record<string, unknown>
      : undefined;
    const currency = balance[asset];
    const currencyBalance = typeof currency === 'object' && currency !== null
      ? currency as Record<string, unknown>
      : undefined;
    const value = freeByCurrency?.[asset] ?? currencyBalance?.free;
    let parsed: string;
    try {
      parsed = decimalString(value, `free ${asset} balance`, 'non-negative');
    } catch {
      throw createTradeOpsError({
        code: 'BALANCE_UNAVAILABLE',
        phase: 'preflight',
        subject: {
          type: 'exchange',
          exchangeId: this.exchangeId,
          operation: `fetch ${kind} ${asset} balance`
        },
        expected: 'finite non-negative USDT balance',
        actual: safeRuleActual(value)
      });
    }
    if (this.exchangeId === 'bitget' && kind === 'swap') {
      const info = ownDataProperty(balance, 'info').value;
      const rows = ownDataArray(info);
      let classicUsdtRows = 0;
      let unifiedUsdtRows = 0;
      const identities: string[] = [];
      if (rows !== null) {
        for (let index = 0; index < rows.length; index += 1) {
          const row = ownDataProperty(rows, String(index)).value;
          const marginCoin = ownDataProperty(row, 'marginCoin').value;
          const coin = ownDataProperty(row, 'coin').value;
          if (marginCoin === asset) classicUsdtRows++;
          if (coin === asset) unifiedUsdtRows++;
          identities.push(`info[${index}].marginCoin=${diagnosticValue(marginCoin)}, coin=${diagnosticValue(coin)}`);
        }
      }
      if (classicUsdtRows !== 1 || unifiedUsdtRows !== 0) {
        throw createTradeOpsError({
          code: 'BALANCE_UNAVAILABLE', phase: 'preflight',
          subject: { type: 'exchange', exchangeId: this.exchangeId, operation: 'verify classic swap USDT balance source' },
          expected: 'exactly one classic USDT-FUTURES balance row with marginCoin=USDT and no unified USDT asset row',
          actual: rows === null ? `info=${diagnosticValue(info)}`
            : `info.length=${rows.length}; classicUsdtRows=${classicUsdtRows}; unifiedUsdtRows=${unifiedUsdtRows}; ${identities.join('; ')}`
        });
      }
    }
    return parsed;
  }

  async fetchAccountSettings(
    symbol: string
  ): Promise<AccountSettings> {
    const { market } = await this.resolveMarket(symbol, 'swap');
    return this.profile.fetchAccountSettings(
      this.exchange,
      market.symbol,
      market.id
    );
  }

  async fetchLastPrice(
    symbol: string,
    kind: MarketKind
  ): Promise<string> {
    const { market } = await this.resolveMarket(symbol, kind);
    const ticker = await this.exchange.fetchTicker(market.symbol);
    return decimalString(ticker.last, 'last price');
  }

  private isQuoteBuy(request: Pick<OrderRequest, 'kind' | 'type' | 'side'>): boolean {
    return this.exchangeId === 'bitget' && request.kind === 'spot'
      && request.type === 'market' && request.side === 'buy';
  }

  private validateQuoteBudget(budget: string, rules: MarketRules): void {
    if (rules.minQuoteNotional !== undefined && decimal(budget).lt(rules.minQuoteNotional)) {
      throw new UntradableOrderRequestError(`quote budget below minimum: expected at least ${rules.minQuoteNotional}; actual ${budget}`);
    }
    if (rules.maxQuoteNotional !== undefined && decimal(budget).gt(rules.maxQuoteNotional)) {
      throw new UntradableOrderRequestError(`quote budget above maximum: expected at most ${rules.maxQuoteNotional}; actual ${budget}`);
    }
  }

  async prepareOrder(request: OrderRequest): Promise<OrderRequest> {
    if (!this.isQuoteBuy(request)) {
      if (request.quoteBudget !== undefined) throw new Error('quoteBudget requires a Bitget spot market buy');
      return { ...request };
    }
    const { market, rules } = await this.resolveMarket(request.symbol, request.kind);
    validateBaseAmount(decimalString(request.baseQuantity, 'base quantity'), rules);
    if (this.exchange.costToPrecision === undefined) throw new Error('Bitget quote preparation requires costToPrecision');
    const price = request.quoteBudget === undefined
      ? await this.profile.prepareSubmissionPrice(request, this.exchange, market.symbol, undefined)
      : undefined;
    const unformatted = request.quoteBudget === undefined
      ? exactProduct(request.baseQuantity, decimalString(price, 'quote conversion price'), 'quote budget')
      : decimalString(request.quoteBudget, 'quote budget');
    const budget = decimalString(this.exchange.costToPrecision(market.symbol, unformatted as unknown as number), 'formatted quote budget');
    if (decimal(budget).gt(unformatted)) throw new Error(`quote budget precision increased amount: expected at most ${unformatted}; actual ${budget}`);
    this.validateQuoteBudget(budget, rules);
    return { ...request, quoteBudget: budget };
  }

  async createOrder(request: OrderRequest): Promise<OrderSubmissionReceipt> {
    let prepared: PreparedCcxtOrder;
    try {
      prepared = await this.prepareCreateOrder(request);
    } catch (error) {
      throw new NoOrderSubmittedError(
        error instanceof UntradableOrderRequestError
          ? 'UNTRADABLE_REQUEST'
          : 'UNCLASSIFIED',
        { cause: error }
      );
    }
    const exchanges: CcxtHttpExchange[] = [];
    try {
      return await captureCcxtHttp(
        exchanges,
        () => this.submitPrepared(request, prepared)
      );
    } catch (error) {
      const failure = orderRequestFailure(this.exchangeId, error, exchanges);
      if (!this.profile.isDefiniteOrderRejection(error, request)) throw failure;
      throw new NoOrderSubmittedError('EXCHANGE_REJECTED', { cause: failure });
    }
  }

  private async submitPrepared(
    request: OrderRequest,
    prepared: PreparedCcxtOrder
  ): Promise<OrderSubmissionReceipt> {
    const order = await this.exchange.createOrder(
      prepared.market.symbol,
      request.type,
      request.side,
      prepared.formattedAmount as unknown as number,
      prepared.submissionPrice as unknown as number | undefined,
      prepared.params
    );
    if (typeof order.id !== 'string' || order.id.trim() === '') {
      throw new Error(`malformed order receipt: expected nonempty exchange order id; actual ${diagnosticValue(order.id)}`);
    }
    const clientOrderId = order.clientOrderId ?? request.clientOrderId;
    if (clientOrderId !== request.clientOrderId) throw new Error(`malformed order receipt: client order id mismatch; expected ${request.clientOrderId}; actual ${clientOrderId}`);
    if (order.symbol !== undefined && order.symbol !== prepared.market.symbol) throw new Error(`malformed order receipt: symbol mismatch; expected ${prepared.market.symbol}; actual ${order.symbol}`);
    for (const field of ['type', 'side'] as const) {
      if (order[field] !== undefined && order[field] !== request[field]) throw new Error(`malformed order receipt: ${field} mismatch; expected ${request[field]}; actual ${order[field]}`);
    }
    if (!this.isQuoteBuy(request) && order.amount !== undefined) {
      const expected = request.kind === 'swap'
        ? baseToCcxtAmount(request.baseQuantity, prepared.rules.contractSize)
        : decimalString(request.baseQuantity, 'requested base quantity');
      const actual = decimalString(order.amount, 'receipt order amount');
      if (!decimal(actual).eq(expected)) throw new Error(`malformed order receipt: requested quantity mismatch; expected ${expected}; actual ${actual}`);
    }
    if (!this.isQuoteBuy(request) && order.amount !== undefined && order.filled !== undefined && order.remaining !== undefined) {
      this.normalizeOrder(order, prepared.market, prepared.rules, { request });
    }
    if (this.isQuoteBuy(request) && order.info !== undefined) {
      if (typeof order.info !== 'object' || order.info === null
        || Array.isArray(order.info) || isProxy(order.info)) {
        throw new Error('malformed quote order receipt: expected raw info object');
      }
      const rawField = (key: string): unknown | undefined => {
        const descriptor = Object.getOwnPropertyDescriptor(order.info, key);
        if (descriptor === undefined) return undefined;
        if (!('value' in descriptor)) {
          throw new Error(`malformed quote order receipt: raw ${key} is unreadable`);
        }
        return descriptor.value;
      };
      for (const [key, expected] of [
        ['symbol', prepared.market.id],
        ['orderId', order.id],
        ['clientOid', clientOrderId],
        ['orderType', request.type],
        ['side', request.side]
      ] as const) {
        const actual = rawField(key);
        if (actual !== undefined && actual !== expected) {
          throw new Error(`malformed quote order receipt: ${key} mismatch; expected ${expected}; actual ${diagnosticValue(actual)}`);
        }
      }
      const size = rawField('size');
      if (size !== undefined) {
        const actual = decimalString(size, 'receipt quote budget');
        if (!decimal(actual).eq(request.quoteBudget!)) throw new Error(`receipt quote budget mismatch: expected ${request.quoteBudget}; actual ${actual}`);
      }
    }
    return { exchangeId: this.exchangeId, exchangeOrderId: order.id, clientOrderId, symbol: request.symbol, kind: request.kind, type: request.type, side: request.side };
  }

  private async prepareCreateOrder(
    request: OrderRequest
  ): Promise<PreparedCcxtOrder> {
    if (
      request.kind === 'swap'
      && request.marginMode !== 'isolated'
      && request.marginMode !== 'cross'
    ) {
      throw new Error(
        'swap order requires a confirmed isolated or cross margin mode'
      );
    }
    if (request.kind === 'spot' && request.marginMode !== undefined) {
      throw new Error('spot order must not include a margin mode');
    }
    const { market, rules } = await this.resolveMarket(
      request.symbol,
      request.kind
    );
    const baseQuantity = decimalString(
      request.baseQuantity,
      'base quantity'
    );
    validateBaseAmount(baseQuantity, rules);
    const exchangeAmount = request.kind === 'swap'
      ? baseToCcxtAmount(baseQuantity, rules.contractSize)
      : baseQuantity;
    const formattedAmount = this.exchange.amountToPrecision(
      market.symbol,
      exchangeAmount as unknown as number
    );
    const validFormattedAmount = decimalString(
      formattedAmount,
      'formatted amount'
    );
    if (!decimal(validFormattedAmount).eq(exchangeAmount)) {
      throw new UntradableOrderRequestError(`formatted amount mismatch: expected ${exchangeAmount}; actual ${validFormattedAmount}`);
    }

    let formattedPrice: string | undefined;
    if (request.type === 'limit') {
      if (request.price === undefined) {
        throw new Error('limit order requires a price');
      }
      const price = decimalString(request.price, 'price');
      formattedPrice = decimalString(
        this.exchange.priceToPrecision(
          market.symbol,
          price as unknown as number
        ),
        'formatted price'
      );
    }
    if (request.quoteBudget !== undefined && !this.isQuoteBuy(request)) throw new Error('quoteBudget requires a Bitget spot market buy');
    if (this.isQuoteBuy(request)) {
      const budget = decimalString(request.quoteBudget, 'persisted quote budget');
      if (this.exchange.costToPrecision === undefined) throw new Error('Bitget submission requires costToPrecision');
      const formatted = decimalString(this.exchange.costToPrecision(market.symbol, budget as unknown as number), 'formatted quote budget');
      if (!decimal(formatted).eq(budget)) throw new UntradableOrderRequestError(`quote budget precision mismatch: expected ${budget}; actual ${formatted}`);
      this.validateQuoteBudget(budget, rules);
      return { market, rules, formattedAmount: budget, submissionPrice: undefined, params: { ...this.profile.buildCreateOrderParams(request), createMarketBuyOrderRequiresPrice: false } };
    }
    const submissionPrice = await this.profile.prepareSubmissionPrice(request, this.exchange, market.symbol, formattedPrice);
    const hasQuoteNotionalLimit = rules.minQuoteNotional !== undefined
      || rules.maxQuoteNotional !== undefined;
    if (hasQuoteNotionalLimit) {
      let referencePrice = submissionPrice;
      if (referencePrice === undefined) {
        const ticker = await this.exchange.fetchTicker(market.symbol);
        const preferredValue = request.side === 'buy'
          ? ticker.ask
          : ticker.bid;
        referencePrice = positiveTickerValue(preferredValue)
          ?? positiveTickerValue(ticker.last);
        if (referencePrice === undefined) {
          const preferredField = request.side === 'buy' ? 'ask' : 'bid';
          throw new Error(
            `market ${request.side} requires a finite positive ticker `
            + `${preferredField} or last for quote notional validation`
          );
        }
      }
      validateQuoteNotional(baseQuantity, referencePrice, rules);
    }
    return {
      market,
      rules,
      formattedAmount: validFormattedAmount,
      submissionPrice,
      params: this.profile.buildCreateOrderParams(request)
    };
  }

  async fetchOrder(
    exchangeOrderId: string,
    symbol: string,
    kind: MarketKind
  ): Promise<OrderSnapshot> {
    const { market, rules } = await this.resolveMarket(symbol, kind);
    const order = await this.exchange.fetchOrder(
      exchangeOrderId,
      market.symbol
    );
    return this.normalizeOrder(order, market, rules, {
      exchangeOrderId
    });
  }

  async findOrderByClientId(
    clientOrderId: string,
    symbol: string,
    kind: MarketKind
  ): Promise<OrderSnapshot | null> {
    const { market, rules } = await this.resolveMarket(symbol, kind);
    try {
      const order = await this.exchange.fetchOrder(
        clientOrderId,
        market.symbol,
        this.profile.clientOrderLookupParams(clientOrderId)
      );
      return this.normalizeOrder(order, market, rules, {
        clientOrderId
      });
    } catch (error) {
      if (error instanceof OrderNotFound) {
        return null;
      }
      throw error;
    }
  }

  async fetchOpenOrders(
    symbol: string,
    kind: MarketKind
  ): Promise<OrderSnapshot[]> {
    const { market, rules } = await this.resolveMarket(symbol, kind);
    if (this.exchange.has.fetchOpenOrders !== true) {
      throw new Error(
        `${this.exchangeId} does not support fetchOpenOrders`
      );
    }
    const orders = await this.exchange.fetchOpenOrders(market.symbol);
    return orders.map((order) => this.normalizeOrder(
      order,
      market,
      rules,
      {}
    ));
  }

  async fetchClosedOrders(
    symbol: string,
    kind: MarketKind
  ): Promise<OrderSnapshot[]> {
    const { market, rules } = await this.resolveMarket(symbol, kind);
    if (this.exchange.has.fetchClosedOrders !== true) {
      throw new Error(
        `${this.exchangeId} does not support fetchClosedOrders`
      );
    }
    const orders = await this.exchange.fetchClosedOrders(market.symbol);
    return orders.map((order) => this.normalizeOrder(
      order,
      market,
      rules,
      {}
    ));
  }

  private normalizeOrder(
    order: CcxtOrder,
    market: CcxtMarket,
    rules: MarketRules,
    context: NormalizationContext
  ): OrderSnapshot {
    const request = context.request;
    if (order.id === undefined || order.id.trim() === '') {
      throw new Error(`malformed order response: missing exchange order id; expected nonempty id; actual ${diagnosticValue(order.id)}`);
    }
    if (
      context.exchangeOrderId !== undefined
      && order.id !== context.exchangeOrderId
    ) {
      throw new Error(`malformed order response: exchange order id mismatch; expected ${context.exchangeOrderId}; actual ${order.id}`);
    }
    if (
      order.symbol !== undefined
      && order.symbol !== market.symbol
    ) {
      throw new Error(`malformed order response: market symbol mismatch; expected ${market.symbol}; actual ${order.symbol}`);
    }

    const clientOrderId = order.clientOrderId
      ?? request?.clientOrderId;
    if (clientOrderId === undefined || clientOrderId.trim() === '') {
      throw new Error(`malformed order response: missing client order id; expected nonempty client order id; actual ${diagnosticValue(clientOrderId)}`);
    }
    const expectedClientOrderId = context.clientOrderId
      ?? request?.clientOrderId;
    if (
      expectedClientOrderId !== undefined
      && clientOrderId !== expectedClientOrderId
    ) {
      throw new Error(`malformed order response: client order id mismatch; expected ${expectedClientOrderId}; actual ${clientOrderId}`);
    }

    const type = normalizedType(order.type, request?.type);
    const side = normalizedSide(order.side, request?.side);
    if (request !== undefined) {
      if (type !== request.type) {
        throw new Error(`malformed order response: order type mismatch; expected ${request.type}; actual ${type}`);
      }
      if (side !== request.side) {
        throw new Error(`malformed order response: order side mismatch; expected ${request.side}; actual ${side}`);
      }
    }

    if (this.isQuoteBuy({ kind: rules.kind, type, side })) {
      return this.normalizeQuoteOrder(order, market, rules, clientOrderId);
    }

    const fallbackExchangeAmount = request === undefined
      ? undefined
      : rules.kind === 'swap'
        ? baseToCcxtAmount(request.baseQuantity, rules.contractSize)
        : decimalString(request.baseQuantity, 'requested base quantity');
    const exchangeAmount = optionalDecimalString(
      order.amount,
      'order amount'
    ) ?? fallbackExchangeAmount;
    if (exchangeAmount === undefined) {
      throw new Error(`malformed order response: missing order amount; expected decimal amount; actual ${diagnosticValue(order.amount)}`);
    }
    const filledExchangeAmount = optionalDecimalString(
      order.filled,
      'filled amount'
    ) ?? (request === undefined ? undefined : '0');
    if (filledExchangeAmount === undefined) {
      throw new Error(`malformed order response: missing filled amount; expected decimal filled; actual ${diagnosticValue(order.filled)}`);
    }
    const remainingExchangeAmount = optionalDecimalString(
      order.remaining,
      'remaining amount'
    ) ?? exactDifference(exchangeAmount, filledExchangeAmount);
    if (decimal(filledExchangeAmount).gt(exchangeAmount)) {
      throw new Error(`malformed order response: filled amount exceeds order amount; expected at most ${exchangeAmount}; actual ${filledExchangeAmount}`);
    }
    if (decimal(remainingExchangeAmount).gt(exchangeAmount)) {
      throw new Error(`malformed order response: remaining amount exceeds order amount; expected at most ${exchangeAmount}; actual ${remainingExchangeAmount}`);
    }
    const quantitySum = exactSum(filledExchangeAmount, remainingExchangeAmount);
    if (quantitySum !== decimal(exchangeAmount).toFixed()) {
      throw new Error(`malformed order response: filled + remaining quantity sum mismatch; expected ${exchangeAmount}; actual ${quantitySum}; filled=${filledExchangeAmount}, remaining=${remainingExchangeAmount}`);
    }

    const requestedBaseQuantity = rules.kind === 'swap'
      ? exchangeAmountToBase(exchangeAmount, rules.contractSize)
      : exchangeAmount;
    if (
      request !== undefined
      && !decimal(requestedBaseQuantity).eq(request.baseQuantity)
    ) {
      throw new Error(
        `malformed order response: requested quantity mismatch; expected ${request.baseQuantity}; actual ${requestedBaseQuantity}`
      );
    }
    const filledBaseQuantity = rules.kind === 'swap'
      ? exchangeAmountToBase(
        filledExchangeAmount,
        rules.contractSize
      )
      : filledExchangeAmount;
    const remainingBaseQuantity = rules.kind === 'swap'
      ? exchangeAmountToBase(
        remainingExchangeAmount,
        rules.contractSize
      )
      : remainingExchangeAmount;

    let averagePrice: string | null = null;
    if (order.average !== undefined && order.average !== null) {
      const average = decimalString(
        order.average,
        'average price',
        'non-negative'
      );
      if (decimal(average).gt(0)) {
        averagePrice = average;
      } else {
        averagePrice = fallbackActualAverage(
          order,
          market,
          rules,
          side,
          filledExchangeAmount,
          filledBaseQuantity
        );
      }
    } else {
      averagePrice = fallbackActualAverage(
        order,
        market,
        rules,
        side,
        filledExchangeAmount,
        filledBaseQuantity
      );
    }

    return {
      exchangeId: this.exchangeId,
      exchangeOrderId: order.id,
      clientOrderId,
      symbol: rules.symbol,
      kind: rules.kind,
      type,
      side,
      requestedBaseQuantity,
      filledBaseQuantity,
      remainingBaseQuantity,
      averagePrice,
      status: normalizedStatus(order.status),
      updatedAt: timestampToIso(order)
    };
  }

  private normalizeQuoteOrder(order: CcxtOrder, market: CcxtMarket, rules: MarketRules, clientOrderId: string): QuoteOrderSnapshot {
    const info = order.info;
    if (typeof info !== 'object' || info === null || Array.isArray(info) || isProxy(info)) throw new Error('Bitget quote snapshot: expected raw Classic order info object');
    const field = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(info, key);
      if (descriptor === undefined || !('value' in descriptor)) throw new Error(`Bitget quote snapshot info.${key}: expected own data field; actual missing or unreadable`);
      return descriptor.value;
    };
    for (const [key, expected] of [['symbol', market.id], ['orderId', order.id], ['clientOid', clientOrderId], ['orderType', 'market'], ['side', 'buy']] as const) {
      const actual = field(key);
      if (actual !== expected) throw new Error(`Bitget quote snapshot info.${key}: expected ${expected}; actual ${diagnosticValue(actual)}`);
    }
    const rawDecimal = (key: string, allowZero: boolean): string => {
      const value = field(key);
      if (typeof value !== 'string') throw new Error(`Bitget quote snapshot info.${key}: expected decimal string; actual ${diagnosticValue(value)}`);
      return decimalString(value, `Bitget quote snapshot info.${key}`, allowZero ? 'non-negative' : 'positive');
    };
    const budget = rawDecimal('size', false);
    const base = rawDecimal('baseVolume', true);
    const cost = rawDecimal('quoteVolume', true);
    if (decimal(cost).gt(budget)) throw new Error(`Bitget quote snapshot quoteVolume exceeds size: expected at most ${budget}; actual ${cost}`);
    if (decimal(base).isZero() !== decimal(cost).isZero()) throw new Error(`Bitget quote snapshot fill mismatch: expected baseVolume and quoteVolume both zero or positive; actual baseVolume=${base}, quoteVolume=${cost}`);
    const status = normalizedStatus(order.status);
    const rawStatus = field('status');
    const rawStatuses: Record<string, OrderSnapshot['status']> = { new: 'open', init: 'open', live: 'open', partial_fill: 'open', partially_fill: 'open', partially_filled: 'open', filled: 'closed', full_fill: 'closed', cancel: 'canceled', cancelled: 'canceled', canceled: 'canceled' };
    if (typeof rawStatus !== 'string' || (rawStatuses[rawStatus] ?? normalizedStatus(rawStatus)) !== status) throw new Error(`Bitget quote snapshot status mismatch: expected ${status}; actual ${diagnosticValue(rawStatus)}`);
    const rawUpdatedAt = field('uTime');
    const milliseconds = typeof rawUpdatedAt === 'string' && /^\d+$/.test(rawUpdatedAt)
      ? Number(rawUpdatedAt) : NaN;
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || !Number.isFinite(new Date(milliseconds).getTime())) {
      throw new Error(`Bitget quote snapshot info.uTime: expected valid non-negative integer milliseconds string; actual ${diagnosticValue(rawUpdatedAt)}`);
    }
    // Raw Classic amounts retain precision that the unified numeric fields can lose.
    const average = decimal(base).gt(0)
      ? exactPositiveQuotient(cost, base, 'Bitget actual average') : null;
    return {
      exchangeId: this.exchangeId,
      exchangeOrderId: order.id!,
      clientOrderId,
      symbol: rules.symbol,
      kind: 'spot',
      type: 'market',
      side: 'buy',
      quantityBasis: 'quote',
      requestedBaseQuantity: null,
      remainingBaseQuantity: null,
      filledBaseQuantity: base,
      requestedQuoteQuantity: budget,
      filledQuoteQuantity: cost,
      remainingQuoteQuantity: exactDifference(budget, cost),
      averagePrice: average,
      status,
      updatedAt: new Date(milliseconds).toISOString()
    };
  }
}
