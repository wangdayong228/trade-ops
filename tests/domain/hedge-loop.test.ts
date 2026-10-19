import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import { projectTradeOpsError, TradeOpsError } from '../../src/errors/trade-ops-error.js';

const MODULE = '../../src/domain/hedge-loop.js';
interface Progress {
  readonly completedBaseQuantity: string;
  readonly remainingBaseQuantity: string;
  readonly excessBaseQuantity: string;
  readonly completedBatches: number;
  readonly nextRequestedBaseQuantity: string | null;
}
interface LoopDomain {
  validateHedgeLoopInput(input: unknown): Readonly<Record<string, unknown>>;
  calculateLoopProgress(total: string, batch: string, completed: readonly string[]): Progress;
}
async function domain(): Promise<LoopDomain> {
  const module = await import(MODULE).catch(() => null);
  assert.ok(module, '缺少循环数量领域模块');
  assert.equal(typeof module.validateHedgeLoopInput, 'function');
  assert.equal(typeof module.calculateLoopProgress, 'function');
  return module as LoopDomain;
}

const INPUT = {
  spotExchangeId: 'okx', contractExchangeId: 'bitget', symbol: 'BTC/USDT',
  mode: 'CONCURRENT', totalBaseQuantity: '10', batchBaseQuantity: '1'
};

for (const [completed, expected] of [
  [[], ['0', '10', '0', '1']],
  [['9'], ['9', '1', '0', '1']],
  [['10'], ['10', '0', '0', null]],
  [['10.005'], ['10.005', '0', '0.005', null]]
] as const) {
  test(`10/1 preserves actual completed ${completed.join('+') || '0'}`, async () => {
    const { calculateLoopProgress } = await domain();
    const result = calculateLoopProgress('10', '1', completed);
    assert.deepEqual(result, {
      completedBaseQuantity: expected[0], remainingBaseQuantity: expected[1],
      excessBaseQuantity: expected[2], nextRequestedBaseQuantity: expected[3],
      completedBatches: completed.length
    });
  });
}

test('limits each candidate to the remaining total including a partial last batch', async () => {
  const { calculateLoopProgress } = await domain();
  assert.equal(calculateLoopProgress('2.5', '1', ['1', '1']).nextRequestedBaseQuantity, '0.5');
  assert.equal(calculateLoopProgress('2.5', '10', []).nextRequestedBaseQuantity, '2.5');
  assert.equal(calculateLoopProgress('10', '1', ['0.8', ...Array<string>(9).fill('1')]).nextRequestedBaseQuantity, '0.2');
});

test('retains more than 40 significant digits in sums, differences and comparisons', async () => {
  const originalPrecision = Decimal.precision;
  const { calculateLoopProgress } = await domain();
  const large = '12345678901234567890123456789012345678901234567890';
  assert.deepEqual(calculateLoopProgress(`${large}.00000000000000000003`, '1', [large, '0.00000000000000000001']), {
    completedBaseQuantity: `${large}.00000000000000000001`,
    remainingBaseQuantity: '0.00000000000000000002', excessBaseQuantity: '0',
    completedBatches: 2, nextRequestedBaseQuantity: '0.00000000000000000002'
  });
  assert.equal(calculateLoopProgress('1', '1', [large, large]).completedBaseQuantity,
    '24691357802469135780246913578024691357802469135780');
  assert.equal(Decimal.precision, originalPrecision, 'loop calculations must preserve the existing global decimal context');
});

test('validates the exact loop input contract without normalizing operator quantities', async () => {
  const { validateHedgeLoopInput } = await domain();
  const input = { ...INPUT, totalBaseQuantity: '10.00', batchBaseQuantity: '20' };
  const result = validateHedgeLoopInput(input);
  assert.deepEqual(result, input);
  assert.notEqual(result, input);
  for (const mode of ['CONCURRENT', 'SPOT_FIRST', 'CONTRACT_FIRST']) {
    assert.equal(validateHedgeLoopInput({ ...INPUT, mode }).mode, mode);
  }
});

for (const exchangeId of ['bitget', 'okx']) {
  test(`same-exchange loop input allows ${exchangeId} for both legs`, async () => {
    const { validateHedgeLoopInput } = await domain();
    const input = { ...INPUT, spotExchangeId: exchangeId, contractExchangeId: exchangeId };
    assert.deepEqual(validateHedgeLoopInput(input), input);
  });
}

for (const invalid of ['0', '0.000', '-1', '+1', '1e2', '', ' ', 'NaN', 'Infinity', '.1', '01', null, undefined, 1]) {
  test(`rejects invalid positive plain quantities ${String(invalid)}`, async () => {
    const { validateHedgeLoopInput, calculateLoopProgress } = await domain();
    for (const field of ['totalBaseQuantity', 'batchBaseQuantity']) {
      assert.throws(() => validateHedgeLoopInput({ ...INPUT, [field]: invalid }), (error) => {
        assert.ok(error instanceof TradeOpsError);
        assert.equal(error.detail.subject.type, 'request');
        assert.equal('field' in error.detail.subject && error.detail.subject.field, field);
        assert.ok(error.detail.expected);
        return true;
      });
    }
    for (const args of [[invalid, '1', []], ['1', invalid, []], ['1', '1', [invalid]]] as const) {
      assert.throws(() => calculateLoopProgress(args[0] as string, args[1] as string, args[2] as readonly string[]), TradeOpsError);
    }
  });
}

test('rejects malformed input fields and additional keys before using them', async () => {
  const { validateHedgeLoopInput, calculateLoopProgress } = await domain();
  for (const invalid of [null, [], { ...INPUT, extra: 'no' }, { ...INPUT, requestedBaseQuantity: '1' },
    { ...INPUT, mode: 'unknown' }, { ...INPUT, spotExchangeId: 'OKX' },
    { ...INPUT, contractExchangeId: '' }, { ...INPUT, symbol: 'BTC/USD' },
    { ...INPUT, totalBaseQuantity: '1'.repeat(257) }]) {
    assert.throws(() => validateHedgeLoopInput(invalid), TradeOpsError);
  }
  let calls = 0;
  const accessor = { ...INPUT };
  Object.defineProperty(accessor, 'symbol', { get() { calls += 1; return 'BTC/USDT'; } });
  assert.throws(() => validateHedgeLoopInput(accessor), TradeOpsError);
  assert.equal(calls, 0);
  assert.throws(() => calculateLoopProgress('1', '1', new Array<string>(1)), TradeOpsError);
  assert.throws(() => calculateLoopProgress('1', '1', ['1'.repeat(1_000_001)]), TradeOpsError);
  assert.equal(calculateLoopProgress('1'.repeat(256), '1', []).completedBatches, 0);
});

test('identifies each unknown field without reading its value or invoking accessors', async () => {
  const { validateHedgeLoopInput } = await domain();
  let reads = 0;
  const value = {
    toJSON(): never { reads += 1; throw new Error('synthetic-unknown-value'); },
    toString(): never { reads += 1; throw new Error('synthetic-unknown-value'); }
  };
  const failures: string[] = [];
  for (const key of ['unexpectedA', 'unexpectedB']) {
    const input = { ...INPUT };
    Object.defineProperty(input, key, key === 'unexpectedA'
      ? { value, enumerable: true }
      : { get(): never { reads += 1; throw new Error('synthetic-unknown-value'); }, enumerable: true });
    assert.throws(() => validateHedgeLoopInput(input), (error) => {
      assert.ok(error instanceof TradeOpsError);
      assert.equal(error.detail.code, 'REQUEST_FIELD_INVALID');
      assert.deepEqual(error.detail.subject, { type: 'request', field: 'body' });
      const rendered = JSON.stringify(error.detail);
      assert.ok(rendered.includes(key));
      assert.equal(rendered.includes('synthetic-unknown-value'), false);
      failures.push(rendered);
      return true;
    });
  }
  assert.equal(reads, 0);
  assert.notEqual(failures[0], failures[1]);
});

test('keeps long unknown field names in evidence and applies existing secret projection', async () => {
  const { validateHedgeLoopInput } = await domain();
  const secret = 'synthetic-unknown-key-secret';
  const key = `unexpected-${'k'.repeat(2100)}-${secret}`;
  assert.throws(() => validateHedgeLoopInput({ ...INPUT, [key]: 'synthetic-unread-value' }), (error) => {
    assert.ok(error instanceof TradeOpsError);
    assert.ok(typeof error.detail.actual === 'string' && error.detail.actual.length <= 2000);
    assert.ok(error.detail.evidence?.message.includes(key));
    const projected = projectTradeOpsError(error, [secret], false);
    const rendered = JSON.stringify(projected);
    assert.equal(rendered.includes(secret), false);
    assert.equal(rendered.includes('synthetic-unread-value'), false);
    assert.ok(projected.evidence?.message.includes('k'.repeat(2100)));
    return true;
  });
});

test('can consume canonical completion evidence wider than stored scalar text', async () => {
  const { calculateLoopProgress } = await domain();
  const canonical = `1${'0'.repeat(10_000)}`;
  assert.equal(calculateLoopProgress('1', '1', [canonical]).completedBaseQuantity, canonical);
});

test('fails closed with the required precision when the exact arithmetic cap is exceeded', async () => {
  const { calculateLoopProgress } = await domain();
  assert.throws(() => calculateLoopProgress('1', '1', [`1${'0'.repeat(999_999)}`]), (error) => {
    assert.ok(error instanceof TradeOpsError);
    assert.equal(error.detail.code, 'QUANTITY_NOT_REPRESENTABLE');
    assert.equal('field' in error.detail.subject && error.detail.subject.field, 'progress.precision');
    assert.match(error.detail.expected as string, /1000000/u);
    assert.match(error.detail.actual as string, /1000004/u);
    return true;
  });
});
