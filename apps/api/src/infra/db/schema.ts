import Database from "better-sqlite3";
import {
  backfillArchivedTextFts, createArchivedTextFts, replaceArchivedTextFtsSchema,
  type ArchiveIndexMigrationProgress,
} from "../../modules/agent/archive/agent-archive-index.js";
import type { Db } from "./db.js";
import { initialAgentSessionTabVisible } from "./agent-session-tab-state.js";
import {
  AGENT_QUEUE_DOMAIN_TABLES, LEGACY_AGENT_QUEUE_DOMAIN_TABLES, AGENT_QUEUE_INDEPENDENT_TABLES, AGENT_QUEUE_REQUIRED_INDEPENDENT_TABLES, ADD_INTERACTIVE_QUEUE_COLUMN,
  createAgentQueueDomainSchema, upgradeAgentQueueBufferSchema, upgradeAgentInputHistorySchema, ensureAgentQueueIndependentSchema, hasAgentQueueIndependentSchema
} from "./agent-queue-schema.js";

/** v23 through v29 upgrade in place; only the older-version policy may rebuild. */
export const AGENT_SCHEMA_VERSION = 30;
const ADD_COMPACTION_HISTORY_FIELDS = `
  alter table agent_session add column history_epoch integer not null default 0 check (history_epoch >= 0);
  alter table agent_message add column compaction_commit_fingerprint text check (
    compaction_commit_fingerprint is null or (
      type = 'compaction' and length(compaction_commit_fingerprint) = 64
      and compaction_commit_fingerprint not glob '*[^0-9a-f]*'
    )
  );
`;

const SESSION_VISIBILITY_COLUMN = "visibility text not null default 'listed' check (visibility in ('listed', 'unlisted'))";
const ADD_SESSION_VISIBILITY = `alter table agent_session add column ${SESSION_VISIBILITY_COLUMN}`;
const MODEL_REQUEST_ERROR_COLUMN = "model_request_error_json text";
const ADD_MODEL_REQUEST_ERROR = `alter table session_run_state add column ${MODEL_REQUEST_ERROR_COLUMN}`;

export type AgentSchemaInitResult = {
  /** 旧 Agent 数据已被清理，仍需要由 openDb 清理对应的文件系统数据。 */
  fileCleanupPending: boolean;
};

function tableExists(db: Db, table: string) {
  return Boolean(
    db.prepare("select 1 from sqlite_master where type in ('table', 'view') and name = ?").get(table)
  );
}

function hasColumn(db: Db, table: string, column: string) {
  if (!tableExists(db, table)) return false;
  const rows = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function ensureColumn(db: Db, params: { table: string; column: string; ddl: string }) {
  if (hasColumn(db, params.table, params.column)) return;
  db.exec(`alter table ${params.table} add column ${params.ddl};`);
}

const TERMINAL_AUTH_CLEANUP_INTENTS = "terminal_auth_cleanup_intents";
const TERMINAL_AUTH_CLEANUP_INDEX = "idx_terminal_auth_cleanup_intents_updated_at";
const TERMINAL_AUTH_CLEANUP_SCHEMA_ERROR = "Unsupported terminal auth cleanup intent schema. Refusing unsafe repair.";

type TableColumn = { name: string; type: string; notnull: number; pk: number };
type ForeignKey = { table: string; from: string; to: string; on_delete: string; on_update: string; match: string };
type Index = { name: string; unique: number; origin: string; partial: number };

function createTerminalAuthCleanupIntentTable(db: Db) {
  db.exec(`
    create table ${TERMINAL_AUTH_CLEANUP_INTENTS} (
      terminal_id text not null,
      artifact_kind text not null check (artifact_kind in ('ssh-key', 'askpass', 'askpass-token', 'legacy')),
      phase text not null check (phase in ('armed', 'recoverable', 'unresolved')),
      artifact_name text not null,
      expected_dev integer,
      expected_ino integer,
      root_dev integer,
      root_ino integer,
      diagnostic text not null,
      updated_at integer not null,
      check (
        (root_dev is null and root_ino is null) or (
          root_dev is not null and root_ino is not null
          and typeof(root_dev) = 'integer' and root_dev >= 0 and root_dev <= 9007199254740991
          and typeof(root_ino) = 'integer' and root_ino >= 0 and root_ino <= 9007199254740991
        )
      ),
      check (
        phase = 'unresolved' or (root_dev is not null and root_ino is not null)
      ),
      primary key (terminal_id, artifact_kind),
      foreign key (terminal_id) references terminals(id) on delete restrict
    );
    create index ${TERMINAL_AUTH_CLEANUP_INDEX}
      on ${TERMINAL_AUTH_CLEANUP_INTENTS}(updated_at);
  `);
}

function terminalAuthCleanupIntentColumns(db: Db, table = TERMINAL_AUTH_CLEANUP_INTENTS) {
  return db.prepare(`pragma table_info(${table})`).all() as TableColumn[];
}

function hasTerminalAuthCleanupIntentForeignKey(db: Db, table = TERMINAL_AUTH_CLEANUP_INTENTS) {
  const foreignKeys = db.prepare(`pragma foreign_key_list(${table})`).all() as ForeignKey[];
  return foreignKeys.length === 1
    && foreignKeys[0]?.table === "terminals"
    && foreignKeys[0]?.from === "terminal_id"
    && foreignKeys[0]?.to === "id"
    && foreignKeys[0]?.on_delete.toUpperCase() === "RESTRICT"
    && foreignKeys[0]?.on_update.toUpperCase() === "NO ACTION"
    && foreignKeys[0]?.match.toUpperCase() === "NONE";
}

function isTextColumn(column: TableColumn | undefined, name: string, requireNotNull = true) {
  return column?.name === name && column.type.toUpperCase() === "TEXT" && (!requireNotNull || column.notnull === 1);
}
function isIntegerColumn(column: TableColumn | undefined, name: string, requireNotNull = true) {
  return column?.name === name && column.type.toUpperCase() === "INTEGER" && (!requireNotNull || column.notnull === 1);
}
function hasPrimaryKey(columns: TableColumn[], expected: Array<{ name: string; position: number }>) {
  return columns.filter((column) => column.pk > 0).length === expected.length
    && expected.every(({ name, position }) => columns.find((column) => column.name === name)?.pk === position);
}
function hasUpdatedAtIndex(db: Db) {
  const indexes = db.prepare(`pragma index_list(${TERMINAL_AUTH_CLEANUP_INTENTS})`).all() as Index[];
  const index = indexes.find((item) => item.name === TERMINAL_AUTH_CLEANUP_INDEX);
  if (!index || index.unique !== 0 || index.origin !== "c" || index.partial !== 0) return false;
  const columns = db.prepare(`pragma index_info(${TERMINAL_AUTH_CLEANUP_INDEX})`).all() as Array<{ seqno: number; name: string }>;
  return columns.length === 1 && columns[0]?.seqno === 0 && columns[0]?.name === "updated_at";
}
function hasOnlyLegacyUpdatedAtIndex(db: Db) {
  const indexes = db.prepare(`pragma index_list(${TERMINAL_AUTH_CLEANUP_INTENTS})`).all() as Index[];
  const explicit = indexes.filter((index) => index.origin === "c");
  const primaryKey = indexes.filter((index) => index.origin === "pk");
  return indexes.length === 2
    && explicit.length === 1 && primaryKey.length === 1
    && hasUpdatedAtIndex(db)
    && primaryKey[0]?.unique === 1 && primaryKey[0]?.partial === 0;
}
function tableSql(db: Db, table: string = TERMINAL_AUTH_CLEANUP_INTENTS) {
  return (db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(table) as { sql?: string } | undefined)?.sql ?? "";
}
function normalizedTableSql(db: Db, table: string = TERMINAL_AUTH_CLEANUP_INTENTS) {
  return tableSql(db, table).toLowerCase().replace(/[\s`"\[\]]/g, "");
}
function hasCanonicalChecks(db: Db) {
  const sql = normalizedTableSql(db);
  return sql.includes("check(phasein('armed','recoverable','unresolved'))")
    && sql.includes("check(artifact_kindin('ssh-key','askpass','askpass-token','legacy'))")
    && sql.includes("(root_devisnullandroot_inoisnull)or(root_devisnotnullandroot_inoisnotnullandtypeof(root_dev)='integer'androot_dev>=0androot_dev<=9007199254740991andtypeof(root_ino)='integer'androot_ino>=0androot_ino<=9007199254740991)")
    && sql.includes("phase='unresolved'or(root_devisnotnullandroot_inoisnotnull)");
}
function noForeignKeyViolations(db: Db) {
  return (db.prepare(`pragma foreign_key_check(${TERMINAL_AUTH_CLEANUP_INTENTS})`).all() as unknown[]).length === 0;
}

function hasOnlyKnownLegacyPhases(db: Db) {
  const invalid = db.prepare(`select 1 from ${TERMINAL_AUTH_CLEANUP_INTENTS}
    where phase not in ('armed', 'recoverable', 'unresolved') limit 1`).get();
  return !invalid;
}

const LEGACY_SINGLE_ROW_WITH_PHASE_SQL = /^createtableterminal_auth_cleanup_intents\(terminal_idtextnotnullprimarykey,phasetextnotnullcheck\(phasein\('armed','recoverable','unresolved'\)\),artifact_nametextnotnull,diagnostictextnotnull,updated_atintegernotnull,foreignkey\(terminal_id\)referencesterminals\(id\)ondeleterestrict\)$/;
const LEGACY_SINGLE_ROW_WITHOUT_PHASE_SQL = /^createtableterminal_auth_cleanup_intents\(terminal_idtextnotnullprimarykey,artifact_nametextnotnull,diagnostictextnotnull,updated_atintegernotnull,foreignkey\(terminal_id\)referencesterminals\(id\)ondeleterestrict\)$/;

function isKnownSingleRowLegacySchema(db: Db) {
  const columns = terminalAuthCleanupIntentColumns(db);
  const shared = hasPrimaryKey(columns, [{ name: "terminal_id", position: 1 }])
    && hasTerminalAuthCleanupIntentForeignKey(db)
    && hasOnlyLegacyUpdatedAtIndex(db)
    && noForeignKeyViolations(db);
  if (!shared) return false;

  const oldWithoutPhase = columns.length === 4
    && isTextColumn(columns[0], "terminal_id")
    && isTextColumn(columns[1], "artifact_name")
    && isTextColumn(columns[2], "diagnostic")
    && isIntegerColumn(columns[3], "updated_at")
    && LEGACY_SINGLE_ROW_WITHOUT_PHASE_SQL.test(normalizedTableSql(db));
  const oldWithPhase = columns.length === 5
    && isTextColumn(columns[0], "terminal_id")
    && isTextColumn(columns[1], "phase")
    && isTextColumn(columns[2], "artifact_name")
    && isTextColumn(columns[3], "diagnostic")
    && isIntegerColumn(columns[4], "updated_at")
    && hasOnlyKnownLegacyPhases(db)
    && LEGACY_SINGLE_ROW_WITH_PHASE_SQL.test(normalizedTableSql(db));
  return oldWithoutPhase || oldWithPhase;
}

function isKnownPerArtifactSchemaWithoutRootAnchor(db: Db) {
  const columns = terminalAuthCleanupIntentColumns(db);
  const sql = normalizedTableSql(db);
  const hasOldChecks = sql.includes("check(phasein('armed','recoverable','unresolved'))")
    && sql.includes("check(artifact_kindin('ssh-key','askpass','askpass-token','legacy'))");
  return columns.length === 8
    && isTextColumn(columns[0], "terminal_id")
    && isTextColumn(columns[1], "artifact_kind")
    && isTextColumn(columns[2], "phase")
    && isTextColumn(columns[3], "artifact_name")
    && isIntegerColumn(columns[4], "expected_dev", false)
    && isIntegerColumn(columns[5], "expected_ino", false)
    && isTextColumn(columns[6], "diagnostic")
    && isIntegerColumn(columns[7], "updated_at")
    && hasPrimaryKey(columns, [{ name: "terminal_id", position: 1 }, { name: "artifact_kind", position: 2 }])
    && hasTerminalAuthCleanupIntentForeignKey(db)
    && hasUpdatedAtIndex(db)
    && hasOldChecks
    && noForeignKeyViolations(db);
}

function isCanonicalTerminalAuthCleanupIntentSchema(db: Db) {
  const columns = terminalAuthCleanupIntentColumns(db);
  return columns.length === 10
    && isTextColumn(columns[0], "terminal_id")
    && isTextColumn(columns[1], "artifact_kind")
    && isTextColumn(columns[2], "phase")
    && isTextColumn(columns[3], "artifact_name")
    && isIntegerColumn(columns[4], "expected_dev", false)
    && isIntegerColumn(columns[5], "expected_ino", false)
    && isIntegerColumn(columns[6], "root_dev", false)
    && isIntegerColumn(columns[7], "root_ino", false)
    && isTextColumn(columns[8], "diagnostic")
    && isIntegerColumn(columns[9], "updated_at")
    && hasPrimaryKey(columns, [{ name: "terminal_id", position: 1 }, { name: "artifact_kind", position: 2 }])
    && hasCanonicalChecks(db)
    && hasTerminalAuthCleanupIntentForeignKey(db)
    && hasUpdatedAtIndex(db)
    && noForeignKeyViolations(db);
}

/**
 * terminal auth root artifact locator 的完整语义验证。正式 v19 缺表可直接创建；
 * 本轮未提交的单 Terminal 旧表只能保守迁为 legacy/unresolved，未知结构拒绝修复。
 */
export function ensureTerminalAuthCleanupIntentSchema(db: Db) {
  const object = db.prepare("select type from sqlite_master where name = ?").get(TERMINAL_AUTH_CLEANUP_INTENTS) as { type: string } | undefined;
  if (!object) {
    createTerminalAuthCleanupIntentTable(db);
    return;
  }
  if (object.type !== "table") throw new Error(TERMINAL_AUTH_CLEANUP_SCHEMA_ERROR);
  if (isCanonicalTerminalAuthCleanupIntentSchema(db)) return;
  const knownSingleRow = isKnownSingleRowLegacySchema(db);
  const knownPerArtifactWithoutRoot = isKnownPerArtifactSchemaWithoutRootAnchor(db);
  if (!knownSingleRow && !knownPerArtifactWithoutRoot) throw new Error(TERMINAL_AUTH_CLEANUP_SCHEMA_ERROR);

  db.transaction(() => {
    db.exec(`drop index if exists ${TERMINAL_AUTH_CLEANUP_INDEX};`);
    db.exec(`alter table ${TERMINAL_AUTH_CLEANUP_INTENTS} rename to terminal_auth_cleanup_intents_legacy_v19;`);
    createTerminalAuthCleanupIntentTable(db);
    db.exec(`
      insert into ${TERMINAL_AUTH_CLEANUP_INTENTS} (
        terminal_id, artifact_kind, phase, artifact_name, expected_dev, expected_ino, root_dev, root_ino, diagnostic, updated_at
      )
      select terminal_id, ${knownPerArtifactWithoutRoot ? "artifact_kind" : "'legacy'"}, 'unresolved', artifact_name, null, null, null, null,
        'legacy terminal auth cleanup locator: ' || diagnostic, updated_at
      from terminal_auth_cleanup_intents_legacy_v19;
      drop table terminal_auth_cleanup_intents_legacy_v19;
    `);
  })();
  if (!isCanonicalTerminalAuthCleanupIntentSchema(db)) throw new Error(TERMINAL_AUTH_CLEANUP_SCHEMA_ERROR);
}

function createBaseSchema(db: Db) {
  db.exec(`
    create table if not exists repos (
      id text primary key,
      url text not null unique,
      created_at integer not null,
      updated_at integer not null,
      default_branch text,
      mirror_path text not null,
      sync_status text not null default 'idle',
      sync_error text,
      last_sync_at integer
    );

    create table if not exists credentials (
      id text primary key,
      host text not null,
      kind text not null,
      label text,
      username text,
      secret_enc text not null,
      is_default integer not null default 0,
      created_at integer not null,
      updated_at integer not null
    );
    create index if not exists idx_credentials_host on credentials(host);
    create index if not exists idx_credentials_host_kind on credentials(host, kind);
    create unique index if not exists idx_credentials_host_default on credentials(host) where is_default = 1;

    create table if not exists workspaces (
      id text primary key,
      dir_name text not null,
      title text not null,
      path text not null,
      terminal_credential_id text,
      last_used_at integer,
      created_at integer not null,
      updated_at integer not null
    );

    create table if not exists workspace_terminal_configs (
      id text primary key,
      workspace_id text not null references workspaces(id) on delete cascade,
      name text not null, cwd text not null, command text not null,
      created_at integer not null, updated_at integer not null
    );
    create index if not exists idx_workspace_terminal_configs_list
      on workspace_terminal_configs(workspace_id, created_at, id);

    create table if not exists workspace_environment_variables (
      id text primary key,
      workspace_id text not null references workspaces(id) on delete cascade,
      name text not null collate binary,
      value_enc text not null,
      remark text not null default '',
      enabled integer not null check (enabled in (0, 1)),
      created_at integer not null,
      updated_at integer not null,
      unique (workspace_id, name)
    );
    create index if not exists idx_workspace_environment_variables_list
      on workspace_environment_variables(workspace_id, created_at, id);

    create table if not exists workspace_deletion (
      workspace_id text primary key,
      dir_name text not null,
      requested_at integer not null,
      updated_at integer not null,
      last_error_code text,
      last_error_message text,
      foreign key (workspace_id) references workspaces(id) on delete cascade
    );
    create index if not exists idx_workspace_deletion_updated_at
      on workspace_deletion(updated_at);

    create table if not exists workspace_repos (
      workspace_id text not null,
      repo_id text not null,
      dir_name text not null,
      path text not null,
      created_at integer not null,
      updated_at integer not null,
      primary key (workspace_id, repo_id),
      foreign key (workspace_id) references workspaces(id) on delete restrict,
      foreign key (repo_id) references repos(id) on delete restrict
    );
    create unique index if not exists idx_workspace_repos_workspace_dir on workspace_repos(workspace_id, dir_name);
    create index if not exists idx_workspace_repos_repo_id on workspace_repos(repo_id);

    create table if not exists terminals (
      id text primary key,
      workspace_id text not null,
      config_id text references workspace_terminal_configs(id) on delete set null,
      session_name text not null,
      status text not null,
      created_at integer not null,
      updated_at integer not null,
      foreign key (workspace_id) references workspaces(id) on delete restrict
    );
    create index if not exists idx_terminals_workspace_id on terminals(workspace_id);

    create table if not exists workspace_session_tab_state (
      workspace_id text not null,
      session_id text not null,
      visible integer not null check (visible in (0, 1)),
      updated_at integer not null,
      primary key (workspace_id, session_id),
      foreign key (workspace_id) references workspaces(id) on delete cascade
    );

    create table if not exists settings (
      key text primary key,
      value_json text not null,
      updated_at integer not null
    );
  `);

  // 历史基础表的增列仅作用于非 Agent 域，绝不重置 Workspace/Repo/凭证数据。
  ensureColumn(db, { table: "repos", column: "credential_id", ddl: "credential_id text" });
  ensureColumn(db, { table: "repos", column: "default_branch", ddl: "default_branch text" });
  ensureColumn(db, { table: "workspaces", column: "dir_name", ddl: "dir_name text" });
  ensureColumn(db, { table: "workspaces", column: "terminal_credential_id", ddl: "terminal_credential_id text" });
  ensureColumn(db, { table: "workspaces", column: "last_used_at", ddl: "last_used_at integer" });
  ensureColumn(db, { table: "workspace_terminal_configs", column: "sort_order", ddl: "sort_order integer not null default 0" });
  ensureColumn(db, { table: "terminals", column: "config_id", ddl: "config_id text references workspace_terminal_configs(id) on delete set null" });
  db.exec(`
    create unique index if not exists idx_terminals_config
      on terminals(config_id) where config_id is not null;
    create index if not exists idx_workspace_terminal_configs_order
      on workspace_terminal_configs(workspace_id, sort_order, created_at, id);
  `);
  db.exec(`create table if not exists terminal_run_controls (
    terminal_id text primary key references terminals(id) on delete cascade,
    session_name text not null,
    phase text not null check (phase in ('preparing', 'prepared', 'launching', 'stopped')),
    locator_json text
  )`);
  ensureTerminalEnvironmentLaunchAttemptSchema(db);
  ensureTerminalAuthCleanupIntentSchema(db);
  createScheduledTaskSchema(db);
  ensureAgentQueueIndependentSchema(db);
}

/** Independent non-Agent locator table. Unknown layouts must never be repaired by dropping authority. */
function ensureTerminalEnvironmentLaunchAttemptSchema(db: Db) {
  const identityChecks = ["data_root", "launch_root", "attempt_dir", "payload", "status"].map((prefix) => `
    check ((${prefix}_dev is null and ${prefix}_ino is null) or (
      ${prefix}_dev is not null and ${prefix}_ino is not null
      and typeof(${prefix}_dev) = 'text' and typeof(${prefix}_ino) = 'text'
      and length(${prefix}_dev) > 0 and length(${prefix}_ino) > 0
      and ${prefix}_dev not glob '*[^0-9]*' and ${prefix}_ino not glob '*[^0-9]*'
      and (${prefix}_dev = '0' or substr(${prefix}_dev, 1, 1) between '1' and '9')
      and (${prefix}_ino = '0' or substr(${prefix}_ino, 1, 1) between '1' and '9')
    ))`).join(",");
  const ddl = `create table terminal_env_launch_attempts (
    id text not null primary key,
    terminal_id text not null references terminals(id) on delete restrict,
    directory_name text not null,
    phase text not null check (phase in ('armed', 'prepared', 'launching', 'cleanup_pending')),
    owner_uid integer not null check (owner_uid >= 0),
    data_root_dev text not null, data_root_ino text not null,
    launch_root_dev text, launch_root_ino text,
    attempt_dir_dev text, attempt_dir_ino text,
    payload_dev text, payload_ino text, status_dev text, status_ino text,
    directory_armed integer not null default 0 check (directory_armed in (0, 1)),
    payload_armed integer not null default 0 check (payload_armed in (0, 1)),
    status_armed integer not null default 0 check (status_armed in (0, 1)),
    error_code text check (error_code is null or error_code in (
      'TERMINAL_ENV_PREPARE_FAILED', 'TERMINAL_ENV_PROTOCOL_FAILED', 'TERMINAL_ENV_START_TIMEOUT',
      'TERMINAL_ENV_SHELL_NOT_FOUND', 'TERMINAL_ENV_SPAWN_FAILED', 'TERMINAL_ENV_CLEANUP_PENDING')),
    created_at integer not null, updated_at integer not null,
    check (attempt_dir_dev is null or (directory_armed = 1 and launch_root_dev is not null)),
    check (payload_armed = 0 or attempt_dir_dev is not null),
    check (status_armed = 0 or attempt_dir_dev is not null),
    check (payload_dev is null or payload_armed = 1),
    check (status_dev is null or status_armed = 1),
    check (phase not in ('prepared', 'launching') or (
      launch_root_dev is not null and attempt_dir_dev is not null and payload_dev is not null and status_dev is not null
      and directory_armed = 1 and payload_armed = 1 and status_armed = 1)),
    ${identityChecks}
  )`;
  const normalize = (sql: string) => sql.replace(/\s+/g, "").replace(/;$/, "").toLowerCase();
  db.transaction(() => {
    const existing = db.prepare("select sql from sqlite_master where name = 'terminal_env_launch_attempts'").get() as { sql: string | null } | undefined;
    if (existing) {
      if (!existing.sql || normalize(existing.sql) !== normalize(ddl)) {
        throw new Error("Unsupported terminal environment launch attempt schema. Refusing unsafe repair.");
      }
    } else db.exec(ddl);
    // A separate child locator preserves the existing strict attempt-table layout.
    // Its durable arm/identity authorizes bootstrap cleanup across process crashes.
    db.exec(`create table if not exists terminal_env_launch_bootstraps (
      attempt_id text primary key references terminal_env_launch_attempts(id) on delete cascade,
      armed integer not null check (armed in (0, 1)),
      dev text, ino text,
      check ((dev is null and ino is null) or (dev is not null and ino is not null and armed = 1))
    )`);
    db.exec(`create index if not exists idx_terminal_env_launch_attempts_terminal
      on terminal_env_launch_attempts(terminal_id, created_at, id)`);
  })();
}

/** Independent non-Agent tables: Agent rebuild must never drop task configuration or history. */
function createScheduledTaskSchema(db: Db) {
  db.transaction(() => db.exec(`
    create table if not exists scheduled_agent_task (
      id text primary key,
      workspace_id text not null references workspaces(id) on delete restrict,
      name text not null,
      enabled integer not null check (enabled in (0, 1)),
      trigger_mode text not null check (trigger_mode in ('new_session', 'fork_message')),
      prompt text not null,
      agent_id text not null,
      schedule_json text not null,
      next_run_at integer,
      source_session_id text,
      source_message_id text,
      source_title text,
      source_message_summary text,
      source_message_created_at integer,
      created_at integer not null,
      updated_at integer not null,
      check ((enabled = 1 and next_run_at is not null) or (enabled = 0 and next_run_at is null)),
      check ((trigger_mode = 'new_session'
        and source_session_id is null and source_message_id is null and source_title is null
        and source_message_summary is null and source_message_created_at is null)
        or (trigger_mode = 'fork_message'
        and source_session_id is not null and source_message_id is not null and source_title is not null
        and source_message_summary is not null and source_message_created_at is not null))
    );
    create index if not exists idx_scheduled_task_workspace_order
      on scheduled_agent_task(workspace_id, enabled desc, updated_at desc, id desc);
    create index if not exists idx_scheduled_task_due
      on scheduled_agent_task(enabled, next_run_at) where enabled = 1 and next_run_at is not null;

    create table if not exists scheduled_agent_execution (
      id text primary key,
      task_id text not null references scheduled_agent_task(id) on delete cascade,
      trigger_type text not null check (trigger_type in ('scheduled', 'manual')),
      scheduled_for integer,
      status text not null check (status in ('starting', 'running', 'completed', 'failed', 'cancelled', 'failed_to_start', 'skipped')),
      reason_code text,
      reason_detail text check (reason_detail is null or length(reason_detail) <= 500),
      task_snapshot_json text not null,
      client_request_id text not null unique,
      session_id text,
      run_id text,
      created_at integer not null,
      updated_at integer not null,
      started_at integer,
      finished_at integer,
      check ((trigger_type = 'scheduled' and scheduled_for is not null)
        or (trigger_type = 'manual' and scheduled_for is null)),
      check ((status = 'skipped' and session_id is null and run_id is null and started_at is null)
        or (status <> 'skipped' and session_id is not null)),
      check ((status in ('starting', 'running') and finished_at is null)
        or (status in ('completed', 'failed', 'cancelled', 'failed_to_start', 'skipped') and finished_at is not null)),
      check (status <> 'running' or started_at is not null)
    );
    create unique index if not exists uq_scheduled_execution_auto_slot
      on scheduled_agent_execution(task_id, scheduled_for) where trigger_type = 'scheduled';
    create unique index if not exists uq_scheduled_execution_one_active
      on scheduled_agent_execution(task_id) where status in ('starting', 'running');
    create unique index if not exists uq_scheduled_execution_session
      on scheduled_agent_execution(session_id) where session_id is not null;
    create index if not exists idx_scheduled_execution_task_created
      on scheduled_agent_execution(task_id, created_at desc, id desc);
    create index if not exists idx_scheduled_execution_run
      on scheduled_agent_execution(run_id) where run_id is not null;
  `))();
}

const AGENT_DOMAIN_TABLES = [
  ...AGENT_QUEUE_DOMAIN_TABLES,
  "agent_text_part_fts_map",
  "agent_archived_text_fts",
  "agent_tool_execution",
  "agent_message_part",
  "agent_client_request",
  "session_run_state",
  "agent_session_run_state",
  "agent_session_head",
  "agent_context_item_attachment",
  "agent_context_item",
  "agent_run",
  "agent_session_agent_model_override",
  "agent_message",
  "agent_attachment",
  "agent_session",
  "agent_schema_meta"
] as const;

const LEGACY_AGENT_TABLES = new Set([
  "agent_session",
  "agent_session_agent_model_override",
  "agent_attachment",
  "agent_context_item",
  "agent_context_item_attachment",
  "agent_run",
  "agent_session_head",
  "agent_session_run_state",
  "agent_client_request"
]);

type LegacyAgentTableSignature = { required: readonly string[]; allowed: readonly string[] };

/**
 * 仅列出 ContextItem 时代实际出现过的字段。允许老版本尚未拥有后续可选字段，
 * 但不能接受未知字段或任何目标 Message 模型字段。
 */
const LEGACY_AGENT_TABLE_SIGNATURES: Record<string, LegacyAgentTableSignature> = {
  agent_session: { required: ["id", "workspace_id", "title", "kind", "created_at", "updated_at"], allowed: ["id", "workspace_id", "title", "title_manually_set", "kind", "forked_from_session_id", "forked_from_item_id", "created_at", "updated_at"] },
  agent_session_agent_model_override: { required: ["session_id", "agent_id", "provider_id", "model_id", "updated_at"], allowed: ["session_id", "agent_id", "provider_id", "model_id", "updated_at"] },
  agent_attachment: { required: ["id", "workspace_id", "storage_key", "filename", "media_type", "byte_size", "created_at"], allowed: ["id", "workspace_id", "storage_key", "filename", "media_type", "byte_size", "created_at"] },
  agent_context_item: { required: ["id", "workspace_id", "session_id", "kind", "status", "output_json", "created_at", "updated_at"], allowed: ["id", "workspace_id", "session_id", "run_id", "turn_id", "step", "prev_id", "kind", "status", "output_text", "assistant_reasoning_text", "output_text_truncated", "output_text_artifact_path", "tool_name", "tool_call_id", "tool_call_json", "tool_result_json", "error_message", "error_code", "boundary_reason", "archive_at", "output_json", "created_at", "updated_at"] },
  agent_context_item_attachment: { required: ["context_item_id", "attachment_id", "position"], allowed: ["context_item_id", "attachment_id", "position"] },
  agent_run: { required: ["run_id", "workspace_id", "session_id", "trigger_item_id", "agent_id", "provider_id", "model_id", "status", "created_at", "updated_at"], allowed: ["run_id", "workspace_id", "session_id", "trigger_item_id", "agent_id", "provider_id", "ui_locale", "model_id", "subtask_depth", "parent_run_id", "parent_tool_item_id", "status", "created_at", "updated_at"] },
  agent_session_head: { required: ["workspace_id", "session_id", "head_item_id", "updated_at"], allowed: ["workspace_id", "session_id", "head_item_id", "updated_at"] },
  agent_session_run_state: { required: ["workspace_id", "session_id", "status", "active_run_id", "active_assistant_item_id", "updated_at"], allowed: ["workspace_id", "session_id", "status", "active_run_id", "active_assistant_item_id", "last_response_total_tokens", "run_notice_text", "updated_at", "applied_item_id"] },
  agent_client_request: { required: ["workspace_id", "session_id", "client_request_id", "message_item_id", "run_id", "created_at"], allowed: ["workspace_id", "session_id", "client_request_id", "message_item_id", "run_id", "created_at"] }
};

const V25_AGENT_TABLES = new Set([
  "agent_schema_meta",
  "agent_session",
  "agent_session_agent_model_override",
  "agent_attachment",
  "agent_run",
  "agent_message",
  "agent_message_part",
  "agent_tool_execution",
  "agent_client_request",
  "session_run_state",
  "agent_text_part_fts_map",
  "agent_archived_text_fts"
]);

const TARGET_AGENT_TABLES = new Set([...V25_AGENT_TABLES, ...AGENT_QUEUE_DOMAIN_TABLES]);
const LEGACY_QUEUE_AGENT_TABLES = new Set([...V25_AGENT_TABLES, ...LEGACY_AGENT_QUEUE_DOMAIN_TABLES]);

/** Frozen v23 signature. Do not validate a source database using the v24 columns. */
const V23_AGENT_TABLE_COLUMNS: Record<string, readonly string[]> = {
  agent_schema_meta: ["id", "version", "file_cleanup_pending", "updated_at"],
  agent_session: ["id", "workspace_id", "title", "title_manually_set", "kind", "head_message_id", "context_root_message_id", "revision", "forked_from_session_id", "forked_from_message_id", "created_at", "updated_at"],
  agent_session_agent_model_override: ["session_id", "agent_id", "provider_id", "model_id", "updated_at"],
  agent_attachment: ["id", "workspace_id", "storage_key", "filename", "media_type", "byte_size", "created_at"],
  agent_run: ["run_id", "workspace_id", "session_id", "trigger_message_id", "agent_id", "provider_id", "model_id", "subtask_depth", "parent_run_id", "parent_tool_execution_id", "status", "created_at", "updated_at", "run_kind", "ui_locale", "execution_phase", "intended_terminal_status", "intended_terminal_code", "intended_terminal_detail", "terminal_result_code", "terminal_result_detail"],
  agent_message: ["id", "workspace_id", "previous_message_id", "replaces_message_id", "retained_from_message_id", "depth", "type", "status", "origin_session_id", "origin_run_id", "updated_revision", "created_at", "updated_at"],
  agent_message_part: ["id", "message_id", "position", "type", "text", "attachment_id", "media_type", "filename", "tool_name", "tool_input_json", "provider_tool_call_id", "updated_revision", "created_at", "updated_at", "provider_replay_json"],
  agent_tool_execution: ["id", "call_part_id", "origin_session_id", "origin_run_id", "status", "result_preview", "result_truncated", "result_artifact_path", "structured_result_json", "error", "updated_revision", "created_at", "updated_at", "started_at", "completed_at"],
  agent_client_request: ["workspace_id", "session_id", "client_request_id", "message_id", "run_id", "created_at"],
  session_run_state: ["workspace_id", "session_id", "status", "active_run_id", "run_notice_text", "retry_count", "next_retry_at", "active_assistant_message_id", "non_terminal_message_ids_json", "non_terminal_tool_execution_ids_json", "updated_at", "last_response_total_tokens"],
  agent_text_part_fts_map: ["part_id", "fts_rowid", "created_at"],
  agent_archived_text_fts: ["text", "message_depth", "part_position"]
};

const V24_AGENT_TABLE_COLUMNS: Record<string, readonly string[]> = {
  ...V23_AGENT_TABLE_COLUMNS,
  agent_session: [...V23_AGENT_TABLE_COLUMNS.agent_session!, "visibility"]
};
const V25_AGENT_TABLE_COLUMNS: Record<string, readonly string[]> = {
  ...V24_AGENT_TABLE_COLUMNS,
  session_run_state: [...V24_AGENT_TABLE_COLUMNS.session_run_state!, "model_request_error_json"]
};

const V28_AGENT_TABLE_COLUMNS: Record<string, readonly string[]> = {
  ...V25_AGENT_TABLE_COLUMNS,
  agent_run: [...V25_AGENT_TABLE_COLUMNS.agent_run!, "interactive_queue_enabled"]
};

const TARGET_AGENT_TABLE_COLUMNS: Record<string, readonly string[]> = {
  ...V28_AGENT_TABLE_COLUMNS,
  agent_session: [...V28_AGENT_TABLE_COLUMNS.agent_session!, "history_epoch"],
  agent_message: [...V28_AGENT_TABLE_COLUMNS.agent_message!, "compaction_commit_fingerprint"],
};

type AgentSchemaClassification = "clean" | "legacy-unversioned" | "current" | "upgradeable-v23" | "upgradeable-v24" | "upgradeable-v25" | "upgradeable-v26" | "upgradeable-v27" | "upgradeable-v28" | "upgradeable-v29" | "rebuildable" | "unsupported";

function listAgentSchemaObjects(db: Db) {
  return (db.prepare(`
    select name, type, sql
    from sqlite_master
    where (type = 'table' or type = 'view')
      and (name like 'agent\\_%' escape '\\' or name = 'session_run_state')
  `).all() as Array<{ name: string; type: "table" | "view"; sql: string | null }>).filter(object => !(AGENT_QUEUE_INDEPENDENT_TABLES as readonly string[]).includes(object.name));
}

function isAgentFtsShadowTable(name: string) {
  return /^agent_archived_text_fts_(?:data|idx|content|docsize|config)$/.test(name);
}

function tableColumns(db: Db, table: string) {
  return (db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function hasExactColumns(db: Db, table: string, expected: readonly string[]) {
  const actual = tableColumns(db, table);
  return actual.length === expected.length && actual.every((column, index) => column === expected[index]);
}

function normalizedSql(sql: string) {
  return sql.toLowerCase().replace(/\s+/g, "");
}

function hasTableSqlFragments(db: Db, table: string, fragments: readonly string[]) {
  const row = db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(table) as { sql: string | null } | undefined;
  const sql = row?.sql ? normalizedSql(row.sql) : "";
  return fragments.every((fragment) => sql.includes(normalizedSql(fragment)));
}

/** DDL 片段不足以证明复合 CHECK 未被 `or 1=1` 绕过；探针始终在 savepoint 内回滚。 */
function hasCurrentAgentRunConstraintSemantics(db: Db) {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const workspaceId = `__agent_schema_probe_workspace_${suffix}`;
  const sessionId = `__agent_schema_probe_session_${suffix}`;
  const insert = db.prepare(`
    insert into agent_run (
      run_id,workspace_id,session_id,trigger_message_id,agent_id,provider_id,model_id,
      subtask_depth,parent_run_id,parent_tool_execution_id,status,created_at,updated_at,
      run_kind,execution_phase,intended_terminal_status,intended_terminal_code,
      intended_terminal_detail,terminal_result_code,terminal_result_detail
    ) values (
      @runId,@workspaceId,@sessionId,null,'probe','probe','probe',null,null,null,
      @status,1,1,@runKind,@executionPhase,@intendedStatus,@intendedCode,@intendedDetail,
      @resultCode,@resultDetail
    )
  `);
  const attempts = (input: Record<string, unknown>) => {
    try {
      insert.run({ runId: `__agent_schema_probe_run_${suffix}_${input.case}`, workspaceId, sessionId, ...input });
      return true;
    } catch (error) {
      return error;
    }
  };
  const accepts = (input: Record<string, unknown>) => attempts(input) === true;
  const rejects = (input: Record<string, unknown>) => {
    const result = attempts(input);
    return result instanceof Error && /check constraint failed/i.test(result.message);
  };
  const running = (executionPhase: "work_pending" | "work_in_progress") => ({
    status: "running", runKind: "user", executionPhase, intendedStatus: null,
    intendedCode: null, intendedDetail: null, resultCode: null, resultDetail: null,
  });
  const terminal = (status: "completed" | "failed" | "cancelled", resultCode: string) => ({
    status, runKind: "user", executionPhase: "terminal", intendedStatus: null,
    intendedCode: null, intendedDetail: null, resultCode, resultDetail: null,
  });
  db.exec("savepoint agent_run_constraint_probe");
  try {
    db.prepare("insert into workspaces (id,dir_name,title,path,created_at,updated_at) values (?,?,? ,?,1,1)")
      .run(workspaceId, workspaceId, "Agent schema probe", `/agent-schema-probe/${suffix}`);
    db.prepare("insert into agent_session (id,workspace_id,title,kind,created_at,updated_at) values (?,?,?,'primary',1,1)")
      .run(sessionId, workspaceId, "Agent schema probe");
    if (tableExists(db, "workspace_session_tab_state")) {
      db.prepare("insert into workspace_session_tab_state values (?,?,1,1)").run(workspaceId, sessionId);
    }
    const valid = [
      { case: "running-pending", ...running("work_pending") },
      { case: "running-in-progress", ...running("work_in_progress") },
      { case: "manual-compaction-pending", ...running("work_pending"), runKind: "manual_compaction" },
      { case: "subtask-pending", ...running("work_pending"), runKind: "subtask" },
      { case: "subtask-in-progress", ...running("work_in_progress"), runKind: "subtask" },
      { case: "running-persisted", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "run_completed", intendedDetail: null, resultCode: null, resultDetail: null },
      { case: "completed-terminal", ...terminal("completed", "run_completed") },
      { case: "failed-terminal", ...terminal("failed", "run_failed") },
      { case: "cancelled-terminal", ...terminal("cancelled", "run_cancelled") },
    ].every(accepts);
    const rejected = [
      { case: "kind", ...running("work_pending"), runKind: "invalid" },
      { case: "phase", ...running("work_pending"), executionPhase: "invalid" },
      { case: "intended-status", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "invalid", intendedCode: "code", intendedDetail: null, resultCode: null, resultDetail: null },
      { case: "intended-code-length", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "c".repeat(81), intendedDetail: null, resultCode: null, resultDetail: null },
      { case: "intended-detail-length", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "code", intendedDetail: "d".repeat(241), resultCode: null, resultDetail: null },
      { case: "result-code-length", ...terminal("completed", "c".repeat(81)) },
      { case: "result-detail-length", ...terminal("completed", "code"), resultDetail: "d".repeat(241) },
      ...(["work_pending", "work_in_progress"] as const).flatMap((executionPhase) => [
        { case: `${executionPhase}-intended-status`, ...running(executionPhase), intendedStatus: "completed" },
        { case: `${executionPhase}-intended-code`, ...running(executionPhase), intendedCode: "code" },
        { case: `${executionPhase}-intended-detail`, ...running(executionPhase), intendedDetail: "detail" },
        { case: `${executionPhase}-result-code`, ...running(executionPhase), resultCode: "code" },
        { case: `${executionPhase}-result-detail`, ...running(executionPhase), resultDetail: "detail" },
      ]),
      { case: "persisted-missing-status", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: null, intendedCode: "code", intendedDetail: null, resultCode: null, resultDetail: null },
      { case: "persisted-missing-code", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: null, intendedDetail: null, resultCode: null, resultDetail: null },
      { case: "persisted-result-code", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "code", intendedDetail: null, resultCode: "code", resultDetail: null },
      { case: "persisted-result-detail", status: "running", runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "code", intendedDetail: null, resultCode: null, resultDetail: "detail" },
      { case: "terminal-intended-status", ...terminal("completed", "code"), intendedStatus: "completed" },
      { case: "terminal-intended-code", ...terminal("completed", "code"), intendedCode: "code" },
      { case: "terminal-intended-detail", ...terminal("completed", "code"), intendedDetail: "detail" },
      { case: "terminal-missing-result", ...terminal("completed", ""), resultCode: null },
      { case: "terminal-detail-without-code", ...terminal("completed", ""), resultCode: null, resultDetail: "detail" },
      { case: "running-terminal", status: "running", runKind: "user", executionPhase: "terminal", intendedStatus: null, intendedCode: null, intendedDetail: null, resultCode: "run_completed", resultDetail: null },
      ...(["completed", "failed", "cancelled"] as const).flatMap((status) => [
        { case: `${status}-pending`, ...terminal(status, "code"), executionPhase: "work_pending", resultCode: null },
        { case: `${status}-in-progress`, ...terminal(status, "code"), executionPhase: "work_in_progress", resultCode: null },
        { case: `${status}-persisted`, status, runKind: "user", executionPhase: "terminal_intent_persisted", intendedStatus: "completed", intendedCode: "code", intendedDetail: null, resultCode: null, resultDetail: null },
      ]),
    ].every(rejects);
    return valid && rejected;
  } finally {
    db.exec("rollback to agent_run_constraint_probe; release agent_run_constraint_probe");
  }
}

/** Verify real constraint behavior as well as the physical target column. */
function hasSessionVisibilitySemantics(db: Db) {
  const column = (db.prepare("pragma table_info(agent_session)").all() as Array<{name: string; type: string; notnull: number; dflt_value: string | null}>)
    .find((item) => item.name === "visibility");
  if (!column || column.type.toLowerCase() !== "text" || column.notnull !== 1 || column.dflt_value !== "'listed'") return false;
  if (!hasTableSqlFragments(db, "agent_session", ["check (visibility in ('listed', 'unlisted'))"])) return false;
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const workspaceId = `__visibility_probe_workspace_${suffix}`;
  const sessionId = `__visibility_probe_session_${suffix}`;
  db.exec("savepoint agent_session_visibility_probe");
  try {
    db.prepare("insert into workspaces (id,dir_name,title,path,created_at,updated_at) values (?,?,?, ?,1,1)")
      .run(workspaceId, workspaceId, "Schema probe", `/agent-schema-probe/${suffix}`);
    db.prepare("insert into agent_session (id,workspace_id,title,kind,created_at,updated_at) values (?,?,?,'primary',1,1)")
      .run(sessionId, workspaceId, "Schema probe");
    db.prepare("insert into workspace_session_tab_state values (?,?,1,1)").run(workspaceId, sessionId);
    const row = db.prepare("select visibility from agent_session where id = ?").get(sessionId) as { visibility: string };
    if (row.visibility !== "listed") return false;
    db.prepare("update agent_session set visibility = 'unlisted' where id = ?").run(sessionId);
    for (const value of [null, "invalid"]) {
      try {
        db.prepare("update agent_session set visibility = ? where id = ?").run(value, sessionId);
        return false;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "SQLITE_CONSTRAINT_CHECK" && code !== "SQLITE_CONSTRAINT_NOTNULL") throw error;
      }
    }
    return true;
  } finally {
    db.exec("rollback to agent_session_visibility_probe; release agent_session_visibility_probe");
  }
}

type AgentSchemaDefinition = { type: string; name: string; tbl_name: string; sql: string | null };

/**
 * Dedicated schema-definition comparison, not a general SQL parser. Preserve token
 * boundaries and quoted/comment bytes; only ASCII keyword case and SQLite ASCII
 * whitespace between tokens may differ. Unknown/unfinished forms fail closed.
 * Exported for direct lexical regression tests as well as the schema validator.
 */
export function canonicalAgentSql(sql: string) {
  const whitespace = /[ \t\r\n\f]+/y;
  const quoted = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//y;
  const bare = /[A-Za-z_][A-Za-z0-9_$]*|0[xX][0-9A-Fa-f]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|->>|->|<<|>>|>=|<=|!=|==|<>|\|\||[(),;.~+*/%<>=&|!\-]/y;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < sql.length) {
    whitespace.lastIndex = offset;
    if (whitespace.exec(sql)) { offset = whitespace.lastIndex; continue; }
    quoted.lastIndex = bare.lastIndex = offset;
    const opaque = quoted.exec(sql);
    const token = opaque ?? bare.exec(sql);
    if (!token || (!opaque && sql.startsWith("/*", offset))) throwUnsupportedAgentSchema();
    const text = token[0];
    offset += text.length;
    // Never split an unrecognized numeric token (e.g. 1abc) into legal atoms.
    if (!opaque && /^(?:[0-9]|\.[0-9])/.test(text) && /[A-Za-z0-9_$]/.test(sql[offset] ?? "")) throwUnsupportedAgentSchema();
    // Published definitions contain no blob literals; do not mistake x'00' for
    // the two tokens x '00'. Unknown forms are deliberately unsupported here.
    if (!opaque && /^[xX]$/.test(text) && sql[offset] === "'") throwUnsupportedAgentSchema();
    tokens.push(opaque ? text : text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
  }
  // An array, not concatenation: ["is", "not", "null"] != ["isnotnull"].
  return JSON.stringify(tokens);
}

function agentSchemaDefinitions(db: Db): AgentSchemaDefinition[] {
  return (db.prepare(`
    select type, name, tbl_name, sql from sqlite_master
    where tbl_name like 'agent\\_%' escape '\\'
       or tbl_name in ('session_run_state', 'workspace_session_tab_state')
       or name like 'agent\\_%' escape '\\'
    order by type, name
  `).all() as AgentSchemaDefinition[]).filter(object => !(AGENT_QUEUE_INDEPENDENT_TABLES as readonly string[]).includes(object.tbl_name)).map((object) => ({
    ...object, sql: object.sql === null ? null : canonicalAgentSql(object.sql)
  }));
}

type CanonicalAgentSchemas = {
  v23: AgentSchemaDefinition[];
  v24: AgentSchemaDefinition[][];
  v25: AgentSchemaDefinition[][];
  v26: AgentSchemaDefinition[][];
  v27: AgentSchemaDefinition[][];
  v28: AgentSchemaDefinition[][];
  v29: AgentSchemaDefinition[][];
  v30: AgentSchemaDefinition[][];
  optionalIndexNames: Set<string>;
};
let canonicalAgentSchemas: CanonicalAgentSchemas | undefined;

/**
 * This dedicated v23/v24/v25/v26 validator uses the creation DDL as its single authority,
 * not a second hand-written list of selected CHECK/FK fragments. SQLite itself
 * materializes every table, autoindex, key index, FTS shadow and trigger definition.
 * The only v23 difference is the absent visibility column. Materialize both real
 * v24 Session SQL forms: CREATE puts visibility before table FKs; ALTER appends it
 * after them. Neither form relaxes ordered columns or any inherited constraint.
 */
function getCanonicalAgentSchemas(): CanonicalAgentSchemas {
  if (canonicalAgentSchemas) return canonicalAgentSchemas;
  const source = new Database(":memory:");
  const fresh = new Database(":memory:");
  const target = new Database(":memory:");
  try {
    createBaseSchema(source);
    createAgentSchema(source, false, { includeSessionVisibility: false, includeModelRequestError: false, includeQueue: false, legacyTrigram: true });
    const requiredNames = new Set(agentSchemaDefinitions(source).map((object) => object.name));
    ensureAnalyticsCollectorIndexes(source);
    const v23 = agentSchemaDefinitions(source);
    // The existing additive Analytics indexes are optional, not recovery gates.
    // If present their definitions still must match; missing indexes remain legal.
    const optionalIndexNames = new Set(v23.filter((object) => !requiredNames.has(object.name)).map((object) => object.name));
    source.exec(ADD_SESSION_VISIBILITY);
    const upgradedV24 = agentSchemaDefinitions(source);
    source.exec(ADD_MODEL_REQUEST_ERROR);
    const upgradedV25 = agentSchemaDefinitions(source);
    createBaseSchema(fresh);
    createAgentSchema(fresh, false, { includeModelRequestError: false, includeQueue: false, legacyTrigram: true });
    ensureAnalyticsCollectorIndexes(fresh);
    const freshV24 = agentSchemaDefinitions(fresh);
    fresh.exec(ADD_MODEL_REQUEST_ERROR);
    const freshV25 = agentSchemaDefinitions(fresh);
    // CREATE and ALTER put new columns on opposite sides of table constraints.
    createBaseSchema(target);
    createAgentSchema(target, false, { includeQueue: false, legacyTrigram: true });
    ensureAnalyticsCollectorIndexes(target);
    const freshCreatedV25 = agentSchemaDefinitions(target);
    for (const reference of [source, fresh, target]) {
      reference.exec(ADD_INTERACTIVE_QUEUE_COLUMN);
      createAgentQueueDomainSchema(reference, true);
    }
    const v26 = [target, fresh, source].map(agentSchemaDefinitions);
    for (const reference of [source, fresh, target]) upgradeAgentQueueBufferSchema(reference);
    const legacyFresh = new Database(":memory:");
    const freshCurrent = new Database(":memory:");
    try {
      createBaseSchema(legacyFresh);
      createAgentSchema(legacyFresh, false, { legacyInputState: true, legacyTrigram: true });
      ensureAnalyticsCollectorIndexes(legacyFresh);
      const v27 = [target, fresh, source, legacyFresh].map(agentSchemaDefinitions);
      for (const reference of [source, fresh, target, legacyFresh]) upgradeAgentInputHistorySchema(reference);
      createBaseSchema(freshCurrent);
      createAgentSchema(freshCurrent, false, { legacyTrigram: true });
      ensureAnalyticsCollectorIndexes(freshCurrent);
      const references = [target, fresh, source, legacyFresh, freshCurrent];
      const v28 = references.map(agentSchemaDefinitions);
      // Use the identical ADD COLUMN statements for creation and migration. Preserve
      // the already accepted inherited SQLite definitions from v23–v28.
      for (const reference of references) reference.exec(ADD_COMPACTION_HISTORY_FIELDS);
      const v29 = references.map(agentSchemaDefinitions);
      for (const reference of references) replaceArchivedTextFtsSchema(reference);
      canonicalAgentSchemas = { v23, v24: [freshV24, upgradedV24],
        v25: [freshCreatedV25, freshV25, upgradedV25],
        v26, v27, v28, v29, v30: references.map(agentSchemaDefinitions), optionalIndexNames };
    } finally { legacyFresh.close(); freshCurrent.close(); }
    return canonicalAgentSchemas;
  } finally { source.close(); fresh.close(); target.close(); }
}

function hasCanonicalAgentSchema(db: Db, version: number) {
  const canonical = getCanonicalAgentSchemas();
  const actual = agentSchemaDefinitions(db);
  const names = new Set(actual.map((object) => object.name));
  const candidates = version === 23 ? [canonical.v23] : version === 24 ? canonical.v24 : version === 25 ? canonical.v25 : version === 26 ? canonical.v26 : version === 27 ? canonical.v27 : version === 28 ? canonical.v28 : version === 29 ? canonical.v29 : canonical.v30;
  const signature = JSON.stringify(actual);
  return candidates.some((expected) => signature === JSON.stringify(expected.filter((object) =>
    !canonical.optionalIndexNames.has(object.name) || names.has(object.name))));
}

function hasLegacySchemaSignature(db: Db, table: string) {
  const signature = LEGACY_AGENT_TABLE_SIGNATURES[table];
  if (!signature) return false;
  const actual = tableColumns(db, table);
  return signature.required.every((column) => actual.includes(column))
    && actual.every((column) => signature.allowed.includes(column));
}

function classifyAgentSchema(db: Db): AgentSchemaClassification {
  if (!hasAgentQueueIndependentSchema(db, canonicalAgentSql)) return "unsupported";
  const allObjects = listAgentSchemaObjects(db);
  const ftsShadows = allObjects.filter((object) => isAgentFtsShadowTable(object.name));
  const objects = allObjects.filter((object) => !isAgentFtsShadowTable(object.name));
  const names = new Set(objects.map((object) => object.name));
  const hasMeta = names.has("agent_schema_meta");

  if (ftsShadows.length > 0 && !names.has("agent_archived_text_fts")) return "unsupported";

  if (hasMeta) {
    if (objects.some((object) => object.type !== "table")) return "unsupported";
    const rows = db.prepare("select id, version from agent_schema_meta").all() as Array<{ id: unknown; version: unknown }>;
    if (rows.length !== 1 || rows[0]?.id !== 1) return "unsupported";
    const version = rows[0]?.version;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 18 || version > AGENT_SCHEMA_VERSION) return "unsupported";
    const expectedTables = version >= 28 ? TARGET_AGENT_TABLES : version >= 26 ? LEGACY_QUEUE_AGENT_TABLES : V25_AGENT_TABLES;
    if (names.size !== expectedTables.size || [...names].some(name => !expectedTables.has(name))) return "unsupported";
    if (version < 23) return "rebuildable";
    if (version >= 26 && AGENT_QUEUE_REQUIRED_INDEPENDENT_TABLES.some(table => !tableExists(db, table))) return "unsupported";
    const columns = version === 23 ? V23_AGENT_TABLE_COLUMNS : version === 24 ? V24_AGENT_TABLE_COLUMNS : version === 25 ? V25_AGENT_TABLE_COLUMNS : version >= 29 ? TARGET_AGENT_TABLE_COLUMNS : V28_AGENT_TABLE_COLUMNS;
    const expectedColumns = [...expectedTables].every((table) =>
      !columns[table] || hasExactColumns(db, table, columns[table]!)
    );
    if (!expectedColumns) return "unsupported";
    // Validate definitions before any live semantic probe can write, even temporarily.
    if (!hasCanonicalAgentSchema(db, version)) return "unsupported";
    if (version !== 23 && !hasSessionVisibilitySemantics(db)) return "unsupported";
    if (!hasCurrentAgentRunConstraintSemantics(db)) return "unsupported";
    return version === 23 ? "upgradeable-v23" : version === 24 ? "upgradeable-v24" : version === 25 ? "upgradeable-v25" : version === 26 ? "upgradeable-v26" : version === 27 ? "upgradeable-v27" : version === 28 ? "upgradeable-v28" : version === 29 ? "upgradeable-v29" : "current";
  }

  if (objects.length === 0) return "clean";
  if (objects.some((object) => object.type !== "table" || !LEGACY_AGENT_TABLES.has(object.name))) return "unsupported";
  if (!names.has("agent_context_item")) return "unsupported";
  if ([...names].some((table) => !hasLegacySchemaSignature(db, table))) return "unsupported";
  return "legacy-unversioned";
}

function clearAndDropAgentDomain(db: Db) {
  // The Tab table belongs to the base domain and is not dropped with Agent tables.
  db.exec("delete from workspace_session_tab_state");
  // 该分支会完整放弃旧 Agent 域，无需先逐行 DELETE。旧版本或中断升级可能
  // 留下引用已缺失父表的外键；调用方会在事务外暂时关闭 foreign_keys，使这里
  // 只依赖已知对象名，而不依赖旧外键图仍然完整。
  for (const table of [...AGENT_DOMAIN_TABLES].reverse()) {
    if (tableExists(db, table)) db.exec(`drop table ${table};`);
  }
}

function assertAgentForeignKeysValid(db: Db) {
  for (const table of TARGET_AGENT_TABLES) {
    if (table === "agent_archived_text_fts" || !tableExists(db, table)) continue;
    const violations = db.prepare(`pragma foreign_key_check("${table}")`).all() as unknown[];
    if (violations.length > 0) {
      throw new Error(`Agent schema foreign key check failed for ${table}.`);
    }
  }
}

function rebuildAgentDomain(db: Db, fileCleanupPending: boolean) {
  if (db.inTransaction) {
    throw new Error("Agent domain rebuild must run outside an active transaction.");
  }
  const foreignKeysEnabled = Number(db.pragma("foreign_keys", { simple: true })) === 1;
  db.pragma("foreign_keys = OFF");
  if (Number(db.pragma("foreign_keys", { simple: true })) !== 0) {
    throw new Error("Agent domain rebuild must run outside an active transaction.");
  }
  try {
    db.transaction(() => {
      clearAndDropAgentDomain(db);
      createAgentSchema(db, fileCleanupPending);
      db.exec(ADD_COMPACTION_HISTORY_FIELDS);
      assertAgentForeignKeysValid(db);
    })();
  } finally {
    db.pragma(`foreign_keys = ${foreignKeysEnabled ? "ON" : "OFF"}`);
  }
}

// Optional source-layout arguments are used only in isolated canonical references;
// production creation always targets the latest schema.
function createAgentSchema(db: Db, fileCleanupPending: boolean, {
  includeSessionVisibility = true, includeModelRequestError = true,
  includeQueue = true, legacyInputState = false, legacyTrigram = false,
}: {
  includeSessionVisibility?: boolean; includeModelRequestError?: boolean;
  includeQueue?: boolean; legacyInputState?: boolean; legacyTrigram?: boolean;
} = {}) {
  db.exec(`
    create table agent_schema_meta (
      id integer primary key check (id = 1),
      version integer not null,
      file_cleanup_pending integer not null default 0 check (file_cleanup_pending in (0, 1)),
      updated_at integer not null
    );

    create table agent_session (
      id text primary key,
      workspace_id text not null,
      title text not null,
      title_manually_set integer not null default 0 check (title_manually_set in (0, 1)),
      kind text not null check (kind in ('primary', 'subtask')),
      head_message_id text,
      context_root_message_id text,
      revision integer not null default 0 check (revision >= 0),
      forked_from_session_id text,
      forked_from_message_id text,
      created_at integer not null,
      updated_at integer not null,
      ${includeSessionVisibility ? `${SESSION_VISIBILITY_COLUMN},` : ""}
      foreign key (workspace_id) references workspaces(id) on delete restrict,
      foreign key (head_message_id) references agent_message(id) on delete restrict,
      foreign key (context_root_message_id) references agent_message(id) on delete restrict
    );
    create index idx_agent_session_workspace_updated on agent_session(workspace_id, updated_at desc);

    create table agent_session_agent_model_override (
      session_id text not null,
      agent_id text not null,
      provider_id text not null,
      model_id text not null,
      updated_at integer not null,
      primary key (session_id, agent_id),
      foreign key (session_id) references agent_session(id) on delete cascade
    );

    create table agent_attachment (
      id text primary key,
      workspace_id text not null,
      storage_key text not null,
      filename text not null check (length(filename) between 1 and 255),
      media_type text not null check (media_type in ('image/png', 'image/jpeg', 'image/webp')),
      byte_size integer not null check (byte_size between 1 and 10485760),
      created_at integer not null,
      unique (workspace_id, storage_key),
      foreign key (workspace_id) references workspaces(id) on delete restrict
    );
    create index idx_agent_attachment_workspace_created on agent_attachment(workspace_id, created_at desc);

    create table agent_run (
      run_id text primary key,
      workspace_id text not null,
      session_id text not null,
      trigger_message_id text,
      agent_id text not null,
      provider_id text not null,
      model_id text not null,
      subtask_depth integer,
      parent_run_id text,
      parent_tool_execution_id text,
      status text not null,
      created_at integer not null,
      updated_at integer not null,
      run_kind text not null default 'user' check (run_kind in ('user', 'manual_compaction', 'subtask')),
      ui_locale text check (ui_locale is null or ui_locale in ('zh-CN', 'en-US')),
      execution_phase text not null default 'work_pending' check (execution_phase in ('work_pending', 'work_in_progress', 'terminal_intent_persisted', 'terminal')),
      intended_terminal_status text check (intended_terminal_status is null or intended_terminal_status in ('completed', 'failed', 'cancelled')),
      intended_terminal_code text check (intended_terminal_code is null or length(intended_terminal_code) between 1 and 80),
      intended_terminal_detail text check (intended_terminal_detail is null or length(intended_terminal_detail) between 1 and 240),
      terminal_result_code text check (terminal_result_code is null or length(terminal_result_code) between 1 and 80),
      terminal_result_detail text check (terminal_result_detail is null or length(terminal_result_detail) between 1 and 240),
      check (
        (status = 'running' and execution_phase in ('work_pending', 'work_in_progress')
          and intended_terminal_status is null and intended_terminal_code is null and intended_terminal_detail is null
          and terminal_result_code is null and terminal_result_detail is null)
        or (status = 'running' and execution_phase = 'terminal_intent_persisted'
          and intended_terminal_status is not null and intended_terminal_code is not null
          and terminal_result_code is null and terminal_result_detail is null)
        or (status in ('completed', 'failed', 'cancelled') and execution_phase = 'terminal'
          and intended_terminal_status is null and intended_terminal_code is null and intended_terminal_detail is null
          and terminal_result_code is not null)
      ),
      foreign key (workspace_id) references workspaces(id) on delete restrict,
      foreign key (session_id) references agent_session(id) on delete cascade,
      foreign key (trigger_message_id) references agent_message(id) on delete restrict,
      foreign key (parent_run_id) references agent_run(run_id) on delete set null,
      foreign key (parent_tool_execution_id) references agent_tool_execution(id) on delete set null
    );
    create unique index idx_agent_run_parent_tool_execution_unique on agent_run(parent_run_id, parent_tool_execution_id) where parent_run_id is not null and parent_tool_execution_id is not null;
    create index idx_agent_run_session_status on agent_run(session_id, status);
    create index idx_agent_run_terminal_recovery on agent_run(workspace_id, session_id, execution_phase) where execution_phase = 'terminal_intent_persisted';

    create table agent_message (
      id text primary key,
      workspace_id text not null,
      previous_message_id text,
      replaces_message_id text,
      retained_from_message_id text,
      depth integer not null check (depth >= 0),
      type text not null check (type in ('user', 'assistant', 'system', 'compaction', 'runtime')),
      status text not null check (status in ('streaming', 'completed', 'failed', 'cancelled', 'superseded')),
      origin_session_id text,
      origin_run_id text,
      updated_revision integer not null check (updated_revision >= 0),
      created_at integer not null,
      updated_at integer not null,
      check (type = 'compaction' or retained_from_message_id is null),
      foreign key (workspace_id) references workspaces(id) on delete restrict,
      foreign key (previous_message_id) references agent_message(id) on delete restrict,
      foreign key (replaces_message_id) references agent_message(id) on delete restrict,
      foreign key (retained_from_message_id) references agent_message(id) on delete restrict,
      foreign key (origin_session_id) references agent_session(id) on delete set null,
      foreign key (origin_run_id) references agent_run(run_id) on delete set null
    );
    create index idx_agent_message_workspace_depth on agent_message(workspace_id, depth);
    create index idx_agent_message_origin_revision on agent_message(origin_session_id, updated_revision);
    create index idx_agent_message_retained_from on agent_message(retained_from_message_id) where retained_from_message_id is not null;

    create table agent_message_part (
      id text primary key,
      message_id text not null,
      position integer not null check (position >= 0),
      type text not null check (type in ('text', 'reasoning', 'image', 'tool_call')),
      text text,
      attachment_id text,
      media_type text,
      filename text,
      tool_name text,
      tool_input_json text,
      provider_tool_call_id text,
      updated_revision integer not null check (updated_revision >= 0),
      created_at integer not null,
      updated_at integer not null,
      provider_replay_json text,
      unique (message_id, position),
      check (
        (type in ('text', 'reasoning') and text is not null and attachment_id is null and media_type is null and filename is null and tool_name is null and tool_input_json is null and provider_tool_call_id is null)
        or (type = 'image' and text is null and attachment_id is not null and media_type is not null and filename is not null and tool_name is null and tool_input_json is null and provider_tool_call_id is null)
        or (type = 'tool_call' and text is null and attachment_id is null and media_type is null and filename is null and tool_name is not null and tool_input_json is not null)
      ),
      foreign key (message_id) references agent_message(id) on delete restrict,
      foreign key (attachment_id) references agent_attachment(id) on delete restrict
    );
    create index idx_agent_part_message_type_position on agent_message_part(message_id, type, position);

    create table agent_tool_execution (
      id text primary key,
      call_part_id text not null unique,
      origin_session_id text,
      origin_run_id text,
      status text not null check (status in ('queued', 'running', 'completed', 'failed', 'cancelled', 'unknown')),
      result_preview text,
      result_truncated integer not null default 0 check (result_truncated in (0, 1)),
      result_artifact_path text,
      structured_result_json text,
      error text,
      updated_revision integer not null check (updated_revision >= 0),
      created_at integer not null,
      updated_at integer not null,
      started_at integer,
      completed_at integer,
      foreign key (call_part_id) references agent_message_part(id) on delete restrict,
      foreign key (origin_session_id) references agent_session(id) on delete set null,
      foreign key (origin_run_id) references agent_run(run_id) on delete set null
    );
    create index idx_agent_tool_execution_origin_revision on agent_tool_execution(origin_session_id, updated_revision);
    create index idx_agent_tool_execution_status_origin on agent_tool_execution(origin_run_id, status);

    create table agent_client_request (
      workspace_id text not null,
      session_id text not null,
      client_request_id text not null,
      message_id text not null,
      run_id text not null,
      created_at integer not null,
      primary key (workspace_id, session_id, client_request_id),
      foreign key (session_id) references agent_session(id) on delete cascade,
      foreign key (message_id) references agent_message(id) on delete restrict,
      foreign key (run_id) references agent_run(run_id) on delete cascade
    );

    create table session_run_state (
      workspace_id text not null,
      session_id text not null,
      status text not null check (status in ('idle', 'running')),
      active_run_id text,
      run_notice_text text not null default '',
      retry_count integer not null default 0 check (retry_count >= 0),
      next_retry_at integer,
      active_assistant_message_id text,
      non_terminal_message_ids_json text not null default '[]',
      non_terminal_tool_execution_ids_json text not null default '[]',
      updated_at integer not null,
      last_response_total_tokens integer check (last_response_total_tokens is null or last_response_total_tokens >= 0),
      ${includeModelRequestError ? `${MODEL_REQUEST_ERROR_COLUMN},` : ""}
      primary key (workspace_id, session_id),
      foreign key (session_id) references agent_session(id) on delete cascade,
      foreign key (active_run_id) references agent_run(run_id) on delete set null,
      foreign key (active_assistant_message_id) references agent_message(id) on delete set null
    );

    create table agent_text_part_fts_map (
      part_id text primary key,
      fts_rowid integer not null unique,
      created_at integer not null,
      foreign key (part_id) references agent_message_part(id) on delete restrict
    );

    create trigger agent_message_previous_workspace_insert
    before insert on agent_message
    when new.previous_message_id is not null
      and not exists (select 1 from agent_message where id = new.previous_message_id and workspace_id = new.workspace_id)
    begin
      select raise(abort, 'agent_message.previous_message_id must reference the same workspace');
    end;

    create trigger agent_message_replaces_workspace_insert
    before insert on agent_message
    when new.replaces_message_id is not null
      and not exists (select 1 from agent_message where id = new.replaces_message_id and workspace_id = new.workspace_id)
    begin
      select raise(abort, 'agent_message.replaces_message_id must reference the same workspace');
    end;

    create trigger agent_message_retained_workspace_insert
    before insert on agent_message
    when new.retained_from_message_id is not null
      and not exists (select 1 from agent_message where id = new.retained_from_message_id and workspace_id = new.workspace_id)
    begin
      select raise(abort, 'agent_message.retained_from_message_id must reference the same workspace');
    end;

    create trigger agent_message_retained_workspace_update
    before update of retained_from_message_id on agent_message
    when new.retained_from_message_id is not null
      and not exists (select 1 from agent_message where id = new.retained_from_message_id and workspace_id = new.workspace_id)
    begin
      select raise(abort, 'agent_message.retained_from_message_id must reference the same workspace');
    end;

    create trigger agent_message_retained_immutable_update
    before update of retained_from_message_id on agent_message
    when old.retained_from_message_id is not new.retained_from_message_id
    begin
      select raise(abort, 'agent_message.retained_from_message_id is immutable');
    end;

    create trigger agent_tool_execution_call_part_insert
    before insert on agent_tool_execution
    when not exists (
      select 1
      from agent_message_part part
      join agent_message message on message.id = part.message_id
      where part.id = new.call_part_id
        and part.type = 'tool_call'
        and (new.origin_session_id is null or exists (
          select 1 from agent_session session where session.id = new.origin_session_id and session.workspace_id = message.workspace_id
        ))
        and (new.origin_run_id is null or exists (
          select 1 from agent_run run where run.run_id = new.origin_run_id and run.workspace_id = message.workspace_id
        ))
    )
    begin
      select raise(abort, 'agent_tool_execution.call_part_id must reference a same-workspace tool_call part');
    end;

    create trigger agent_tool_execution_call_part_update
    before update of call_part_id, origin_session_id, origin_run_id on agent_tool_execution
    when not exists (
      select 1
      from agent_message_part part
      join agent_message message on message.id = part.message_id
      where part.id = new.call_part_id
        and part.type = 'tool_call'
        and (new.origin_session_id is null or exists (
          select 1 from agent_session session where session.id = new.origin_session_id and session.workspace_id = message.workspace_id
        ))
        and (new.origin_run_id is null or exists (
          select 1 from agent_run run where run.run_id = new.origin_run_id and run.workspace_id = message.workspace_id
        ))
    )
    begin
      select raise(abort, 'agent_tool_execution.call_part_id must reference a same-workspace tool_call part');
    end;

    create trigger agent_message_session_head_workspace_update
    before update of head_message_id, context_root_message_id on agent_session
    when (new.head_message_id is not null and not exists (select 1 from agent_message where id = new.head_message_id and workspace_id = new.workspace_id))
      or (new.context_root_message_id is not null and not exists (select 1 from agent_message where id = new.context_root_message_id and workspace_id = new.workspace_id))
    begin
      select raise(abort, 'agent_session message pointers must reference the same workspace');
    end;

    create trigger agent_message_session_head_workspace_insert
    before insert on agent_session
    when (new.head_message_id is not null and not exists (select 1 from agent_message where id = new.head_message_id and workspace_id = new.workspace_id))
      or (new.context_root_message_id is not null and not exists (select 1 from agent_message where id = new.context_root_message_id and workspace_id = new.workspace_id))
    begin
      select raise(abort, 'agent_session message pointers must reference the same workspace');
    end;
  `);

  createArchivedTextFts(db, legacyTrigram);
  if (includeQueue) {
    db.exec(ADD_INTERACTIVE_QUEUE_COLUMN);
    createAgentQueueDomainSchema(db, false, legacyInputState);
  }
  db.prepare(
    "insert into agent_schema_meta (id, version, file_cleanup_pending, updated_at) values (1, ?, ?, ?)"
  ).run(AGENT_SCHEMA_VERSION, fileCleanupPending ? 1 : 0, Date.now());
}

/**
 * 初始化非 Agent 基础表，并在需要时以单事务清空旧 Agent 域后建立目标模型。
 * 文件系统清理由 openDb 在事务提交后完成；失败时 pending 标记保留并在下次启动重试。
 */
function ensureAnalyticsCollectorIndexes(db: Db) {
  // These are additive compatibility indexes for the Analytics child-only
  // read collector. They deliberately do not change AGENT_SCHEMA_VERSION:
  // increasing that version may rebuild the Agent domain and discard user
  // history, which would be disproportionate to an index-only migration.
  // Indexes only make the optional Analytics sidecar more useful. A disk/lock
  // failure here must never turn into an Agent/API availability failure; the
  // child independently checks every index before it starts a collector scan.
  for (const statement of [
    "create index if not exists idx_agent_session_updated_id on agent_session(updated_at, id)",
    "create index if not exists idx_agent_run_updated_run_id on agent_run(updated_at, run_id)",
    "create index if not exists idx_agent_message_updated_id on agent_message(updated_at, id)",
    "create index if not exists idx_agent_tool_execution_updated_id on agent_tool_execution(updated_at, id)"
  ]) {
    try { db.exec(statement); } catch { /* Analytics Collector self-degrades. */ }
  }
}

/** Caller owns the immediate transaction; never invokes the destructive rebuild. */
function upgradeAgentSchemaV23(db: Db) {
  db.exec(ADD_SESSION_VISIBILITY);
  const sessions = db.prepare(`select s.id, s.workspace_id as workspaceId, s.kind, s.created_at as createdAt,
    t.visible, t.updated_at as updatedAt
    from agent_session s left join workspace_session_tab_state t
      on t.session_id = s.id and t.workspace_id = s.workspace_id`).all() as Array<{
        id: string; workspaceId: string; kind: "primary" | "subtask"; createdAt: number;
        visible: number | null; updatedAt: number | null;
      }>;
  // A v23 effective override only differs from its kind default. All other rows,
  // including orphan/cross-Workspace records, must not survive the conversion.
  db.exec("delete from workspace_session_tab_state");
  const insert = db.prepare("insert into workspace_session_tab_state (workspace_id, session_id, visible, updated_at) values (?,?,?,?)");
  for (const session of sessions) {
    const effective = (session.kind === "primary" && session.visible === 0) || (session.kind === "subtask" && session.visible === 1);
    insert.run(session.workspaceId, session.id,
      effective ? session.visible : Number(initialAgentSessionTabVisible(session.kind, "listed")),
      effective ? session.updatedAt : session.createdAt);
  }
  if (!hasCanonicalAgentSchema(db, 24) || !hasSessionVisibilitySemantics(db)) throwUnsupportedAgentSchema();
  const missing = db.prepare(`select 1 from agent_session s left join workspace_session_tab_state t
    on t.workspace_id = s.workspace_id and t.session_id = s.id where t.session_id is null limit 1`).get();
  const counts = db.prepare(`select (select count(*) from agent_session) as sessions,
    (select count(*) from workspace_session_tab_state) as states`).get() as { sessions: number; states: number };
  if (missing || counts.sessions !== counts.states) throwUnsupportedAgentSchema();
  assertAgentForeignKeysValid(db);
  if (db.prepare("pragma foreign_key_check(workspace_session_tab_state)").all().length) throwUnsupportedAgentSchema();
  db.prepare("update agent_schema_meta set version = ?, updated_at = ? where id = 1").run(24, Date.now());
  if (classifyAgentSchema(db) !== "upgradeable-v24") throwUnsupportedAgentSchema();
}

/** Add diagnostics without rebuilding messages, runs, FTS or artifact state. */
function upgradeAgentSchemaV24(db: Db) {
  db.exec(ADD_MODEL_REQUEST_ERROR);
  if (!hasCanonicalAgentSchema(db, 25)) throwUnsupportedAgentSchema();
  assertAgentForeignKeysValid(db);
  db.prepare("update agent_schema_meta set version = ?, updated_at = ? where id = 1").run(25, Date.now());
  if (classifyAgentSchema(db) !== "upgradeable-v25") throwUnsupportedAgentSchema();
}

/** In-place additive queue schema. An interrupted transaction rolls back column, tables and version. */
function upgradeAgentSchemaV25(db: Db) {
  db.exec(ADD_INTERACTIVE_QUEUE_COLUMN);
  createAgentQueueDomainSchema(db, true);
  if (!hasCanonicalAgentSchema(db, 26)) throwUnsupportedAgentSchema();
  assertAgentForeignKeysValid(db);
  db.prepare("update agent_schema_meta set version = ?, updated_at = ? where id = 1").run(26, Date.now());
  if (classifyAgentSchema(db) !== "upgradeable-v26") throwUnsupportedAgentSchema();
}

type ArchiveIndexMigrationReporter = (event: ArchiveIndexMigrationProgress | "failed") => void;

export function initSchema(db: Db, reportArchiveIndexMigration?: ArchiveIndexMigrationReporter): AgentSchemaInitResult {
  const classification = classifyAgentSchema(db);
  if (classification === "unsupported") throwUnsupportedAgentSchema();
  const migrate = classification.startsWith("upgradeable-");
  const foreignKeys = db.pragma("foreign_keys", { simple: true });
  if (migrate && db.inTransaction) throw new Error("Agent schema migration requires its own transaction");
  if (migrate) db.pragma("foreign_keys = OFF");
  try { return initSchemaInternal(db, reportArchiveIndexMigration); }
  finally { if (migrate) db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`); }
}

function initSchemaInternal(db: Db, reportArchiveIndexMigration?: ArchiveIndexMigrationReporter): AgentSchemaInitResult {
  // Reclassify after reserving the writer: a second starter may already have
  // completed the migration since openDb's advisory precheck.
  let migratingArchiveIndex = false;
  const initialize = db.transaction(() => {
    const classification = classifyAgentSchema(db);
    if (classification === "unsupported") throwUnsupportedAgentSchema();
    if (classification !== "current" && !classification.startsWith("upgradeable-")) return { classification };
    migratingArchiveIndex = classification !== "current";
    createBaseSchema(db);
    if (classification === "upgradeable-v23") upgradeAgentSchemaV23(db);
    if (classification === "upgradeable-v23" || classification === "upgradeable-v24") upgradeAgentSchemaV24(db);
    if (classification === "upgradeable-v23" || classification === "upgradeable-v24" || classification === "upgradeable-v25") upgradeAgentSchemaV25(db);
    let archivePartCount: number | undefined;
    if (migratingArchiveIndex) {
      if (classification !== "upgradeable-v29") {
        if (classification !== "upgradeable-v28") {
          if (classification !== "upgradeable-v27") upgradeAgentQueueBufferSchema(db);
          upgradeAgentInputHistorySchema(db);
        }
        db.exec(ADD_COMPACTION_HISTORY_FIELDS);
      }
      replaceArchivedTextFtsSchema(db);
      archivePartCount = backfillArchivedTextFts(db, Date.now(), reportArchiveIndexMigration);
      if (!hasCanonicalAgentSchema(db, AGENT_SCHEMA_VERSION)) throwUnsupportedAgentSchema();
      assertAgentForeignKeysValid(db);
      db.prepare("update agent_schema_meta set version=?,updated_at=? where id=1").run(AGENT_SCHEMA_VERSION, Date.now());
      if (classifyAgentSchema(db) !== "current") throwUnsupportedAgentSchema();
    }
    ensureAnalyticsCollectorIndexes(db);
    const row = db.prepare("select file_cleanup_pending as fileCleanupPending from agent_schema_meta where id = 1").get() as {
      fileCleanupPending: number;
    };
    return { result: { fileCleanupPending: row.fileCleanupPending === 1 }, archivePartCount };
  });
  let checked: ReturnType<typeof initialize>;
  try {
    checked = initialize.immediate();
  } catch (error) {
    if (migratingArchiveIndex) reportArchiveIndexMigration?.("failed");
    throw error;
  }
  if (checked.result) {
    // initSchema rejects an existing transaction for upgrades; immediate() has
    // committed the outer transaction (including the version change) here.
    if (checked.archivePartCount !== undefined) {
      reportArchiveIndexMigration?.({ percent: 100, processed: checked.archivePartCount, total: checked.archivePartCount });
    }
    return checked.result;
  }

  createBaseSchema(db);
  const hadAgentDomain = checked.classification === "legacy-unversioned" || checked.classification === "rebuildable";
  rebuildAgentDomain(db, hadAgentDomain);
  ensureAnalyticsCollectorIndexes(db);
  return { fileCleanupPending: hadAgentDomain };
}

function throwUnsupportedAgentSchema(): never {
  throw new Error("Unsupported Agent schema state. Refusing destructive upgrade.");
}

export function assertAgentSchemaSupported(db: Db) {
  if (classifyAgentSchema(db) === "unsupported") {
    throwUnsupportedAgentSchema();
  }
}

export function isAgentFileCleanupPending(db: Db) {
  if (classifyAgentSchema(db) !== "current") return false;
  const row = db.prepare("select file_cleanup_pending as fileCleanupPending from agent_schema_meta where id = 1").get() as {
    fileCleanupPending: number;
  };
  return row.fileCleanupPending === 1;
}

export function markAgentFileCleanupComplete(db: Db) {
  db.prepare("update agent_schema_meta set file_cleanup_pending = 0, updated_at = ? where id = 1").run(Date.now());
}
