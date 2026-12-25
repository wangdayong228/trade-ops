import assert from 'node:assert/strict';
import test from 'node:test';
import { bitgetSpotProtectionPercent } from '../../src/config/spot-protection-config.js';
import { resolveDemoRuntimeEnvironment } from '../../src/config/exchange-environment.js';
import { withErrorPhase, type TradeOpsError } from '../../src/errors/trade-ops-error.js';
import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';

const FIELD = 'TRADING_BITGET_SPOT_PROTECTION_PERCENT';

test('uses 0.5 percent when the spot protection is not configured', () => {
  assert.equal(bitgetSpotProtectionPercent({}), '0.5');
});

for (const raw of ['0', '0.5', '1.25', '4.99', '5', '5.00']) {
  test(`accepts a spot protection of ${raw} percent`, () => {
    assert.equal(bitgetSpotProtectionPercent({ [FIELD]: raw }), raw);
  });
}

for (const raw of ['', ' ', ' 1', '1 ', '-1', '+1', '5.01', '6', '10', '0.125', '01', '.5', '1.', '1e0', '1%', 'NaN', 'abc']) {
  test(`rejects the spot protection ${JSON.stringify(raw)} without falling back to the default`, () => {
    assert.throws(() => bitgetSpotProtectionPercent({ [FIELD]: raw }), (error: unknown) => {
      const { detail } = withErrorPhase(error as TradeOpsError, 'startup');
      assert.equal(detail.code, 'CONFIG_FIELD_INVALID');
      assert.deepEqual(detail.subject, { type: 'configuration', field: FIELD });
      assert.match(String(detail.expected), /0 to 5/u);
      assert.equal(detail.actual, raw);
      return true;
    });
  });
}

test('the demo entrypoint keeps the configured spot protection', () => {
  assert.equal(resolveDemoRuntimeEnvironment({ ...SYNTHETIC_DEMO_ENV, [FIELD]: '1.25' })[FIELD], '1.25');
});
