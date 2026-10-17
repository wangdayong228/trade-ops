import { Decimal } from 'decimal.js';
import type { MarketRules } from '../domain/types.js';
import {
  createTradeOpsError, safeFailureCategory, withErrorPhase,
  type ErrorPhase, type SafeDiagnosticValue, type TradeOpsError
} from '../errors/trade-ops-error.js';
import type { StrategyRecord } from '../storage/strategy-repository.js';
import type { PreflightInput, PreflightResult, PreflightService } from './preflight-service.js';

const MARKET_IDENTITY_FIELDS = [
  'exchangeId',
  'symbol',
  'marketId',
  'kind',
  'base',
  'quote',
  'active'
] as const;

const MARKET_DECIMAL_FIELDS = [
  'amountStep',
  'contractSize',
  'minBaseAmount',
  'priceStep'
] as const;

const OPTIONAL_MARKET_DECIMAL_FIELDS = [
  'maxBaseAmount',
  'minQuoteNotional',
  'maxQuoteNotional'
] as const;

function trustedFailure(
  error: unknown,
  phase: ErrorPhase
): TradeOpsError | undefined {
  try {
    const trusted = error as TradeOpsError;
    const phased = withErrorPhase(trusted, phase);
    return trusted.detail.phase === phase ? trusted : phased;
  } catch {
    return undefined;
  }
}

export function preflightInputForStrategy(record: Readonly<StrategyRecord>): PreflightInput {
  return {
    spotExchangeId: record.spotExchangeId,
    contractExchangeId: record.contractExchangeId,
    symbol: record.symbol,
    requestedBaseQuantity: record.requestedBaseQuantity,
    mode: record.mode
  };
}

function driftFailure(
  strategyId: string,
  subject: Parameters<typeof createTradeOpsError>[0]['subject'],
  expected: SafeDiagnosticValue,
  actual: SafeDiagnosticValue
): TradeOpsError {
  return createTradeOpsError({
    code: 'PREFLIGHT_INVALIDATED',
    phase: 'confirmation',
    subject,
    expected,
    actual
  });
}

function decimalEquals(expected: string, actual: string): boolean {
  return new Decimal(expected).eq(new Decimal(actual));
}

function marketDrift(
  strategyId: string,
  expected: Readonly<MarketRules>,
  actual: Readonly<MarketRules>
): TradeOpsError | undefined {
  for (const field of MARKET_IDENTITY_FIELDS) {
    if (expected[field] !== actual[field]) {
      return driftFailure(
        strategyId,
        {
          type: 'market',
          exchangeId: expected.exchangeId,
          symbol: expected.symbol,
          kind: expected.kind,
          field
        },
        expected[field],
        actual[field]
      );
    }
  }

  for (const field of MARKET_DECIMAL_FIELDS) {
    if (!decimalEquals(expected[field], actual[field])) {
      return driftFailure(
        strategyId,
        {
          type: 'market',
          exchangeId: expected.exchangeId,
          symbol: expected.symbol,
          kind: expected.kind,
          field
        },
        expected[field],
        actual[field]
      );
    }
  }

  for (const field of OPTIONAL_MARKET_DECIMAL_FIELDS) {
    const expectedValue = expected[field];
    const actualValue = actual[field];
    if (expectedValue === undefined || actualValue === undefined) {
      if (expectedValue !== actualValue) {
        return driftFailure(
          strategyId,
          {
            type: 'market',
            exchangeId: expected.exchangeId,
            symbol: expected.symbol,
            kind: expected.kind,
            field
          },
          expectedValue ?? 'missing',
          actualValue ?? 'missing'
        );
      }
      continue;
    }
    if (!decimalEquals(expectedValue, actualValue)) {
      return driftFailure(
        strategyId,
        {
          type: 'market',
          exchangeId: expected.exchangeId,
          symbol: expected.symbol,
          kind: expected.kind,
          field
        },
        expectedValue,
        actualValue
      );
    }
  }
  return undefined;
}

export function findPreflightDrift(
  strategyId: string,
  initial: Readonly<PreflightResult>,
  actual: Readonly<PreflightResult>,
  options: { compareEffectiveQuantity: boolean }
): TradeOpsError | undefined {
  const spotDrift = marketDrift(
    strategyId,
    initial.spotMarket,
    actual.spotMarket
  );
  if (spotDrift !== undefined) {
    return spotDrift;
  }
  const contractDrift = marketDrift(
    strategyId,
    initial.contractMarket,
    actual.contractMarket
  );
  if (contractDrift !== undefined) {
    return contractDrift;
  }
  if (options.compareEffectiveQuantity && !decimalEquals(
    initial.effectiveBaseQuantity,
    actual.effectiveBaseQuantity
  )) {
    return driftFailure(
      strategyId,
      {
        type: 'strategy',
        strategyId,
        field: 'effectiveBaseQuantity'
      },
      initial.effectiveBaseQuantity,
      actual.effectiveBaseQuantity
    );
  }
  if (
    initial.accountSettings.positionMode
    !== actual.accountSettings.positionMode
  ) {
    return driftFailure(
      strategyId,
      {
        type: 'account',
        exchangeId: initial.contractExchangeId,
        symbol: initial.symbol,
        field: 'positionMode'
      },
      initial.accountSettings.positionMode,
      actual.accountSettings.positionMode
    );
  }
  if (initial.accountSettings.marginMode !== actual.accountSettings.marginMode) {
    return driftFailure(
      strategyId,
      {
        type: 'account',
        exchangeId: initial.contractExchangeId,
        symbol: initial.symbol,
        field: 'marginMode'
      },
      initial.accountSettings.marginMode,
      actual.accountSettings.marginMode
    );
  }
  const expectedLeverage = initial.accountSettings.leverage;
  const actualLeverage = actual.accountSettings.leverage;
  if (
    expectedLeverage === null
    || actualLeverage === null
    || !decimalEquals(expectedLeverage, actualLeverage)
  ) {
    if (expectedLeverage !== actualLeverage) {
      return driftFailure(
        strategyId,
        {
          type: 'account',
          exchangeId: initial.contractExchangeId,
          symbol: initial.symbol,
          field: 'leverage'
        },
        expectedLeverage,
        actualLeverage
      );
    }
  }
  return undefined;
}

function unknownRevalidationFailure(
  strategyId: string,
  error: unknown
): TradeOpsError {
  return createTradeOpsError({
    code: 'PREFLIGHT_INVALIDATED',
    phase: 'confirmation',
    subject: { type: 'strategy', strategyId, field: 'preflight' },
    expected: 'successful confirmation preflight',
    actual: safeFailureCategory(error)
  }, undefined, { cause: error });
}

export async function revalidatePendingStrategy(
  record: Readonly<StrategyRecord>,
  preflight: Pick<PreflightService, 'run'>
): Promise<TradeOpsError | undefined> {
  try {
    const current = await preflight.run(
      preflightInputForStrategy(record),
      'confirmation'
    );
    return findPreflightDrift(record.id, record.preflight, current, { compareEffectiveQuantity: true });
  } catch (error) {
    return trustedFailure(error, 'confirmation')
      ?? unknownRevalidationFailure(record.id, error);
  }
}
