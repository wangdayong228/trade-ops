import type { ErrorEvidence } from '../errors/error-evidence.js';

export type MarketKind = 'spot' | 'swap';
export type OrderSide = 'buy' | 'sell';
export type OrderType = 'market' | 'limit';
export type ExecutionMode = 'CONCURRENT' | 'CONTRACT_FIRST' | 'SPOT_FIRST';
export type StrategyState =
  | 'PENDING_CONFIRMATION'
  | 'PREFLIGHT_INVALIDATED'
  | 'EXECUTING'
  | 'WAITING_HEDGE'
  | 'HEDGED'
  | 'HEDGE_INCOMPLETE'
  | 'FAILED';
export type OrderRole =
  | 'SPOT_MARKET'
  | 'CONTRACT_MARKET'
  | 'SPOT_HEDGE_GTC'
  | 'CONTRACT_HEDGE_GTC';

export interface MarketRules {
  exchangeId: string;
  symbol: string;
  marketId: string;
  kind: MarketKind;
  base: string;
  quote: 'USDT';
  active: boolean;
  amountStep: string;
  contractSize: string;
  minBaseAmount: string;
  maxBaseAmount?: string;
  minQuoteNotional?: string;
  maxQuoteNotional?: string;
  priceStep: string;
}

export interface AccountSettings {
  marginMode: 'isolated' | 'cross' | 'unknown';
  positionMode: 'one-way' | 'hedged' | 'unknown';
  leverage: string | null;
  readonly evidence?: ErrorEvidence;
}

export interface OrderRequest {
  symbol: string;
  kind: MarketKind;
  type: OrderType;
  side: OrderSide;
  baseQuantity: string;
  /** USDT budget of a Bitget spot market buy; only in orders saved by older versions. */
  quoteBudget?: string;
  price?: string;
  timeInForce?: 'GTC' | 'FOK';
  clientOrderId: string;
  positionSide?: 'SHORT';
  marginMode?: 'isolated' | 'cross';
}

export interface OrderSubmissionReceipt {
  exchangeId: string;
  exchangeOrderId: string;
  clientOrderId: string;
  symbol: string;
  kind: MarketKind;
  type: OrderType;
  side: OrderSide;
}

interface OrderSnapshotFields extends OrderSubmissionReceipt {
  filledBaseQuantity: string;
  averagePrice: string | null;
  status: 'open' | 'closed' | 'canceled' | 'rejected' | 'unknown';
  updatedAt: string;
}

export interface BaseOrderSnapshot extends OrderSnapshotFields {
  quantityBasis?: never;
  requestedBaseQuantity: string;
  remainingBaseQuantity: string;
}

export interface QuoteOrderSnapshot extends OrderSnapshotFields {
  quantityBasis: 'quote';
  requestedBaseQuantity: null;
  remainingBaseQuantity: null;
  requestedQuoteQuantity: string;
  filledQuoteQuantity: string;
  /** Unspent budget, including after cancellation or completion. */
  remainingQuoteQuantity: string;
}

export type OrderSnapshot = BaseOrderSnapshot | QuoteOrderSnapshot;
