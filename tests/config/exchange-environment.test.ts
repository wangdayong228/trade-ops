import assert from 'node:assert/strict';
import test from 'node:test';
import { loadExchangeCredentials } from '../../src/config/exchange-credentials.js';
import { configuredSecretValues, safeError } from '../../src/logging/logger.js';

import { SYNTHETIC_DEMO_ENV } from '../support/demo-environment.js';
import { readExchangeEnvironment, readRuntimeIdentity, resolveDemoRuntimeEnvironment } from '../../src/config/exchange-environment.js';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

for (const exchange of ['bitget', 'okx']) {
  const namespace = exchange.toUpperCase();
  const production = {
    [`TRADING_${namespace}_API_KEY`]: 'synthetic-production-key',
    [`TRADING_${namespace}_SECRET`]: 'synthetic-production-secret',
    [`TRADING_${namespace}_PASSWORD`]: 'synthetic-production-password'
  };
  test(`${exchange}: demo chooses its own credentials and never falls back`, () => {
    const env = { ...SYNTHETIC_DEMO_ENV, ...production };
    assert.equal(loadExchangeCredentials(exchange, env).apiKey, env[`TRADING_DEMO_${namespace}_API_KEY`]);
    for (const field of ['API_KEY', 'SECRET', 'PASSWORD']) {
      const missing = { ...env };
      delete missing[`TRADING_DEMO_${namespace}_${field}`];
      assert.throws(() => loadExchangeCredentials(exchange, missing), /missing/);
    }
  });
  test(`${exchange}: blank demo password exposes only field status`, () => {
    assert.throws(() => loadExchangeCredentials(exchange, {
      ...SYNTHETIC_DEMO_ENV, ...production, [`TRADING_DEMO_${namespace}_PASSWORD`]: '  '
    }), /present-but-invalid/);
  });
}

test('invalid environment fails before credential lookup', () => {
  assert.throws(() => loadExchangeCredentials('bitget', { TRADING_ENVIRONMENT: 'staging' }), /TRADING_ENVIRONMENT/);
});

test('all six demo secrets participate in error redaction', () => {
  const secrets = configuredSecretValues(SYNTHETIC_DEMO_ENV);
  const values = Object.entries(SYNTHETIC_DEMO_ENV).filter(([key]) => /_(API_KEY|SECRET|PASSWORD)$/.test(key)).map(([, value]) => value!);
  assert.equal(secrets.length, 6);
  const output = JSON.stringify(safeError(new Error(values.join(' ')), secrets));
  for (const value of values) assert.equal(output.includes(value), false);
});

test('environment defaults and runtime identity are immutable and non-secret', () => {
  assert.equal(readExchangeEnvironment({}), 'production');
  assert.deepEqual(readRuntimeIdentity({}), { environment: 'production', accountAliases: { bitget: 'bitget', okx: 'okx' } });
  const identity = readRuntimeIdentity(SYNTHETIC_DEMO_ENV);
  assert.ok(Object.isFrozen(identity)); assert.ok(Object.isFrozen(identity.accountAliases));
  for (const alias of ['', ' ', '<script>', 'a'.repeat(65), '测试']) {
    assert.throws(() => readRuntimeIdentity({ ...SYNTHETIC_DEMO_ENV, TRADING_DEMO_OKX_ACCOUNT_ALIAS: alias }), /present-but-invalid/);
  }
});

test('dedicated demo environment validates required fields without inheriting secrets or process options', () => {
  const source = { ...SYNTHETIC_DEMO_ENV, TRADING_BITGET_SECRET: 'synthetic-production', TRADING_DINGTALK_ACCESS_TOKEN: 'synthetic-notification', NODE_OPTIONS: '--inspect', HTTPS_PROXY: 'synthetic-proxy' };
  const before = { ...source };
  assert.deepEqual(resolveDemoRuntimeEnvironment(source), SYNTHETIC_DEMO_ENV);
  assert.deepEqual(source, before);
  for (const field of ['TRADING_ENVIRONMENT', 'TRADING_DATABASE_PATH', 'PORT', 'TRADING_DEMO_BITGET_ACCOUNT_ALIAS']) {
    const missing = { ...source }; delete missing[field as keyof typeof missing];
    assert.throws(() => resolveDemoRuntimeEnvironment(missing), new RegExp(field));
  }
  for (const port of ['3000', '0', '65536', '03100', ' ']) assert.throws(() => resolveDemoRuntimeEnvironment({ ...source, PORT: port }), /PORT/);
  for (const path of ['relative.sqlite', ':memory:', resolve('data/trade-ops.sqlite')]) assert.throws(() => resolveDemoRuntimeEnvironment({ ...source, TRADING_DATABASE_PATH: path }), /TRADING_DATABASE_PATH/);
});

test('resolvable parent aliases of the default database are rejected without opening it', t => {
  const directory = mkdtempSync(join(tmpdir(), 'demo-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = process.cwd();
  try {
    process.chdir(directory); mkdirSync('data'); symlinkSync(join(directory, 'data'), 'alias');
    assert.throws(() => resolveDemoRuntimeEnvironment({ ...SYNTHETIC_DEMO_ENV, TRADING_DATABASE_PATH: join(directory, 'alias/trade-ops.sqlite') }), /default-database-alias/);
  } finally { process.chdir(original); }
});

test('a dangling file symlink to the default database is also a forbidden alias', t => {
 const directory=mkdtempSync(join(tmpdir(),'demo-config-link-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const original=process.cwd();try{process.chdir(directory);mkdirSync('data');symlinkSync(join(directory,'data/trade-ops.sqlite'),'alias.sqlite');
 assert.throws(()=>resolveDemoRuntimeEnvironment({...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:join(directory,'alias.sqlite')}),/default-database-alias/);
 }finally{process.chdir(original);}
});

test('demo path validation cannot be bypassed by whitespace trimmed later by runtime config',()=>{
 assert.throws(()=>resolveDemoRuntimeEnvironment({...SYNTHETIC_DEMO_ENV,TRADING_DATABASE_PATH:resolve('data/trade-ops.sqlite')+' '}),/TRADING_DATABASE_PATH/);
});
