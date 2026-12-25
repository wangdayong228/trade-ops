import { existsSync, realpathSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createTradeOpsError } from '../errors/trade-ops-error.js';

export type ExchangeEnvironment = 'production' | 'demo';
export interface RuntimeIdentity {
  readonly environment: ExchangeEnvironment;
  readonly accountAliases: Readonly<Record<'bitget' | 'okx', string>>;
}

function invalid(field: string, expected: string, actual: string): never {
  throw createTradeOpsError({ code: actual === 'missing' ? 'CONFIG_FIELD_MISSING' : 'CONFIG_FIELD_INVALID',
    phase: 'startup', subject: { type: 'configuration', field }, expected, actual });
}

export function readExchangeEnvironment(env: NodeJS.ProcessEnv): ExchangeEnvironment {
  const value = env.TRADING_ENVIRONMENT;
  if (value === undefined) return 'production';
  if (value !== 'demo' && value !== 'production') {
    invalid('TRADING_ENVIRONMENT', 'production or demo', value);
  }
  return value;
}

export function readRuntimeIdentity(env: NodeJS.ProcessEnv): RuntimeIdentity {
  const environment = readExchangeEnvironment(env);
  const aliases = { bitget: 'bitget', okx: 'okx' };
  if (environment === 'demo') {
    for (const id of ['bitget', 'okx'] as const) {
      const field = `TRADING_DEMO_${id.toUpperCase()}_ACCOUNT_ALIAS`;
      const value = env[field];
      if (value === undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
        invalid(field, '1–64 ASCII letters, digits, underscores or hyphens', value === undefined ? 'missing' : 'present-but-invalid');
      }
      aliases[id] = value;
    }
  }
  return Object.freeze({ environment, accountAliases: Object.freeze(aliases) });
}

// Resolve existing parent symlinks even when the new database does not exist yet.
function canonicalPath(path: string, depth = 0): string {
  if (depth > 64) invalid('TRADING_DATABASE_PATH', 'resolvable path without symlink cycles', 'symlink-depth-exceeded');
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return canonicalPath(resolve(dirname(path), readlinkSync(path)), depth + 1);
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  return join(canonicalPath(parent, depth + 1), path.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
}

const DEMO_FIELDS = [
  'TRADING_ENVIRONMENT', 'TRADING_DATABASE_PATH', 'PORT', 'HOST', 'TRADING_EXCHANGES',
  'TRADING_POSITION_RISK_ENABLED', 'TRADING_POSITION_RISK_CONFIG_PATH',
  'TRADING_BITGET_SPOT_PROTECTION_PERCENT',
  ...['BITGET', 'OKX'].flatMap(id => ['API_KEY', 'SECRET', 'PASSWORD', 'ACCOUNT_ALIAS'].map(field => `TRADING_DEMO_${id}_${field}`))
] as const;

export function resolveDemoRuntimeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.TRADING_ENVIRONMENT !== 'demo') {
    invalid('TRADING_ENVIRONMENT', 'explicit demo; use the dedicated demo entrypoint', env.TRADING_ENVIRONMENT ?? 'missing');
  }
  readRuntimeIdentity(env);
  const path = env.TRADING_DATABASE_PATH;
  if (path === undefined) invalid('TRADING_DATABASE_PATH', 'absolute dedicated demo SQLite path', 'missing');
  if (path.includes('\0')) invalid('TRADING_DATABASE_PATH', 'SQLite path without NUL', 'contains-NUL');
  if (path !== path.trim()) invalid('TRADING_DATABASE_PATH', 'path without surrounding whitespace', 'surrounding-whitespace');
  if (!isAbsolute(path)) invalid('TRADING_DATABASE_PATH', 'absolute dedicated demo SQLite path', 'relative-path');
  const candidate = canonicalPath(resolve(path));
  const defaultPath = resolve('./data/trade-ops.sqlite');
  const sameFile = existsSync(candidate) && existsSync(defaultPath)
    && statSync(candidate).dev === statSync(defaultPath).dev && statSync(candidate).ino === statSync(defaultPath).ino;
  if (candidate === canonicalPath(defaultPath) || sameFile) {
    invalid('TRADING_DATABASE_PATH', 'path distinct from the default business database', 'default-database-alias');
  }
  const port = env.PORT;
  if (port === undefined || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || Number(port) === 3000) {
    invalid('PORT', 'canonical port 1–65535 distinct from 3000', port ?? 'missing');
  }
  const result: NodeJS.ProcessEnv = {};
  for (const field of DEMO_FIELDS) if (env[field] !== undefined) result[field] = env[field];
  return result;
}
