import { createTradeOpsError } from '../errors/trade-ops-error.js';

const FIELD = 'TRADING_BITGET_SPOT_PROTECTION_PERCENT';
const CANONICAL_PERCENT = /^(?:[0-4](?:\.\d{1,2})?|5(?:\.0{1,2})?)$/u;

export const DEFAULT_BITGET_SPOT_PROTECTION_PERCENT = '0.5';

/** How far above the reference price a first Bitget spot order may buy. */
export function bitgetSpotProtectionPercent(env: NodeJS.ProcessEnv): string {
  const raw = env[FIELD];
  if (raw === undefined) return DEFAULT_BITGET_SPOT_PROTECTION_PERCENT;
  if (!CANONICAL_PERCENT.test(raw)) {
    throw createTradeOpsError({
      code: 'CONFIG_FIELD_INVALID',
      phase: 'startup',
      subject: { type: 'configuration', field: FIELD },
      expected: 'canonical decimal percent from 0 to 5 with at most 2 decimal places',
      actual: raw.length <= 2_000 ? raw : `string-length:${raw.length}`
    });
  }
  return raw;
}
