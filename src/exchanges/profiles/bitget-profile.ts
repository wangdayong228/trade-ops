import { diagnosticValue } from '../../errors/error-evidence.js';
import { decimal } from '../../domain/decimal.js';
import type {
  AccountSettings,
  OrderRequest
} from '../../domain/types.js';
import type {
  CcxtExchangeLike
} from '../ccxt-exchange-gateway.js';
import {
  accountFieldEvidence,
  accountSettingsEvidence,
  buildCreateOrderParams,
  exchangeErrorResponse,
  ownDataProperty,
  type ExchangeProfile
} from '../exchange-profile.js';

// Codes whose documented meaning proves that this order was not created.
// Duplicate client IDs, timeouts, rate limits and system errors stay uncertain.
const DEFINITE_REJECTION_CODES: ReadonlySet<unknown> = new Set([
  '40754', // insufficient balance
  '40762', // order amount exceeds the available size or balance
  '43006', // below minimum quantity
  '43007', // above maximum quantity
  '43009', // price out of limit
  '43010', // below minimum amount
  '43012', // insufficient balance
  '45110', // below minimum amount
  '45111', // below minimum quantity
  '45112' // above maximum quantity
]);

function finitePositive(value: unknown): string | null {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || String(value).trim() === ''
  ) {
    return null;
  }
  try {
    const parsed = decimal(String(value));
    return parsed.isFinite() && parsed.gt(0) ? parsed.toFixed() : null;
  } catch {
    return null;
  }
}

function rawMarginMode(value: unknown): AccountSettings['marginMode'] {
  if (value === 'crossed') {
    return 'cross';
  }
  if (value === 'isolated') {
    return 'isolated';
  }
  return 'unknown';
}

function unifiedMarginMode(value: unknown): AccountSettings['marginMode'] {
  if (value === 'cross') return 'cross';
  if (value === 'isolated') return 'isolated';
  return 'unknown';
}

function sameDecimal(left: string, right: string): boolean {
  return decimal(left).eq(decimal(right));
}

function normalizedPositionMode(value: unknown): AccountSettings['positionMode'] {
  if (value === 'hedge_mode') {
    return 'hedged';
  }
  if (value === 'one_way_mode') {
    return 'one-way';
  }
  return 'unknown';
}

export class BitgetProfile implements ExchangeProfile {
  readonly exchangeId = 'bitget';

  balanceParams(kind: 'spot' | 'swap'): Record<string, unknown> {
    return kind === 'spot'
      ? { type: 'spot' }
      : { type: 'swap', productType: 'USDT-FUTURES' };
  }

  buildCreateOrderParams(request: OrderRequest): Record<string, unknown> {
    const params = buildCreateOrderParams(request);
    if (request.kind === 'swap') {
      delete params.positionSide;
      if (request.positionSide === 'SHORT') {
        params.hedged = true;
      } else {
        params.oneWayMode = true;
      }
    }
    return params;
  }

  async prepareSubmissionPrice(
    request: OrderRequest,
    exchange: CcxtExchangeLike,
    exchangeSymbol: string,
    formattedPrice: string | undefined
  ): Promise<string | undefined> {
    const needsConversionPrice = request.kind === 'spot'
      && request.type === 'market'
      && request.side === 'buy';
    if (!needsConversionPrice) {
      return formattedPrice;
    }

    const ticker = await exchange.fetchTicker(exchangeSymbol);
    const referencePrice = finitePositive(ticker.ask)
      ?? finitePositive(ticker.last);
    if (referencePrice === null) {
      throw new Error(
        `Bitget spot market buy requires a finite positive ticker ask or last; actual ask=${diagnosticValue(ticker.ask)}, last=${diagnosticValue(ticker.last)}`
      );
    }
    const formatted = exchange.priceToPrecision(
      exchangeSymbol,
      referencePrice as unknown as number
    );
    if (finitePositive(formatted) === null) {
      throw new Error(
        `Bitget spot market buy conversion price is not finite and positive; actual formatted=${diagnosticValue(formatted)}`
      );
    }
    return formatted;
  }

  isDefiniteOrderRejection(error: unknown, _request: OrderRequest): boolean {
    // Bitget rejections carry no clientOid; the thrown error is the only link.
    const response = exchangeErrorResponse(this.exchangeId, error);
    return response !== null
      && DEFINITE_REJECTION_CODES.has(response.code)
      && (response.data === null || response.data === undefined);
  }

  clientOrderLookupParams(
    clientOrderId: string
  ): Record<string, unknown> {
    return { clientOrderId };
  }

  async fetchAccountSettings(
    exchange: CcxtExchangeLike,
    exchangeSymbol: string
  ): Promise<AccountSettings> {
    const leverage = await exchange.fetchLeverage(exchangeSymbol);
    const info = ownDataProperty(leverage, 'info');
    const rawInfo = info.readable ? info.value : undefined;
    const rawPositionMode = ownDataProperty(rawInfo, 'posMode').value;
    const positionMode = normalizedPositionMode(rawPositionMode);
    if (positionMode !== 'hedged') {
      return {
        marginMode: 'unknown', positionMode, leverage: null,
        evidence: accountSettingsEvidence(
          'bitget', exchangeSymbol, 'info.posMode',
          '"hedge_mode"', diagnosticValue(rawPositionMode)
        )
      };
    }
    const rawMargin = ownDataProperty(rawInfo, 'marginMode');
    const unifiedMargin = ownDataProperty(leverage, 'marginMode');
    const marginMode = rawMarginMode(rawMargin.value);
    const normalizedUnifiedMargin = unifiedMarginMode(unifiedMargin.value);
    if (marginMode === 'unknown' || normalizedUnifiedMargin !== marginMode) {
      return {
        marginMode: 'unknown', positionMode, leverage: null,
        evidence: accountSettingsEvidence(
          'bitget', exchangeSymbol,
          'marginMode',
          'info.marginMode 为 "crossed" 或 "isolated"，且与 marginMode 一致',
          `${accountFieldEvidence(leverage, 'marginMode')}; ${accountFieldEvidence(leverage, 'info.marginMode')}`
        )
      };
    }
    const rawLeverageField = marginMode === 'cross'
      ? 'crossedMarginLeverage'
      : 'isolatedShortLever';
    const rawLeverage = ownDataProperty(rawInfo, rawLeverageField).value;
    const unifiedLeverage = ownDataProperty(leverage, 'shortLeverage').value;
    const parsedRawLeverage = finitePositive(rawLeverage);
    const parsedLeverage = finitePositive(unifiedLeverage);
    const leverageMatches = parsedRawLeverage !== null
      && parsedLeverage !== null
      && sameDecimal(parsedRawLeverage, parsedLeverage);
    return {
      marginMode, positionMode, leverage: leverageMatches ? parsedLeverage : null,
      ...(!leverageMatches ? {
        evidence: accountSettingsEvidence(
          'bitget', exchangeSymbol, 'shortLeverage',
          `${rawLeverageField} 与 shortLeverage 均为一致的有限正数`,
          ['shortLeverage', 'info.marginMode', `info.${rawLeverageField}`]
            .map((field) => accountFieldEvidence(leverage, field)).join('; ')
        )
      } : {})
    };
  }
}
