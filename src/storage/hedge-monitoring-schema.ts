import type Database from 'better-sqlite3';

export const V4_MONITORING_SCHEMA_OBJECTS = [
  { name: 'hedge_monitoring_snapshots', sql: `CREATE TABLE hedge_monitoring_snapshots (
    strategy_id TEXT PRIMARY KEY REFERENCES strategies(id),
    observed_at TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK(json_valid(data_json))
  )` },
  { name: 'hedge_monitoring_events', sql: `CREATE TABLE hedge_monitoring_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT REFERENCES strategies(id),
    occurred_at TEXT NOT NULL,
    kind TEXT NOT NULL,
    evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json))
  )` },
  { name: 'hedge_alerts', sql: `CREATE TABLE hedge_alerts (
    id TEXT PRIMARY KEY,
    strategy_id TEXT REFERENCES strategies(id),
    stable_key TEXT NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    severity TEXT NOT NULL CHECK(severity IN ('WARNING','CRITICAL')),
    first_seen_at TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK(json_valid(data_json))
  )` },
  { name: 'hedge_notification_outbox', sql: `CREATE TABLE hedge_notification_outbox (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL REFERENCES hedge_alerts(id),
    sequence INTEGER NOT NULL CHECK(sequence > 0),
    status TEXT NOT NULL CHECK(status IN ('PENDING','SENDING','DELIVERED','UNKNOWN','BLOCKED')),
    next_attempt_at TEXT NOT NULL,
    superseded_by TEXT REFERENCES hedge_notification_outbox(id) DEFERRABLE INITIALLY DEFERRED,
    data_json TEXT NOT NULL CHECK(json_valid(data_json)),
    UNIQUE(alert_id,sequence)
  )` },
  { name: 'hedge_monitoring_events_strategy_idx', sql: 'CREATE INDEX hedge_monitoring_events_strategy_idx ON hedge_monitoring_events(strategy_id,id)' },
  { name: 'hedge_alerts_active_key_idx', sql: 'CREATE UNIQUE INDEX hedge_alerts_active_key_idx ON hedge_alerts(stable_key) WHERE active=1' },
  { name: 'hedge_notification_due_idx', sql: 'CREATE INDEX hedge_notification_due_idx ON hedge_notification_outbox(superseded_by,status,next_attempt_at)' },
  ...['UPDATE','DELETE'].map(operation=>({name:`hedge_monitoring_events_no_${operation.toLowerCase()}`,
    sql:`CREATE TRIGGER hedge_monitoring_events_no_${operation.toLowerCase()} BEFORE ${operation} ON hedge_monitoring_events BEGIN SELECT RAISE(ABORT, 'monitoring events are immutable'); END`}))
] as const;

const additions = [
  {name:'position_risk_snapshots',sql:`CREATE TABLE position_risk_snapshots (
    exchange_id TEXT NOT NULL CHECK(exchange_id IN ('bitget','okx')),
    account_alias TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK(json_valid(data_json)),
    PRIMARY KEY(exchange_id,account_alias)
  )`},
  {name:'hedge_monitoring_events_alert_idx',sql:'CREATE INDEX hedge_monitoring_events_alert_idx ON hedge_monitoring_events(source_kind,alert_id,id)'},
  {name:'hedge_alerts_source_idx',sql:'CREATE INDEX hedge_alerts_source_idx ON hedge_alerts(source_kind,active,first_seen_at,id)'}
  ,{name:'hedge_notification_summary_key_idx',sql:"CREATE UNIQUE INDEX hedge_notification_summary_key_idx ON hedge_notification_outbox(alert_id,json_extract(data_json,'$.alertRevision'),json_extract(data_json,'$.coveredThroughEventId')) WHERE json_extract(data_json,'$.kind')='SUMMARY'"}
];
const sourceColumn = "source_kind TEXT NOT NULL DEFAULT 'HEDGE' CHECK(source_kind IN ('HEDGE','POSITION_RISK'))";
export const MONITORING_SCHEMA_OBJECTS = [
  ...V4_MONITORING_SCHEMA_OBJECTS.map(object => ({...object,sql:object.name==='hedge_alerts'
    ? object.sql.replace(/\)$/,`, ${sourceColumn})`)
    : object.name==='hedge_monitoring_events' ? object.sql.replace(/\)$/,`, ${sourceColumn}, alert_id TEXT)`) : object.sql})), ...additions
];
const canonical = (sql: string) => sql.replace(/\s+/g,' ').trim().replace(/;$/,'');
function assertObjects(database:Database.Database,objects:readonly {name:string;sql:string}[]):void {
  const rows=database.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all() as Array<{name:string;tbl_name:string;sql:string}>;
  const tables=new Set(['hedge_monitoring_snapshots','hedge_monitoring_events','hedge_alerts','hedge_notification_outbox','position_risk_snapshots']);
  for(const expected of objects){
    const row=rows.find(r=>r.name===expected.name);
    if(!row||canonical(row.sql)!==canonical(expected.sql))throw new Error(`monitoring schema ${expected.name}: expected locked definition; actual ${row?'definition mismatch':'missing'}`);
  }
  for(const row of rows)if((tables.has(row.tbl_name)||row.name.startsWith('hedge_')||row.name.startsWith('position_risk_'))&&!objects.some(o=>o.name===row.name)&&!['hedge_loops','hedge_loop_batches','hedge_loops_running_idx'].includes(row.name))throw new Error(`monitoring schema object: expected known object; actual ${row.name} on ${row.tbl_name}`);
  const temp=database.prepare('SELECT name,tbl_name FROM sqlite_temp_schema').all() as Array<{name:string;tbl_name:string}>;
  for(const row of temp)if(tables.has(row.tbl_name))throw new Error(`monitoring temporary object: expected absent; actual ${row.name}`);
}
export function assertMonitoringSchema(database:Database.Database):void {assertObjects(database,MONITORING_SCHEMA_OBJECTS);}
export function assertV4MonitoringSchema(database:Database.Database):void {assertObjects(database,V4_MONITORING_SCHEMA_OBJECTS);}
function saveVersion(database:Database.Database,version:4|5|6):void {
  database.exec(`DROP TABLE strategy_schema_metadata;
    CREATE TABLE strategy_schema_metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=${version}));
    INSERT INTO strategy_schema_metadata VALUES(1,${version});`);
}
export function migrateMonitoringSchema(database:Database.Database,version:4|6=4):void {
  database.transaction(()=>{
    for(const object of version===4?V4_MONITORING_SCHEMA_OBJECTS:MONITORING_SCHEMA_OBJECTS)database.exec(object.sql);
    saveVersion(database,version);
    const historical=database.prepare("SELECT id,updated_at FROM strategies WHERE state IN ('HEDGED','FAILED','HEDGE_INCOMPLETE')").all() as Array<{id:string;updated_at:string}>;
    for(const task of historical){
      const observedAt=new Date().toISOString();
      database.prepare('INSERT INTO hedge_monitoring_snapshots VALUES(?,?,?)').run(task.id,observedAt,JSON.stringify({strategyId:task.id,observedAt,report:null,lastCompleteCheckAt:null,
        lastProgressAt:task.updated_at,progressRevision:'',blockedSince:null,waitingSince:null,coverage:'PRE_MONITORING',actions:[],guard:null}));
    }
    if(version===4)assertV4MonitoringSchema(database);else assertMonitoringSchema(database);
  })();
}
export function upgradeV4MonitoringSchema(database:Database.Database):void {
  database.transaction(()=>{
    assertV4MonitoringSchema(database);
    database.exec(`ALTER TABLE hedge_alerts ADD COLUMN ${sourceColumn};
      ALTER TABLE hedge_monitoring_events ADD COLUMN ${sourceColumn};
      ALTER TABLE hedge_monitoring_events ADD COLUMN alert_id TEXT;`);
    for(const object of additions)database.exec(object.sql);
    saveVersion(database,6);
    assertMonitoringSchema(database);
  })();
}
