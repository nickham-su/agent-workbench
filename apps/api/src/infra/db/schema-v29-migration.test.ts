import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { commitCompactionMessageForTest } from "../../modules/agent/agent-message.store.js";
import { archiveSearch } from "../../modules/agent/archive/agent-archive-store.js";
import { dbPath } from "../fs/paths.js";
import { openDb } from "./db.js";
import { initSchema } from "./schema.js";
import { deleteWorkspaceAgentData } from "./workspace-agent-data-cleanup.js";

const originalText = "Prefix,\t sample!";
const archiveQuery = { workspaceId: "w", sessionId: "s", query: "prefix sample" };
const logPrefix = "[AGENT_ARCHIVE_INDEX_MIGRATION]";

function tempDir(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "awb-schema-v29-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function v29(directory: string) {
  const db = new Database(dbPath(directory));
  db.pragma("foreign_keys=ON");
  initSchema(db);
  db.exec(`drop table agent_archived_text_fts;
    create virtual table agent_archived_text_fts using fts5(
      text, message_depth unindexed, part_position unindexed, tokenize = 'trigram'
    );
    update agent_schema_meta set version=29, updated_at=1;`);
  return db;
}

function addHistory(db: Database.Database, eligibleParts: number) {
  db.exec(`insert into workspaces(id,dir_name,title,path,created_at,updated_at) values('w','w','Workspace','/fixture/w',1,1);
    insert into agent_session(id,workspace_id,title,kind,created_at,updated_at) values('s','w','History','primary',1,1);
    insert into agent_message(id,workspace_id,origin_session_id,previous_message_id,type,status,depth,updated_revision,created_at,updated_at)
      values('u','w','s',null,'user','completed',0,1,1,1),
        ('failed','w','s','u','assistant','failed',1,2,2,2),('root','w','s','failed','compaction','completed',2,3,3,3);
    update agent_session set head_message_id='root',context_root_message_id='root',revision=3 where id='s';
    insert into agent_message_part(id,message_id,position,type,text,updated_revision,created_at,updated_at)
      values('failed-part','failed',0,'text','sample',2,2,2),('reasoning','u',1000,'reasoning','sample',1,1,1);
    insert into agent_archived_text_fts(rowid,text,message_depth,part_position)
      values(71,'obsolete',0,0),(72,'sample',1,0),(73,'orphan',1,0);
  `);
  const insertPart = db.prepare(`insert into agent_message_part(id,message_id,position,type,text,updated_revision,created_at,updated_at)
    values(?,'u',?,'text',?,1,1,1)`);
  for (let position = 0; position < eligibleParts; position++) {
    insertPart.run(`p${position}`, position, position === 0 ? originalText : ".");
  }
  db.exec("insert into agent_text_part_fts_map values('p0',71,1),('failed-part',72,2)");
}

function history(db: Database.Database) {
  return ["workspaces", "agent_session", "agent_message", "agent_message_part"]
    .map((table) => db.prepare(`select * from ${table} order by rowid`).all());
}

function archiveIndex(db: Database.Database) {
  return {
    schema: db.prepare("select name,sql from sqlite_schema where name glob 'agent_archived_text_fts*' order by name").all(),
    map: db.prepare("select * from agent_text_part_fts_map order by part_id").all(),
    rows: db.prepare("select rowid,* from agent_archived_text_fts order by rowid").all(),
  };
}

function version(db: Database.Database) {
  return db.prepare("select version from agent_schema_meta").pluck().get();
}

function recordLogs(t: TestContext, onInfo?: (line: string) => void) {
  const info: string[] = [], warnings: string[] = [];
  t.mock.method(console, "info", (line: string) => {
    info.push(line);
    onInfo?.(line);
  });
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  return { info, warnings };
}

test("首次 openDb 从 v29 主表回填，一次提交后才记完成，重启不回填且 Workspace 可清理", async (t) => {
  const directory = tempDir(t);
  const old = v29(directory);
  // 20 个片段仅用于逐一验证 5% 日志阈值，不做性能测试。
  addHistory(old, 19);
  old.prepare(`insert into agent_message_part(id,message_id,position,type,text,updated_revision,created_at,updated_at)
    values('root-part','root',0,'text',?,3,3,3)`).run(originalText);
  const before = history(old);
  old.close();
  const schemaVersionsAtCompletion: unknown[] = [];
  const { info, warnings } = recordLogs(t, (line) => {
    if (!line.startsWith(`${logPrefix} 100%`)) return;
    const reader = new Database(dbPath(directory), { readonly: true });
    try { schemaVersionsAtCompletion.push(version(reader)); } finally { reader.close(); }
  });

  const db = await openDb(directory);
  let migrated: ReturnType<typeof archiveIndex>;
  let meta: unknown;
  try {
    assert.equal(version(db), 30);
    assert.deepEqual(history(db), before);
    assert.deepEqual(db.prepare(`select part.position as position from agent_message_part part
      join agent_text_part_fts_map map on map.part_id = part.id
      join agent_archived_text_fts fts on fts.rowid = map.fts_rowid where part.message_id='u' order by part.position`).pluck().all(),
      Array.from({ length: 19 }, (_, index) => index));
    migrated = archiveIndex(db);
    assert.equal(migrated.map.length, 20);
    assert.equal(migrated.rows.length, 20);
    assert.deepEqual(db.prepare(`select map.part_id from agent_archived_text_fts
      join agent_text_part_fts_map map on map.fts_rowid = agent_archived_text_fts.rowid
      where agent_archived_text_fts match ? order by map.part_id`).pluck().all(`"${archiveQuery.query}"`),
      ["p0", "root-part"]);
    assert.deepEqual(archiveSearch(db, archiveQuery), {
      items: [{ partId: "p0", messageId: "u", messageDepth: 0, partPosition: 0, text: originalText }], nextCursor: null,
    });
    assert.deepEqual(archiveSearch(db, { ...archiveQuery, query: "obsolete" }), { items: [], nextCursor: null });
    meta = db.prepare("select * from agent_schema_meta").get();
  } finally { db.close(); }
  assert.deepEqual(schemaVersionsAtCompletion, [30]);
  assert.deepEqual(info, Array.from({ length: 20 }, (_, index) => `${logPrefix} ${(index + 1) * 5}% (${index + 1}/20)`));
  assert.deepEqual(warnings, []);

  const reopened = await openDb(directory);
  try {
    assert.deepEqual(reopened.prepare("select * from agent_schema_meta").get(), meta);
    assert.deepEqual(archiveIndex(reopened), migrated);
    assert.equal(info.length, 20);
    commitCompactionMessageForTest(reopened, {
      id: "next-root", workspaceId: "w", sessionId: "s", expectedHeadMessageId: "root", expectedRevision: 3,
      textPartId: "next-summary", text: "summary", createdAt: 4,
    });
    assert.deepEqual(archiveSearch(reopened, archiveQuery).items.map((item) => item.partId), ["root-part", "p0"]);
    reopened.transaction(() => deleteWorkspaceAgentData(reopened, "w"))();
    assert.deepEqual(archiveIndex(reopened).map, []);
    assert.deepEqual(archiveIndex(reopened).rows, []);
  } finally { reopened.close(); }
});

test("v29 回填跨过 256 条批次边界，前后片段均映射到正确 FTS 行", (t) => {
  const db = v29(tempDir(t));
  try {
    db.transaction(() => addHistory(db, 257))();
    initSchema(db);
    assert.equal(version(db), 30);
    assert.equal(db.prepare("select count(*) from agent_text_part_fts_map").pluck().get(), 257);
    assert.equal(db.prepare("select count(*) from agent_archived_text_fts").pluck().get(), 257);
    assert.deepEqual(db.prepare(`select map.part_id, fts.message_depth, fts.part_position
      from agent_text_part_fts_map map join agent_archived_text_fts fts on fts.rowid = map.fts_rowid
      where map.part_id in ('p254', 'p255', 'p256') order by map.part_id`).all(), [
      { part_id: "p254", message_depth: 0, part_position: 254 },
      { part_id: "p255", message_depth: 0, part_position: 255 },
      { part_id: "p256", message_depth: 0, part_position: 256 },
    ]);
  } finally { db.close(); }
});

test("v29 回填后发现外键错误则拒绝启动，保留旧索引与版本且不记 100%", async (t) => {
  const directory = tempDir(t);
  const old = v29(directory);
  addHistory(old, 2);
  old.pragma("foreign_keys=OFF");
  old.exec("update agent_message set origin_session_id='missing' where id='u'");
  const before = history(old), beforeArchive = archiveIndex(old);
  old.close();
  const { info, warnings } = recordLogs(t);

  await assert.rejects(() => openDb(directory), /Agent schema foreign key check failed for agent_message/);
  assert.deepEqual(info, Array.from({ length: 19 }, (_, index) =>
    `${logPrefix} ${(index + 1) * 5}% (${index < 10 ? 1 : 2}/2)`));
  assert.deepEqual(warnings, [`${logPrefix} failed; rolled back`]);
  const read = new Database(dbPath(directory), { readonly: true });
  try {
    assert.equal(version(read), 29);
    assert.deepEqual(archiveIndex(read), beforeArchive);
    assert.deepEqual(history(read), before);
  } finally { read.close(); }
});

test("新库不报迁移进度，v29 空库只报一条完成", async (t) => {
  const newDirectory = tempDir(t), oldDirectory = tempDir(t);
  v29(oldDirectory).close();
  const { info, warnings } = recordLogs(t);
  for (const directory of [newDirectory, oldDirectory]) {
    const db = await openDb(directory);
    try {
      assert.equal(version(db), 30);
      assert.match((db.prepare("select sql from sqlite_schema where name='agent_archived_text_fts'").pluck().get() as string), /unicode61 remove_diacritics 0/);
      assert.deepEqual(archiveIndex(db).rows, []);
    } finally { db.close(); }
    assert.deepEqual(info, directory === newDirectory ? [] : [`${logPrefix} 100% (0/0)`]);
  }
  assert.deepEqual(warnings, []);
});
