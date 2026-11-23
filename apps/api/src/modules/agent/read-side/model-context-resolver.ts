import { type AgentEffectiveInputPolicy } from "@agent-workbench/shared";
import { readEffectiveInputPolicy } from "../message-queue/interactive-input-binding.store.js";
import type {
  AgentImageMediaType,
  AgentMessage,
  AgentMessagePart,
  AgentMessageRow,
  AgentRunExecutionPhase,
  AgentRunKind,
  AgentToolExecution,
  AgentToolExecutionStatus,
} from "@agent-workbench/shared";
import {
  AgentMessageSchema,
  AgentToolExecutionSchema,
  canStartPrimaryRetainedTail,
  type PrimaryProjectionProfile,
  type PrimaryReplayProjectionDescriptor,
} from "@agent-workbench/shared";
import {
  isLegacyChatReplayWithoutEndpointDigest,
  parseAgentProviderReplay,
  type AgentProviderReplayEnvelope,
} from "@agent-workbench/shared/internal-contracts/agent-api";
import {
  agentReplayProvenance,
  sameAgentReplayProvenance,
  type AgentAssistantProvenance,
} from "@agent-workbench/shared/internal-contracts/agent-provider-provenance";
import type { AgentUiLocale } from "@agent-workbench/shared/internal-contracts/agent-api-session";
import { Value } from "@sinclair/typebox/value";
import { AgentViewImageResultSchema } from "@agent-workbench/shared/internal-contracts/agent-api";
import type { Db } from "../../../infra/db/db.js";
import { agentAttachmentRelativePath } from "../attachments/agent-attachment-paths.js";
import type { RuntimeTranscriptExecution } from "./runtime-transcript-projector.js";

/**
 * 模型上下文的物理来源坐标。它刻意不暴露 Provider wire message，避免调用方
 * 将某一模型的请求对象当作跨 Provider 的持久状态。
 */
export type ResolvedContextBlock = {
  sourceMessageId: string;
  physical: {
    previousMessageId: string | null;
    depth: number;
    originSessionId: string | null;
    originRunId: string | null;
    updatedRevision: number;
  };
  message: AgentMessage;
  toolExecutions: AgentToolExecution[];
  attachments: Array<{
    partId: string;
    attachmentId: string;
    mediaType: AgentImageMediaType;
    filename: string;
    relativePath: string | null;
  }>;
  providerReplay: Array<{ partId: string; envelope: AgentProviderReplayEnvelope }>;
};

export type ResolvedPendingTool = {
  toolExecutionId: string;
  callPartId: string;
  assistantMessageId: string;
  status: "queued" | "running";
  toolName: string;
  toolCallId?: string;
  args: Record<string, unknown>;
};

export type ResolvedRunSnapshot = {
  runId: string;
  triggerMessageId: string | null;
  agentId: string;
  providerId: string;
  modelId: string;
  runKind: AgentRunKind;
  subtaskDepth: number | null;
  executionPhase: AgentRunExecutionPhase;
  uiLocale: AgentUiLocale | null;
};

export type ResolvedModelContext = {
  interactiveInput?: AgentEffectiveInputPolicy;
  workspaceId: string;
  sessionId: string;
  headMessageId: string | null;
  contextRootMessageId: string | null;
  sessionRevision: number;
  historyEpoch: number;
  blocks: ResolvedContextBlock[];
  /** 供现有 provider-neutral transcript projector 使用的同一快照投影。 */
  messages: AgentMessage[];
  executions: RuntimeTranscriptExecution[];
  providerReplayByPartId: Map<string, AgentProviderReplayEnvelope>;
  /** runId 存在时全部来自同一个 deferred read transaction。 */
  run: ResolvedRunSnapshot | null;
  pendingTools: ResolvedPendingTool[];
  pendingAssistantMessageIds: ReadonlySet<string>;
  lastResponseTotalTokens: number | null;
};

type SessionRow = {
  workspaceId: string;
  sessionId: string;
  headMessageId: string | null;
  contextRootMessageId: string | null;
  revision: number;
};

type VersionedSessionRow = SessionRow & { historyEpoch: number };

type MessageRow = AgentMessageRow;
type PartRow = {
  id: string;
  messageId: string;
  position: number;
  type: AgentMessagePart["type"];
  text: string | null;
  attachmentId: string | null;
  mediaType: AgentImageMediaType | null;
  filename: string | null;
  toolName: string | null;
  toolInputJson: string | null;
  providerToolCallId: string | null;
  providerReplayJson: string | null;
  updatedRevision: number;
  createdAt: number;
  updatedAt: number;
};
type ExecutionRow = {
  id: string;
  callPartId: string;
  originSessionId: string | null;
  originRunId: string | null;
  status: AgentToolExecutionStatus;
  resultPreview: string | null;
  resultTruncated: number;
  resultArtifactPath: string | null;
  structuredResultJson: string | null;
  error: string | null;
  updatedRevision: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
};

type RunRow = {
  runId: string;
  workspaceId: string;
  sessionId: string;
  triggerMessageId: string | null;
  agentId: string;
  providerId: string;
  modelId: string;
  runKind: AgentRunKind;
  subtaskDepth: number | null;
  status: string;
  executionPhase: AgentRunExecutionPhase;
  uiLocale: AgentUiLocale | null;
};

type RunStateRow = {
  status: string;
  activeRunId: string | null;
  lastResponseTotalTokens: number | null;
  activeAssistantMessageId: string | null;
};

const SQLITE_IN_BATCH_SIZE = 400;
const MAX_RETAINED_ANCHOR_ANCESTRY_DEPTH = 10_000;
const TERMINAL_TOOL_EXECUTION_STATUSES = new Set<AgentToolExecutionStatus>([
  "completed", "failed", "cancelled", "unknown",
]);

function inBatches<T>(items: readonly T[], size = SQLITE_IN_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}

function parseObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Stored tool input is a database invariant. Treat a corrupt row as unsafe rather than
    // allowing it to silently become an empty tool invocation.
  }
  throw new ModelContextInvariantError("stored tool input is invalid");
}

function parseStructuredResult(value: string | null): unknown | null {
  if (value == null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ModelContextInvariantError("stored tool result is invalid");
  }
}

function toPart(row: PartRow): AgentMessagePart {
  const base = {
    id: row.id,
    messageId: row.messageId,
    position: Number(row.position),
    updatedRevision: Number(row.updatedRevision),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
  switch (row.type) {
    case "text":
      if (row.text == null) throw new ModelContextInvariantError("stored text part is invalid");
      return { ...base, type: "text", text: row.text };
    case "reasoning":
      if (row.text == null) throw new ModelContextInvariantError("stored reasoning part is invalid");
      return { ...base, type: "reasoning", text: row.text };
    case "image":
      if (!row.attachmentId || !row.mediaType || !row.filename) throw new ModelContextInvariantError("stored image part is invalid");
      return { ...base, type: "image", attachmentId: row.attachmentId, mediaType: row.mediaType, filename: row.filename };
    case "tool_call":
      if (!row.toolName || row.toolInputJson == null) throw new ModelContextInvariantError("stored tool call part is invalid");
      return {
        ...base,
        type: "tool_call",
        toolName: row.toolName,
        input: parseObject(row.toolInputJson),
        providerToolCallId: row.providerToolCallId,
      };
    default:
      throw new ModelContextInvariantError("stored message part type is invalid");
  }
}

function toExecution(row: ExecutionRow): AgentToolExecution {
  return {
    id: row.id,
    callPartId: row.callPartId,
    originSessionId: row.originSessionId,
    originRunId: row.originRunId,
    status: row.status,
    resultPreview: row.resultPreview,
    resultTruncated: Number(row.resultTruncated) === 1,
    resultArtifactPath: row.resultArtifactPath,
    structuredResult: parseStructuredResult(row.structuredResultJson),
    error: row.error,
    updatedRevision: Number(row.updatedRevision),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

export function toRuntimeExecution(execution: AgentToolExecution, message: AgentMessage, workspaceId: string): RuntimeTranscriptExecution {
  const call = message.parts.find((part) => part.type === "tool_call" && part.id === execution.callPartId);
  let imageRef: RuntimeTranscriptExecution["imageRef"];
  if (call?.type === "tool_call" && call.toolName === "view_image" && execution.status === "completed") {
    if (!Value.Check(AgentViewImageResultSchema, execution.structuredResult)
      || execution.structuredResult.path !== call.input.path
      || !execution.originRunId || execution.originRunId !== message.originRunId
      || execution.originSessionId !== message.originSessionId || message.workspaceId !== workspaceId) {
      throw new ModelContextInvariantError("stored view_image result does not belong to its tool call");
    }
    imageRef = execution.structuredResult;
  }
  return {
    callPartId: execution.callPartId,
    originRunId: execution.originRunId,
    originSessionId: execution.originSessionId,
    ...(imageRef ? { imageRef } : {}),
    status: execution.status,
    resultPreview: execution.resultPreview,
    error: execution.error,
  };
}

function strictMessage(row: MessageRow, parts: AgentMessagePart[]): AgentMessage {
  const candidate = {
    ...row,
    depth: Number(row.depth),
    updatedRevision: Number(row.updatedRevision),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    parts,
  };
  const normalized = row.type === "compaction"
    ? candidate
    : (() => {
      const { retainedFromMessageId: _retainedFromMessageId, ...ordinary } = candidate;
      return ordinary;
    })();
  if (!Value.Check(AgentMessageSchema, normalized)) {
    throw new ModelContextInvariantError(`stored message ${row.id} violates the strict shared contract`);
  }
  return normalized;
}

/** A corrupt graph/context is never converted into a partial model prompt. */
export class CompactionBoundaryNotClosedError extends Error {}

export class ModelContextInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelContextInvariantError";
  }
}

/** A valid source can have no complete model turn yet; this is not graph corruption. */
export class NoStableContextError extends Error {
  constructor() {
    super("source has no stable model context");
  }
}

/** 可预期的 retained anchor 拒绝；不用于表示损坏的持久化上下文。 */
export class RetainedAnchorValidationError extends ModelContextInvariantError {
  constructor(message: string) {
    super(message);
    this.name = "RetainedAnchorValidationError";
  }
}

function toPrimaryReplayProjectionDescriptor(
  envelope: AgentProviderReplayEnvelope,
): PrimaryReplayProjectionDescriptor | undefined {
  if (envelope.provider.npm !== "@ai-sdk/openai") return undefined;
  const openai = envelope as Extract<AgentProviderReplayEnvelope, { provider: { npm: "@ai-sdk/openai" } }>;
  return {
    adapter: "openai_responses",
    providerId: openai.provider.providerId,
    modelId: openai.provider.model,
    itemType: openai.item.type,
  };
}

export function projectModelContextToPrompt(input: {
  workspaceId: string;
  triggerMessageId: string | null;
  resolved: ResolvedModelContext;
  projector: { projectDetailed(input: {
    workspaceId: string;
    triggerMessageId: string | null;
    runId?: string | null;
    messages: AgentMessage[];
    executions: RuntimeTranscriptExecution[];
    attachmentPaths?: ReadonlyMap<string, string | null>;
    stopBeforeAssistantMessageIds?: ReadonlySet<string>;
    includeEmptyAssistantMessageIds?: ReadonlySet<string>;
    interactiveInput?: AgentEffectiveInputPolicy;
  }): { messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: unknown }>; assistantMessageIndexes: Map<string, number> } };
  /** Pending calls form a transcript boundary and are executed before model invocation. */
  stopBeforeAssistantMessageIds?: ReadonlySet<string>;
  /** Only protected PromptContext may preserve an empty Assistant for replay ordinals. */
  includeReplayOnlyAssistants?: boolean;
}) {
  const replayOnlyAssistantMessageIds = new Set(input.resolved.blocks.flatMap((block) => {
    const message = block.message;
    if (message.type !== "assistant" || message.status !== "completed") return [];
    const hasVisiblePart = message.parts.some((part) =>
      part.type === "tool_call" || (part.type === "text" && part.text.length > 0));
    const hasReasoning = message.parts.some((part) => part.type === "reasoning");
    return !hasVisiblePart && hasReasoning ? [message.id] : [];
  }));
  const projected = input.projector.projectDetailed({
    workspaceId: input.workspaceId,
    triggerMessageId: input.triggerMessageId,
    interactiveInput: input.resolved.interactiveInput,
    runId: input.resolved.run?.runId ?? null,
    attachmentPaths: new Map(input.resolved.blocks.flatMap((block) => block.attachments.map((attachment) => [attachment.partId, attachment.relativePath] as const))),
    messages: input.resolved.messages,
    executions: input.resolved.executions,
    stopBeforeAssistantMessageIds: input.stopBeforeAssistantMessageIds,
    ...(input.includeReplayOnlyAssistants
      ? { includeEmptyAssistantMessageIds: replayOnlyAssistantMessageIds }
      : {}),
  });
  const providerReplay = input.resolved.messages.flatMap((message) => {
    const assistantOrdinal = projected.assistantMessageIndexes.get(message.id);
    if (assistantOrdinal == null || message.type !== "assistant" || message.status !== "completed") return [];
    let visibleIndex = 0;
    const parts: Array<
      | { visibleIndex: number; type: "reasoning"; text: string; providerReplay: AgentProviderReplayEnvelope }
      | { visibleIndex: number; type: "text"; providerReplay: AgentProviderReplayEnvelope }
      | { visibleIndex: number; type: "tool_call"; providerReplay: AgentProviderReplayEnvelope }
    > = [];
    let assistantProvenance: AgentAssistantProvenance | null = null;
    let untrusted = false;
    let replayCapablePartCount = 0;
    for (const part of [...message.parts].sort((left, right) => left.position - right.position)) {
      if (part.type !== "text" && part.type !== "tool_call" && part.type !== "reasoning") continue;
      replayCapablePartCount++;
      const replay = input.resolved.providerReplayByPartId.get(part.id);
      const currentVisibleIndex = visibleIndex;
      // Match RuntimeTranscriptProjector exactly: empty Text is omitted, non-empty Text and
      // ToolCall are visible, while reasoning remains replay-only and consumes no slot.
      if (part.type === "tool_call" || (part.type === "text" && part.text.length > 0)) {
        visibleIndex += 1;
      }
      if (!replay || (part.type === "tool_call" ? replay.item.type !== "function_call" && replay.item.type !== "tool_call" : replay.item.type !== part.type)) {
        untrusted = true;
        continue;
      }
      const identity = agentReplayProvenance(replay);
      if (assistantProvenance && !sameAgentReplayProvenance(assistantProvenance, identity)) untrusted = true;
      assistantProvenance ??= identity;
      if (part.type === "reasoning" && replay.item.type === "reasoning") {
        parts.push({ visibleIndex: currentVisibleIndex, type: "reasoning", text: part.text, providerReplay: replay });
      }
      if (part.type === "text" && part.text.length > 0 && replay.item.type === "text") {
        parts.push({ visibleIndex: currentVisibleIndex, type: "text", providerReplay: replay });
      }
      if (part.type === "tool_call" && (replay.item.type === "function_call" || replay.item.type === "tool_call")) {
        parts.push({ visibleIndex: currentVisibleIndex, type: "tool_call", providerReplay: replay });
      }
    }
    return [{
      assistantOrdinal,
      assistantProvenance: untrusted || replayCapablePartCount === 0 ? null : assistantProvenance,
      // Existing OpenAI replay remains part-based; provenance must not tighten its historical contract.
      parts: untrusted && assistantProvenance?.providerNpm !== "@ai-sdk/openai" ? [] : parts,
    }];
  });
  return { ...projected, providerReplay };
}

export type RetainedAnchorCandidate = Pick<MessageRow, "id" | "workspaceId" | "type" | "status">;

/** The canonical definition of a message eligible to begin a retained original tail. */
export function isLegalRetainedOriginalAnchor(candidate: RetainedAnchorCandidate | undefined, workspaceId: string) {
  return candidate?.workspaceId === workspaceId
    && candidate.type !== "compaction"
    && candidate.type !== "runtime"
    && candidate.status === "completed";
}

/**
 * Shared submission-side anchor validation. It deliberately checks only immutable graph
 * facts; retained-tail block selection stays in the Resolver/Planner and is not duplicated
 * in write-side code.
 */
export function assertRetainedAnchorOnPreviousChain(db: Db, input: {
  workspaceId: string;
  previousMessageId: string;
  retainedFromMessageId: string | null;
}) {
  if (input.retainedFromMessageId == null) return;
  const rows = db.prepare(`
    with recursive legal_source_sequence(id, previous_message_id, workspace_id, type, status, depth, path, missing, cross_workspace, cycle) as (
      select id, previous_message_id, workspace_id, type, status, 0, '|' || id || '|', 0, 0, 0
      from agent_message where id = @previousMessageId and workspace_id = @workspaceId
      union all
      select message.id, message.previous_message_id, message.workspace_id, message.type, message.status,
        legal_source_sequence.depth + 1, legal_source_sequence.path || coalesce(message.id, '<missing>') || '|',
        case when message.id is null then 1 else 0 end,
        case when message.id is not null and message.workspace_id <> @workspaceId then 1 else 0 end,
        case when message.id is not null and instr(legal_source_sequence.path, '|' || message.id || '|') > 0 then 1 else 0 end
      from legal_source_sequence left join agent_message message on legal_source_sequence.previous_message_id = message.id
      where legal_source_sequence.previous_message_id is not null
        and legal_source_sequence.id <> @retainedFromMessageId
        and legal_source_sequence.missing = 0
        and legal_source_sequence.cross_workspace = 0
        and legal_source_sequence.cycle = 0
        and legal_source_sequence.depth < @maxDepth
    )
    select id, workspace_id as workspaceId, type, status, previous_message_id as previousMessageId,
      depth, missing, cross_workspace as crossWorkspace, cycle
    from legal_source_sequence order by depth asc
  `).all({ ...input, maxDepth: MAX_RETAINED_ANCHOR_ANCESTRY_DEPTH }) as Array<RetainedAnchorCandidate & {
    previousMessageId: string | null; depth: number; missing: number; crossWorkspace: number; cycle: number;
  }>;
  const invalid = rows.find((row) => row.missing || row.crossWorkspace || row.cycle);
  if (invalid
    || (!rows.some((row) => row.id === input.retainedFromMessageId)
      && (!rows.length || rows.at(-1)!.previousMessageId !== null))) {
    throw new ModelContextInvariantError("retained anchor ancestry is invalid");
  }
  const anchor = rows.find((row) => row.id === input.retainedFromMessageId);
  if (!isLegalRetainedOriginalAnchor(anchor, input.workspaceId)) {
    throw new ModelContextInvariantError("retained anchor is not a completed non-compaction ancestor");
  }
}

/**
 * The only authority for dynamic model context. Timeline queries intentionally do not use
 * this class: display ancestry, mutation range, and model visibility have different rules.
 */
export class ModelContextResolver {
  constructor(private readonly db: Db) {}

  /** Channel reads use physical recency, but include the current summary's original tail. */
  readChannelContext(session: SessionRow): MessageRow[] {
    const rootId = session.contextRootMessageId;
    if (!rootId) return this.loadPhysicalChain(session, session.workspaceId);
    const root = this.db.prepare(`
      select type, status, retained_from_message_id as retainedFromMessageId
      from agent_message where id = ? and workspace_id = ?
    `).get(rootId, session.workspaceId) as Pick<MessageRow, "type" | "status" | "retainedFromMessageId"> | undefined;
    if (!root || (root.type === "compaction" && root.status !== "completed")) {
      throw new ModelContextInvariantError("invalid channel context root");
    }
    const anchorId = root.type === "compaction" ? root.retainedFromMessageId : null;
    const chain = this.loadPhysicalChain(session, session.workspaceId, anchorId ?? rootId);
    const rootIndex = chain.findIndex((message) => message.id === rootId);
    const summary = chain[rootIndex];
    if (!summary) throw new ModelContextInvariantError("context root is not on the current ancestry branch");
    const retained = summary.type === "compaction" ? this.retainedRange(chain, rootIndex, summary) : [];
    if (retained.length && !isLegalRetainedOriginalAnchor(retained[0], session.workspaceId)) {
      throw new ModelContextInvariantError("retained anchor is not a completed original message");
    }
    return [...this.normalized(retained), ...chain.slice(rootIndex)];
  }

  /**
   * Internal Fork only. The caller owns the immediate transaction and reads the
   * source coordinates inside it. Unlike ordinary projection, this selection must
   * see streaming messages before normalization can erase the stop boundary.
   */
  resolveStableForkBoundary(session: SessionRow, earliestRequiredMessageId: string | null = null): {
    headMessageId: string; contextRootMessageId: string | null;
  } {
    if (!this.db.inTransaction) throw new ModelContextInvariantError("stable selection requires a transaction");
    const chain = this.loadStableForkPhysicalChain(session, earliestRequiredMessageId);
    const rootIndex = session.contextRootMessageId == null
      ? -1 : chain.findIndex((row) => row.id === session.contextRootMessageId);
    if (session.contextRootMessageId != null && rootIndex < 0) {
      throw new ModelContextInvariantError("context root is not on the current branch");
    }
    const root = rootIndex < 0 ? undefined : chain[rootIndex];
    if (root && root.type !== "compaction"
      && (root.type === "runtime" || (root.status !== "completed" && root.status !== "streaming"))) {
      throw new ModelContextInvariantError("ordinary context root is not replayable");
    }
    if (root?.type === "compaction" && root.status !== "completed") {
      throw new ModelContextInvariantError("compaction root is not completed");
    }
    const retained = root?.type === "compaction" ? this.retainedRange(chain, rootIndex, root) : [];
    if (retained.length && !isLegalRetainedOriginalAnchor(retained[0], session.workspaceId)) {
      throw new ModelContextInvariantError("retained anchor is not a completed original message");
    }
    const candidates = root?.type === "compaction" ? chain.slice(rootIndex + 1)
      : chain.slice(Math.max(0, rootIndex));
    const required = [...(root?.type === "compaction" ? [root] : []), ...retained, ...candidates];
    const pendingByMessage = this.loadStableForkToolState(required);

    // A retained interval is mandatory history, not an optional tail: even an
    // excluded failed/runtime message cannot hide an unfinished tool execution.
    for (const row of retained) {
      if (row.status === "streaming" || pendingByMessage(row)) {
        throw new ModelContextInvariantError("retained history is not closed");
      }
    }
    if (retained.length) this.validateStableForkMessages(session, retained);
    const selected: MessageRow[] = root?.type === "compaction" ? [root, ...this.normalized(retained)] : [];
    let boundary = root?.type === "compaction" ? root.id : null;
    for (const row of candidates) {
      // Inspect original candidates in physical order; never pass through an
      // in-progress turn to reach later completed content.
      if (row.type === "runtime" || row.type === "compaction") continue;
      if (row.status === "streaming") {
        pendingByMessage(row);
        this.validateStableForkMessages(session, [row]);
        break;
      }
      if (!isLegalRetainedOriginalAnchor(row, session.workspaceId)) continue;
      if (pendingByMessage(row)) {
        this.validateStableForkMessages(session, [row]);
        break;
      }
      selected.push(row);
      boundary = row.id;
    }
    // Validation/hydration is shared with ordinary model context, retaining Parts,
    // trusted image references and recognizable legacy Provider replay behavior.
    this.validateStableForkMessages(session, selected);
    if (boundary == null) throw new NoStableContextError();
    return { headMessageId: boundary, contextRootMessageId: session.contextRootMessageId };
  }

  private validateStableForkMessages(session: SessionRow, messages: MessageRow[]): void {
    const resolved = this.hydrate(session.workspaceId, session, messages);
    for (const block of resolved.blocks) {
      const positions = block.message.parts.map((part) => part.position);
      if (new Set(positions).size !== positions.length) {
        throw new ModelContextInvariantError("source Parts have duplicate positions");
      }
      if (block.toolExecutions.some((execution) => !Value.Check(AgentToolExecutionSchema, execution))) {
        throw new ModelContextInvariantError("source tool execution violates the shared contract");
      }
    }
  }

  private loadStableForkPhysicalChain(session: SessionRow, earliestRequiredMessageId: string | null): MessageRow[] {
    if (!session.headMessageId) return [];
    const rows = this.db.prepare(`
      with recursive chain(id, previous_message_id, workspace_id, traversal_depth, path, missing, cross_workspace, cycle) as (
        select id, previous_message_id, workspace_id, 0, '|' || id || '|', 0, 0, 0
        from agent_message where id = @headMessageId and workspace_id = @workspaceId
        union all
        select message.id, message.previous_message_id, message.workspace_id, chain.traversal_depth + 1,
          chain.path || coalesce(message.id, '<missing>') || '|',
          case when message.id is null then 1 else 0 end,
          case when message.id is not null and message.workspace_id <> @workspaceId then 1 else 0 end,
          case when message.id is not null and instr(chain.path, '|' || message.id || '|') > 0 then 1 else 0 end
        from chain left join agent_message message on message.id = chain.previous_message_id
        where chain.previous_message_id is not null and chain.missing = 0 and chain.cross_workspace = 0 and chain.cycle = 0
          and chain.traversal_depth < @maxDepth and chain.id is not @earliestRequiredMessageId
      )
      select message.id, message.workspace_id as workspaceId, message.previous_message_id as previousMessageId,
        message.replaces_message_id as replacesMessageId, message.retained_from_message_id as retainedFromMessageId,
        message.depth, message.type, message.status, message.origin_session_id as originSessionId,
        message.origin_run_id as originRunId, message.updated_revision as updatedRevision,
        message.created_at as createdAt, message.updated_at as updatedAt,
        chain.missing, chain.cross_workspace as crossWorkspace, chain.cycle, chain.traversal_depth as traversalDepth
      from chain left join agent_message message on message.id = chain.id order by chain.traversal_depth desc
    `).all({ ...session, maxDepth: MAX_RETAINED_ANCHOR_ANCESTRY_DEPTH, earliestRequiredMessageId }) as Array<MessageRow & {
      missing: number; crossWorkspace: number; cycle: number; traversalDepth: number;
    }>;
    if (!rows.length || rows.some((row) => row.missing || row.crossWorkspace || row.cycle)
      || (earliestRequiredMessageId != null && rows[0]!.id !== earliestRequiredMessageId)
      || (earliestRequiredMessageId == null && rows[0]!.traversalDepth === MAX_RETAINED_ANCHOR_ANCESTRY_DEPTH && rows[0]!.previousMessageId != null)) {
      throw new ModelContextInvariantError("source physical ancestry is invalid");
    }
    return rows.map(({ missing: _missing, crossWorkspace: _crossWorkspace, cycle: _cycle,
      traversalDepth: _traversalDepth, ...row }) => row);
  }

  /** Load bindings in batches, then validate only the required interval/prefix. */
  private loadStableForkToolState(messages: MessageRow[]): (message: MessageRow) => boolean {
    type Binding = {
      messageId: string; callPartId: string; executionId: string | null;
      originSessionId: string | null; originRunId: string | null; status: AgentToolExecutionStatus | null;
    };
    const bindings = inBatches([...new Set(messages.map((row) => row.id))]).flatMap((batch) => this.db.prepare(`
      select part.message_id as messageId, part.id as callPartId, execution.id as executionId,
        execution.origin_session_id as originSessionId, execution.origin_run_id as originRunId, execution.status
      from agent_message_part part left join agent_tool_execution execution on execution.call_part_id = part.id
      where part.type = 'tool_call' and part.message_id in (${batch.map(() => "?").join(",")})
      order by part.message_id, part.position
    `).all(...batch) as Binding[]);
    const byMessage = new Map<string, Binding[]>();
    for (const binding of bindings) {
      const list = byMessage.get(binding.messageId) ?? [];
      list.push(binding);
      byMessage.set(binding.messageId, list);
    }
    return (message) => {
      let pending = false;
      const seen = new Set<string>();
      for (const binding of byMessage.get(message.id) ?? []) {
        if (message.type !== "assistant" || !binding.executionId || seen.has(binding.callPartId)
          || binding.originSessionId !== message.originSessionId || binding.originRunId !== message.originRunId
          || binding.status == null
          || (!TERMINAL_TOOL_EXECUTION_STATUSES.has(binding.status) && binding.status !== "queued" && binding.status !== "running")) {
          throw new ModelContextInvariantError("source tool execution binding is invalid");
        }
        seen.add(binding.callPartId);
        pending ||= binding.status === "queued" || binding.status === "running";
      }
      return pending;
    };
  }

  /**
   * Transaction-aware shared core for retained-tail writes. Callers already owning a write
   * transaction use this directly, so expected coordinates and effective-source selection
   * are checked against one SQLite snapshot without a second ancestry algorithm.
   */
  assertRetainedAnchorInEffectiveOriginalBlocks(input: {
    workspaceId: string;
    sessionId: string;
    expectedHeadMessageId: string | null;
    expectedRevision: number;
    retainedFromMessageId: string | null;
    primaryProfile?: PrimaryProjectionProfile;
    cutoffMessageId?: string;
    requireClosedBoundary?: boolean;
  }) {
    if (input.retainedFromMessageId == null && !input.requireClosedBoundary) return;
    const session = this.readSession(input);
    if (!session
      || session.headMessageId !== input.expectedHeadMessageId
      || Number(session.revision) !== input.expectedRevision) {
      throw new RetainedAnchorValidationError("session coordinates changed before retained anchor validation");
    }
    const chain = this.loadPhysicalChain(session, input.workspaceId);
    if (input.cutoffMessageId != null || input.requireClosedBoundary) {
      const range = this.effectivePhysicalRange(session, chain);
      if (input.cutoffMessageId != null) {
        const cutoff = range.findIndex((message) => message.id === input.cutoffMessageId);
        const anchor = range.findIndex((message) => message.id === input.retainedFromMessageId);
        if (cutoff < 0 || anchor < 0 || anchor > cutoff || range[cutoff]!.status !== "completed") {
          throw new RetainedAnchorValidationError("frozen cutoff and retained anchor are not in the effective ancestry window");
        }
      }
      this.assertClosedCompactionRange(range);
    }
    if (input.retainedFromMessageId == null) return;
    const hydrated = this.hydrate(
      input.workspaceId,
      session,
      this.selectLogicalMessages(session, chain),
    );
    const effectiveOriginalBlocks = hydrated.blocks
      .filter((block) => isLegalRetainedOriginalAnchor(block.message, input.workspaceId));
    const anchorIndex = effectiveOriginalBlocks.findIndex(
      (block) => block.sourceMessageId === input.retainedFromMessageId,
    );
    if (anchorIndex < 0) {
      throw new RetainedAnchorValidationError("retained anchor is not an effective original block");
    }
    const anchor = effectiveOriginalBlocks[anchorIndex]!;
    if (!canStartPrimaryRetainedTail({
      message: anchor.message,
      profile: input.primaryProfile!,
      replayProjectionByPartId: new Map([...hydrated.providerReplayByPartId].flatMap(([partId, envelope]) => {
        const descriptor = toPrimaryReplayProjectionDescriptor(envelope);
        return descriptor ? [[partId, descriptor] as const] : [];
      })),
    })) {
      throw new RetainedAnchorValidationError("retained anchor has no visible primary projection for the current profile");
    }
    // A retained anchor names a whole resolved message block, never a Part. Every block in
    // the suffix must therefore remain legal, and an Assistant ToolCall block is retained
    // only with its one-to-one, terminal ToolExecution set.
    for (const block of effectiveOriginalBlocks.slice(anchorIndex)) {
      if (!isLegalRetainedOriginalAnchor(block.message, input.workspaceId)) {
        throw new RetainedAnchorValidationError("retained anchor does not start a continuous effective suffix");
      }
      const calls = block.message.type === "assistant"
        ? block.message.parts.filter((part) => part.type === "tool_call")
        : [];
      if (calls.length === 0) continue;
      if (block.toolExecutions.length !== calls.length
        || new Set(block.toolExecutions.map((execution) => execution.callPartId)).size !== calls.length
        || block.toolExecutions.some((execution) => !calls.some((call) => call.id === execution.callPartId))) {
        throw new RetainedAnchorValidationError("assistant tool-call block does not have exactly one execution per call");
      }
      if (block.toolExecutions.some((execution) => !TERMINAL_TOOL_EXECUTION_STATUSES.has(execution.status))) {
        throw new RetainedAnchorValidationError("assistant tool-call block has a non-terminal execution");
      }
    }
  }

  resolve(input: { workspaceId: string; sessionId: string; runId?: string }): ResolvedModelContext {
    return this.db.transaction(() => this.resolveCurrent(input, this.readSession(input)))();
  }

  resolveForCompaction(input: {
    workspaceId: string; sessionId: string; runId: string;
    expected?: { headMessageId: string | null; sessionRevision: number };
  }): ResolvedModelContext | { outcome: "stale" | "not_closed" } {
    if (!input.expected) return this.resolve(input);
    const expected = input.expected;
    return this.db.transaction(() => {
      const session = this.readSession(input);
      if (session && (session.headMessageId !== expected.headMessageId || session.revision !== expected.sessionRevision)) {
        return { outcome: "stale" as const };
      }
      try {
        return this.resolveCurrent(input, session, true);
      } catch (error) {
        if (error instanceof CompactionBoundaryNotClosedError) return { outcome: "not_closed" as const };
        throw error;
      }
    })();
  }

  /** 仅供子类在不改变读取语义的前提下观测已建立的 deferred read snapshot。 */
  protected onReadSnapshotEstablished(): void {
    // no-op
  }

  private readSession(input: { workspaceId: string; sessionId: string }) {
    return this.db.prepare(`
      select workspace_id as workspaceId, id as sessionId, head_message_id as headMessageId,
             context_root_message_id as contextRootMessageId, revision, history_epoch as historyEpoch
      from agent_session where workspace_id = @workspaceId and id = @sessionId
    `).get(input) as VersionedSessionRow | undefined;
  }

  private resolveCurrent(input: { workspaceId: string; sessionId: string; runId?: string }, session: VersionedSessionRow | undefined, requireClosed = false): ResolvedModelContext {
    if (!session) throw new ModelContextInvariantError("session not found");

    const runState = this.db.prepare(`
      select status, active_run_id as activeRunId,
             last_response_total_tokens as lastResponseTotalTokens, active_assistant_message_id as activeAssistantMessageId
      from session_run_state
      where workspace_id = @workspaceId and session_id = @sessionId
    `).get(input) as RunStateRow | undefined;
    if (!runState) throw new ModelContextInvariantError("session run state not found");
    this.onReadSnapshotEstablished();

    let run: ResolvedRunSnapshot | null = null;
    if (input.runId != null) {
      const row = this.db.prepare(`
        select run_id as runId, workspace_id as workspaceId, session_id as sessionId,
               trigger_message_id as triggerMessageId, agent_id as agentId,
               provider_id as providerId, model_id as modelId, run_kind as runKind,
               subtask_depth as subtaskDepth, status, execution_phase as executionPhase,
               ui_locale as uiLocale
        from agent_run where run_id = @runId
      `).get({ runId: input.runId }) as RunRow | undefined;
      if (!row || row.workspaceId !== input.workspaceId || row.sessionId !== input.sessionId) {
        throw new ModelContextInvariantError("run does not belong to model context session");
      }
      if (row.status !== "running"
        || (row.executionPhase !== "work_pending" && row.executionPhase !== "work_in_progress")
        || runState.status !== "running"
        || runState.activeRunId !== input.runId) {
        throw new ModelContextInvariantError("run is not the active model context run");
      }
      run = {
        runId: row.runId,
        triggerMessageId: row.triggerMessageId,
        agentId: row.agentId,
        providerId: row.providerId,
        modelId: row.modelId,
        runKind: row.runKind,
        subtaskDepth: row.subtaskDepth == null ? null : Number(row.subtaskDepth),
        executionPhase: row.executionPhase,
        uiLocale: row.uiLocale,
      };
    }

    const chain = this.loadPhysicalChain(session, input.workspaceId);
    if (requireClosed) {
      if (runState.activeAssistantMessageId != null) throw new CompactionBoundaryNotClosedError("active Assistant at compaction boundary");
      this.assertClosedCompactionRange(this.effectivePhysicalRange(session, chain));
    }
    const pendingTools = run ? this.loadPendingTools({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      runId: run.runId,
    }, chain) : [];
    const selected = this.selectLogicalMessages(session, chain);
    const policy = readEffectiveInputPolicy(this.db, input, chain.map(message => message.id));
    const hydrated = this.hydrate(input.workspaceId, session, selected, policy);
    return {
      ...hydrated,
      historyEpoch: session.historyEpoch,
      run,
      pendingTools,
      pendingAssistantMessageIds: new Set(pendingTools.map((tool) => tool.assistantMessageId)),
      lastResponseTotalTokens: runState.lastResponseTotalTokens == null
        ? null
        : Number(runState.lastResponseTotalTokens),
    };
  }

  private loadPendingTools(
    input: { workspaceId: string; sessionId: string; runId: string },
    chain: MessageRow[],
  ): ResolvedPendingTool[] {
    const rows = this.db.prepare(`
      select execution.id as toolExecutionId, execution.call_part_id as callPartId,
             part.message_id as assistantMessageId, part.position, execution.status,
             part.tool_name as toolName, part.provider_tool_call_id as toolCallId,
             part.tool_input_json as toolInputJson
      from agent_tool_execution execution
      join agent_message_part part on part.id = execution.call_part_id
      where execution.origin_session_id = @sessionId
        and execution.origin_run_id = @runId
        and execution.status in ('queued', 'running')
    `).all(input) as Array<{
      toolExecutionId: string;
      callPartId: string;
      assistantMessageId: string;
      position: number;
      status: "queued" | "running";
      toolName: string | null;
      toolCallId: string | null;
      toolInputJson: string | null;
    }>;
    // Same-response executions share a creation time; call order lives in the chain and Part.position.
    const messageOrder = new Map(chain.map((message, index) => [message.id, index]));
    const orderedRows = rows.map((row) => {
      const messagePosition = messageOrder.get(row.assistantMessageId);
      if (messagePosition === undefined) {
        throw new ModelContextInvariantError("pending tool call is not on the current session message chain");
      }
      return { ...row, messagePosition };
    }).sort((left, right) => left.messagePosition - right.messagePosition || left.position - right.position);
    return orderedRows.map((row) => {
      if (!row.toolName) throw new ModelContextInvariantError("pending tool has an invalid call part");
      return {
        toolExecutionId: row.toolExecutionId,
        callPartId: row.callPartId,
        assistantMessageId: row.assistantMessageId,
        status: row.status,
        toolName: row.toolName,
        ...(row.toolCallId ? { toolCallId: row.toolCallId } : {}),
        args: parseObject(row.toolInputJson),
      };
    });
  }

  private loadPhysicalChain(session: SessionRow, workspaceId: string, stopAtMessageId: string | null = null): MessageRow[] {
    if (!session.headMessageId) return [];
    const rows = this.db.prepare(`
      with recursive chain(id, workspace_id, previous_message_id, replaces_message_id, retained_from_message_id, depth, type, status,
                           origin_session_id, origin_run_id, updated_revision, created_at, updated_at) as (
        select id, workspace_id, previous_message_id, replaces_message_id, retained_from_message_id, depth, type, status,
               origin_session_id, origin_run_id, updated_revision, created_at, updated_at
        from agent_message where id = @headMessageId and workspace_id = @workspaceId
        union all
        select message.id, message.workspace_id, message.previous_message_id, message.replaces_message_id, message.retained_from_message_id,
               message.depth, message.type, message.status, message.origin_session_id, message.origin_run_id,
               message.updated_revision, message.created_at, message.updated_at
        from agent_message message join chain on chain.previous_message_id = message.id
        where message.workspace_id = @workspaceId and chain.id is not @stopAtMessageId
      )
      select id, workspace_id as workspaceId, previous_message_id as previousMessageId,
             replaces_message_id as replacesMessageId, retained_from_message_id as retainedFromMessageId,
             depth, type, status, origin_session_id as originSessionId, origin_run_id as originRunId,
             updated_revision as updatedRevision, created_at as createdAt, updated_at as updatedAt
      from chain order by depth asc
    `).all({ headMessageId: session.headMessageId, workspaceId, stopAtMessageId }) as MessageRow[];
    if (!rows.some((row) => row.id === session.headMessageId)) {
      throw new ModelContextInvariantError("session head is not reachable in workspace");
    }
    return rows;
  }

  private selectLogicalMessages(session: SessionRow, chain: MessageRow[]): MessageRow[] {
    if (chain.length === 0) {
      if (session.contextRootMessageId != null) throw new ModelContextInvariantError("empty session has a context root");
      return [];
    }
    if (!session.contextRootMessageId) return this.normalized(chain);
    const rootIndex = chain.findIndex((message) => message.id === session.contextRootMessageId);
    if (rootIndex < 0) throw new ModelContextInvariantError("context root is not on the current ancestry branch");
    const root = chain[rootIndex]!;
    if (root.type !== "compaction") return this.normalized(chain.slice(rootIndex));

    const retained = this.retainedRange(chain, rootIndex, root);
    // S, B, and the messages after S have intentionally different physical ordering.
    const normalizedTail = this.normalized(retained);
    const normalizedAfterSummary = this.normalized(chain.slice(rootIndex + 1));
    return [root, ...normalizedTail, ...normalizedAfterSummary];
  }

  private effectivePhysicalRange(session: SessionRow, chain: MessageRow[]): MessageRow[] {
    if (!session.contextRootMessageId) return chain;
    const rootIndex = chain.findIndex((message) => message.id === session.contextRootMessageId);
    const root = chain[rootIndex];
    if (!root) throw new ModelContextInvariantError("context root is not on the current ancestry branch");
    const retained = root.type === "compaction" ? this.retainedRange(chain, rootIndex, root) : [];
    return [...retained, ...chain.slice(rootIndex)];
  }

  /** Check raw history before projection can hide a streaming or incomplete block. */
  private assertClosedCompactionRange(range: MessageRow[]) {
    if (range.some((row) => row.status === "streaming")) {
      throw new CompactionBoundaryNotClosedError("streaming message at compaction boundary");
    }
    const assistants = new Map(range.filter((row) => row.type === "assistant").map((row) => [row.id, row]));
    for (const ids of inBatches([...assistants.keys()])) {
      const calls = this.db.prepare(`
        select part.message_id as messageId, count(execution.id) as executionCount,
               count(case when execution.status in ('queued', 'running') then 1 end) as pendingCount
        from agent_message_part part left join agent_tool_execution execution on execution.call_part_id = part.id
        where part.type = 'tool_call' and part.message_id in (${ids.map(() => "?").join(",")})
        group by part.id
      `).all(...ids) as { messageId: string; executionCount: number; pendingCount: number }[];
      if (calls.some((call) => call.pendingCount > 0
        || (assistants.get(call.messageId)?.status === "completed" && call.executionCount !== 1))) {
        throw new CompactionBoundaryNotClosedError("unclosed tool-call block at compaction boundary");
      }
    }
  }

  private retainedRange(chain: MessageRow[], rootIndex: number, root: MessageRow): MessageRow[] {
    if (root.retainedFromMessageId == null) return [];
    if (!root.previousMessageId) throw new ModelContextInvariantError("compaction root has no previous message");
    const endIndex = rootIndex - 1;
    if (endIndex < 0 || chain[endIndex]?.id !== root.previousMessageId) {
      throw new ModelContextInvariantError("compaction previous message is not on the current branch");
    }
    const startIndex = chain.findIndex((message) => message.id === root.retainedFromMessageId);
    if (startIndex < 0 || startIndex > endIndex) {
      throw new ModelContextInvariantError("retained anchor is not reachable from compaction predecessor");
    }
    return chain.slice(startIndex, endIndex + 1);
  }

  private normalized(messages: MessageRow[]): MessageRow[] {
    const seen = new Set<string>();
    return messages.filter((message) => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      // A retained old summary would recursively represent history. It is display/archive
      // data only, never a second model summary. The current summary is inserted directly
      // by selectLogicalMessages and never passes through this normalizer.
      return isLegalRetainedOriginalAnchor(message, message.workspaceId);
    });
  }

  private hydrate(workspaceId: string, session: SessionRow, selected: MessageRow[], policy?: AgentEffectiveInputPolicy): Omit<ResolvedModelContext, "historyEpoch"> {
    const interactiveInput = policy ?? readEffectiveInputPolicy(this.db, { workspaceId, sessionId: session.sessionId }, selected.map(message => message.id));
    if (selected.length === 0) {
      return {
        workspaceId,
        sessionId: session.sessionId,
        headMessageId: session.headMessageId,
        contextRootMessageId: session.contextRootMessageId,
        sessionRevision: Number(session.revision),
        blocks: [], messages: [], executions: [], providerReplayByPartId: new Map(),
        run: null,
        pendingTools: [],
        pendingAssistantMessageIds: new Set(),
        lastResponseTotalTokens: null,
      };
    }
    const ids = selected.map((message) => message.id);
    const parts = inBatches(ids).flatMap((batch) => this.db.prepare(`
        select id, message_id as messageId, position, type, text, attachment_id as attachmentId,
               media_type as mediaType, filename, tool_name as toolName, tool_input_json as toolInputJson,
               provider_tool_call_id as providerToolCallId, provider_replay_json as providerReplayJson,
                updated_revision as updatedRevision, created_at as createdAt, updated_at as updatedAt
         from agent_message_part where message_id in (${batch.map(() => "?").join(",")})
         order by message_id asc, position asc
      `).all(...batch) as PartRow[]);
    const partsByMessage = new Map<string, AgentMessagePart[]>();
    const replayByPartId = new Map<string, AgentProviderReplayEnvelope>();
    for (const row of parts) {
      const part = toPart(row);
      const list = partsByMessage.get(row.messageId) ?? [];
      list.push(part);
      partsByMessage.set(row.messageId, list);
      if (row.providerReplayJson != null) {
        const replay = parseAgentProviderReplay(row.providerReplayJson);
        if (!replay) {
          // Early Chat v1 metadata is recognizable but has no endpoint identity.
          // Keep the ordinary part in the transcript; do not claim replay provenance.
          // Everything else (including malformed/unknown-version JSON) stays fatal.
          if (isLegacyChatReplayWithoutEndpointDigest(row.providerReplayJson)) continue;
          throw new ModelContextInvariantError(`stored provider replay for part ${row.id} is invalid`);
        }
        replayByPartId.set(row.id, replay);
      }
    }
    const callPartIds = parts.filter((part) => part.type === "tool_call").map((part) => part.id);
    const executionRows = inBatches(callPartIds).flatMap((batch) => this.db.prepare(`
        select id, call_part_id as callPartId, origin_session_id as originSessionId, origin_run_id as originRunId,
               status, result_preview as resultPreview, result_truncated as resultTruncated,
               result_artifact_path as resultArtifactPath, structured_result_json as structuredResultJson,
                error, updated_revision as updatedRevision, created_at as createdAt, updated_at as updatedAt,
                started_at as startedAt, completed_at as completedAt
         from agent_tool_execution where call_part_id in (${batch.map(() => "?").join(",")})
      `).all(...batch) as ExecutionRow[]);
    const executionsByCall = new Map<string, AgentToolExecution[]>();
    for (const row of executionRows) {
      const executions = executionsByCall.get(row.callPartId) ?? [];
      executions.push(toExecution(row));
      executionsByCall.set(row.callPartId, executions);
    }

    const attachmentIds = [...new Set(parts.flatMap((part) =>
      part.type === "image" && part.attachmentId ? [part.attachmentId] : []
    ))];
    const attachmentRows = inBatches(attachmentIds).flatMap((batch) => this.db.prepare(`
      select id, workspace_id as workspaceId, storage_key as storageKey,
             media_type as mediaType, filename
      from agent_attachment where workspace_id = ? and id in (${batch.map(() => "?").join(",")})
    `).all(workspaceId, ...batch) as Array<{
      id: string; workspaceId: string; storageKey: string; mediaType: AgentImageMediaType; filename: string;
    }>);
    const attachmentById = new Map(attachmentRows.map((row) => [row.id, row]));

    const blocks = selected.map((row) => {
      const message = strictMessage(row, partsByMessage.get(row.id) ?? []);
      const toolExecutions = message.parts
        .filter((part) => part.type === "tool_call")
        .map((part) => {
          const executions = executionsByCall.get(part.id) ?? [];
          if (executions.length !== 1) {
            throw new ModelContextInvariantError(`assistant tool call ${part.id} must have exactly one execution`);
          }
          // Queued/running executions are valid live state. PromptContext supplies their
          // owning Assistant as a stop boundary, so RuntimeTranscriptProjector never emits
          // an incomplete tool-call turn. Keeping the execution in the source preserves a
          // single snapshot for pending-work handling and future compaction planning.
          return executions[0]!;
        });
      const attachments = message.parts.flatMap((part) => {
        if (part.type !== "image") return [];
        const record = attachmentById.get(part.attachmentId);
        let relativePath: string | null = null;
        if (record && record.workspaceId === workspaceId && record.mediaType === part.mediaType && record.filename === part.filename) {
          try {
            relativePath = agentAttachmentRelativePath(record.id, record.storageKey, record.mediaType);
          } catch {
            // Legacy dataDir attachments have no Workspace-relative path. Never guess from filename.
            relativePath = null;
          }
        }
        return [{
          partId: part.id, attachmentId: part.attachmentId,
          mediaType: part.mediaType, filename: part.filename, relativePath,
        }];
      });
      const providerReplay = message.parts.flatMap((part) => {
        const envelope = replayByPartId.get(part.id);
        return envelope ? [{ partId: part.id, envelope }] : [];
      });
      return {
        sourceMessageId: message.id,
        physical: {
          previousMessageId: message.previousMessageId,
          depth: message.depth,
          originSessionId: message.originSessionId,
          originRunId: message.originRunId,
          updatedRevision: message.updatedRevision,
        },
        message,
        toolExecutions,
        attachments,
        providerReplay,
      } satisfies ResolvedContextBlock;
    });
    const messages = blocks.map((block) => block.message);
    const executions = blocks.flatMap((block) => block.toolExecutions.map((execution) => toRuntimeExecution(execution, block.message, workspaceId)));
    return {
      workspaceId,
      sessionId: session.sessionId,
      headMessageId: session.headMessageId,
      contextRootMessageId: session.contextRootMessageId,
      sessionRevision: Number(session.revision),
      blocks,
      messages,
      executions,
      providerReplayByPartId: replayByPartId,
      interactiveInput,
      run: null,
      pendingTools: [],
      pendingAssistantMessageIds: new Set(),
      lastResponseTotalTokens: null,
    };
  }
}
