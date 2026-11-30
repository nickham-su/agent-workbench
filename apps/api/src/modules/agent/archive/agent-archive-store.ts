import { HttpError } from "../../../app/errors.js";
import type { Db } from "../../../infra/db/db.js";
import { toArchiveMatchQuery } from "./agent-archive-index.js";

export { indexEligibleCompletedTextParts, rebuildArchivedTextFts } from "./agent-archive-index.js";

type ArchiveCursor = {
  workspaceId: string;
  sessionId: string;
  contextRootMessageId: string;
  messageId: string;
  messageDepth: number;
  partId: string;
  partPosition: number;
};

type ArchiveRow = {
  partId: string;
  messageId: string;
  messageDepth: number;
  partPosition: number;
  text: string;
};

export type AgentArchiveEntry = {
  partId: string;
  messageId: string;
  messageDepth: number;
  partPosition: number;
  text: string;
  excerpt?: string;
};

export type AgentArchivePage = {
  items: AgentArchiveEntry[];
  nextCursor: string | null;
};

function encodeCursor(cursor: ArchiveCursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function invalidCursor(): never {
  throw new HttpError(400, "invalid archive cursor", "AGENT_ARCHIVE_CURSOR_INVALID");
}

function decodeCursor(raw: string | undefined): ArchiveCursor | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalidCursor();
    const value = parsed as Record<string, unknown>;
    const keys = ["workspaceId", "sessionId", "contextRootMessageId", "messageId", "messageDepth", "partId", "partPosition"];
    if (Object.keys(value).length !== keys.length || keys.some((key) => !(key in value))) return invalidCursor();
    if (["workspaceId", "sessionId", "contextRootMessageId", "messageId", "partId"].some((key) => typeof value[key] !== "string" || !(value[key] as string))) return invalidCursor();
    if (!Number.isSafeInteger(value.messageDepth) || !Number.isSafeInteger(value.partPosition) || (value.messageDepth as number) < 0 || (value.partPosition as number) < 0) return invalidCursor();
    return value as unknown as ArchiveCursor;
  } catch {
    return invalidCursor();
  }
}

function getArchiveBoundary(db: Db, workspaceId: string, sessionId: string) {
  const session = db.prepare(`
    select head_message_id as headMessageId, context_root_message_id as contextRootMessageId
    from agent_session where id = ? and workspace_id = ?
  `).get(sessionId, workspaceId) as { headMessageId: string | null; contextRootMessageId: string | null } | undefined;
  if (!session) throw new HttpError(404, "session not found");
  if (!session.headMessageId || !session.contextRootMessageId) return null;
  const root = db.prepare(`
    select id, previous_message_id as previousMessageId
    from agent_message where id = ? and workspace_id = ?
  `).get(session.contextRootMessageId, workspaceId) as { id: string; previousMessageId: string | null } | undefined;
  if (!root) throw new Error("session context root is invalid");
  return { contextRootMessageId: root.id, archiveHeadMessageId: root.previousMessageId };
}

/** 验证 cursor 既属于当前会话归档祖先链，又完整匹配主表坐标。 */
function validateCursor(db: Db, params: { workspaceId: string; sessionId: string; boundary: NonNullable<ReturnType<typeof getArchiveBoundary>>; cursor: ArchiveCursor | null }) {
  const { cursor } = params;
  if (!cursor) return null;
  if (cursor.workspaceId !== params.workspaceId || cursor.sessionId !== params.sessionId || cursor.contextRootMessageId !== params.boundary.contextRootMessageId) invalidCursor();
  const row = db.prepare(`
    with recursive lineage(id, previous_message_id) as (
      select id, previous_message_id from agent_message where id = ? and workspace_id = ?
      union all
      select parent.id, parent.previous_message_id
      from agent_message parent join lineage child on parent.id = child.previous_message_id
    )
    select message.id as messageId, message.depth as messageDepth, part.id as partId, part.position as partPosition
    from lineage
    join agent_message message on message.id = lineage.id
    join agent_message_part part on part.message_id = message.id
    where message.id = ? and message.workspace_id = ? and part.id = ?
      and part.type = 'text'
      and message.status = 'completed'
      and message.type in ('user', 'assistant', 'system', 'compaction')
  `).get(params.boundary.archiveHeadMessageId, params.workspaceId, cursor.messageId, params.workspaceId, cursor.partId) as {
    messageId: string; messageDepth: number; partId: string; partPosition: number;
  } | undefined;
  if (!row || row.messageId !== cursor.messageId || Number(row.messageDepth) !== cursor.messageDepth || row.partId !== cursor.partId || Number(row.partPosition) !== cursor.partPosition) invalidCursor();
  return cursor;
}

function keysetWhere(cursor: ArchiveCursor | null) {
  if (!cursor) return { sql: "", params: {} };
  return {
    sql: `and (
      message.depth < @cursorDepth
      or (message.depth = @cursorDepth and message.id < @cursorMessageId)
      or (message.depth = @cursorDepth and message.id = @cursorMessageId and part.position < @cursorPartPosition)
      or (message.depth = @cursorDepth and message.id = @cursorMessageId and part.position = @cursorPartPosition and part.id < @cursorPartId)
    )`,
    params: {
      cursorDepth: cursor.messageDepth,
      cursorMessageId: cursor.messageId,
      cursorPartPosition: cursor.partPosition,
      cursorPartId: cursor.partId,
    },
  };
}

function toPage(fetchedRows: ArchiveRow[], limit: number, order: "oldest" | "newest", cursorParams: Pick<ArchiveCursor, "workspaceId" | "sessionId" | "contextRootMessageId">): AgentArchivePage {
  const hasMore = fetchedRows.length > limit;
  const rows = hasMore ? fetchedRows.slice(0, limit) : fetchedRows;
  const next = hasMore ? rows.at(-1) : null;
  const items = order === "oldest" ? [...rows].reverse() : rows;
  return {
    items: items.map((row) => ({ partId: row.partId, messageId: row.messageId, messageDepth: Number(row.messageDepth), partPosition: Number(row.partPosition), text: row.text })),
    nextCursor: next ? encodeCursor({ ...cursorParams, messageId: next.messageId, messageDepth: Number(next.messageDepth), partId: next.partId, partPosition: Number(next.partPosition) }) : null,
  };
}

export function archiveRead(db: Db, input: { workspaceId: string; sessionId: string; cursor?: string; limit?: number }): AgentArchivePage {
  const boundary = getArchiveBoundary(db, input.workspaceId, input.sessionId);
  if (!boundary?.archiveHeadMessageId) return { items: [], nextCursor: null };
  const cursor = validateCursor(db, { ...input, boundary, cursor: decodeCursor(input.cursor) });
  const keyset = keysetWhere(cursor);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
  const fetchLimit = limit + 1;
  const rows = db.prepare(`
    with recursive lineage(id, previous_message_id) as (
      select id, previous_message_id from agent_message where id = @archiveHeadMessageId and workspace_id = @workspaceId
      union all
      select parent.id, parent.previous_message_id from agent_message parent join lineage child on parent.id = child.previous_message_id
    )
    select part.id as partId, message.id as messageId, message.depth as messageDepth, part.position as partPosition, part.text as text
    from lineage join agent_message message on message.id = lineage.id join agent_message_part part on part.message_id = message.id
    where message.workspace_id = @workspaceId and message.status = 'completed' and message.type in ('user','assistant','system','compaction') and part.type = 'text'
    ${keyset.sql}
    order by message.depth desc, message.id desc, part.position desc, part.id desc limit @limit
  `).all({ workspaceId: input.workspaceId, archiveHeadMessageId: boundary.archiveHeadMessageId, limit: fetchLimit, ...keyset.params }) as ArchiveRow[];
  return toPage(rows, limit, "oldest", { workspaceId: input.workspaceId, sessionId: input.sessionId, contextRootMessageId: boundary.contextRootMessageId });
}

function normalizeArchiveSearchQuery(rawQuery: string) {
  const query = rawQuery.trim();
  // 空白或 NUL 是调用参数问题，而不是数据库/FTS 故障。
  if (!query || query.includes("\0")) {
    throw new HttpError(400, "archive search query is invalid", "AGENT_ARCHIVE_QUERY_INVALID");
  }
  return query;
}

export function archiveSearch(db: Db, input: { workspaceId: string; sessionId: string; query: string; cursor?: string; limit?: number }): AgentArchivePage {
  const query = normalizeArchiveSearchQuery(input.query);
  const boundary = getArchiveBoundary(db, input.workspaceId, input.sessionId);
  if (!boundary?.archiveHeadMessageId) return { items: [], nextCursor: null };
  const cursor = validateCursor(db, { ...input, boundary, cursor: decodeCursor(input.cursor) });
  const matchQuery = toArchiveMatchQuery(query);
  if (!matchQuery) return { items: [], nextCursor: null };
  const keyset = keysetWhere(cursor);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
  const fetchLimit = limit + 1;
  // SQLite 的 CROSS JOIN 固定查找顺序，避免每条 FTS 命中都按工作区重复扫描消息。
  const rows = db.prepare(`
    with recursive lineage(id, previous_message_id) as (
      select id, previous_message_id from agent_message where id = @archiveHeadMessageId and workspace_id = @workspaceId
      union all
      select parent.id, parent.previous_message_id from agent_message parent join lineage child on parent.id = child.previous_message_id
    )
    select map.part_id as partId, message.id as messageId, message.depth as messageDepth, part.position as partPosition, part.text as text
    from agent_archived_text_fts
    cross join agent_text_part_fts_map map on map.fts_rowid = agent_archived_text_fts.rowid
    cross join agent_message_part part on part.id = map.part_id
    cross join agent_message message on message.id = part.message_id
    cross join lineage on lineage.id = message.id
    where agent_archived_text_fts match @query and message.workspace_id = @workspaceId
      and message.status = 'completed' and message.type in ('user','assistant','system','compaction') and part.type = 'text'
    ${keyset.sql}
    order by message.depth desc, message.id desc, part.position desc, part.id desc limit @limit
    `).all({ workspaceId: input.workspaceId, archiveHeadMessageId: boundary.archiveHeadMessageId, query: matchQuery, limit: fetchLimit, ...keyset.params }) as ArchiveRow[];
  return toPage(rows, limit, "newest", { workspaceId: input.workspaceId, sessionId: input.sessionId, contextRootMessageId: boundary.contextRootMessageId });
}
