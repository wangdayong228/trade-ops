import type Database from 'better-sqlite3';
import type { RuntimeIdentity } from '../config/exchange-environment.js';
import { createTradeOpsError } from '../errors/trade-ops-error.js';

export type RuntimeBindingCheck = 'fresh-demo' | 'matched-demo' | 'unbound-production';
const TABLE = 'trade_ops_runtime_binding';
const SCHEMA = `CREATE TABLE trade_ops_runtime_binding (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL CHECK (version = 1),
  environment TEXT NOT NULL CHECK (environment = 'demo'),
  bitget_alias TEXT NOT NULL,
  okx_alias TEXT NOT NULL
)`;
const normalized = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

function failure(identity: RuntimeIdentity, actual: string, cause?: unknown): never {
  throw createTradeOpsError({ code: 'STORAGE_RECORD_INVALID', phase: 'startup',
    subject: { type: 'database', table: TABLE, operation: 'check-runtime-binding' },
    expected: `environment=${identity.environment}, bitget=${identity.accountAliases.bitget}, okx=${identity.accountAliases.okx}; valid version 1 binding`,
    actual }, undefined, cause === undefined ? undefined : { cause });
}

export function checkRuntimeBinding(db: Database.Database, identity: RuntimeIdentity): RuntimeBindingCheck {
  try {
    const objects = db.prepare('SELECT type, sql FROM sqlite_schema WHERE name=? OR (type=\'trigger\' AND tbl_name=?)').all(TABLE, TABLE) as { type: string; sql: string }[];
    if (objects.length === 0) {
      if (identity.environment === 'production') return 'unbound-production';
      const contents = db.prepare('SELECT name FROM sqlite_schema').all();
      const version = db.pragma('user_version', { simple: true });
      if (contents.length !== 0 || version !== 0) failure(identity, `unbound nonempty database: schema objects=${contents.length}, user_version=${String(version)}`);
      return 'fresh-demo';
    }
    if (objects.length !== 1 || objects[0]?.type !== 'table' || normalized(objects[0].sql) !== normalized(SCHEMA)) {
      failure(identity, `binding schema invalid: object types=${objects.map(object => object.type).join(',')}`);
    }
    const rows = db.prepare(`SELECT * FROM ${TABLE}`).all() as Record<string, unknown>[];
    if (rows.length !== 1) failure(identity, `binding row count=${rows.length}; expected 1`);
    const row = rows[0]!;
    if (row.singleton !== 1 || row.version !== 1 || row.environment !== 'demo') {
      failure(identity, `binding format invalid: singleton=${String(row.singleton)}, version=${String(row.version)}, environment=${String(row.environment)}`);
    }
    if (identity.environment !== 'demo') failure(identity, 'database is bound to demo; production access rejected');
    for (const id of ['bitget', 'okx'] as const) {
      if (row[`${id}_alias`] !== identity.accountAliases[id]) failure(identity, `${id} account alias mismatch: actual=${String(row[`${id}_alias`])}`);
    }
    return 'matched-demo';
  } catch (error) {
    if (error instanceof Error && 'detail' in error) throw error;
    return failure(identity, `SQLite binding read failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

// Caller holds process ownership and has checked fresh-demo before initializing repositories.
export function bindFreshDemoDatabase(db: Database.Database, identity: RuntimeIdentity): void {
  if (identity.environment !== 'demo') failure(identity, 'binding requires demo environment');
  try {
    db.transaction(() => {
      db.exec(SCHEMA);
      db.prepare(`INSERT INTO ${TABLE} VALUES(1,1,'demo',?,?)`).run(identity.accountAliases.bitget, identity.accountAliases.okx);
    })();
  } catch (error) {
    failure(identity, `SQLite binding transaction failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}
