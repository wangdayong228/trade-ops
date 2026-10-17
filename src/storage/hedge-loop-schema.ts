import type Database from 'better-sqlite3';

export const SQLITE_HEDGE_LOOPS_TABLE = `
  CREATE TABLE hedge_loops (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('PENDING_CONFIRMATION','RUNNING','COMPLETED','STOPPED')),
    input_json TEXT NOT NULL,
    initial_preflight_json TEXT NOT NULL,
    confirmed_at TEXT,
    issue_json TEXT,
    version INTEGER NOT NULL CHECK (version >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (state <> 'PENDING_CONFIRMATION' OR confirmed_at IS NULL),
    CHECK (state NOT IN ('RUNNING','COMPLETED') OR confirmed_at IS NOT NULL),
    CHECK (state <> 'STOPPED' OR issue_json IS NOT NULL),
    CHECK (state <> 'COMPLETED' OR issue_json IS NULL)
  );
`;
export const SQLITE_HEDGE_LOOP_BATCHES_TABLE = `
  CREATE TABLE hedge_loop_batches (
    loop_id TEXT NOT NULL REFERENCES hedge_loops(id),
    batch_no INTEGER NOT NULL CHECK (batch_no >= 1),
    strategy_id TEXT NOT NULL UNIQUE REFERENCES strategies(id),
    PRIMARY KEY(loop_id,batch_no)
  );
`;
export const SQLITE_HEDGE_LOOPS_RUNNING_INDEX = `CREATE INDEX hedge_loops_running_idx ON hedge_loops(state,created_at,id);`;
export const SQLITE_HEDGE_LOOP_SCHEMA = `${SQLITE_HEDGE_LOOPS_TABLE}${SQLITE_HEDGE_LOOP_BATCHES_TABLE}${SQLITE_HEDGE_LOOPS_RUNNING_INDEX}`;

/** Compare complete locked definitions, including constraints, keys and foreign keys. */
export function assertHedgeLoopSchema(
  database: Database.Database,
  canonicalSql: (sql: unknown) => string,
  invalidSchema: (actual: string) => Error
): void {
  const expected = [
    ['table', 'hedge_loops', 'hedge_loops', SQLITE_HEDGE_LOOPS_TABLE],
    ['table', 'hedge_loop_batches', 'hedge_loop_batches', SQLITE_HEDGE_LOOP_BATCHES_TABLE],
    ['index', 'hedge_loops_running_idx', 'hedge_loops', SQLITE_HEDGE_LOOPS_RUNNING_INDEX]
  ] as const;
  const rows = database.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (tbl_name IN ('hedge_loops','hedge_loop_batches') OR name IN ('hedge_loops','hedge_loop_batches','hedge_loops_running_idx')) ORDER BY type,name`).all() as { type: string; name: string; tbl_name: string; sql: unknown }[];
  if (rows.length !== expected.length) throw invalidSchema(`hedge loop schema objects: expected ${expected.length}; actual ${rows.length}`);
  for (const [type, name, table, sql] of expected) {
    const row = rows.find(candidate => candidate.name === name);
    if (row === undefined) throw invalidSchema(`hedge loop schema object ${name}: expected present; actual missing`);
    if (row.type !== type || row.tbl_name !== table || canonicalSql(row.sql) !== canonicalSql(sql)) {
      throw invalidSchema(`hedge loop schema object ${name}: expected locked ${type} on ${table}; actual type=${row.type},table=${row.tbl_name},definitionMatches=${canonicalSql(row.sql) === canonicalSql(sql)}`);
    }
  }
  const temporary = database.prepare("SELECT name FROM sqlite_temp_master WHERE tbl_name IN ('hedge_loops','hedge_loop_batches') OR name IN ('hedge_loops','hedge_loop_batches','hedge_loops_running_idx')").all();
  if (temporary.length !== 0) throw invalidSchema(`temporary hedge loop schema objects: expected 0; actual ${temporary.length}`);
}
