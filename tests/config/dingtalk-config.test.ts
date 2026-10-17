import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDingtalkConfig } from '../../src/config/dingtalk-config.js';
test('DingTalk configuration is optional but requires paired signing credentials and a strict boolean', () => {
  assert.equal(loadDingtalkConfig({}).status, 'NOT_CONFIGURED');
  assert.equal(
    loadDingtalkConfig({ TRADING_DINGTALK_ACCESS_TOKEN: 'synthetic-token' })
      .status,
    'BLOCKED'
  );
  const env = {
    TRADING_DINGTALK_ACCESS_TOKEN: 'synthetic-token',
    TRADING_DINGTALK_SECRET: 'synthetic-secret'
  };
  assert.deepEqual(loadDingtalkConfig(env), {
    status: 'READY',
    accessToken: 'synthetic-token',
    secret: 'synthetic-secret',
    atAllOnCritical: false
  });
  assert.equal(
    loadDingtalkConfig({ ...env, TRADING_DINGTALK_AT_ALL_ON_CRITICAL: 'yes' })
      .status,
    'BLOCKED'
  );
  assert.equal(
    loadDingtalkConfig({ ...env, TRADING_DINGTALK_SECRET: 'bad\nsecret' })
      .status,
    'BLOCKED'
  );
});
