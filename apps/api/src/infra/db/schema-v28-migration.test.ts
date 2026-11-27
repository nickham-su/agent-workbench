import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { AGENT_SCHEMA_VERSION, assertAgentSchemaSupported, canonicalAgentSql, initSchema } from "./schema.js";
import { createArchivedTextFts } from "../../modules/agent/archive/agent-archive-index.js";

const preservedTables = [
  "agent_session", "agent_message", "agent_message_part", "agent_tool_execution", "agent_run", "session_run_state",
  "agent_session_queue_control", "agent_user_message_receipt", "agent_queue_input_binding", "agent_queue_operation",
] as const;

function dataSnapshot(db: Database.Database) {
  return preservedTables.map(table => (db.prepare(`select * from ${table} order by rowid`).all() as Record<string, unknown>[])
    .map(({ history_epoch: _epoch, compaction_commit_fingerprint: _fingerprint, ...row }) => row));
}

function indexSnapshot(db: Database.Database) {
  return db.prepare("select name,tbl_name,sql from sqlite_schema where type='index' order by name").all();
}

test("v28 SQLite upgrade preserves session graph, tool execution, Run and queue, and rebuilds the archive index", t => {
  const db = new Database(":memory:");
  const fresh = new Database(":memory:");
  t.after(() => { fresh.close(); db.close(); });
  for (const connection of [db, fresh]) {
    connection.pragma("foreign_keys=ON");
    initSchema(connection);
  }
  // Recover the released CREATE layout without editing sqlite_schema or disabling constraints.
  db.exec(`alter table agent_session drop column history_epoch;
    alter table agent_message drop column compaction_commit_fingerprint;
    drop table agent_archived_text_fts;
    update agent_schema_meta set version=28, file_cleanup_pending=1;`);
  createArchivedTextFts(db, true);
  assert.doesNotThrow(() => assertAgentSchemaSupported(db));
  assert.equal((db.pragma("table_info(agent_session)") as { name: string }[]).some(col => col.name === "history_epoch"), false);
  db.exec(`
    insert into workspaces(id,dir_name,title,path,created_at,updated_at) values('w','w','Workspace','/fixture/w',1,1);
    insert into agent_session(id,workspace_id,title,kind,created_at,updated_at) values('s','w','History','primary',1,1);
    insert into agent_run(run_id,workspace_id,session_id,agent_id,provider_id,model_id,status,interactive_queue_enabled,created_at,updated_at)
      values('r','w','s','agent','provider','model','running',1,1,1);
    insert into agent_message(id,workspace_id,origin_session_id,origin_run_id,previous_message_id,type,status,depth,updated_revision,created_at,updated_at)
      values('u','w','s','r',null,'user','completed',0,1,1,1),('a','w','s','r','u','assistant','completed',1,2,2,2),
        ('summary','w','s','r','a','compaction','completed',2,3,3,3);
    update agent_session set head_message_id='summary',context_root_message_id='summary',revision=3 where id='s';
    insert into session_run_state(workspace_id,session_id,status,active_run_id,updated_at) values('w','s','running','r',2);
    insert into agent_message_part(id,message_id,position,type,text,updated_revision,created_at,updated_at)
      values('p','u',0,'text','fixture',1,1,1),('summary-text','summary',0,'text','prior summary',3,3,3);
    insert into agent_message_part(id,message_id,position,type,tool_name,tool_input_json,updated_revision,created_at,updated_at)
      values('c','a',0,'tool_call','read','{}',2,2,2);
    insert into agent_tool_execution(id,call_part_id,origin_session_id,origin_run_id,status,updated_revision,created_at,updated_at)
      values('e','c','s','r','completed',2,2,2);
    insert into agent_session_queue_control(workspace_id,session_id,queue_version,next_sequence,updated_at) values('w','s',1,2,2);
    insert into agent_user_message_receipt(id,workspace_id,session_id,client_request_id,sequence,payload_hash,status,payload_bytes,attachment_count,
      agent_id,provider_id,model_id,message_id,injected_run_id,target_run_id,created_at,updated_at)
      values('q','w','s','request',1,'hash','injected',7,0,'agent','provider','model','u','r','r',1,2);
    insert into agent_queue_input_binding(workspace_id,session_id,assistant_message_id,run_id,snapshot_hash,input_revision,source,state,input_receipt_ids_json,created_at)
      values('w','s','a','r','snapshot',1,'worker_model','active','["q"]',2);
    insert into agent_queue_operation values('w','s','inject','inject','hash','{}',2);
    insert into agent_archived_text_fts(rowid,text,message_depth,part_position) values(1,'fixture',0,0);
    insert into agent_text_part_fts_map(part_id,fts_rowid,created_at) values('p',1,1);
  `);
  const indexes = indexSnapshot(db);
  const before = dataSnapshot(db);
  assert.deepEqual(initSchema(db), { fileCleanupPending: true });
  assert.deepEqual(dataSnapshot(db), before);
  assert.deepEqual(db.prepare(`select map.part_id, fts.text from agent_text_part_fts_map map
    join agent_archived_text_fts fts on fts.rowid = map.fts_rowid order by map.part_id`).all(), [
    { part_id: "p", text: "fixture" }, { part_id: "summary-text", text: "prior summary" },
  ]);
  assert.deepEqual(indexSnapshot(db), indexes);
  assert.deepEqual(db.prepare("select version from agent_schema_meta").get(), { version: AGENT_SCHEMA_VERSION });
  assert.deepEqual(db.prepare("select history_epoch from agent_session where id='s'").get(), { history_epoch: 0 });
  assert.throws(() => db.exec("update agent_session set history_epoch=-1"), /CHECK constraint failed/);
  assert.deepEqual(db.prepare("select distinct compaction_commit_fingerprint from agent_message").all(), [{ compaction_commit_fingerprint: null }]);
  assert.throws(() => db.exec(`update agent_message set compaction_commit_fingerprint='${"a".repeat(64)}' where id='u'`), /CHECK constraint failed/);
  const tableDdl = (connection: Database.Database, table: string) => canonicalAgentSql((connection.prepare(
    "select sql from sqlite_schema where name=?",
  ).get(table) as { sql: string }).sql);
  for (const table of ["agent_session", "agent_message"]) {
    assert.equal(tableDdl(db, table), tableDdl(fresh, table));
    assert.deepEqual(db.pragma(`table_info(${table})`), fresh.pragma(`table_info(${table})`));
  }
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const versionTimestamp = db.prepare("select updated_at from agent_schema_meta").get();
  assert.deepEqual(initSchema(db), { fileCleanupPending: true });
  assert.deepEqual(db.prepare("select updated_at from agent_schema_meta").get(), versionTimestamp);
});
