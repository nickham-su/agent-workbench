import type { Db } from "../../../infra/db/db.js";

const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const BACKFILL_BATCH_SIZE = 256;

const TEXT_PARTS_FROM = `
  from agent_message_part part
  join agent_message message on message.id = part.message_id
`;
const ELIGIBLE_TEXT_PART = `part.type = 'text' and message.status = 'completed'
  and message.type in ('user','assistant','system','compaction')`;
const TEXT_PART_COLUMNS = "part.id, part.text, part.position, message.depth";

type IndexablePart = { id: string; text: string; position: number | bigint; depth: number | bigint };
export type ArchiveIndexMigrationProgress = { percent: number; processed: number; total: number };

function segmentText(text: string) {
  const words: string[] = [];
  for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
    if (isWordLike) words.push(segment);
  }
  return words.join(" ");
}

export function toArchiveMatchQuery(query: string) {
  const words = segmentText(query);
  // 整个查询作为一个 FTS5 字面短语；不解释运算符、通配符或列选择器。
  return words ? `"${words.replaceAll('"', '""')}"` : null;
}

export function createArchivedTextFts(db: Db, legacyTrigram = false) {
  db.exec(`create virtual table agent_archived_text_fts using fts5(
    text,
    message_depth unindexed,
    part_position unindexed,
    tokenize = '${legacyTrigram ? "trigram" : "unicode61 remove_diacritics 0"}'
  );`);
}

/** 调用方持有事务；旧表在提交前对其他连接保持可见，失败会还原旧表。 */
export function replaceArchivedTextFtsSchema(db: Db) {
  db.exec("drop table agent_archived_text_fts");
  createArchivedTextFts(db);
}

function preparePartWriter(db: Db, createdAt: number) {
  const insertFts = db.prepare("insert into agent_archived_text_fts (text, message_depth, part_position) values (?, ?, ?)");
  const insertMap = db.prepare("insert into agent_text_part_fts_map (part_id, fts_rowid, created_at) values (?, ?, ?)");
  return (part: IndexablePart) => {
    // 无词的 eligible Part 也保留一行空索引，维持 Part、map 与 FTS 的一一对应。
    const result = insertFts.run(segmentText(part.text), part.depth, part.position);
    insertMap.run(part.id, result.lastInsertRowid, createdAt);
  };
}

/** 在调用方已有的 completed 事务内维护 FTS/map；不能单独提交。 */
export function indexEligibleCompletedTextParts(db: Db, messageId: string, createdAt: number) {
  const parts = db.prepare(`select ${TEXT_PART_COLUMNS} ${TEXT_PARTS_FROM}
    where message.id = ? and ${ELIGIBLE_TEXT_PART} order by part.position, part.id`).all(messageId) as IndexablePart[];
  if (parts.length === 0) return;
  const find = db.prepare("select 1 from agent_text_part_fts_map where part_id = ?");
  const writePart = preparePartWriter(db, createdAt);
  for (const part of parts) {
    if (!find.get(part.id)) writePart(part);
  }
}

/** 调用方持有事务且已清空 FTS；从主表重建映射，不以旧索引或旧映射推断资格。 */
export function backfillArchivedTextFts(db: Db, createdAt: number, onProgress?: (progress: ArchiveIndexMigrationProgress) => void) {
  db.exec("delete from agent_text_part_fts_map");
  const { count: total } = db.prepare(`select count(*) as count ${TEXT_PARTS_FROM} where ${ELIGIBLE_TEXT_PART}`).get() as { count: number };
  const first = db.prepare(`select part.rowid as rowid, ${TEXT_PART_COLUMNS} ${TEXT_PARTS_FROM}
    where ${ELIGIBLE_TEXT_PART} order by part.rowid limit ?`).safeIntegers();
  const after = db.prepare(`select part.rowid as rowid, ${TEXT_PART_COLUMNS} ${TEXT_PARTS_FROM}
    where part.rowid > ? and ${ELIGIBLE_TEXT_PART} order by part.rowid limit ?`).safeIntegers();
  const writePart = preparePartWriter(db, createdAt);
  let processed = 0;
  let nextPercent = 5;
  let rowid: bigint | undefined;
  while (true) {
    const parts = (rowid === undefined ? first.all(BACKFILL_BATCH_SIZE) : after.all(rowid, BACKFILL_BATCH_SIZE)) as (IndexablePart & { rowid: bigint })[];
    if (parts.length === 0) break;
    for (const part of parts) {
      writePart(part);
      processed++;
      if (onProgress) {
        // 每个阈值单独记录；100% 仅由 schema 层在事务提交后记录。
        while (nextPercent < 100 && processed * 100 >= total * nextPercent) {
          onProgress({ percent: nextPercent, processed, total });
          nextPercent += 5;
        }
      }
    }
    rowid = parts.at(-1)!.rowid;
  }

  // 校验每个当前 eligible Part 都通过 map 指向正确的 FTS 坐标；相等的总数
  // 与 map 的唯一约束一起排除不合格的映射、遗漏和孤立的 FTS 行。
  const counts = db.prepare(`select
    (select count(*) from agent_text_part_fts_map) as mapCount,
    (select count(*) from agent_archived_text_fts) as ftsCount`).get() as { mapCount: number; ftsCount: number };
  const missing = db.prepare(`select 1 ${TEXT_PARTS_FROM}
    left join agent_text_part_fts_map map on map.part_id = part.id
    left join agent_archived_text_fts fts on fts.rowid = map.fts_rowid
    where ${ELIGIBLE_TEXT_PART}
      and (fts.rowid is null or fts.message_depth is not message.depth or fts.part_position is not part.position)
    limit 1`).get();
  if (processed !== total || counts.mapCount !== total || counts.ftsCount !== total || missing) {
    throw new Error("Agent archive index coverage check failed.");
  }
  return total;
}

/** 仅用于维护；入口自身原子，失败时保留原有 FTS/map。 */
export function rebuildArchivedTextFts(db: Db, createdAt: number) {
  db.transaction(() => {
    db.exec("delete from agent_archived_text_fts");
    backfillArchivedTextFts(db, createdAt);
  })();
}
