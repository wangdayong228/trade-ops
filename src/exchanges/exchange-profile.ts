import { isProxy } from 'node:util/types';
import { ExchangeError } from 'ccxt';
import type {
  AccountSettings,
  OrderRequest
} from '../domain/types.js';
import type {
  CcxtExchangeLike
} from './ccxt-exchange-gateway.js';
import {
  diagnosticValue,
  redactEvidenceText,
  type ErrorEvidence
} from '../errors/error-evidence.js';

export interface OwnDataProperty {
  readonly readable: boolean;
  readonly value: unknown;
}

export function ownDataProperty(
  value: unknown,
  key: string
): OwnDataProperty {
  if (typeof value !== 'object' || value === null || isProxy(value)) {
    return { readable: false, value: undefined };
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      return { readable: false, value: undefined };
    }
    return { readable: true, value: descriptor.value };
  } catch {
    return { readable: false, value: undefined };
  }
}

export function ownDataArray(value: unknown): readonly unknown[] | null {
  return !isProxy(value) && Array.isArray(value) ? value : null;
}

export function accountFieldEvidence(
  response: unknown,
  field: string
): string {
  let value = response;
  const path: string[] = [];
  for (const part of field.split('.')) {
    if (typeof value !== 'object' || value === null) {
      return `${field}=unavailable (${path.join('.')}=${diagnosticValue(value)})`;
    }
    if (isProxy(value)) return `${field}=unreadable Proxy object`;
    path.push(part);
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, part);
    } catch {
      return `${path.join('.')}=unreadable property`;
    }
    if (descriptor !== undefined && !('value' in descriptor)) {
      return `${path.join('.')}=accessor unreadable`;
    }
    value = descriptor?.value;
  }
  return `${field}=${diagnosticValue(value)}`;
}

export function accountSettingsEvidence(
  exchangeId: string,
  exchangeSymbol: string,
  check: string,
  expected: string,
  actual: string
): ErrorEvidence {
  return Object.freeze({
    type: 'AccountSettingsEvidence',
    message: redactEvidenceText(
      `${exchangeId.toUpperCase()} ${exchangeSymbol} ${check}检查失败：期望 ${expected}；实际 ${actual}`
    )
  });
}

/**
 * Reads the response body that CCXT handleErrors embeds as `<exchange id> <body>`.
 * The adapter's last_http_response is shared by concurrent requests, so it is
 * never used as evidence for a single order.
 */
export function exchangeErrorResponse(
  exchangeId: string,
  error: unknown
): Readonly<Record<string, unknown>> | null {
  if (!(error instanceof ExchangeError)) return null;
  const prefix = `${exchangeId} `;
  if (!error.message.startsWith(prefix)) return null;
  try {
    const body: unknown = JSON.parse(error.message.slice(prefix.length));
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? body as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export interface ExchangeProfile {
  readonly exchangeId: 'bitget' | 'okx';
  balanceParams(kind: 'spot' | 'swap'): Record<string, unknown>;
  buildCreateOrderParams(request: OrderRequest): Record<string, unknown>;
  prepareSubmissionPrice(
    request: OrderRequest,
    exchange: CcxtExchangeLike,
    exchangeSymbol: string,
    formattedPrice: string | undefined
  ): Promise<string | undefined>;
  /**
   * Whether a createOrder failure proves that the exchange did not create this
   * order. Anything not positively recognized must return false.
   */
  isDefiniteOrderRejection(error: unknown, request: OrderRequest): boolean;
  clientOrderLookupParams(
    clientOrderId: string
  ): Record<string, unknown>;
  fetchAccountSettings(
    exchange: CcxtExchangeLike,
    exchangeSymbol: string,
    exchangeMarketId: string
  ): Promise<AccountSettings>;
}

export function buildCreateOrderParams(
  request: OrderRequest
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    clientOrderId: request.clientOrderId
  };
  if (request.timeInForce !== undefined) {
    params.timeInForce = request.timeInForce;
  }
  if (request.kind === 'swap') {
    params.reduceOnly = false;
    if (request.marginMode !== undefined) {
      params.marginMode = request.marginMode;
    }
  }
  if (request.positionSide !== undefined) {
    params.positionSide = request.positionSide;
  }
  return params;
}
