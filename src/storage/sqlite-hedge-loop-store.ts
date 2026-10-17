import type Database from 'better-sqlite3';

export interface HedgeLoopDbRow {
  readonly id: unknown;
  readonly state: unknown;
  readonly input_json: unknown;
  readonly initial_preflight_json: unknown;
  readonly confirmed_at: unknown;
  readonly issue_json: unknown;
  readonly version: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}
export interface HedgeLoopLinkRow { readonly loop_id: unknown; readonly batch_no: unknown; readonly strategy_id: unknown }
export interface HedgeLoopRawFacts {
  readonly parent: HedgeLoopDbRow | undefined;
  readonly links: readonly HedgeLoopLinkRow[];
  readonly children: readonly unknown[];
  readonly orders: readonly unknown[];
  readonly events: readonly unknown[];
}

/** Local SQL only. The owning repository supplies all transactions and poisoning. */
export class SqliteHedgeLoopStore {
  constructor(private readonly database: Database.Database) {}

  read(id: string): HedgeLoopRawFacts {
    const parent = this.database.prepare('SELECT * FROM hedge_loops WHERE id=?').get(id) as HedgeLoopDbRow | undefined;
    const links = this.database.prepare('SELECT * FROM hedge_loop_batches WHERE loop_id=? ORDER BY batch_no').all(id) as HedgeLoopLinkRow[];
    const children = this.database.prepare('SELECT s.* FROM strategies s JOIN hedge_loop_batches b ON b.strategy_id=s.id WHERE b.loop_id=? ORDER BY b.batch_no').all(id);
    const orders = this.database.prepare('SELECT o.* FROM strategy_orders o JOIN hedge_loop_batches b ON b.strategy_id=o.strategy_id WHERE b.loop_id=? ORDER BY b.batch_no,o.rowid').all(id);
    const events = this.database.prepare('SELECT e.* FROM order_events e JOIN strategy_orders o ON o.id=e.strategy_order_id JOIN hedge_loop_batches b ON b.strategy_id=o.strategy_id WHERE b.loop_id=? ORDER BY b.batch_no,e.id').all(id);
    return { parent, links, children, orders, events };
  }

  owner(strategyId: string): unknown {
    return this.database.prepare('SELECT loop_id FROM hedge_loop_batches WHERE strategy_id=?').pluck().get(strategyId);
  }

  runningIds(): unknown[] {
    return this.database.prepare("SELECT id FROM hedge_loops WHERE state='RUNNING' ORDER BY created_at,id").pluck().all();
  }

  insert(id: string, inputJson: string, preflightJson: string, now: string): void {
    this.database.prepare("INSERT INTO hedge_loops(id,state,input_json,initial_preflight_json,confirmed_at,issue_json,version,created_at,updated_at) VALUES(?,'PENDING_CONFIRMATION',?,?,NULL,NULL,1,?,?)").run(id, inputJson, preflightJson, now, now);
  }

  link(loopId: string, batchNumber: number, strategyId: string): void {
    this.database.prepare('INSERT INTO hedge_loop_batches(loop_id,batch_no,strategy_id) VALUES(?,?,?)').run(loopId, batchNumber, strategyId);
  }

  update(id: string, version: number, state: string, confirmedAt: string | null, issueJson: string | null, updatedAt: string): Database.RunResult {
    return this.database.prepare('UPDATE hedge_loops SET state=?,confirmed_at=?,issue_json=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(state, confirmedAt, issueJson, updatedAt, id, version);
  }
}
