import { isProxy } from 'node:util/types';
import { Decimal } from 'decimal.js';
import { diagnosticValue } from '../errors/error-evidence.js';
import { createTradeOpsError, type ErrorCode } from '../errors/trade-ops-error.js';
import type { PreflightInput } from '../strategy/preflight-service.js';

export type HedgeLoopState = 'PENDING_CONFIRMATION' | 'RUNNING' | 'COMPLETED' | 'STOPPED';

export interface HedgeLoopInput extends Omit<PreflightInput, 'requestedBaseQuantity'> {
  readonly totalBaseQuantity: string;
  readonly batchBaseQuantity: string;
}

export interface HedgeLoopProgress {
  readonly completedBaseQuantity: string;
  readonly remainingBaseQuantity: string;
  readonly excessBaseQuantity: string;
  readonly completedBatches: number;
  readonly nextRequestedBaseQuantity: string | null;
}

const INPUT_FIELDS = [
  'spotExchangeId', 'contractExchangeId', 'symbol', 'mode',
  'totalBaseQuantity', 'batchBaseQuantity'
] as const;
const MODES = new Set(['CONCURRENT', 'CONTRACT_FIRST', 'SPOT_FIRST']);
const QUANTITY_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;
const MAX_PRECISION = 1_000_000;
const LoopDecimal = Decimal.clone({ precision: 80, rounding: Decimal.ROUND_DOWN });

function invalid(field: string, expected: string, actual: unknown, code: ErrorCode = 'REQUEST_FIELD_INVALID'): never {
  const observed = diagnosticValue(actual);
  throw createTradeOpsError({
    code, phase: 'request', subject: { type: 'request', field }, expected,
    actual: observed.length <= 2000 ? observed : `diagnostic length ${observed.length}; full value in evidence`,
    ...(observed.length <= 2000 ? {} : { evidence: { type: 'QuantityEvidence', message: observed } })
  });
}

function positiveQuantity(value: unknown, field: string, limit: number): Decimal {
  if (typeof value !== 'string' || value.length > limit || !QUANTITY_PATTERN.test(value)) {
    return invalid(field, `positive plain unsigned decimal string up to ${limit} characters`, value, 'QUANTITY_INVALID');
  }
  const parsed = new LoopDecimal(value);
  if (!parsed.isFinite() || !parsed.gt(0)) {
    return invalid(field, 'finite quantity greater than zero', value, 'QUANTITY_OUT_OF_RANGE');
  }
  return parsed;
}

export function validateHedgeLoopInput(input: unknown): HedgeLoopInput {
  if (typeof input !== 'object' || input === null || isProxy(input)) {
    return invalid('body', 'plain loop input object', input);
  }
  const prototype = Object.getPrototypeOf(input) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid('body', 'plain loop input object', 'custom prototype');
  }
  const keys = Reflect.ownKeys(input);
  const unknownKey = keys.find((key) => typeof key !== 'string' || !INPUT_FIELDS.includes(key as typeof INPUT_FIELDS[number]));
  if (unknownKey !== undefined) {
    return invalid('body', 'only the six defined loop input fields', typeof unknownKey === 'symbol' ? String(unknownKey) : unknownKey);
  }
  const data: Record<string, unknown> = {};
  for (const field of INPUT_FIELDS) {
    const property = Object.getOwnPropertyDescriptor(input, field);
    if (property === undefined || !('value' in property)) {
      return invalid(field, 'required own data property', property === undefined ? 'missing' : 'accessor');
    }
    data[field] = property.value;
  }
  for (const field of ['spotExchangeId', 'contractExchangeId'] as const) {
    const value = data[field];
    if (typeof value !== 'string' || value.length > 128 || !/^[a-z0-9-]+$/u.test(value)) {
      return invalid(field, 'lowercase exchange identifier up to 128 characters', value);
    }
  }
  if (typeof data.symbol !== 'string' || data.symbol.length > 64 || !/^[A-Z0-9]+\/USDT$/u.test(data.symbol)) {
    return invalid('symbol', 'uppercase BASE/USDT symbol up to 64 characters', data.symbol);
  }
  positiveQuantity(data.totalBaseQuantity, 'totalBaseQuantity', 256);
  positiveQuantity(data.batchBaseQuantity, 'batchBaseQuantity', 256);
  if (typeof data.mode !== 'string' || !MODES.has(data.mode)) {
    return invalid('mode', [...MODES].join('|'), data.mode);
  }
  if (data.spotExchangeId === data.contractExchangeId) {
    return invalid('contractExchangeId', 'different from spotExchangeId', data.contractExchangeId);
  }
  return Object.freeze(data) as unknown as HedgeLoopInput;
}

function exactConstructor(values: readonly Decimal[]): Decimal.Constructor {
  let highest = -Infinity;
  let lowest = Infinity;
  for (const value of values) {
    highest = Math.max(highest, value.e);
    lowest = Math.min(lowest, value.e - value.sd() + 1);
  }
  const precision = highest - lowest + Math.ceil(Math.log10(values.length + 1)) + 4;
  if (!Number.isSafeInteger(precision) || precision > MAX_PRECISION) {
    return invalid('progress.precision', `required precision at most ${MAX_PRECISION}`, precision, 'QUANTITY_NOT_REPRESENTABLE');
  }
  return Decimal.clone({ precision, rounding: Decimal.ROUND_DOWN });
}

export function calculateLoopProgress(total: string, batch: string, completed: readonly string[]): HedgeLoopProgress {
  const target = positiveQuantity(total, 'totalBaseQuantity', 256);
  const cap = positiveQuantity(batch, 'batchBaseQuantity', 256);
  if (isProxy(completed) || !Array.isArray(completed)) {
    return invalid('completed', 'dense array of positive completed base quantities', completed);
  }
  const quantities: Decimal[] = [];
  for (let index = 0; index < completed.length; index += 1) {
    const property = Object.getOwnPropertyDescriptor(completed, String(index));
    if (property === undefined || !('value' in property)) {
      return invalid(`completed[${index}]`, 'own quantity data property', property === undefined ? 'missing' : 'accessor');
    }
    quantities.push(positiveQuantity(property.value, `completed[${index}]`, MAX_PRECISION));
  }
  const Exact = exactConstructor([target, cap, ...quantities]);
  let sum = new Exact(0);
  for (const value of quantities) sum = sum.plus(value);
  const difference = new Exact(target).minus(sum);
  const remaining = difference.gt(0) ? difference : new Exact(0);
  const excess = difference.lt(0) ? difference.negated() : new Exact(0);
  return {
    completedBaseQuantity: sum.toFixed(), remainingBaseQuantity: remaining.toFixed(),
    excessBaseQuantity: excess.toFixed(), completedBatches: quantities.length,
    nextRequestedBaseQuantity: remaining.isZero() ? null : Exact.min(cap, remaining).toFixed()
  };
}
