import { Decimal } from 'decimal.js';
import { decimal } from './decimal.js';
import type { OrderRequest } from './types.js';

/** Exact factor for a protection of at most two decimal places, e.g. 0.5 -> 1.005. */
export function spotProtectionMultiplier(percent: string): string {
  return decimal(percent).plus(100).div(100).toFixed();
}

/** The highest acceptable buy price: the protected reference, floored to the price step. */
export function protectedSpotPrice(
  referencePrice: string,
  percent: string,
  priceStep: string
): string {
  const reference = decimal(referencePrice);
  const step = decimal(priceStep);
  const multiplier = spotProtectionMultiplier(percent);
  const requiredPrecision = Math.max(1, reference.e - step.e + 2)
    + reference.sd() + step.sd() + decimal(multiplier).sd() + 4;
  if (!Number.isSafeInteger(requiredPrecision) || requiredPrecision > 1_000_000) {
    throw new Error(`protected spot price required precision ${requiredPrecision} exceeds supported maximum 1000000; reference=${referencePrice}, priceStep=${priceStep}`);
  }
  const ExactDecimal = Decimal.clone({
    precision: Math.max(Decimal.precision, requiredPrecision),
    rounding: Decimal.ROUND_DOWN
  });
  const price = new ExactDecimal(referencePrice).mul(multiplier).divToInt(priceStep).mul(priceStep);
  if (price.lt(referencePrice)) {
    throw new Error(`protected spot price below reference: expected at least ${referencePrice}; actual ${price.toFixed()}; protection=${percent}%, priceStep=${priceStep}`);
  }
  return price.toFixed();
}

/**
 * The form of every new first Bitget spot order: all of the base quantity at or
 * below a fixed price, or nothing. Older records hold quote-budget market orders.
 */
export function isProtectedSpotOrder(request: Readonly<OrderRequest>): boolean {
  return request.type === 'limit'
    && request.timeInForce === 'FOK'
    && request.price !== undefined
    && request.quoteBudget === undefined;
}
