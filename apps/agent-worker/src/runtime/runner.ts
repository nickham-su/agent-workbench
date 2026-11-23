import { AgentRuntimeRetirementNotifier } from "@agent-workbench/shared/node/agent-runtime-retirement";
import { projectEffectiveUserContent, AGENT_QUEUE_INPUT_POLICY_VERSION, primaryProjectionIdentity, primaryProjectionModelId } from "@agent-workbench/shared";
import { buildQueueInputSnapshotView, queueOutputReservation, queueInputSnapshotHash, canonicalQueueInputJson, QueueInputBudgetError, type BudgetImage } from "./queue-input-budget.js";
import { AgentApiEndpoints, type AgentInteractiveInputBinding, type AgentApiPrepareInteractiveInputResponse } from "@agent-workbench/shared/internal-contracts/agent-api";
import { AgentRunStopRegistry, AgentRuntimeStopError } from "@agent-workbench/shared/node/agent-run-stop";
import type { AgentWorkerStopRunsRequest } from "@agent-workbench/shared/internal-contracts/agent-worker";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { clearTimeout as clearNativeTimeout, setTimeout as setNativeTimeout } from "node:timers";
import path from "node:path";
import {
  APICallError,
  UnsupportedFunctionalityError,
  jsonSchema,
  streamText,
  tool,
  type LanguageModel,
  type JSONValue,
  type ModelMessage,
  type StreamTextResult,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createMoonshotAI } from "@ai-sdk/moonshotai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { Value } from "@sinclair/typebox/value";
import { generateSingleCallText } from "@agent-workbench/shared/llm-single-call";
import { parseAiSdkCallSettings } from "@agent-workbench/shared/llm-ai-sdk-call-settings";
import { buildModelRequestError } from "./modelRequestError.js";
import type { AgentModelRequestError } from "@agent-workbench/shared";
import { readSubtaskSourceSessionId } from "./subtaskSource.js";
import { AgentApiClient, ApiConflictError, InternalRpcHttpError, InternalRpcInvalidResponseError, InternalRpcNetworkError, InternalRpcTimeoutError, type ExecutionProfile, type PromptContext } from "./apiClient.js";
import { McpManager } from "./mcpManager.js";
import { AnalyticsSignalProducer } from "./analyticsSignals.js";
import {
  AgentProviderReplayUpdateError,
  assertAgentProviderReplayUpdateCompatible,
  parseAgentProviderReplay,
  serializeAgentProviderReplay,
  type AgentProviderReplayEnvelope,
  type AgentApiFlushAssistantPartsRequest,
  type AgentApiPromptAttachmentRefPart,
  AgentViewImageResultSchema,
  GitToolResultSchema,
  AgentToolResultOutputSchema,
  viewImagePathPreview,
} from "@agent-workbench/shared/internal-contracts/agent-api";
import { PluginRuntimeManager } from "./plugins/runtimeManager.js";
import { ToolRegistry } from "./tools/registry.js";
import { BuiltinToolProvider } from "./tools/providers/builtin.js";
import { LocalPluginToolProvider } from "./tools/providers/local-plugin.js";
import { RemotePluginToolProvider, REMOTE_PLUGIN_TOOLS_ENABLED } from "./tools/providers/remote-plugin.js";
import { McpToolProvider } from "./tools/providers/mcp.js";
import type { ToolExecutionContext } from "./tools/types.js";
import { isMcpToolName, isPluginToolName } from "./tools/types.js";
import { createToolFailureCaptureIfEnabled, extractPartialToolResults, type ToolFailureCapture } from "./toolErrorCapture.js";
import { diagnosticToolArgs, diagnosticToolRequest } from "./gitDiagnostic.js";
import { gitSafeErrorCode, gitSafeErrorText } from "./gitErrors.js";
import type { AgentAttachmentStorage } from "./agentAttachmentStorage.js";
import { formatToolErrorStoreWarning } from "./toolErrorStore.js";
import {
  DefaultProviderConversationStateAdapterRegistry,
} from "./providers/conversation-state/registry.js";
import { finalOpenAiModel } from "./providers/openai-responses-replay.js";
import type {
  ProviderConversationStateAttempt,
  ProviderConversationStateAdapterRegistry,
  ProviderConversationStatePartUpdate,
  ProviderConversationStateToolCallReplay,
} from "./providers/conversation-state/types.js";
import {
  agentReplayProvenance,
  sameAgentReplayProvenance,
} from "@agent-workbench/shared/internal-contracts/agent-provider-provenance";
import {
  projectAssistantDebugRecord,
  serializeAssistantDebugRecord,
} from "./debug/project-assistant-debug-record.js";
import { CompactionExecutor, CompactionNoticeFenceLostError } from "./compaction/executor.js";
import { computeCompactionProfileFingerprint } from "./compaction/planner.js";
import { SessionCompactionSlots } from "./compaction/session-slots.js";
import { MODEL_RETRY_BACKOFF_BASE_MS, computeRetryBackoffMs, normalizeModelRequestMaxRetries, normalizeRetryBackoffMaxMs } from "./retry-backoff.js";
export { computeRetryBackoffMs, normalizeRetryBackoffMaxMs } from "./retry-backoff.js";

function nowMs() {
  return Date.now();
}

function parseIntOrDefault(raw: string | undefined, fallback: number) {
  const parsed = Number.parseInt(String(raw || "").trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

const DEBUG_DUMP_RELATIVE_DIR = path.join(".debug", "agent_message_logs");
const LOOP_MAX_STEPS = parseIntOrDefault(process.env.AWB_AGENT_LOOP_MAX_STEPS, 128);
const LOOP_REPEAT_TOOL_CALL_THRESHOLD = parseIntOrDefault(process.env.AWB_AGENT_LOOP_REPEAT_TOOL_CALL_THRESHOLD, 20);
const CONTROL_WRITE_RETRY_DELAY_MS = 100;
const COMPACTION_NOTICE_TIMEOUT_MS = 1_000;
const EMPTY_RESPONSE_COMPLETE_THRESHOLD = 6;
const REQUEST_PREPARATION_SAMPLE_RATE = 0.1;
const TOOL_OUTPUT_TEXT_MAX_CHARS = Math.max(1_000, parseIntOrDefault(process.env.AWB_TOOL_OUTPUT_TEXT_MAX_CHARS, 8_000));
const TOOL_OUTPUT_TEXT_PREVIEW_CHARS = Math.max(
  500,
  Math.min(TOOL_OUTPUT_TEXT_MAX_CHARS, parseIntOrDefault(process.env.AWB_TOOL_OUTPUT_TEXT_PREVIEW_CHARS, 3_000))
);
const TOOL_ARTIFACT_MAX_CHARS = Math.max(
  TOOL_OUTPUT_TEXT_MAX_CHARS,
  parseIntOrDefault(process.env.AWB_TOOL_ARTIFACT_MAX_CHARS, 200_000)
);
const TOOL_OUTPUT_TEXT_UNTRUNCATED_NAMES = new Set(["subtask"]);
const TOOL_PARALLEL_BATCH_LIMIT = 3;
function newSortableId(prefix: string) {
  const ts = Date.now().toString(36).padStart(10, "0");
  const random = randomBytes(6).toString("hex");
  return `${prefix}_${ts}${random}`;
}

function hasVisibleAssistantText(text: string) {
  return text.trim().length > 0;
}

function shouldStopForMaxSteps(step: number, maxSteps: number) {
  return maxSteps > 0 && step >= Math.max(maxSteps, EMPTY_RESPONSE_COMPLETE_THRESHOLD);
}


function toErrorRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeErrorCode(value: unknown) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[\s.-]+/g, "_");
}

function parseJsonErrorValue(value: string) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

function collectErrorCodes(value: unknown, depth = 0): string[] {
  if (depth > 3) return [];
  if (typeof value === "string") {
    const parsed = parseJsonErrorValue(value);
    return parsed == null ? [] : collectErrorCodes(parsed, depth + 1);
  }
  const record = toErrorRecord(value);
  if (!record) return [];

  const codes = [normalizeErrorCode(record.code), normalizeErrorCode(record.type)].filter(Boolean);
  for (const key of ["error", "data", "details"] as const) {
    codes.push(...collectErrorCodes(record[key], depth + 1));
  }
  return codes;
}

const CONTEXT_LIMIT_ERROR_CODES = new Set([
  "context_length_exceeded",
  "context_limit_exceeded",
  "context_window_exceeded",
  "input_too_long",
  "prompt_too_long",
  "request_too_large"
]);

function safeErrorSummary(error: unknown) {
  const source = toErrorRecord(error);
  const apiCallError = APICallError.isInstance(error) ? error : null;
  // Provider-controlled error names/codes can contain response text or credentials.
  const knownNames = new Set(["Error", "APICallError", "AI_APICallError", "AbortError", "TimeoutError"]);
  const name = error instanceof Error && knownNames.has(error.name) ? error.name : "Error";
  const status = apiCallError?.statusCode
    ?? (typeof source?.statusCode === "number" ? source.statusCode : null)
    ?? (typeof source?.status === "number" ? source.status : null);
  const safeStatus = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const codes = [
    ...collectErrorCodes(apiCallError?.data),
    ...collectErrorCodes(source),
  ];
  const safeCodes = new Set([
    ...CONTEXT_LIMIT_ERROR_CODES,
    "invalid_request_error", "authentication_error", "permission_error",
    "rate_limit_exceeded", "model_not_found", "invalid_api_key",
  ]);
  const safeCode = codes.find((code) => safeCodes.has(code));
  const details = [
    safeStatus == null ? null : `status=${safeStatus}`,
    safeCode ? `code=${safeCode}` : null,
  ].filter((value): value is string => value != null);
  return details.length > 0 ? `${name} (${details.join(", ")})` : name;
}

/** Only trusted SDK error types and numeric HTTP statuses may become public terminal codes. */
function providerFailureTerminalCode(error: unknown): import("@agent-workbench/shared").AgentTerminalResultCode | null {
  if (UnsupportedFunctionalityError.isInstance(error)) return "run_provider_unsupported";
  if (!APICallError.isInstance(error)) return null;
  switch (error.statusCode) {
    case 400: return "run_provider_bad_request";
    case 401: return "run_provider_unauthorized";
    case 404: return "run_provider_not_found";
    default: return null;
  }
}

function toolErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message || error.name || "Error";
  return String(error || "Error");
}

class CompactionCommitPendingError extends Error {}

class CompactionConflictError extends Error {
  constructor(cause?: unknown) {
    super("compaction conflicts with the current run state");
    this.name = "CompactionConflictError";
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

async function sleepMsWithAbort(ms: number, signal: AbortSignal) {
  if (ms <= 0) return !signal.aborted;
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildSubtaskErrorText(params: {
  status: "failed" | "cancelled";
  error: string;
  subtaskSessionId?: string;
  sourceSessionId?: string;
  subtaskResultText?: string;
}) {
  return buildToolText({
    toolName: "subtask",
    status: params.status,
    headers: [
      ["subtask_session_id", params.subtaskSessionId],
      ["source_session_id", params.sourceSessionId !== undefined ? JSON.stringify(params.sourceSessionId) : undefined]
    ],
    body: typeof params.subtaskResultText === "string" ? `${params.error}\n\n${params.subtaskResultText}` : params.error
  });
}

function formatSubtaskStartError(error: unknown, args: Record<string, unknown>) {
  const session = toRecordObject(args.session);
  if (
    error instanceof InternalRpcHttpError
    && error.apiCode === "AGENT_SUBTASK_SESSION_NOT_FOUND"
    && session?.mode === "existing"
  ) {
    return "指定的 existing 子任务会话不存在或已失效。请改用 session.mode=\"new\" 或 \"fork\"，或者提供当前工作区中有效的 subtask sessionId。\n\n错误码：AGENT_SUBTASK_SESSION_NOT_FOUND\nHTTP 状态：404";
  }
  return toolErrorMessage(error);
}

function normalizeToolText(raw: string) {
  return String(raw || "")
    .replace(/\r\n/g, "\n")
    .replace(/\0/g, "");
}

function oneLine(raw: string, maxLen = 240) {
  const compact = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

function stringifyResult(raw: unknown) {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

function buildToolText(params: {
  toolName: string;
  status: string;
  headers?: Array<[string, string | undefined]>;
  body?: string;
}) {
  const lines = [`tool: ${params.toolName}`, `status: ${params.status}`];
  for (const [key, value] of params.headers || []) {
    const normalized = oneLine(String(value || ""), 500);
    if (!normalized) continue;
    lines.push(`${key}: ${normalized}`);
  }
  const body = normalizeToolText(String(params.body || "")).trimEnd();
  if (!body) return lines.join("\n");
  return `${lines.join("\n")}\n\n${body}`;
}

function toIntOrNull(raw: unknown) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.floor(raw);
}

function buildToolSuccessText(params: {
  toolName: string;
  status: "completed";
  args: Record<string, unknown>;
  result: unknown;
  completedAt: number;
}) {
  const resultObj = toRecordObject(params.result);

  if (params.toolName === "view_image") {
    if (!Value.Check(AgentViewImageResultSchema, params.result)) {
      throw new Error("invalid view_image result");
    }
    return viewImagePathPreview(params.result.path);
  }

  const completedAtText = new Date(params.completedAt).toISOString();

  if (params.toolName === "apply_patch") {
    const summary = toRecordObject(resultObj?.summary);
    const body = typeof resultObj?.text === "string" ? resultObj.text : "apply_patch completed";
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [
        ["completed_at", completedAtText],
        ["files", summary && typeof summary.fileCount === "number" ? String(summary.fileCount) : undefined],
        ["additions", summary && typeof summary.additions === "number" ? String(summary.additions) : undefined],
        ["deletions", summary && typeof summary.deletions === "number" ? String(summary.deletions) : undefined]
      ],
      body
    });
  }

  if (params.toolName === "todolist") {
    const summary = toRecordObject(resultObj?.summary);
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [
        ["completed_at", completedAtText],
        ["total", summary && typeof summary.total === "number" ? String(summary.total) : undefined],
        ["pending", summary && typeof summary.pending === "number" ? String(summary.pending) : undefined],
        ["in_progress", summary && typeof summary.inProgress === "number" ? String(summary.inProgress) : undefined],
        ["completed", summary && typeof summary.completed === "number" ? String(summary.completed) : undefined],
        ["cancelled", summary && typeof summary.cancelled === "number" ? String(summary.cancelled) : undefined]
      ],
      body: "Todo list updated."
    });
  }

  if (params.toolName === "subtask") {
    const subtaskSessionId = typeof resultObj?.subtaskSessionId === "string" ? resultObj.subtaskSessionId.trim() : "";
    const resultText = typeof resultObj?.resultText === "string" ? resultObj.resultText : "Subtask finished successfully.";
    const sourceSessionId = readSubtaskSourceSessionId(resultObj);
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [
        ["completed_at", completedAtText],
        ["subtask_session_id", subtaskSessionId || undefined],
        ["source_session_id", sourceSessionId !== undefined ? JSON.stringify(sourceSessionId) : undefined]
      ],
      body: resultText
    });
  }

  if (params.toolName === "scratchpad") {
    const content = typeof resultObj?.content === "string" ? resultObj.content : "";
    const body = content.length > 0 ? "Scratchpad saved" : "Scratchpad saved (empty content)";
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [["completed_at", completedAtText]],
      body
    });
  }

  if (params.toolName === "read") {
    const source = typeof params.args.filePath === "string" ? params.args.filePath : undefined;
    const actualStart = toIntOrNull(resultObj?.actualStart);
    const actualEnd = toIntOrNull(resultObj?.actualEnd);
    const offsetOutOfRange = resultObj?.offsetOutOfRange === true;
    const range =
      offsetOutOfRange
        ? undefined
        : actualStart != null && actualEnd != null && actualEnd >= actualStart
          ? `${actualStart}-${actualEnd}`
          : actualStart != null
            ? String(actualStart)
            : undefined;
    const body = typeof resultObj?.content === "string"
      ? resultObj.content
      : typeof resultObj?.summary === "string"
        ? resultObj.summary
        : stringifyResult(params.result);
    const headers: Array<[string, string | undefined]> = [
      ["completed_at", completedAtText],
      ["source", source]
    ];
    if (range) {
      headers.push(["range", range]);
    }
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers,
      body
    });
  }

  if (params.toolName === "skill") {
    const skillId = typeof resultObj?.skillId === "string" ? resultObj.skillId : (typeof params.args.skillId === "string" ? params.args.skillId : undefined);
    const filePath = typeof resultObj?.filePath === "string" ? resultObj.filePath : (typeof params.args.filePath === "string" ? params.args.filePath : undefined);
    const truncated = resultObj?.truncated === true;
    const content = typeof resultObj?.content === "string" ? resultObj.content : "";
    // V2 根读取承诺保留正文的 CRLF、孤立 CR 与尾部内容；不能复用通用
    // buildToolText() 的换行规范化和 trimEnd()。
    const headers = [
      `tool: ${params.toolName}`,
      `status: ${params.status}`,
      `completed_at: ${completedAtText}`,
      ...(skillId ? [`skill_id: ${skillId}`] : []),
      ...(filePath ? [`file_path: ${filePath}`] : []),
      `truncated: ${truncated ? "true" : "false"}`
    ];
    return content === "" ? headers.join("\n") : `${headers.join("\n")}\n\n${content}`;
  }

  if (params.toolName === "git") {
    if (!Value.Check(GitToolResultSchema, params.result)) throw new Error("invalid git result");
    const result = params.result;
    return buildToolText({
      toolName: "git", status: params.status,
      headers: [
        ["completed_at", completedAtText], ["repo", result.repo],
        ["ok", String(result.ok)], ["exit_code", String(result.exitCode)],
        ["signal", result.signal ?? "null"], ["timed_out", String(result.timedOut)],
        ["cancelled", String(result.cancelled)], ["output_limit_exceeded", String(result.outputLimitExceeded)],
        ["process_stop_confirmed", String(result.processStopConfirmed)],
        ["failure_code", result.failureCode ?? "none"], ["lease_disposition", result.leaseDisposition],
        ["output_redacted", String(result.outputRedacted)], ["duration_ms", String(result.durationMs)],
        ["warnings", result.warnings.length ? result.warnings.join(",") : "none"],
      ],
      body: [result.stdout ? `stdout:\n${result.stdout}` : "", result.stderr ? `stderr:\n${result.stderr}` : "",
        !result.processStopConfirmed ? "Managed group stop is unconfirmed; the lease remains protected and may require maintenance." : "",
        result.leaseDisposition === "release_unconfirmed" ? "Lease cleanup was not confirmed. Do not repeat Git solely to retry cleanup." : "",
      ].filter(Boolean).join("\n\n") || "(no output)",
    });
  }

  if (params.toolName === "bash") {
    const command = typeof resultObj?.command === "string" ? resultObj.command : "";
    const exitCode = toIntOrNull(resultObj?.exitCode);
    const timedOut = resultObj?.timedOut === true;
    const outputLimitExceeded = resultObj?.outputLimitExceeded === true;
    const stdout = typeof resultObj?.stdout === "string" ? resultObj.stdout.trimEnd() : "";
    const stderr = typeof resultObj?.stderr === "string" ? resultObj.stderr.trimEnd() : "";
    const blocks: string[] = [];
    if (stdout) blocks.push(`stdout:\n${stdout}`);
    if (stderr) blocks.push(`stderr:\n${stderr}`);
    const body = blocks.length > 0 ? blocks.join("\n\n") : "(no output)";
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [
        ["completed_at", completedAtText],
        ["command", command || undefined],
        ["exit_code", exitCode == null ? "null" : String(exitCode)],
        ["timed_out", timedOut ? "true" : undefined],
        ["output_limit_exceeded", outputLimitExceeded ? "true" : undefined]
      ],
      body
    });
  }

  if (params.toolName === "write") {
    const target = typeof params.args.filePath === "string" ? params.args.filePath : undefined;
    const body = typeof resultObj?.content === "string"
      ? resultObj.content
      : typeof resultObj?.summary === "string"
        ? resultObj.summary
        : stringifyResult(params.result);
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [
        ["completed_at", completedAtText],
        ["target", target]
      ],
      body
    });
  }

  if (isMcpToolName(params.toolName)) {
    const body = typeof resultObj?.text === "string"
      ? resultObj.text
      : stringifyResult(resultObj?.raw ?? params.result);
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [["completed_at", completedAtText]],
      body
    });
  }

  if (isPluginToolName(params.toolName)) {
    const body = typeof resultObj?.text === "string"
      ? resultObj.text
      : stringifyResult(resultObj?.raw ?? params.result);
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [["completed_at", completedAtText]],
      body
    });
  }

  if (params.toolName === "archive_read" || params.toolName === "archive_search") {
    return buildToolText({
      toolName: params.toolName,
      status: params.status,
      headers: [["completed_at", completedAtText]],
      body: stringifyResult(params.result)
    });
  }

  return buildToolText({
    toolName: params.toolName,
    status: params.status,
    body: stringifyResult(params.result)
  });
}

function buildToolErrorText(params: { toolName: string; status: "failed" | "cancelled"; error: string }) {
  return buildToolText({
    toolName: params.toolName,
    status: params.status,
    body: params.error
  });
}

function isPathInside(rootPath: string, targetPath: string) {
  const normalizedRoot = path.resolve(rootPath);
  const normalizedTarget = path.resolve(targetPath);
  const withSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(withSep);
}

function safePathSegment(input: string) {
  const value = String(input || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_");
  if (!value) return "unknown";
  const maxLen = 120;
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen);
}

async function finalizeToolText(params: {
  workspacePath: string;
  toolExecutionId: string;
  toolName: string;
  text: string;
  /** 兼容既有对抗测试：在 rename 前注入路径替换。 */
  beforeArtifactCommit?: () => Promise<void> | void;
  /** 仅供对抗测试覆盖目录/目标在发布各阶段被替换的路径。 */
  onArtifactWritePhase?: (phase: "before_rename" | "after_rename") => Promise<void> | void;
}) {
  const normalized = normalizeToolText(params.text).trimEnd();
  if (TOOL_OUTPUT_TEXT_UNTRUNCATED_NAMES.has(params.toolName)) {
    return {
      text: normalized,
      textTruncated: false as const,
      textArtifactPath: undefined as string | undefined
    };
  }
  if (normalized.length <= TOOL_OUTPUT_TEXT_MAX_CHARS) {
    return {
      text: normalized,
      textTruncated: false as const,
      textArtifactPath: undefined as string | undefined
    };
  }

  if (!/^[A-Za-z0-9._-]{1,120}$/.test(params.toolExecutionId)) throw new Error("invalid tool execution id for artifact");
  const executionSegment = params.toolExecutionId;

  const relativePath = path.join(
    ".awb",
    "agent",
    "artifacts",
    "by_tool_execution",
    `${executionSegment}.txt`
  );
  const workspaceResolvedPath = path.resolve(params.workspacePath);
  const fullPath = path.resolve(workspaceResolvedPath, relativePath);
  if (!isPathInside(workspaceResolvedPath, fullPath)) {
    throw new Error("artifact path is outside workspace");
  }

  const workspaceRealPath = await fs.realpath(workspaceResolvedPath);
  let parentDirPath = workspaceResolvedPath;
  for (const segment of [".awb", "agent", "artifacts", "by_tool_execution"]) {
    parentDirPath = path.join(parentDirPath, segment);
    const stat = await fs.lstat(parentDirPath).catch(() => null);
    if (!stat) {
      try {
        await fs.mkdir(parentDirPath);
      } catch (err: any) {
        if (!err || err.code !== "EEXIST") {
          throw err;
        }
      }
    } else {
      if (stat.isSymbolicLink()) {
        throw new Error("artifact parent directory symlink is not allowed");
      }
      if (!stat.isDirectory()) {
        throw new Error("artifact parent path must be a directory");
      }
    }
    const parentRealPath = await fs.realpath(parentDirPath);
    if (!isPathInside(workspaceRealPath, parentRealPath)) {
      throw new Error("artifact parent directory is outside workspace");
    }
  }

  const existing = await fs.lstat(fullPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error("artifact target symlink is not allowed");
  }

  const artifactBody =
    normalized.length <= TOOL_ARTIFACT_MAX_CHARS
      ? normalized
      : `${normalized.slice(0, TOOL_ARTIFACT_MAX_CHARS)}\n\n[truncated]`;
  // 以已打开目录的 fd 路径创建临时文件、写入和 rename。所有检查均围绕
  // 同一个目录 inode 与仍打开的文件 inode，防止 pathname/symlink 竞态导致
  // 跟随外部目标或错误报告成功。平台无法提供安全 dirfd 路径时 fail-closed。
  const parentDirectoryHandle = await fs.open(parentDirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  let tempHandle: fs.FileHandle | null = null;
  let tempPath: string | null = null;
  let finalPath: string | null = null;
  let published = false;
  try {
    const fdDirectoryPath = process.platform === "linux"
      ? `/proc/self/fd/${parentDirectoryHandle.fd}`
      : process.platform === "darwin"
        ? `/dev/fd/${parentDirectoryHandle.fd}`
        : null;
    if (!fdDirectoryPath) {
      throw new Error("secure artifact writes require directory fd path support");
    }
    const pinnedParentRealPath = await fs.realpath(fdDirectoryPath);
    if (!isPathInside(workspaceRealPath, pinnedParentRealPath)) {
      throw new Error("artifact parent directory is outside workspace");
    }
    const pinnedParentStat = await fs.stat(fdDirectoryPath);
    const assertCurrentArtifactDirectory = async (phase: string) => {
      const currentParentStat = await fs.stat(parentDirPath);
      const currentParentRealPath = await fs.realpath(parentDirPath);
      if (
        currentParentStat.dev !== pinnedParentStat.dev
        || currentParentStat.ino !== pinnedParentStat.ino
        || !isPathInside(workspaceRealPath, currentParentRealPath)
      ) {
        throw new Error(`artifact parent directory changed during ${phase}`);
      }
    };

    const tempName = `.${executionSegment}.${randomBytes(12).toString("hex")}.tmp`;
    tempPath = path.join(fdDirectoryPath, tempName);
    finalPath = path.join(fdDirectoryPath, `${executionSegment}.txt`);
    tempHandle = await fs.open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await tempHandle.writeFile(artifactBody, { encoding: "utf8" });
    await tempHandle.sync();

    const tempStat = await tempHandle.stat();
    if (!tempStat.isFile()) throw new Error("artifact temp path must be a regular file");
    const tempPathStat = await fs.lstat(tempPath);
    if (
      tempPathStat.isSymbolicLink()
      || !tempPathStat.isFile()
      || tempPathStat.dev !== tempStat.dev
      || tempPathStat.ino !== tempStat.ino
    ) {
      throw new Error("artifact temp path changed during write");
    }
    const assertTempPathStillOwned = async () => {
      const stat = await fs.lstat(tempPath!);
      if (
        stat.isSymbolicLink()
        || !stat.isFile()
        || stat.dev !== tempStat.dev
        || stat.ino !== tempStat.ino
      ) {
        throw new Error("artifact temp path changed before rename");
      }
    };
    const removeOwnedPath = async (candidatePath: string, expected: { dev: number; ino: number }) => {
      const stat = await fs.lstat(candidatePath).catch(() => null);
      if (
        !stat
        || stat.isSymbolicLink()
        || !stat.isFile()
        || stat.dev !== expected.dev
        || stat.ino !== expected.ino
      ) {
        return;
      }
      // unlink 不会解析 symlink；此前还已确认该目录项仍是本次 fd 创建的 inode。
      await fs.unlink(candidatePath).catch(() => undefined);
    };

    await params.beforeArtifactCommit?.();
    await params.onArtifactWritePhase?.("before_rename");
    await assertTempPathStillOwned();
    await assertCurrentArtifactDirectory("pre-rename verification");

    // tempHandle 保持打开直到发布、inode、正文和正式读取路径均验证完成。
    await fs.rename(tempPath, finalPath);
    tempPath = null;
    published = true;
    try {
      await params.onArtifactWritePhase?.("after_rename");
      const finalFdStat = await fs.lstat(finalPath);
      if (
        finalFdStat.isSymbolicLink()
        || !finalFdStat.isFile()
        || finalFdStat.dev !== tempStat.dev
        || finalFdStat.ino !== tempStat.ino
      ) {
        throw new Error("artifact final path changed during publish");
      }
      const formalReadHandle = await fs.open(finalPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const formalReadStat = await formalReadHandle.stat();
        if (
          !formalReadStat.isFile()
          || formalReadStat.dev !== tempStat.dev
          || formalReadStat.ino !== tempStat.ino
          || formalReadStat.size !== Buffer.byteLength(artifactBody, "utf8")
        ) {
          throw new Error("artifact final file does not match published inode");
        }
        const formalBody = await formalReadHandle.readFile({ encoding: "utf8" });
        if (formalBody !== artifactBody) throw new Error("artifact final file content does not match publish body");
      } finally {
        await formalReadHandle.close();
      }
      await assertCurrentArtifactDirectory("post-publish verification");
      const formalPathStat = await fs.lstat(fullPath);
      if (
        formalPathStat.isSymbolicLink()
        || !formalPathStat.isFile()
        || formalPathStat.dev !== tempStat.dev
        || formalPathStat.ino !== tempStat.ino
      ) {
        throw new Error("artifact formal read path does not match published inode");
      }
    } catch (error) {
      // fdDirectoryPath 仍锚定原目录。仅移除仍等于本次 temp fd 的目录项，绝不删除
      // 被并发进程替换的未知文件；父目录移动/替换时绝不报告成功。
      await removeOwnedPath(finalPath, tempStat);
      published = false;
      throw error;
    }
  } finally {
    if (tempPath && tempHandle) {
      const tempStat = await tempHandle.stat().catch(() => null);
      if (tempStat) {
        const current = await fs.lstat(tempPath).catch(() => null);
        if (current?.isFile() && !current.isSymbolicLink() && current.dev === tempStat.dev && current.ino === tempStat.ino) {
          await fs.unlink(tempPath).catch(() => undefined);
        }
      }
    }
    if (published && finalPath) {
      // 成功路径保留 artifact；此分支只为明确 final 由本函数负责发布。
    }
    if (tempHandle) await tempHandle.close().catch(() => undefined);
    await parentDirectoryHandle.close();
  }
  // 成功返回后，同 UID 的其他进程仍可任意修改 Workspace 文件；这是常规文件系统
  // 权限模型无法在返回后继续防御的边界。返回前已验证正式读取路径指向本 Worker inode。


  const preview = normalized.slice(0, TOOL_OUTPUT_TEXT_PREVIEW_CHARS).trimEnd();
  const text = `${preview}\n\n[truncated]\nartifact: ${relativePath}`.trim();
  return {
    text,
    textTruncated: true as const,
    textArtifactPath: relativePath
  };
}

type QueuedRun = {
  runtimeInstanceId?: string;
  workspaceId: string;
  sessionId: string;
  runId: string;
  runKind?: "user" | "manual_compaction" | "subtask";
  inputText?: string;
  resumeAssistantMessageId?: string | null;
  /** 恢复 continuation 只能在首次真实模型调用前消费一次。 */
  recoveryContinuation?: { messageId: string | null };
  workspacePath: string;
  workspaceRepoDirNames: string[];
};

const STRUCTURED_RESULT_TOOL_NAMES = new Set(["apply_patch", "todolist", "subtask", "write", "scratchpad", "view_image", "git"]);

type PendingTool = {
  toolExecutionId: string;
  callPartId: string;
  assistantMessageId: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
};

type ToolCall = {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
  callPartId: string;
};

type ProviderReplayFor<T extends AgentProviderReplayEnvelope["item"]["type"]> = AgentProviderReplayEnvelope & {
  item: Extract<AgentProviderReplayEnvelope["item"], { type: T }>;
};

/** Provider stream 的有序转录状态；已切换类型的文本不可回填到早期 Part。 */
type StreamingAssistantPart =
  | { id: string; position: number; type: "text"; text: string; providerReplay?: ProviderReplayFor<"text"> }
  | { id: string; position: number; type: "reasoning"; text: string; providerReplay?: ProviderReplayFor<"reasoning"> }
  | {
    id: string; position: number; type: "tool_call"; toolName: string;
    input: Record<string, unknown>; providerToolCallId: string | null; toolCall: ToolCall;
    providerReplay?: ProviderReplayFor<"function_call" | "tool_call">;
  };

type ProviderReplayPartUpdate = ProviderConversationStatePartUpdate;

type RuntimeToolSet = ToolSet;
type RuntimeStreamChunk = TextStreamPart<RuntimeToolSet>;
type RuntimeStreamResult = Pick<StreamTextResult<RuntimeToolSet, never>,
  "fullStream" | "reasoningText" | "usage" | "totalUsage" | "response">;
type RuntimeStreamRequest = Parameters<typeof streamText<RuntimeToolSet>>[0];
type RuntimeStreamText = (request: RuntimeStreamRequest) => RuntimeStreamResult;

type ProviderToolCallReplay = ProviderConversationStateToolCallReplay;

type ToolExecutionBatch = {
  mode: "parallel" | "serial";
  tools: PendingTool[];
};

function isAbortLikeError(err: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return true;
  const record = toErrorRecord(err);
  const error = err instanceof Error ? err : null;
  const name = error?.name
    || (typeof record?.name === "string" ? record.name : "");
  const code = typeof record?.code === "string" ? record.code : "";
  // Run-level cancellation may be typed by a provider; diagnostic text is not a control signal.
  return name === "AbortError"
    || code === "ABORT_ERR";
}

export class FencedWriteIgnoredError extends Error {
  constructor(operation: string) {
    super(`fenced write ignored: ${operation}`);
    this.name = "FencedWriteIgnoredError";
  }
}

export class FencedWriteMissingError extends Error {
  constructor(operation: string) {
    super(`fenced write missing: ${operation}`);
    this.name = "FencedWriteMissingError";
  }
}

export class ControlWritePermanentError extends Error {
  constructor(readonly operation: string, cause: unknown) {
    super(`control write permanently failed: ${operation}`);
    this.name = "ControlWritePermanentError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

// The terminal Assistant request may have committed its intent even if the
// Worker never received the response. Do not infer a new terminal tuple.
class TerminalAssistantOutcomeUncertainError extends Error {
  constructor() {
    super("terminal Assistant completion outcome uncertain");
  }
}

export class ControlReadPermanentError extends Error {
  constructor(readonly operation: string, cause: unknown) {
    super(`control read permanently failed: ${operation}`);
    this.name = "ControlReadPermanentError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

function isRetryableControlWriteError(error: unknown) {
  if (error instanceof InternalRpcTimeoutError || error instanceof InternalRpcNetworkError) return true;
  if (!(error instanceof InternalRpcHttpError)) return false;
  return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
}

function isRetryableTerminalControlError(error: unknown) {
  return error instanceof InternalRpcTimeoutError
    || error instanceof InternalRpcNetworkError
    || (error instanceof InternalRpcHttpError && [502, 503, 504].includes(error.status));
}

function assertFencedWriteUpdated(operation: string, response: { result: "updated" | "ignored" | "missing" } | undefined) {
  // 真实 AgentApiClient 对 fenced response 做 schema 校验，生产路径只会得到三种合法结果。
  // 兼容尚未迁移的测试替身：它们返回旧 writeback payload，但不代表真实 fenced 成功。
  if (!response || typeof response.result !== "string") return;
  if (response.result === "updated") return;
  if (response.result === "ignored") throw new FencedWriteIgnoredError(operation);
  throw new FencedWriteMissingError(operation);
}

const EMPTY_PROMPT_CONTEXT: PromptContext = {
  headMessageId: null,
  sessionRevision: 0,
  historyEpoch: 0,
  system: "",
  messages: [],
  tools: [],
  pendingTools: [],
  lastResponseTotalTokens: null,
  uiLocale: null,
  workspaceRepoNames: [],
  externalSkills: []
};

function isSafeObjectKey(raw: string) {
  if (!raw) return false;
  return raw !== "__proto__" && raw !== "prototype" && raw !== "constructor";
}

function toRecordObject(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function toJsonValue(raw: unknown): JSONValue | undefined {
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (Array.isArray(raw)) {
    const values: JSONValue[] = [];
    for (const item of raw) {
      const value = toJsonValue(item);
      if (value === undefined) return undefined;
      values.push(value);
    }
    return values;
  }
  const source = toRecordObject(raw);
  if (!source) return undefined;
  const result: Record<string, JSONValue> = {};
  for (const [key, item] of Object.entries(source)) {
    const value = toJsonValue(item);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function providerOptionsKeyByNpm(npm: ExecutionProfile["provider"]["npm"]) {
  if (npm === "@ai-sdk/openai-compatible") return "openaiCompatible";
  if (npm === "@ai-sdk/moonshotai") return "moonshotai";
  if (npm === "@ai-sdk/deepseek") return "deepseek";
  return npm === "@ai-sdk/anthropic" ? "anthropic" : "openai";
}

function buildModelRuntimeOptions(profile: ExecutionProfile) {
  const source = toRecordObject(profile.model.options) ?? {};
  const aiSdk = parseAiSdkCallSettings(source.aiSdk);

  if (aiSdk.maxOutputTokens === undefined && source.maxOutputTokens !== undefined) {
    aiSdk.maxOutputTokens = parseAiSdkCallSettings({ maxOutputTokens: source.maxOutputTokens }).maxOutputTokens;
  }

  const providerOptionsByKey = toRecordObject(source.providerOptionsByKey) ?? {};
  const providerKey = providerOptionsKeyByNpm(profile.provider.npm);
  const providerFromMap = toRecordObject(providerOptionsByKey[providerKey]);
  const providerOptions: Record<string, unknown> = {};
  if (providerFromMap) {
    for (const [rawKey, value] of Object.entries(providerFromMap)) {
      const key = rawKey.trim();
      if (!isSafeObjectKey(key)) continue;
      providerOptions[key] = value;
    }
  }

  if (Object.keys(providerOptions).length === 0) {
    for (const [rawKey, value] of Object.entries(source)) {
      const key = rawKey.trim();
      if (!isSafeObjectKey(key)) continue;
      if (key === "aiSdk" || key === "providerOptionsByKey" || key === "maxOutputTokens") continue;
      providerOptions[key] = value;
    }
  }

  return {
    aiSdk,
    providerOptions,
    providerKey
  };
}

function hasValidPromptCacheKey(providerOptions: Record<string, unknown>) {
  const value = providerOptions.promptCacheKey;
  return typeof value === "string" && value.trim().length > 0;
}

function buildProviderOptionsWithPromptCacheKey(params: {
  providerNpm: ExecutionProfile["provider"]["npm"];
  sessionId: string;
  providerOptions: Record<string, unknown>;
}) {
  if (params.providerNpm !== "@ai-sdk/openai") return params.providerOptions;
  if (hasValidPromptCacheKey(params.providerOptions)) return params.providerOptions;

  return {
    ...params.providerOptions,
    promptCacheKey: `awb:${params.sessionId}`
  };
}

function createLanguageModel(profile: ExecutionProfile) {
  const providerModelId = primaryProjectionModelId(profile);

  if (profile.provider.npm === "@ai-sdk/openai") {
    const sdk = createOpenAI({
      apiKey: profile.provider.options.apiKey,
      baseURL: profile.provider.options.baseURL
    });
    return sdk.responses(providerModelId);
  }

  if (profile.provider.npm === "@ai-sdk/openai-compatible") {
    const sdk = createOpenAICompatible({
      name: profile.provider.id,
      apiKey: profile.provider.options.apiKey,
      includeUsage: true,
      baseURL: profile.provider.options.baseURL
    });
    return sdk.chatModel(providerModelId);
  }

  if (profile.provider.npm === "@ai-sdk/moonshotai") {
    const sdk = createMoonshotAI({
      apiKey: profile.provider.options.apiKey,
      ...(profile.provider.options.baseURL?.trim() ? { baseURL: profile.provider.options.baseURL.trim() } : {})
    });
    return sdk.chatModel(providerModelId);
  }

  if (profile.provider.npm === "@ai-sdk/deepseek") {
    const sdk = createDeepSeek({
      apiKey: profile.provider.options.apiKey,
      ...(profile.provider.options.baseURL?.trim() ? { baseURL: profile.provider.options.baseURL.trim() } : {})
    });
    return sdk.chat(providerModelId);
  }

  if (profile.provider.npm === "@ai-sdk/anthropic") {
    const sdk = createAnthropic({
      apiKey: profile.provider.options.apiKey,
      baseURL: profile.provider.options.baseURL
    });
    return sdk(providerModelId);
  }

  throw new Error(`unsupported provider npm: ${profile.provider.npm}`);
}

function isSensitiveKey(rawKey: string) {
  const key = rawKey.replace(/[_-]/g, "").toLowerCase();
  return (
    key === "authorization" ||
    key === "apikey" ||
    key === "encryptedcontent" ||
    key === "reasoningencryptedcontent" ||
    key === "providerreplay" ||
    key === "providerreplayjson" ||
    key.includes("token") ||
    key.includes("secret") ||
    key.includes("password")
  );
}

function sanitizeForDebugDump(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForDebugDump(item));
  }
  if (typeof value === "string") {
    const parsed = parseJsonErrorValue(value);
    if (parsed != null) return JSON.stringify(sanitizeForDebugDump(parsed));
    return value
      .replace(/("?(?:encrypted_content|encryptedContent|reasoningEncryptedContent|provider_replay_json|providerReplay)"?\s*[:=]\s*)"[^"\r\n]*"/gi, "$1\"***\"")
      .replace(/((?:encrypted_content|encryptedContent|reasoningEncryptedContent|provider_replay_json|providerReplay)\s*[:=]\s*)[^,}\]\s]+/gi, "$1***");
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  if (value instanceof Error) {
    return { name: value.name || "Error", summary: safeErrorSummary(value) };
  }

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    if (isSensitiveKey(key)) {
      result[key] = "***";
      continue;
    }
    result[key] = sanitizeForDebugDump(item);
  }
  return result;
}

async function writeItemLog(params: {
  logger: Pick<Console, "warn">;
  workspacePath: string;
  kind: "assistant" | "tool";
  recordId?: string;
  payload: unknown;
  force?: boolean;
}) {
  if (process.env.AWB_AGENT_DEBUG_DUMP !== "1" && !params.force) return;
  const dirPath = path.join(params.workspacePath, DEBUG_DUMP_RELATIVE_DIR, params.kind);
  const filePath = path.join(dirPath, `${safePathSegment(params.recordId ?? "unknown")}.log`);
  try {
    await fs.mkdir(dirPath, { recursive: true });
    const payload = params.kind === "assistant"
      ? serializeAssistantDebugRecord(params.payload)
      : JSON.stringify(sanitizeForDebugDump(params.payload), null, 2);
    await fs.writeFile(filePath, payload, "utf8");
  } catch (err) {
    params.logger.warn(`[agent-worker] write item log failed: ${safeErrorSummary(err)}`);
  }
}

async function writeAssistantDebugRecord(params: {
  logger: Pick<Console, "warn">;
  workspacePath: string;
  recordId?: string;
  input: Parameters<typeof projectAssistantDebugRecord>[0];
  force?: boolean;
}) {
  await writeItemLog({
    logger: params.logger,
    workspacePath: params.workspacePath,
    kind: "assistant",
    recordId: params.recordId,
    payload: projectAssistantDebugRecord(params.input),
    // 投影或写盘失败只能影响本地调试信息，绝不能改变 Provider 请求、flush 或完成语义。
    force: params.force,
  });
}

function normalizeToolName(raw: unknown, available: Set<string>): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (!available.has(value)) return null;
  return value;
}

function normalizeToolArgs(raw: unknown) {
  const value = toRecordObject(raw);
  return value ?? {};
}

function toolSignature(toolName: string, args: Record<string, unknown>) {
  return `${toolName}:${JSON.stringify(args)}`;
}

function isSubtaskTool(toolName: string) {
  return toolName === "subtask";
}

function isConcurrentExecutionTool(toolName: string) {
  return toolName === "bash" || toolName === "subtask";
}

function extractTotalTokens(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number" || typeof raw === "string") return validTokenCount(raw);
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;

  const direct =
    validTokenCount(usage.totalTokens) ??
    validTokenCount(usage.total_tokens) ??
    validTokenCount(usage.total);
  if (direct != null) return direct;

  const input =
    validTokenCount(usage.inputTokens) ??
    validTokenCount(usage.promptTokens) ??
    validTokenCount(usage.input_tokens) ??
    validTokenCount(usage.prompt_tokens);
  const output =
    validTokenCount(usage.outputTokens) ??
    validTokenCount(usage.completionTokens) ??
    validTokenCount(usage.output_tokens) ??
    validTokenCount(usage.completion_tokens);
  if (input != null && output != null) {
    const total = input + output;
    return Number.isSafeInteger(total) ? total : null;
  }

  return null;
}

type AnalyticsUsage = { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null; totalSource: "reported" | "derived" | "unavailable"; cacheReadTokens: number | null; cacheInputTokens: number | null; cacheWriteTokens: number | null; cacheComparable: boolean; cacheWriteVerified: boolean };

type CacheStep = { usage: unknown; providerMetadata: unknown };

function cacheCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** OpenAI-style inputTokens includes cached input; Anthropic reports uncached input separately. */
function cacheInputForStep(step: CacheStep, providerNpm: string, cacheRead: number | null): number | null {
  const usage = asRecord(step.usage);
  const input = cacheCount(usage?.inputTokens);
  if (cacheRead === null || input === null || cacheCount(usage?.cachedInputTokens) !== cacheRead) return null;
  if (providerNpm === "@ai-sdk/openai" || providerNpm === "@ai-sdk/openai-compatible" ||
      providerNpm === "@ai-sdk/deepseek" || providerNpm === "@ai-sdk/moonshotai") {
    return cacheRead <= input ? input : null;
  }
  if (providerNpm !== "@ai-sdk/anthropic") return null;
  const anthropic = asRecord(asRecord(step.providerMetadata)?.anthropic);
  const raw = asRecord(anthropic?.usage);
  if (!raw || (raw.iterations != null && (!Array.isArray(raw.iterations) || raw.iterations.length > 0))) return null;
  const uncached = cacheCount(raw.input_tokens);
  const read = cacheCount(raw.cache_read_input_tokens);
  const created = cacheCount(raw.cache_creation_input_tokens);
  if (uncached !== input || read !== cacheRead || created === null) return null;
  const total = uncached + read + created;
  return Number.isSafeInteger(total) && cacheRead <= total ? total : null;
}

/** Model usage requires actual nonnegative integers; do not coerce null to 0. */
function validTokenCount(raw: unknown): number | null {
  // Retain decimal integer strings for providers that serialize token counts.
  // Other Number() coercions (booleans, blanks, exponents, objects) are unsafe.
  if (typeof raw === "string") {
    const decimal = raw.trim();
    if (!/^\d+$/.test(decimal)) return null;
    raw = Number(decimal);
  }
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

function normalizeAnalyticsUsage(raw: unknown): AnalyticsUsage {
  const unavailable: AnalyticsUsage = { inputTokens: null, outputTokens: null, totalTokens: null, totalSource: "unavailable", cacheReadTokens: null, cacheInputTokens: null, cacheWriteTokens: null, cacheComparable: false, cacheWriteVerified: false };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return unavailable;
  const usage = raw as Record<string, unknown>;
  const input = validTokenCount(usage.inputTokens) ?? validTokenCount(usage.promptTokens) ?? validTokenCount(usage.input_tokens) ?? validTokenCount(usage.prompt_tokens);
  const rawOutput = validTokenCount(usage.outputTokens) ?? validTokenCount(usage.completionTokens) ?? validTokenCount(usage.output_tokens) ?? validTokenCount(usage.completion_tokens);
  const reported = validTokenCount(usage.totalTokens) ?? validTokenCount(usage.total_tokens) ?? validTokenCount(usage.total);
  // The fact table rejects an inconsistent triple. Keep the reported total
  // but omit the disputed component rather than fabricating a matching one.
  const output = reported !== null && input !== null && rawOutput !== null && reported !== input + rawOutput ? null : rawOutput;
  const details = (usage.inputTokenDetails ?? usage.prompt_tokens_details) as Record<string, unknown> | undefined;
  const cacheRead = cacheCount(usage.cachedInputTokens) ?? cacheCount(usage.cacheReadTokens) ?? cacheCount(usage.cache_read_tokens) ?? cacheCount(details?.cacheReadTokens) ?? cacheCount(details?.cached_tokens);
  const cacheWrite = cacheCount(usage.cacheWriteTokens) ?? cacheCount(usage.cache_write_tokens) ?? cacheCount(details?.cacheWriteTokens);
  const derived = reported === null && input !== null && output !== null && Number.isSafeInteger(input + output);
  return { inputTokens: input, outputTokens: output, totalTokens: reported ?? (derived ? input! + output! : null), totalSource: reported !== null ? "reported" : derived ? "derived" : "unavailable", cacheReadTokens: cacheRead, cacheInputTokens: null, cacheWriteTokens: cacheWrite, cacheComparable: false, cacheWriteVerified: cacheWrite !== null && Boolean(usage.cacheWriteVerified ?? usage.cache_write_verified) };
}

async function boundedUsageValue(value: unknown, timeoutMs = 100): Promise<unknown> {
  if (!value || typeof (value as Promise<unknown>).then !== "function") return value;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([value as Promise<unknown>, new Promise<undefined>((resolve) => {
      const handle = setNativeTimeout(resolve, timeoutMs) as unknown as NodeJS.Timeout;
      timer = handle;
      handle.unref();
    })]);
  } finally {
    if (timer) clearNativeTimeout(timer);
  }
}

async function readStreamAnalyticsUsage(stream: unknown, step?: CacheStep, providerNpm?: string,
  finishUsage?: AnalyticsUsage | null, multiStep = false): Promise<AnalyticsUsage> {
  // In multi-step streams the SDK aggregate can treat unknown usage as zero,
  // while stream.usage describes only the last step. Neither is a safe total.
  if (multiStep) return normalizeAnalyticsUsage(null);
  const streamObj = stream as Record<string, unknown>;
  // Usage/totalUsage/response are provider aliases in many SDKs. Bound the
  // whole observation round, rather than serially spending a timeout on each.
  const candidates = await Promise.all(
    [streamObj.usage, streamObj.totalUsage, streamObj.response].map(async (candidate) => await boundedUsageValue(candidate).catch(() => undefined))
  );
  const withCache = (usage: AnalyticsUsage): AnalyticsUsage => {
    const stepUsage = step && normalizeAnalyticsUsage(step.usage);
    const sameInput = !stepUsage || stepUsage.inputTokens === null || usage.inputTokens === null || stepUsage.inputTokens === usage.inputTokens;
    const cacheRead = usage.cacheReadTokens ?? (sameInput ? stepUsage?.cacheReadTokens : null) ?? null;
    const cacheInput = sameInput && step && providerNpm && stepUsage?.cacheReadTokens === cacheRead
      ? cacheInputForStep(step, providerNpm, cacheRead) : null;
    return { ...usage, cacheReadTokens: cacheRead, cacheInputTokens: cacheInput, cacheComparable: cacheInput !== null };
  };
  const partials: AnalyticsUsage[] = [];
  const observedTotals: number[] = [];
  let complete: AnalyticsUsage | null = null;
  const consider = (usage: AnalyticsUsage) => {
    if (usage.totalTokens !== null) {
      observedTotals.push(usage.totalTokens);
      complete ??= usage;
    }
    else if (usage.inputTokens !== null || usage.outputTokens !== null || usage.cacheReadTokens !== null || usage.cacheWriteTokens !== null) partials.push(usage);
  };
  for (const resolved of candidates) {
    try {
      consider(normalizeAnalyticsUsage(resolved));
      if (resolved && typeof resolved === "object") {
        const nested = resolved as Record<string, unknown>;
        for (const raw of [nested.usage, nested.totalUsage]) {
          consider(normalizeAnalyticsUsage(raw));
        }
      }
    } catch { /* Analytics must not delay or fail the business attempt. */ }
  }
  if (finishUsage && finishUsage.totalTokens !== null) consider(finishUsage);
  if (step) {
    // The observed single finish-step is the same scope, but only use its
    // total to check consistency; it is not an independent total fallback.
    const stepTotal = normalizeAnalyticsUsage(step.usage).totalTokens;
    if (stepTotal !== null) observedTotals.push(stepTotal);
  }
  // Never select an arbitrary complete source when same-scope totals disagree.
  // Multi-step streams were already rejected above: their last-step usage
  // cannot be compared with a whole-stream aggregate.
  if (observedTotals.some((total) => total !== observedTotals[0])) return normalizeAnalyticsUsage(null);
  if (complete && step) {
    // With exactly one observed finish-step all aliases describe that step.
    // Fill only absent fields from consistent candidates, never derive a
    // missing total by combining partial sources or overwrite known fields.
    partials.push(normalizeAnalyticsUsage(step.usage));
    let selected: AnalyticsUsage = complete;
    for (const part of partials) {
      const fields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
      if (fields.some((field) => selected[field] !== null && part[field] !== null && selected[field] !== part[field])) continue;
      const next: AnalyticsUsage = {
        ...selected,
        inputTokens: selected.inputTokens ?? part.inputTokens,
        outputTokens: selected.outputTokens ?? part.outputTokens,
        cacheReadTokens: selected.cacheReadTokens ?? part.cacheReadTokens,
        cacheWriteTokens: selected.cacheWriteTokens ?? part.cacheWriteTokens,
      };
      if (next.inputTokens !== null && next.outputTokens !== null && next.totalTokens !== next.inputTokens + next.outputTokens) continue;
      if (next.cacheWriteTokens !== null && next.cacheWriteTokens === part.cacheWriteTokens) next.cacheWriteVerified ||= part.cacheWriteVerified;
      selected = next;
    }
    complete = selected;
  }
  // Without a proven single step, do not join different usage aliases.
  return complete ? withCache(complete) : partials.length ? withCache(partials[0]!) : normalizeAnalyticsUsage(null);
}

async function readStreamTotalTokens(stream: unknown): Promise<number | null> {
  const streamObj = stream as Record<string, unknown>;
  const candidates: unknown[] = [];
  if (streamObj.usage !== undefined) candidates.push(streamObj.usage);
  if (streamObj.totalUsage !== undefined) candidates.push(streamObj.totalUsage);
  if (streamObj.response !== undefined) candidates.push(streamObj.response);

  const resolvedCandidates = await Promise.all(
    candidates.map(async (candidate) => await boundedUsageValue(candidate).catch(() => undefined))
  );
  for (const resolved of resolvedCandidates) {
    try {
      const total = extractTotalTokens(resolved);
      if (total != null) return total;

      if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
        const nested = resolved as Record<string, unknown>;
        for (const usage of [nested.usage, nested.totalUsage]) {
          const nestedTotal = extractTotalTokens(usage);
          if (nestedTotal != null) return nestedTotal;
        }
      }
    } catch {
      // ignore usage parse failures
    }
  }

  return null;
}

function buildToolExecutionBatches(tools: PendingTool[], parallelLimit = TOOL_PARALLEL_BATCH_LIMIT): ToolExecutionBatch[] {
  const batches: ToolExecutionBatch[] = [];
  const limit = Math.max(1, Math.floor(parallelLimit));
  let index = 0;

  while (index < tools.length) {
    const current = tools[index];
    if (!current) break;

    if (!isConcurrentExecutionTool(current.toolName)) {
      batches.push({ mode: "serial", tools: [current] });
      index += 1;
      continue;
    }

    const concurrentToolName = current.toolName;
    const concurrentTools: PendingTool[] = [];
    while (index < tools.length) {
      const item = tools[index];
      if (!item || item.toolName !== concurrentToolName) break;
      concurrentTools.push(item);
      index += 1;
    }

    for (let offset = 0; offset < concurrentTools.length; offset += limit) {
      batches.push({
        mode: "parallel",
        tools: concurrentTools.slice(offset, offset + limit)
      });
    }
  }

  return batches;
}

export function buildToolExecutionBatchesForTest(tools: PendingTool[], parallelLimit = TOOL_PARALLEL_BATCH_LIMIT) {
  return buildToolExecutionBatches(tools, parallelLimit);
}

export function buildToolSuccessTextForTest(params: { toolName: string; args: Record<string, unknown>; result: unknown; completedAt: number }) {
  return buildToolSuccessText({
    toolName: params.toolName,
    status: "completed",
    args: params.args,
    result: params.result,
    completedAt: params.completedAt
  });
}

function isAttachmentRefPart(value: unknown): value is AgentApiPromptAttachmentRefPart {
  if (!value || typeof value !== "object") return false;
  const part = value as Record<string, unknown>;
  return part.type === "attachment_ref"
    && typeof part.workspaceId === "string"
    && typeof part.attachmentId === "string"
    && (part.mediaType === "image/png" || part.mediaType === "image/jpeg" || part.mediaType === "image/webp")
    && typeof part.filename === "string"
    && typeof part.path === "string";
}

export async function materializePromptAttachments(params: {
  messages: PromptContext["messages"];
  attachmentStorage: AgentAttachmentStorage | undefined;
  run: Pick<QueuedRun, "workspaceId" | "workspacePath">;
  providerNpm: string;
  interactiveInput?: PromptContext["interactiveInput"];
  imageBudget?: BudgetImage[];
}): Promise<ModelMessage[]> {
  const messages: ModelMessage[] = [];
  const validateImageBytes = (bytes: Uint8Array) => {
    if (bytes.byteLength < 1 || bytes.byteLength > WORKSPACE_IMAGE_MAX_BYTES) throw new Error("model image exceeds 10 MiB per-image budget");
  };
  // Count every input role, before deferred image user messages are added below.
  const toolImageWindowStart = Math.max(0, params.messages.length - 10);
  const nativeToolMedia = params.providerNpm === "@ai-sdk/openai" || params.providerNpm === "@ai-sdk/anthropic";
  let precedingAssistantCalls: string[] = [];
  for (const [messageIndex, message] of params.messages.entries()) {
    if (message.role === "assistant") {
      precedingAssistantCalls = Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)
        : [];
      messages.push(message as ModelMessage);
      continue;
    }
    if (message.role === "tool") {
      const results = message.content;
      const resultIds = results.map((result) => result.toolCallId);
      if (resultIds.length !== precedingAssistantCalls.length
        || resultIds.some((id, index) => id !== precedingAssistantCalls[index])) {
        throw new Error("tool results do not match assistant call order");
      }
      precedingAssistantCalls = [];
      const output: typeof results = [];
      const deferredFiles: Array<{ type: "text"; text: string } | { type: "file"; data: Uint8Array; mediaType: "image/png" | "image/jpeg" | "image/webp"; filename: string }> = [];
      for (const result of results) {
        if (!Value.Check(AgentToolResultOutputSchema, result.output)) throw new Error("invalid tool result output");
        const parts = Array.isArray(result.output) ? result.output : [result.output];
        if (!parts.some((part) => part.type === "image_ref")) {
          // The internal contract permits multiple text segments, but the AI SDK
          // expects an output object rather than a bare array of segments.
          output.push(Array.isArray(result.output)
            ? { ...result, output: { type: "content", value: parts.map((part) => {
              if (part.type !== "text") throw new Error("invalid text-only tool result");
              return { type: "text" as const, text: part.value };
            }) } } as unknown as typeof result
            : result);
          continue;
        }
        if (result.toolName !== "view_image") throw new Error("unexpected tool image reference");
        const nativeParts: Array<{ type: "text"; text: string } | { type: "media"; data: string; mediaType: string }> = [];
        const textParts: string[] = [];
        for (const part of parts) {
          if (part.type === "text") {
            nativeParts.push({ type: "text", text: part.value });
            textParts.push(part.value);
          } else if (part.type === "image_ref") {
            if (messageIndex < toolImageWindowStart) {
              const text = "图片已超出加载范围，如需查看请重新调用 view_image。";
              nativeParts.push({ type: "text", text });
              textParts.push(text);
              continue;
            }
            const image = await readWorkspaceImage({ workspacePath: params.run.workspacePath, path: part.path }).catch((error: unknown) => {
              if (error instanceof WorkspaceImageNotFoundError) return "此前已成功查看该图片，但源文件当前不存在，无法再次加载。";
              if (error instanceof WorkspaceImageTooLargeError) return "图片超过大小限制，本轮未加载。";
              if (error instanceof WorkspaceImageReadError) {
                if (error.reason === "invalid_content") return "图片格式无效，本轮未加载。";
                if (error.reason === "unsafe_path") return "图片未通过安全校验，本轮未加载。";
                if (error.reason === "unavailable") return "当前环境无法安全读取图片，本轮未加载。";
              }
              // Do not expose filesystem messages, paths, or arbitrary error content.
              const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
              switch (code) {
                case "EACCES": case "EPERM": return "图片读取权限不足，本轮未加载。";
                case "ENOENT": case "ENOTDIR": return "图片路径当前不可用，本轮未加载。";
                case "ELOOP": return "图片未通过安全校验，本轮未加载。";
                case "EIO": case "EMFILE": case "ENFILE": case "EBADF": case "EBUSY":
                  return "图片文件读取失败，本轮未加载。";
                default: return "图片读取失败，本轮未加载。";
              }
            });
            if (typeof image === "string") {
              nativeParts.push({ type: "text", text: image });
              textParts.push(image);
              continue;
            }
            validateImageBytes(image.bytes);
            params.imageBudget?.push({ stableRef: part.path, mediaType: image.mediaType, byteSize: image.bytes.byteLength });
            const label = `Image for toolCallId=${result.toolCallId}, path=${part.path}`;
            if (nativeToolMedia) nativeParts.push({ type: "media", data: Buffer.from(image.bytes).toString("base64"), mediaType: image.mediaType });
            else {
              textParts.push(`${label} (image attached in the following user message)`);
              deferredFiles.push({ type: "text", text: label }, { type: "file", data: image.bytes, mediaType: image.mediaType, filename: part.path.split("/").at(-1)! });
            }
          }
        }
        output.push({ ...result, output: nativeToolMedia
          ? { type: "content", value: nativeParts }
          : { type: "text", value: textParts.join("\n") } } as typeof result);
      }
      messages.push({ role: "tool", content: output } as ModelMessage);
      if (deferredFiles.length > 0) messages.push({ role: "user", content: deferredFiles } as ModelMessage);
      continue;
    }
    if (message.role !== "user" || !Array.isArray(message.content)) {
      messages.push(message as ModelMessage);
      continue;
    }

    const content: Extract<ModelMessage, { role: "user" }>["content"] = [];
    for (const part of message.content) {
      if (!isAttachmentRefPart(part)) {
        if ((part as { type: string }).type === "attachment_ref") {
          throw new Error("invalid user image reference");
        }
        content.push(part);
        continue;
      }
      if (!params.attachmentStorage) throw new Error("attachment storage is unavailable");
      const attachment = await params.attachmentStorage.read({
        workspaceId: part.workspaceId,
        runWorkspaceId: params.run.workspaceId,
        workspacePath: params.run.workspacePath,
        attachmentId: part.attachmentId,
        path: part.path,
        mediaType: part.mediaType
      }).catch(() => {
        throw new Error("cannot read a valid user image in this Workspace");
      });
      validateImageBytes(attachment.bytes);
      const expected = params.interactiveInput?.inputs.flatMap(input => input.attachments).find(item => item.attachmentId === part.attachmentId);
      if (expected && (attachment.bytes.byteLength !== expected.byteSize || createHash("sha256").update(attachment.bytes).digest("hex") !== expected.byteSha256)) throw new QueueInputBudgetError("attachment_integrity_failed");
      params.imageBudget?.push({ stableRef: part.attachmentId, mediaType: attachment.mediaType, byteSize: attachment.bytes.byteLength });
      content.push({
        type: "file",
        data: attachment.bytes,
        mediaType: attachment.mediaType,
        filename: part.filename
      });
    }
    messages.push({ role: "user", content });
  }
  return messages;
}

type AgentRunnerDeps = {
  runtimeInstanceId?: string;
  /** Trusted shared data directory for the native Git credential lease guard. */
  dataDir?: string;
  streamText?: RuntimeStreamText;
  nowMs?: () => number;
  /** Monotonic clock for application-side preparation segments. */
  preparationNowMs?: () => number;
  /** Independent random source for the 10% preparation-duration sample. */
  preparationRandom?: () => number;
  warningNowMs?: () => number;
  attachmentStorage?: AgentAttachmentStorage;
  /** 控制面退避等待的测试注入点，不影响 Provider 重试预算或退避。 */
  controlWriteSleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Provider 退避等待；取消返回 false。默认使用真实等待，不影响控制面重试。 */
  modelRetrySleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Provider 专属适配器扩展点：reasoning/text metadata-only 更新。 */
  providerReplayPartFromChunk?: (chunk: unknown) => ProviderReplayPartUpdate | null;
  /** Provider 专属适配器扩展点：从真实 tool-call chunk 提取 function item metadata。 */
  providerToolCallReplayFromChunk?: (chunk: unknown) => ProviderToolCallReplay | null;
  /** 仅负责 Provider 私有状态协议解释；不参与工具、重试或控制面写入。 */
  providerConversationStateAdapterRegistry?: ProviderConversationStateAdapterRegistry;
  /** Optional, best-effort Analytics side channel. */
  analyticsSignals?: AnalyticsSignalProducer;
};

export class AgentRunner {
  private readonly queue: QueuedRun[] = [];
  private readonly queuedRunIds = new Set<string>();
  private readonly activeRunIds = new Set<string>();
  private readonly runningSessions = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly stopRegistry: AgentRunStopRegistry;
  private readonly stopTokens = new Map<string, symbol>();
  private readonly runtimeAdmissionEnabled: boolean;
  private readonly retirements: AgentRuntimeRetirementNotifier;
  private shuttingDown = false;
  private readonly compactionSlots = new SessionCompactionSlots();
  get runtimeInstanceId() { return this.stopRegistry.runtimeInstanceId; }
  private readonly pluginRuntimeManager: PluginRuntimeManager;
  private readonly nestedChildrenByParent = new Map<string, Set<string>>();
  private readonly nestedParentByChild = new Map<string, string>();
  private readonly toolRegistry: ToolRegistry;
  private activeCount = 0;
  private readonly toolErrorWarningLimiter = new Map<string, { windowStartedAt: number; suppressed: number }>();

  private readonly streamTextFn: RuntimeStreamText;
  private readonly nowMsFn: () => number;
  private readonly preparationNowMsFn: () => number;
  private readonly preparationRandomFn: () => number;
  private readonly warningNowMsFn: () => number;
  private readonly attachmentStorage: AgentAttachmentStorage | undefined;
  private readonly controlWriteSleepFn: (ms: number, signal: AbortSignal) => Promise<boolean>;
  private readonly modelRetrySleepFn: (ms: number, signal: AbortSignal) => Promise<boolean>;
  private readonly providerReplayPartFromChunkFn: ((chunk: unknown) => ProviderReplayPartUpdate | null) | undefined;
  private readonly providerToolCallReplayFromChunkFn: ((chunk: unknown) => ProviderToolCallReplay | null) | undefined;
  private readonly providerConversationStateAdapterRegistry: ProviderConversationStateAdapterRegistry;
  private readonly analyticsSignals: AnalyticsSignalProducer | undefined;

  constructor(
    private readonly apiClient: AgentApiClient,
    private readonly mcpManager: McpManager,
    private readonly logger: Pick<Console, "info" | "warn" | "error">,
    private readonly concurrency: number,
    deps: AgentRunnerDeps = {}
  ) {
    this.stopRegistry = new AgentRunStopRegistry(deps.runtimeInstanceId ?? randomUUID());
    this.runtimeAdmissionEnabled = deps.runtimeInstanceId != null;
    this.retirements = new AgentRuntimeRetirementNotifier(identity => this.apiClient.retireRuntimeAdmission(identity), () => this.logger.warn("runtime retirement unconfirmed; retrying"));
    this.streamTextFn = deps.streamText ?? streamText<RuntimeToolSet>;
    this.nowMsFn = deps.nowMs ?? nowMs;
    this.preparationNowMsFn = deps.preparationNowMs ?? (() => performance.now());
    this.preparationRandomFn = deps.preparationRandom ?? Math.random;
    this.warningNowMsFn = deps.warningNowMs ?? nowMs;
    this.attachmentStorage = deps.attachmentStorage;
    this.controlWriteSleepFn = deps.controlWriteSleep ?? sleepMsWithAbort;
    this.modelRetrySleepFn = deps.modelRetrySleep ?? sleepMsWithAbort;
    this.providerReplayPartFromChunkFn = deps.providerReplayPartFromChunk;
    this.providerToolCallReplayFromChunkFn = deps.providerToolCallReplayFromChunk;
    this.analyticsSignals = deps.analyticsSignals;
    this.providerConversationStateAdapterRegistry = deps.providerConversationStateAdapterRegistry
      ?? new DefaultProviderConversationStateAdapterRegistry();
    this.pluginRuntimeManager = new PluginRuntimeManager(this.logger);
    const pluginProvider = REMOTE_PLUGIN_TOOLS_ENABLED
      ? new RemotePluginToolProvider()
      : new LocalPluginToolProvider(this.pluginRuntimeManager);
    this.toolRegistry = new ToolRegistry([new BuiltinToolProvider({ dataDir: deps.dataDir }), new McpToolProvider(this.mcpManager), pluginProvider]);
  }

  private async retryControlRead<T>(
    operation: string,
    signal: AbortSignal,
    read: () => Promise<T>,
  ): Promise<T> {
    while (true) {
      if (signal.aborted) throw new FencedWriteIgnoredError(operation);
      try {
        return await read();
      } catch (error) {
        if (signal.aborted) throw error;
        if (!isRetryableControlWriteError(error)) {
          if (error instanceof ControlReadPermanentError) throw error;
          throw new ControlReadPermanentError(operation, error);
        }
        const retry = await this.controlWriteSleepFn(CONTROL_WRITE_RETRY_DELAY_MS, signal);
        if (!retry) throw new FencedWriteIgnoredError(operation);
      }
    }
  }

  private async retryControlWrite<T extends { result: "updated" | "ignored" | "missing" } | undefined>(
    operation: string,
    signal: AbortSignal,
    write: () => Promise<T>,
  ): Promise<T> {
    while (true) {
      if (signal.aborted) throw new FencedWriteIgnoredError(operation);
      try {
        const response = await write();
        assertFencedWriteUpdated(operation, response);
        return response;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!isRetryableControlWriteError(error)) {
          if (error instanceof FencedWriteIgnoredError || error instanceof FencedWriteMissingError || error instanceof ControlWritePermanentError) throw error;
          throw new ControlWritePermanentError(operation, error);
        }
        const retry = await this.controlWriteSleepFn(CONTROL_WRITE_RETRY_DELAY_MS, signal);
        if (!retry) throw new FencedWriteIgnoredError(operation);
      }
    }
  }

  /** Replay one immutable operation until its result is known or exact Stop aborts it.
   * Response validation failure is as uncertain as a lost response. No provider,
   * tool or finite terminal-control budget can retire this still-running work.
   */
  private async retryIdempotentControlWrite<T>(
    operation: string,
    signal: AbortSignal,
    write: () => Promise<T>,
  ): Promise<T> {
    let outcomeUnknown = false;
    let attempt = 0;
    while (true) {
      if (signal.aborted) throw new FencedWriteIgnoredError(operation);
      try {
        const response = await new Promise<T>((resolve, reject) => {
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort);
            reject(new FencedWriteIgnoredError(operation));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) { onAbort(); return; }
          void Promise.resolve().then(() => {
            if (signal.aborted) throw new FencedWriteIgnoredError(operation);
            return write();
          }).then(value => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          }, error => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          });
        });
        if (signal.aborted) throw new FencedWriteIgnoredError(operation);
        return response;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!outcomeUnknown && !isRetryableControlWriteError(error) && !(error instanceof InternalRpcInvalidResponseError)) {
          throw new ControlWritePermanentError(operation, error);
        }
        // After any ambiguous response, even a later control-plane rejection
        // cannot prove the original operation did not commit continue/prepare.
        // Retain this controller/stop registration and replay the same key.
        if (!outcomeUnknown) this.logger.warn("idempotent control result unconfirmed; waiting for control-plane recovery");
        outcomeUnknown = true;
        const delayMs = Math.min(5_000, CONTROL_WRITE_RETRY_DELAY_MS * 2 ** Math.min(attempt++, 6));
        await this.controlWriteSleepFn(delayMs, signal);
      }
    }
  }

  /** Drain is bounded; only the Manager's observed process exit can prove a timed-out shutdown. */
  async shutdownRetirements(timeoutMs = 2000) {
    this.shuttingDown = true;
    this.compactionSlots.clear();
    for (const queued of this.queue.splice(0)) {
      this.queuedRunIds.delete(queued.runId);
      const token = this.stopTokens.get(queued.runId);
      if (token) this.stopRegistry.complete(queued.runId, token);
      this.stopTokens.delete(queued.runId);
      if (this.runtimeAdmissionEnabled) this.retirements.notifyExited({...queued,runtimeInstanceId:this.runtimeInstanceId});
    }
    for (const controller of this.controllers.values()) controller.abort();
    const deadline = Date.now() + timeoutMs;
    while (this.stopRegistry.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    return this.retirements.drain(Math.max(0, deadline - Date.now()));
  }

  analyticsLiveSnapshot() {
    return { snapshotAt: this.nowMsFn(), activeCount: this.activeCount, queueLength: this.queue.length, concurrency: this.concurrency, lastReadyAt: null, runnerMode: "agent_worker" as const, analyticsProducerGeneration: this.analyticsSignals?.producerGeneration ?? null };
  }

  async enqueueRunAdmitted(run: QueuedRun) {
    if (run.runtimeInstanceId !== this.runtimeInstanceId) throw new AgentRuntimeStopError("AGENT_RUNTIME_INSTANCE_MISMATCH");
    const admission = await this.apiClient.checkRuntimeAdmission({...run,runtimeInstanceId:this.runtimeInstanceId});
    if (!admission.admitted) throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH");
    // The local tombstone check and registration below have no await between them.
    this.enqueueRun(run);
  }

  stopRunsAndWait(request: AgentWorkerStopRunsRequest) {
    return this.stopRegistry.stopRunsAndWait(request, async target => (await this.apiClient.checkRuntimeAdmission({workspaceId:request.workspaceId,...target,runtimeInstanceId:this.runtimeInstanceId})).bindingMatches);
  }

  enqueueRun(run: QueuedRun) {
    if (this.shuttingDown) throw new Error("AGENT_RUNTIME_STOPPING");
    if (!this.stopRegistry.mayRegister(run.runId)) throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH");
    if (this.queuedRunIds.has(run.runId) || this.activeRunIds.has(run.runId)) return;
    if (this.runtimeAdmissionEnabled) this.retirements.reserve({...run,runtimeInstanceId:this.runtimeInstanceId});
    const token = this.stopRegistry.register(run, () => {
      const index = this.queue.findIndex(item => item.runId === run.runId);
      if (index >= 0) { this.queue.splice(index, 1); this.queuedRunIds.delete(run.runId); this.stopRegistry.unregister(run.runId, token!); this.stopTokens.delete(run.runId); this.retirements.releaseUnstarted({...run,runtimeInstanceId:this.runtimeInstanceId}); }
    });
    if (!token) { this.retirements.releaseUnstarted({...run,runtimeInstanceId:this.runtimeInstanceId}); throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH"); }
    this.stopTokens.set(run.runId, token);
    this.queue.push(run);
    this.queuedRunIds.add(run.runId);
    this.pump();
  }

  private registerController(sessionId: string, controller: AbortController) {
    const existing = this.controllers.get(sessionId);
    if (existing && existing !== controller) {
      this.logger.error(`[agent-worker] controller conflict for session: ${sessionId}`);
      throw new Error(`controller conflict for session: ${sessionId}`);
    }
    this.controllers.set(sessionId, controller);
  }

  private unlinkNestedChild(childSessionId: string) {
    const parentSessionId = this.nestedParentByChild.get(childSessionId);
    if (!parentSessionId) return;
    this.nestedParentByChild.delete(childSessionId);
    const children = this.nestedChildrenByParent.get(parentSessionId);
    if (!children) return;
    children.delete(childSessionId);
    if (children.size === 0) {
      this.nestedChildrenByParent.delete(parentSessionId);
    }
  }

  private linkNestedChild(parentSessionId: string, childSessionId: string) {
    const existingParent = this.nestedParentByChild.get(childSessionId);
    if (existingParent && existingParent !== parentSessionId) {
      this.logger.error(`[agent-worker] nested child already linked: child=${childSessionId} parent=${existingParent} newParent=${parentSessionId}`);
      throw new Error(`nested child already linked: ${childSessionId}`);
    }
    this.nestedParentByChild.set(childSessionId, parentSessionId);
    let children = this.nestedChildrenByParent.get(parentSessionId);
    if (!children) {
      children = new Set<string>();
      this.nestedChildrenByParent.set(parentSessionId, children);
    }
    children.add(childSessionId);
  }

  private deleteControllerIfSame(sessionId: string, controller: AbortController) {
    if (this.controllers.get(sessionId) === controller) {
      this.controllers.delete(sessionId);
    }
  }

  private removeQueuedRunsBySession(sessionId: string) {
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const item = this.queue[i];
      if (!item || item.sessionId !== sessionId) continue;
      this.queuedRunIds.delete(item.runId);
      this.queue.splice(i, 1);
      const token = this.stopTokens.get(item.runId);
      if (token) this.stopRegistry.complete(item.runId, token);
      this.stopTokens.delete(item.runId);
    }
  }

  private abortSessionTree(sessionId: string, visited = new Set<string>()) {
    if (visited.has(sessionId)) return;
    visited.add(sessionId);
    const controller = this.controllers.get(sessionId);
    controller?.abort();
    this.removeQueuedRunsBySession(sessionId);
    const children = this.nestedChildrenByParent.get(sessionId);
    if (!children || children.size === 0) return;
    for (const childSessionId of [...children]) {
      this.abortSessionTree(childSessionId, visited);
    }
  }

  cancelSession(sessionId: string) {
    this.abortSessionTree(sessionId);
  }

  private collectSessionTree(sessionId: string, collected = new Set<string>()) {
    if (collected.has(sessionId)) return collected;
    collected.add(sessionId);
    for (const childSessionId of this.nestedChildrenByParent.get(sessionId) ?? []) {
      this.collectSessionTree(childSessionId, collected);
    }
    return collected;
  }

  private isSessionTreeIdle(sessionIds: ReadonlySet<string>) {
    return !this.queue.some((run) => sessionIds.has(run.sessionId))
      && ![...this.runningSessions].some((sessionId) => sessionIds.has(sessionId))
      && ![...this.controllers.keys()].some((sessionId) => sessionIds.has(sessionId));
  }

  async cancelSessionAndWait(input: { sessionId: string; timeoutMs: number }): Promise<boolean> {
    const sessionIds = this.collectSessionTree(input.sessionId);
    // Workspace deletion has already closed the durable write fence. Do not
    // wait for background generation or try to confirm the deleted Run's slot.
    this.compactionSlots.clearSessions(sessionIds);
    this.cancelSession(input.sessionId);
    const deadline = Date.now() + input.timeoutMs;
    while (!this.isSessionTreeIdle(sessionIds)) {
      if (Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))));
    }
    return true;
  }

  private pump() {
    while (this.activeCount < this.concurrency) {
      const index = this.queue.findIndex((item) => !this.runningSessions.has(item.sessionId));
      if (index < 0) return;
      const [next] = this.queue.splice(index, 1);
      if (!next) return;
      this.queuedRunIds.delete(next.runId);
      this.startRun(next);
    }
  }

  private startRun(run: QueuedRun) {
    this.activeCount += 1;
    this.activeRunIds.add(run.runId);
    this.runningSessions.add(run.sessionId);
    let controller: AbortController;
    try {
      controller = new AbortController();
      this.registerController(run.sessionId, controller);
      const queuedToken = this.stopTokens.get(run.runId);
      const token = queuedToken ? this.stopRegistry.activate(run, queuedToken, () => controller.abort()) : null;
      if (!token) { this.deleteControllerIfSame(run.sessionId, controller); throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH"); }
      this.stopTokens.set(run.runId, token);
    } catch (err) {
      const queuedToken = this.stopTokens.get(run.runId);
      if (queuedToken) this.stopRegistry.complete(run.runId,queuedToken);
      this.stopTokens.delete(run.runId);
      this.runningSessions.delete(run.sessionId);
      this.activeRunIds.delete(run.runId);
      this.activeCount -= 1;
      this.logger.error(`worker startRun failed: ${safeErrorSummary(err)}`);
      this.pump();
      return;
    }

    void this.processAdmittedRun(run, controller.signal)
      .catch((err) => {
        this.logger.error(`worker run failed: ${safeErrorSummary(err)}`);
      })
      .finally(() => {
        this.deleteControllerIfSame(run.sessionId, controller);
        this.unlinkNestedChild(run.sessionId);
        this.runningSessions.delete(run.sessionId);
        this.activeRunIds.delete(run.runId);
        this.activeCount -= 1;
        const token = this.stopTokens.get(run.runId);
        if (token) this.stopRegistry.complete(run.runId, token);
        this.stopTokens.delete(run.runId);
        if (this.runtimeAdmissionEnabled) this.retirements.notifyExited({...run,runtimeInstanceId:this.runtimeInstanceId});
        this.pump();
      });
  }

  private async processAdmittedRun(run: QueuedRun, signal: AbortSignal) {
    if (this.runtimeAdmissionEnabled) {
      let attempt = 0;
      while (true) {
        if (signal.aborted || !this.stopRegistry.mayRegister(run.runId)) return;
        try {
          // This read may outlive abort at the transport layer, but has no
          // mutation capability. Abort detaches its result from this Runner;
          // a late positive response can never enter processRun after Stop.
          const admission = await new Promise<Awaited<ReturnType<AgentApiClient["checkRuntimeAdmission"]>> | null>((resolve, reject) => {
            const onAbort = () => { signal.removeEventListener("abort", onAbort); resolve(null); };
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) { onAbort(); return; }
            void Promise.resolve().then(() => this.apiClient.checkRuntimeAdmission({...run,runtimeInstanceId:this.runtimeInstanceId})).then(
              value => { signal.removeEventListener("abort", onAbort); resolve(value); },
              error => { signal.removeEventListener("abort", onAbort); reject(error); },
            );
          });
          if (!admission || !admission.admitted) return;
          break;
        } catch {
          // A missing/invalid response is not a negative admission decision.
          // Keep the exact registration/controller until a definitive answer
          // or Stop, rather than tombstoning a still-running DB Run.
          if (signal.aborted) return;
          if (attempt === 0) this.logger.warn("runtime admission unconfirmed; waiting for control-plane recovery");
          const delayMs = Math.min(5_000, 100 * 2 ** Math.min(attempt++, 6));
          if (!await this.controlWriteSleepFn(delayMs, signal)) return;
        }
      }
    }
    if (signal.aborted || !this.stopRegistry.mayRegister(run.runId)) return;
    await this.processRun(run,signal);
  }

  private async processNestedRunWithController(params: {
    parentSessionId: string;
    run: QueuedRun;
    parentSignal: AbortSignal;
  }) {
    if (this.runtimeAdmissionEnabled) {
      const admission = await this.apiClient.checkRuntimeAdmission({...params.run,runtimeInstanceId:this.runtimeInstanceId});
      if (!admission.admitted) throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH");
    }
    if (this.shuttingDown) throw new Error("AGENT_RUNTIME_STOPPING");
    if (this.runtimeAdmissionEnabled) this.retirements.reserve({...params.run,runtimeInstanceId:this.runtimeInstanceId});
    const childController = new AbortController();
    const token = this.stopRegistry.register(params.run, () => childController.abort());
    if (!token) { this.retirements.releaseUnstarted({...params.run,runtimeInstanceId:this.runtimeInstanceId}); throw new AgentRuntimeStopError("AGENT_RUNTIME_BINDING_MISMATCH"); }
    const onParentAbort = () => {
      childController.abort();
    };
    try {
      this.registerController(params.run.sessionId, childController);
      this.linkNestedChild(params.parentSessionId, params.run.sessionId);
      if (params.parentSignal.aborted) {
        childController.abort();
      } else {
        params.parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      await this.processRun(params.run, childController.signal);
    } catch (err) {
      this.deleteControllerIfSame(params.run.sessionId, childController);
      this.unlinkNestedChild(params.run.sessionId);
      throw err;
    } finally {
      params.parentSignal.removeEventListener("abort", onParentAbort);
      this.deleteControllerIfSame(params.run.sessionId, childController);
      this.unlinkNestedChild(params.run.sessionId);
      this.stopRegistry.complete(params.run.runId, token);
      if (this.runtimeAdmissionEnabled) this.retirements.notifyExited({...params.run,runtimeInstanceId:this.runtimeInstanceId});
    }
  }

  private toolSourceForArtifact(toolName: string) {
    if (isMcpToolName(toolName)) return "mcp" as const;
    if (isPluginToolName(toolName)) return "plugin" as const;
    return "builtin" as const;
  }

  private async warnToolErrorStore(
    results: Awaited<ReturnType<NonNullable<ToolFailureCapture>["publish"]>>,
    workspacePath: string
  ) {
    for (const result of results) {
      if (result.outcome !== "failed") continue;
      await this.warnToolErrorStoreFailure({ ...result, workspacePath });
    }
  }

  private async warnToolErrorStoreFailure(input: {
    operation: string;
    error: unknown;
    relativePath?: string;
    workspacePath?: string;
  }) {
    const now = this.warningNowMsFn();
    const windowMs = 60_000;
    const code = input.error && typeof input.error === "object"
      ? String((input.error as NodeJS.ErrnoException).code ?? "unknown").trim().toUpperCase()
      : "unknown";
    let workspaceKey = "unknown";
    if (input.workspacePath) {
      try {
        workspaceKey = await fs.realpath(input.workspacePath);
      } catch {
        workspaceKey = path.resolve(input.workspacePath);
      }
    }
    const key = `${workspaceKey}\u0000${input.relativePath ?? "unknown"}\u0000${input.operation}\u0000${code}`;
    const current = this.toolErrorWarningLimiter.get(key);
    if (current && now - current.windowStartedAt < windowMs) {
      current.suppressed += 1;
      return;
    }

    const suppressed = current?.suppressed ?? 0;
    this.toolErrorWarningLimiter.set(key, { windowStartedAt: now, suppressed: 0 });
    this.logger.warn(formatToolErrorStoreWarning({
      relativePath: input.relativePath,
      operation: input.operation,
      error: input.error,
      ...(suppressed > 0 ? { suppressed } : {})
    }));
  }

  private async executeTool(params: {
    profile: ExecutionProfile;
    run: QueuedRun;
    tool: PendingTool;
    parentSessionId: string;
    signal: AbortSignal;
    availableToolNames?: ReadonlySet<string>;
    promptContext: PromptContext;
    capture?: ToolFailureCapture | null;
  }) {
    const { profile, run, tool, signal, capture } = params;
    if (signal.aborted) return { paused: false as const };

    const outputBase = {
      type: "tool" as const,
      toolName: tool.toolName,
      toolCallId: tool.toolCallId,
      args: diagnosticToolArgs(tool.toolName, tool.args)
    };
    const writeback = async (role: string, input: {
      status: "running" | "completed" | "failed";
      output: { text?: string; result?: unknown; error?: string; textTruncated?: boolean; textArtifactPath?: string };
      completedAt?: number;
    }) => {
      capture?.recordWritebackAttempt(role, input.output);
      try {
        const request = {
          workspaceId: run.workspaceId,
          sessionId: run.sessionId,
          runId: run.runId,
          toolExecutionId: tool.toolExecutionId,
          status: input.status,
          resultPreview: input.output.text,
          structuredResult: STRUCTURED_RESULT_TOOL_NAMES.has(tool.toolName) ? input.output.result : undefined,
          error: input.output.error,
          resultTruncated: input.output.textTruncated,
          resultArtifactPath: input.output.textArtifactPath,
          ...(input.status === "running" ? { startedAt: nowMs() } : { completedAt: input.completedAt ?? nowMs() }),
          updatedAt: nowMs()
        };
        const response = await this.retryControlWrite(`tool execution ${input.status}`, signal, async () =>
          await this.apiClient.updateToolExecution(request)
        );
        capture?.recordWritebackSuccess(role, response);
        return response;
      } catch (error) {
        capture?.recordWritebackFailure(role, error);
        throw error;
      }
    };

    const executionAvailableToolNames = params.availableToolNames ?? (() => {
      const names = new Set<string>();
      for (const name of profile.agent.tools ?? []) names.add(name);
      for (const name of profile.agent.pluginTools ?? []) names.add(name);
      return names;
    })();
    if (!(await this.toolRegistry.isToolEnabled(tool.toolName, {
      profile,
      promptContext: EMPTY_PROMPT_CONTEXT,
      apiClient: this.apiClient,
      availableToolNames: executionAvailableToolNames
    }))) {
      const failedOutput = {
        ...outputBase,
        text: buildToolErrorText({ toolName: tool.toolName, status: "failed", error: `tool is disabled for current agent: ${tool.toolName}` }),
        error: `tool is disabled for current agent: ${tool.toolName}`
      };
      capture?.recordEvent("tool_disabled_execute_check", failedOutput.error, { output: failedOutput });
      const error = `tool is disabled for current agent: ${tool.toolName}`;
      await writeback("policy_failed", {
        status: "failed",
        output: failedOutput
      });
      return { paused: false as const };
    }

    let phase: "running_writeback" | "provider_execute" | "completed_output_build" | "completed_writeback" = "running_writeback";
    let providerResult: unknown;
    let providerReturned = false;
    let subtaskStartedMetadata: { subtaskSessionId: string; sourceSessionId?: string } | undefined;
    try {
      await writeback("initial_running", {
        status: "running",
        output: {
          ...outputBase,
          ...(tool.toolName === "apply_patch" ? { text: buildToolText({ toolName: tool.toolName, status: "running", body: "apply_patch running" }) } : {})
        }
      });
      phase = "provider_execute";
      const toolCtx: ToolExecutionContext = {
        profile,
        run,
        pendingTool: {
          toolExecutionId: tool.toolExecutionId,
          callPartId: tool.callPartId,
          assistantMessageId: tool.assistantMessageId,
          status: tool.status === "running" ? "running" : "queued",
          toolName: tool.toolName,
          toolCallId: tool.toolCallId,
          args: tool.args
        },
        signal,
        apiClient: this.apiClient,
        promptContext: params.promptContext,
        processNestedRun: (nestedRun, nestedSignal) => this.processNestedRunWithController({
          parentSessionId: params.parentSessionId,
          run: nestedRun,
          parentSignal: nestedSignal
        }),
        updateToolExecution: async ({ status, resultPreview, structuredResult }) => {
          if (status !== "running") {
            throw new Error("provider terminal tool writeback is not supported by tool error capture");
          }
          if (tool.toolName === "subtask") {
            const result = toRecordObject(structuredResult);
            if (typeof result?.subtaskSessionId === "string") {
              // The successful start response is already known locally. Keep it
              // even when a later error is frozen or running writeback fails.
              subtaskStartedMetadata = {
                subtaskSessionId: result.subtaskSessionId,
                sourceSessionId: readSubtaskSourceSessionId(result)
              };
            }
          }
          await writeback("provider_running_update", { status, output: { text: resultPreview, result: structuredResult } });
        },
        nowMs,
        reportRunningOutput: async (patch) => {
          await writeback("provider_running_report", {
            status: "running",
            output: { ...outputBase, ...(typeof patch.text === "string" ? { text: patch.text } : {}), ...(patch.result !== undefined ? { result: patch.result } : {}) }
          });
        },
        renderToolText: (input) => buildToolText(input)
      };
      capture?.recordProviderStarted();
      providerResult = await this.toolRegistry.execute(tool.toolName, tool.args, toolCtx);
      if (tool.toolName === "git" && !Value.Check(GitToolResultSchema, providerResult)) {
        throw new Error("invalid git result");
      }
      if (tool.toolName === "view_image" && !Value.Check(AgentViewImageResultSchema, providerResult)) {
        throw new Error("invalid view_image result");
      }
      providerReturned = true;
      capture?.recordProviderResult(providerResult);

      if (signal.aborted) return { paused: false as const };

      // Sample once after the tool returns; result processing and writeback retries
      // must not change the completion time recorded in the text and database.
      const completedAt = this.nowMsFn();
      phase = "completed_output_build";
      const rawSuccessText = buildToolSuccessText({
        toolName: tool.toolName,
        status: "completed",
        args: tool.args,
        result: providerResult,
        completedAt
      });
      let finalizedText: {
        text: string;
        textTruncated: boolean;
        textArtifactPath?: string;
      };
      try {
        // A view_image preview is not an artifact or the authority for recovering
        // media. Its path lives only in the validated structured result.
        finalizedText = tool.toolName === "view_image"
          ? { text: rawSuccessText, textTruncated: false }
          : await finalizeToolText({
          workspacePath: run.workspacePath,
          toolExecutionId: tool.toolExecutionId,
          toolName: tool.toolName,
          text: rawSuccessText
        });
      } catch (artifactErr) {
        this.logger.warn(`[agent-worker] persist tool artifact failed(execution=${tool.toolExecutionId}, tool=${tool.toolName}): ${safeErrorSummary(artifactErr)}`);
        const needsTruncate = rawSuccessText.length > TOOL_OUTPUT_TEXT_MAX_CHARS;
        const preview = rawSuccessText.slice(0, TOOL_OUTPUT_TEXT_PREVIEW_CHARS).trimEnd();
        finalizedText = {
          text: needsTruncate
            ? `${preview}\n\n[truncated]\nartifact: unavailable`
            : rawSuccessText,
          textTruncated: needsTruncate
        };
      }

      const output = {
        ...outputBase,
        text: finalizedText.text,
        ...(finalizedText.textTruncated ? { textTruncated: true } : {}),
        ...(finalizedText.textArtifactPath ? { textArtifactPath: finalizedText.textArtifactPath } : {}),
        result: providerResult
      };
      phase = "completed_writeback";
      await writeback("completed", { status: "completed", output, completedAt });
      await writeItemLog({
        logger: this.logger,
        workspacePath: run.workspacePath,
        kind: "tool",
        recordId: tool.toolExecutionId,
        payload: {
          meta: { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, toolExecutionId: tool.toolExecutionId },
          request: diagnosticToolRequest(tool.toolName, tool.toolCallId, tool.args),
          status: "completed",
          response: providerResult
        }
      });
      return { paused: false as const };
    } catch (err) {
      // A tool's own AbortError (or quoted file content) does not cancel its owning run.
      if (signal.aborted) return { paused: false as const };
      if (err instanceof FencedWriteIgnoredError || err instanceof FencedWriteMissingError) throw err;
      if (err instanceof ControlWritePermanentError) {
        if (phase === "running_writeback") capture?.recordEvent("running_writeback_failed", err);
        else if (phase === "completed_output_build") capture?.recordEvent("completed_output_build_failed", err);
        else capture?.recordEvent("completed_writeback_failed", err);
        throw err;
      }
      if (phase === "running_writeback") capture?.recordEvent("running_writeback_failed", err);
      else if (phase === "provider_execute") {
        capture?.recordEvent("provider_execute_rejected", err);
        for (const partial of extractPartialToolResults(err, tool.toolName)) capture?.recordPartialResult(partial.source, partial.value);
      } else if (phase === "completed_output_build") capture?.recordEvent("completed_output_build_failed", err);
      else capture?.recordEvent("completed_writeback_failed", err);

      const error = tool.toolName === "git"
        ? gitSafeErrorText(err)
        : tool.toolName === "subtask"
          ? formatSubtaskStartError(err, tool.args)
          : toolErrorMessage(err);
      const errorRecord = toErrorRecord(err);
      const subtaskSessionId = String(subtaskStartedMetadata?.subtaskSessionId || errorRecord?.subtaskSessionId || "").trim();
      const subtaskResultText = typeof errorRecord?.subtaskResultText === "string"
        ? errorRecord.subtaskResultText
        : undefined;
      const sourceSessionId = tool.toolName === "subtask"
        ? readSubtaskSourceSessionId(subtaskStartedMetadata ?? errorRecord)
        : undefined;
      const isSubtaskWithResult = tool.toolName === "subtask" && (subtaskSessionId || sourceSessionId !== undefined || typeof subtaskResultText === "string");
      const errorText = isSubtaskWithResult
        ? buildSubtaskErrorText({ status: "failed", error, subtaskSessionId: subtaskSessionId || undefined, sourceSessionId, subtaskResultText })
        : buildToolErrorText({ toolName: tool.toolName, status: "failed", error });
      const failedOutput = {
        ...outputBase,
        text: errorText,
        ...(isSubtaskWithResult ? { result: { ...(subtaskSessionId ? { subtaskSessionId } : {}), ...(sourceSessionId !== undefined ? { sourceSessionId } : {}), ...(typeof subtaskResultText === "string" ? { resultText: subtaskResultText } : {}) } } : {}),
        error
      };
      try {
        await writeback("inner_failed", { status: "failed", output: failedOutput });
      } catch (writebackError) {
        capture?.recordEvent("failed_writeback_failed", writebackError);
        throw writebackError;
      }
      await writeItemLog({
        logger: this.logger,
        workspacePath: run.workspacePath,
        kind: "tool",
        recordId: tool.toolExecutionId,
        payload: {
          meta: { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, toolExecutionId: tool.toolExecutionId },
          request: diagnosticToolRequest(tool.toolName, tool.toolCallId, tool.args),
          status: "failed",
          error: tool.toolName === "git" ? gitSafeErrorCode(err) : error
        }
      });
      return { paused: false as const };
    }
  }

  private async executeToolSafely(params: {
    profile: ExecutionProfile;
    run: QueuedRun;
    tool: PendingTool;
    parentSessionId: string;
    signal: AbortSignal;
    availableToolNames?: ReadonlySet<string>;
    promptContext: PromptContext;
  }) {
    if (params.signal.aborted) return { paused: false as const };
    const capture = createToolFailureCaptureIfEnabled({
      workspacePath: params.run.workspacePath,
      workspaceId: params.run.workspaceId,
      sessionId: params.run.sessionId,
      runId: params.run.runId,
      toolExecutionId: params.tool.toolExecutionId,
      toolCallId: params.tool.toolCallId,
      toolName: params.tool.toolName,
      toolSource: this.toolSourceForArtifact(params.tool.toolName)
    }, params.tool.args, this.nowMsFn);
    let aborted = false;
    try {
      return await this.executeTool({ ...params, capture });
    } catch (err) {
      if (params.signal.aborted) {
        aborted = true;
        return { paused: false as const };
      }
      if (err instanceof FencedWriteIgnoredError || err instanceof FencedWriteMissingError || err instanceof ControlWritePermanentError) throw err;
      capture?.recordEvent("runner_outer_unhandled", err);
      const error = params.tool.toolName === "git" ? gitSafeErrorText(err) : toolErrorMessage(err);
      const output = {
        type: "tool" as const,
        toolName: params.tool.toolName,
        toolCallId: params.tool.toolCallId,
        args: diagnosticToolArgs(params.tool.toolName, params.tool.args),
        text: buildToolErrorText({ toolName: params.tool.toolName, status: "failed", error }),
        error
      };
      try {
        capture?.recordWritebackAttempt("outer_failed", output);
        const request = {
          workspaceId: params.run.workspaceId,
          sessionId: params.run.sessionId,
          runId: params.run.runId,
          toolExecutionId: params.tool.toolExecutionId,
          status: "failed" as const,
          resultPreview: output.text,
          error: output.error,
          completedAt: nowMs(),
          updatedAt: nowMs()
        };
        const response = await this.retryControlWrite("outer failed tool execution", params.signal, async () =>
          await this.apiClient.updateToolExecution(request)
        );
        capture?.recordWritebackSuccess("outer_failed", response);
      } catch (writebackError) {
        capture?.recordWritebackFailure("outer_failed", writebackError);
        capture?.recordEvent("outer_failed_writeback_failed", writebackError);
        if (writebackError instanceof FencedWriteIgnoredError || writebackError instanceof FencedWriteMissingError || writebackError instanceof ControlWritePermanentError) throw writebackError;
      }
      await writeItemLog({
        logger: this.logger,
        workspacePath: params.run.workspacePath,
        kind: "tool",
        recordId: params.tool.toolExecutionId,
        payload: {
          meta: { workspaceId: params.run.workspaceId, sessionId: params.run.sessionId, runId: params.run.runId, toolExecutionId: params.tool.toolExecutionId },
          request: diagnosticToolRequest(params.tool.toolName, params.tool.toolCallId, params.tool.args),
          status: "failed",
          error: params.tool.toolName === "git" ? gitSafeErrorCode(err) : error
        }
      });
      return { paused: false as const };
    } finally {
      if (aborted || params.signal.aborted) capture?.discard();
      if (capture?.hasEvents()) {
        try {
          await this.warnToolErrorStore(await capture.publish(), params.run.workspacePath);
        } catch (error) {
          await this.warnToolErrorStoreFailure({ operation: "publish", error, workspacePath: params.run.workspacePath });
        }
      }
    }
  }

  private async executeToolBatch(params: {
    profile: ExecutionProfile;
    run: QueuedRun;
    batch: ToolExecutionBatch;
    signal: AbortSignal;
    availableToolNames?: ReadonlySet<string>;
    promptContext: PromptContext;
  }) {
    if (params.batch.mode === "serial") {
      const tool = params.batch.tools[0];
      if (!tool) return { paused: false as const };
      return await this.executeToolSafely({ ...params, tool, availableToolNames: params.availableToolNames, parentSessionId: params.run.sessionId });
    }
    const settled = await Promise.allSettled(
      params.batch.tools.map((tool) => this.executeToolSafely({ ...params, tool, availableToolNames: params.availableToolNames, parentSessionId: params.run.sessionId }))
    );
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (rejected) {
      throw rejected.reason;
    }
    return { paused: settled.some((item) => item.status === "fulfilled" && item.value.paused) } as const;
  }

  private async executePendingTools(params: {
    profile: ExecutionProfile;
    run: QueuedRun;
    context: PromptContext;
    availableToolNames?: ReadonlySet<string>;
    signal: AbortSignal;
  }) {
    // Running records are not local jobs to resume or policy failures to rewrite.
    if (params.context.pendingTools.length > 0 && params.context.pendingTools.every((tool) => tool.status === "running")) {
      return { paused: false as const };
    }
    const promptContextForAvailability = params.context.tools ? params.context : {
      ...EMPTY_PROMPT_CONTEXT,
      ...params.context,
      tools: params.context.tools ?? []
    };
    const availableToolNames = params.availableToolNames ?? new Set<string>((await this.toolRegistry.listTools({
      profile: params.profile,
      promptContext: promptContextForAvailability,
      apiClient: this.apiClient
    })).map((tool) => tool.name));
    const batches: ToolExecutionBatch[] = [];
    let segment: PendingTool[] = [];
    const flushSegment = () => {
      if (segment.length === 0) return;
      batches.push(...buildToolExecutionBatches(segment));
      segment = [];
    };

    for (const item of params.context.pendingTools) {
      if (item.status !== "queued") {
        flushSegment();
        continue;
      }
      if (!(await this.toolRegistry.isToolEnabled(item.toolName, {
        profile: params.profile,
        promptContext: promptContextForAvailability,
        apiClient: this.apiClient,
        availableToolNames
      }))) {
        flushSegment();
        const error = `tool is disabled for current agent: ${item.toolName}`;
        const output = {
          type: "tool" as const,
          toolName: item.toolName,
          toolCallId: item.toolCallId,
          args: diagnosticToolArgs(item.toolName, item.args),
          text: buildToolErrorText({ toolName: item.toolName, status: "failed", error }),
          error
        };
        const artifactToolCallId = String(item.toolCallId || "").trim();
        const capture = artifactToolCallId ? createToolFailureCaptureIfEnabled({
          workspacePath: params.run.workspacePath,
          workspaceId: params.run.workspaceId,
          sessionId: params.run.sessionId,
          runId: params.run.runId,
          toolExecutionId: item.toolExecutionId,
          toolCallId: artifactToolCallId,
          toolName: item.toolName,
          toolSource: this.toolSourceForArtifact(item.toolName)
        }, item.args, this.nowMsFn) : null;
        capture?.recordEvent("tool_disabled_pending_precheck", error, { output });
        try {
          capture?.recordWritebackAttempt("policy_failed", output);
          const request = {
            workspaceId: params.run.workspaceId,
            sessionId: params.run.sessionId,
            runId: params.run.runId,
            toolExecutionId: item.toolExecutionId,
            status: "failed" as const,
            resultPreview: output.text,
            error: output.error,
            completedAt: nowMs(),
            updatedAt: nowMs()
          };
          const response = await this.retryControlWrite("disabled pending tool execution", params.signal, async () =>
            await this.apiClient.updateToolExecution(request)
          );
          capture?.recordWritebackSuccess("policy_failed", response);
        } catch (writebackError) {
          capture?.recordWritebackFailure("policy_failed", writebackError);
          capture?.recordEvent("failed_writeback_failed", writebackError);
          throw writebackError;
        } finally {
          if (params.signal.aborted) capture?.discard();
          if (capture?.hasEvents()) {
            try { await this.warnToolErrorStore(await capture.publish(), params.run.workspacePath); }
            catch (storeError) { await this.warnToolErrorStoreFailure({ operation: "publish", error: storeError, workspacePath: params.run.workspacePath }); }
          }
        }
        continue;
      }
      const toolCallId = String(item.toolCallId || "").trim();
      if (!toolCallId) {
        flushSegment();
        continue;
      }
      segment.push({
        toolExecutionId: item.toolExecutionId,
        callPartId: item.callPartId,
        assistantMessageId: item.assistantMessageId,
        status: item.status,
        toolName: item.toolName,
        toolCallId,
        args: item.args
      });
    }

    flushSegment();
    for (const batch of batches) {
      const result = await this.executeToolBatch({
        profile: params.profile,
          run: params.run,
          batch,
          signal: params.signal,
          promptContext: params.context,
          availableToolNames
        });
      if (result.paused) {
        return { paused: true as const };
      }
      if (params.signal.aborted) {
        return { paused: false as const };
      }
    }

    if (params.signal.aborted) return { paused: false as const };
    const request = {
      workspaceId: params.run.workspaceId,
      sessionId: params.run.sessionId,
      runId: params.run.runId,
      runNoticeText: "",
      updatedAt: nowMs()
    };
    await this.retryControlWrite("clear tool notice", params.signal, async () =>
      await this.apiClient.updateRunNotice(request)
    );
    return { paused: false as const };
  }

  private shouldAutoCompact(params: {
    responseTotalTokens: number | null | undefined;
    model: ExecutionProfile["model"];
    runtime: ExecutionProfile["runtime"];
  }) {
    const maxContextTokens = Math.max(1, Math.floor(Number(params.model.contextWindowTokens || 0)));
    const thresholdPct = Math.max(50, Math.min(99, Math.floor(Number(params.runtime.autoCompactThresholdPct || 80))));
    const lastTotalTokens = typeof params.responseTotalTokens === "number"
      ? Math.max(0, Math.floor(params.responseTotalTokens))
      : null;
    if (lastTotalTokens == null) return false;
    const threshold = Math.floor(maxContextTokens * (thresholdPct / 100));
    return lastTotalTokens >= threshold;
  }

  /** Notices are advisory: one bounded RPC, never the retryControlWrite loop. */
  private async tryUpdateCompactionNotice(
    request: Parameters<AgentApiClient["updateRunNotice"]>[0],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) {
      const error = new Error("compaction notice cancelled");
      error.name = "AbortError";
      throw error;
    }
    try {
      const response = await this.apiClient.updateRunNotice(request, {
        abortSignal: signal,
        timeoutMs: COMPACTION_NOTICE_TIMEOUT_MS,
      });
      assertFencedWriteUpdated("compaction notice", response);
      return true;
    } catch (error) {
      // Loss of the Run fence or cancellation is not an optional UI failure.
      if (signal.aborted || error instanceof FencedWriteIgnoredError || error instanceof FencedWriteMissingError) throw error;
      return false;
    }
  }

  private compactionExecutor(manualRun?: QueuedRun) {
    // Only an explicit manual Run owns the visible compaction retry notice.
    let noticeWritesDisabled = false;
    return new CompactionExecutor({
      apiClient: this.apiClient,
      logger: this.logger,
      nowMs: this.nowMsFn,
      newId: newSortableId,
      onSummaryRetry: manualRun ? async ({ expectedRevision, retryAttempt, maxRetries, delayMs, abortSignal }) => {
        if (noticeWritesDisabled) return;
        const request = {
          workspaceId: manualRun.workspaceId,
          sessionId: manualRun.sessionId,
          runId: manualRun.runId,
          runNoticeText: `正在压缩上下文，${Math.ceil(delayMs / 1_000)} 秒后重试（${retryAttempt}/${maxRetries}）`,
          compactionExpectedRevision: expectedRevision,
          updatedAt: this.nowMsFn(),
        };
        try {
          if (!await this.tryUpdateCompactionNotice(request, abortSignal)) {
            noticeWritesDisabled = true;
            this.logger.warn("[agent-worker] compaction retry notice unavailable; continuing summary retry");
          }
        } catch (error) {
          if (error instanceof FencedWriteIgnoredError || error instanceof FencedWriteMissingError) throw new CompactionNoticeFenceLostError();
          throw error;
        }
      } : undefined,
      generateSummary: async (input) => await this.generateSingleCallSummary({
        profile: input.profile,
        input: {
          system: input.system,
          // Summary requests intentionally have no sessionId: they must not inherit
          // OpenAI Responses replay or main-turn prompt-cache state.
          messages: input.messages,
          timeoutMs: input.timeoutMs,
          abortSignal: input.abortSignal,
        },
      }),
    });
  }

  private readModelContext(run: QueuedRun) {
    return this.apiClient.getPromptContext({ workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId });
  }

  private async startBackgroundCompaction(profile: ExecutionProfile, run: QueuedRun, context: PromptContext, signal: AbortSignal) {
    if (this.shuttingDown || signal.aborted || !context.headMessageId) return;
    const slot = this.compactionSlots.reserve(run, this.concurrency);
    if (!slot) return;
    const controller = slot.controller!;
    const configured = Math.floor(profile.runtime.modelTotalTimeoutMs);
    const duration = configured > 0 ? configured : 5 * 60_000;
    const deadline = this.nowMsFn() + duration;
    const release = () => { this.compactionSlots.replace(run, slot); };
    const timeout = setTimeout(release, duration);
    timeout.unref();
    controller.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    // Stop may cancel the foreground's fetch, but after freeze it cannot cancel the Session's work.
    const executor = this.compactionExecutor();
    let needsFreshContext = false;
    try {
      const frozen = await executor.freeze({ workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId }, {
        headMessageId: context.headMessageId, sessionRevision: context.sessionRevision,
      }, AbortSignal.any([signal, controller.signal]));
      if (frozen && "outcome" in frozen) needsFreshContext = true;
      else if (frozen && this.compactionSlots.get(run) === slot && !signal.aborted) {
        setImmediate(() => {
          if (controller.signal.aborted) return;
          void executor.generateFromFrozen(frozen, profile, deadline, controller.signal).then(candidate => {
            this.compactionSlots.replace(run, slot, candidate ? { state: "ready", candidate } : undefined);
          }, release).finally(() => clearTimeout(timeout));
        });
        return;
      }
    } catch (error) {
      if (error instanceof InternalRpcHttpError && (error.status === 404 || error.status === 409 || error.status === 423)) {
        // The freeze may race a version change or loss of write permission.
        // Recheck the foreground boundary rather than carrying this snapshot forward.
        needsFreshContext = true;
      } else if (!signal.aborted && !controller.signal.aborted) {
        this.logger.warn("[agent-worker] unable to freeze background compaction source");
      }
    }
    clearTimeout(timeout);
    release();
    return needsFreshContext;
  }

  private async confirmPendingCompaction(run: QueuedRun) {
    const slot = this.compactionSlots.get(run);
    if (slot?.state !== "submitting") return "none" as const;
    const confirmation = await this.compactionExecutor().confirmCommit(slot.request, { singleAttempt: true });
    if (confirmation === "committed" || confirmation === "closed_without_artifact") {
      this.compactionSlots.replace(run, slot);
      return confirmation;
    }
    return "not_committed" as const;
  }

  private async useReadyCompaction(profile: ExecutionProfile, run: QueuedRun, context: PromptContext, signal: AbortSignal, manual: boolean) {
    const slot = this.compactionSlots.get(run);
    if (slot?.state !== "ready") return "none" as const;
    const { candidate } = slot;
    if (candidate.historyEpoch !== context.historyEpoch) {
      this.compactionSlots.replace(run, slot);
      return "invalid_candidate" as const;
    }
    if (candidate.fingerprint !== computeCompactionProfileFingerprint(profile) || (manual && candidate.chinesePrompt !== (context.uiLocale === "zh-CN"))) {
      if (!manual) this.compactionSlots.replace(run, slot);
      return "incompatible" as const;
    }
    const request = {
      workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
      messageId: candidate.messageId, textPartId: candidate.textPartId,
      expectedHeadMessageId: context.headMessageId, expectedRevision: context.sessionRevision,
      retainedFromMessageId: candidate.retainedFromMessageId,
      candidate: { cutoffMessageId: candidate.cutoffMessageId, contextRootMessageId: candidate.contextRootMessageId,
        historyEpoch: candidate.historyEpoch, projectionIdentity: primaryProjectionIdentity(profile) },
      summaryText: candidate.summaryText, createdAt: this.nowMsFn(),
      ...(manual ? { intent: { status: "completed" as const, code: "compaction_completed" as const, detail: null } } : {}),
    };
    const submitting = { state: "submitting" as const, request };
    if (!this.compactionSlots.replace(run, slot, submitting)) return "none" as const;
    let result;
    try {
      result = await this.compactionExecutor().commitFrozen(request, signal);
    } catch (error) {
      this.compactionSlots.replace(run, submitting, slot);
      throw error;
    }
    if (result === "unknown" || result === "ignored") throw new CompactionCommitPendingError();
    const release = result === "updated" || result === "invalid_candidate" || result === "closed_without_artifact";
    this.compactionSlots.replace(run, submitting, release ? undefined : slot);
    if (result === "run_fence_lost" || result === "closed_without_artifact") throw new FencedWriteIgnoredError("commit compaction");
    return result;
  }

  private async maybeApplyReadyCompaction(profile: ExecutionProfile, run: QueuedRun, context: PromptContext, signal: AbortSignal,
    reload = () => this.readModelContext(run)) {
    if (signal.aborted || context.pendingTools.length) return context;
    const confirmed = await this.confirmPendingCompaction(run);
    if (confirmed === "not_committed") throw new CompactionCommitPendingError();
    if (confirmed !== "none") return reload();
    const result = await this.useReadyCompaction(profile, run, context, signal, false);
    if (result === "unsafe_boundary") throw new FencedWriteIgnoredError("compaction model boundary changed");
    return result === "updated" || result === "coordinates_changed" || result === "invalid_candidate" || result === "projection_identity_mismatch"
      ? reload() : context;
  }

  private async runManualCompaction(profile: ExecutionProfile, run: QueuedRun, signal: AbortSignal) {
    const confirmed = await this.confirmPendingCompaction(run);
    if (confirmed === "not_committed" || this.compactionSlots.get(run)?.state === "generating") return { kind: "busy" } as const;
    if (this.compactionSlots.get(run)?.state === "ready") {
      const context = await this.readModelContext(run);
      const result = await this.useReadyCompaction(profile, run, context, signal, true);
      if (result === "updated") return { kind: "committed" } as const;
      if (result === "incompatible" || result === "projection_identity_mismatch" || result === "unsafe_boundary") return { kind: "incompatible" } as const;
      if (result === "coordinates_changed") return { kind: "skipped", reason: "cas_conflict" } as const;
    }
    const slot = this.compactionSlots.reserve(run);
    if (!slot) return { kind: "busy" } as const;
    try {
      return await this.compactionExecutor(run).executeManual({ profile,
        workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, abortSignal: signal,
        onUncertainCommit: request => { this.compactionSlots.replace(run, slot, { state: "submitting", request }); },
      });
    } finally {
      this.compactionSlots.replace(run, slot);
    }
  }

  protected async generateSingleCallSummary(params: {
    profile: {
      provider: ExecutionProfile["provider"];
      model: ExecutionProfile["model"];
    };
    input: {
      messages: ModelMessage[];
      system?: string;
      sessionId?: string;
      timeoutMs: number | null;
      abortSignal: AbortSignal;
    };
  }) {
    // one-shot summary 若提供 sessionId，则共享主模型请求的 OpenAI 默认 promptCacheKey 策略。
    return generateSingleCallText(params.profile, params.input, { disableSdkRetries: true });
  }

  private async evaluateInteractiveModelContext(profile: ExecutionProfile, run: QueuedRun, context: PromptContext) {
    const runtimeOptions = buildModelRuntimeOptions(profile);
    const raw = toRecordObject(profile.model.options) ?? {};
    const rawAiSdk = toRecordObject(raw.aiSdk) ?? {};
    const reserve = queueOutputReservation(profile.model.contextWindowTokens, rawAiSdk.maxOutputTokens, raw.maxOutputTokens);
    runtimeOptions.aiSdk.maxOutputTokens = reserve;
    const adapter = this.providerConversationStateAdapterRegistry.resolve(profile);
    const invocation = adapter?.prepareInvocation({ profile, messages: context.messages as ModelMessage[], history: context.providerReplay, providerOptions: runtimeOptions.providerOptions });
    const providerMessages = (invocation?.messages ?? context.messages).filter(message => message.role !== "assistant" || message.content.length > 0);
    const toolDefinitions = [...await this.toolRegistry.listTools({ profile, promptContext: context, apiClient: this.apiClient })].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const imageBudget: BudgetImage[] = [];
    const materialized = await materializePromptAttachments({ messages: providerMessages as PromptContext["messages"], attachmentStorage: this.attachmentStorage, run,
      providerNpm: profile.provider.npm, interactiveInput: context.interactiveInput, imageBudget });
    const view = buildQueueInputSnapshotView({ system: context.system,
      messages: materialized, tools: toolDefinitions, providerReplay: [], images: imageBudget });
    // Validate and bind the complete request before injecting any queued input.
    const snapshotHash = queueInputSnapshotHash({ view, reserve, providerId: profile.provider.id, modelId: profile.model.id });
    return { context, runtimeOptions, adapter, invocation, providerMessages, toolDefinitions, materialized, snapshotHash };
  }

  /** A finite FIFO snapshot: at most 8 candidates, one actual request. */
  private async prepareInteractiveModelStep(params: { profile: ExecutionProfile; run: QueuedRun; context: PromptContext; signal: AbortSignal; recovering: boolean }) {
    const { profile, run, signal } = params;
    const scope = { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId };
    for (let preparationAttempt = 0; preparationAttempt < 3; preparationAttempt++) {
      let prepared: AgentApiPrepareInteractiveInputResponse | null = null;
      if (!params.recovering) {
        const request = { ...scope, operationId: newSortableId("queue-prepare") };
        let uncertain = false;
        try {
          prepared = await this.retryIdempotentControlWrite("prepare interactive input", signal, async () => {
            try { return await this.apiClient.prepareInteractiveInput(request); }
            catch (error) {
              if (isRetryableControlWriteError(error) || error instanceof InternalRpcInvalidResponseError || signal.aborted) uncertain = true;
              throw error;
            }
          });
        } catch (error) {
          // prepare may commit finish after continue. Never infer a new tuple
          // from response loss or cancellation before its replay is resolved.
          if (uncertain) throw new TerminalAssistantOutcomeUncertainError();
          const cause = error instanceof ControlWritePermanentError ? error.cause : error;
          if (cause instanceof ApiConflictError) {
            if (preparationAttempt === 2) throw new Error("Interactive boundary changed repeatedly");
            continue;
          }
          throw error;
        }
      }
      // A validated negative decision also resolves a previously unknown write.
      if (prepared?.decision === "rejected") throw new QueueInputBudgetError(
        prepared.reason === "snapshot_too_large" ? "prepare_snapshot_too_large" : "prepare_cache_capacity");
      if (prepared?.decision === "finish") return { kind: "finish" as const };
      if (prepared?.decision === "expired") {
        if (preparationAttempt === 2) throw new Error("Interactive frozen preparation repeatedly expired");
        continue;
      }
      const base = prepared?.context ?? params.context;
      const candidates = prepared?.candidates ?? [];
      if (signal.aborted) throw new Error("interactive preparation aborted");
      const policy = base.interactiveInput!;
      const context: PromptContext = { ...base, headMessageId: candidates.length ? `message-queued-${candidates.at(-1)!.receipt.id}` : base.headMessageId,
        sessionRevision: base.sessionRevision + candidates.length,
        messages: [...base.messages, ...candidates.map(candidate => ({ role: "user" as const, content: projectEffectiveUserContent({ workspaceId: run.workspaceId, text: candidate.text,
          images: candidate.attachments.map(image => ({ attachmentId: image.id, mediaType: image.mediaType, filename: image.filename, path: image.path })) }) }))],
        interactiveInput: { ...policy, inputReceiptIds: [...policy.inputReceiptIds, ...candidates.map(item => item.receipt.id)], inputs: [...policy.inputs, ...candidates.map(candidate => ({
          receiptId: candidate.receipt.id, messageId: `message-queued-${candidate.receipt.id}`, currentRunInput: true,
          attachments: candidate.attachments.map(image => ({ attachmentId: image.id, byteSha256: image.byteSha256, byteSize: image.byteSize })) }))] } };
      const frozen = await this.evaluateInteractiveModelContext(profile, run, context);
      if (candidates.length > 0 && prepared) {
        const request = { ...scope, operationId: newSortableId("queue-inject"), expectedHeadMessageId: base.headMessageId,
          expectedRevision: base.sessionRevision, receiptIds: candidates.map(item => item.receipt.id), preparationSnapshotHash: prepared.preparationSnapshotHash,
          estimatorVersion: prepared.estimatorVersion };
        let injection;
        try {
          injection = await this.retryIdempotentControlWrite("inject interactive input", signal, () => this.apiClient.injectInteractiveInput(request));
        } catch (error) {
          const cause = error instanceof ControlWritePermanentError ? error.cause : error;
          if (!(cause instanceof ApiConflictError)) throw error;
          if (preparationAttempt === 2) throw new Error("Interactive FIFO changed repeatedly");
          continue;
        }
        if (injection.headMessageId !== frozen.context.headMessageId || injection.revision !== frozen.context.sessionRevision) throw new Error("Injected input differs from the prepared prefix");
        const actual = await this.apiClient.getPromptContext(scope);
        if (canonicalQueueInputJson({ system: actual.system, messages: actual.messages, replay: actual.providerReplay ?? [] }) !== canonicalQueueInputJson({ system: frozen.context.system, messages: frozen.context.messages, replay: frozen.context.providerReplay ?? [] })) throw new Error("Injected context projection changed");
        frozen.context = actual;
      }
      const binding: AgentInteractiveInputBinding = { inputReceiptIds: frozen.context.interactiveInput!.inputReceiptIds,
        effectiveInputPolicyVersion: AGENT_QUEUE_INPUT_POLICY_VERSION, inputRevision: frozen.context.sessionRevision,
        snapshotHash: frozen.snapshotHash };
      return { kind: "prepared" as const, ...frozen, binding };
    }
    throw new Error("Interactive preparation exhausted");
  }

  private async runModelStep(params: {
    profile: ExecutionProfile;
    run: QueuedRun;
    context: PromptContext;
    /** Null means the first attempt was not sampled before reading this context. */
    contextPreparationMs?: number | null;
    step: number;
    emptyResponseCount?: number;
    signal: AbortSignal;
    recoveryContinuation?: { messageId: string | null };
    repeatedToolCallCounter: Map<string, number>;
  }) {
    const { profile, run, step, emptyResponseCount = 0, signal, recoveryContinuation = { messageId: null }, repeatedToolCallCounter } = params;
    let context = params.context;
    if (context.pendingTools.length > 0) {
      throw new Error("cannot invoke model while ToolExecution remains queued or running");
    }
    const interactivePrepared = context.interactiveInput?.interactive ? await this.prepareInteractiveModelStep({ profile, run, context, signal, recovering: !!recoveryContinuation.messageId }) : null;
    if (interactivePrepared?.kind === "finish") return { aborted: false as const, toolCallCount: 0, assistantMessageId: "", terminalIntentPersisted: true, hasVisibleText: false };
    const frozen = interactivePrepared?.kind === "prepared" ? interactivePrepared : null;
    if (frozen) context = frozen.context;
    let inputBinding = frozen?.binding;
    const sharedPreparationStartedAt = params.contextPreparationMs != null ? this.preparationNowMsFn() : null;
    const model = createLanguageModel(profile);
    const turnId = newSortableId("turn");
    const prepareAttempt = async (context: PromptContext, frozen?: Awaited<ReturnType<AgentRunner["evaluateInteractiveModelContext"]>>) => {
      const conversationStateAdapter = frozen ? frozen.adapter : this.providerConversationStateAdapterRegistry.resolve(profile);
      const runtimeOptions = frozen?.runtimeOptions ?? buildModelRuntimeOptions(profile);
      const preparedInvocation = frozen ? frozen.invocation : conversationStateAdapter?.prepareInvocation({
        profile, messages: context.messages as ModelMessage[], history: context.providerReplay, providerOptions: runtimeOptions.providerOptions,
      });
      const preparedProviderOptions = preparedInvocation?.providerOptions ?? runtimeOptions.providerOptions;
      const includeRawChunks = preparedInvocation?.includeRawChunks === true;
      // Filter empty placeholders only after their ordinals were used for Provider replay.
      const providerMessages = (preparedInvocation?.messages ?? context.messages).filter((message) =>
        message.role !== "assistant" || message.content.length > 0);
      const toolDefinitions = frozen?.toolDefinitions ?? await this.toolRegistry.listTools({
        profile,
        promptContext: context,
        apiClient: this.apiClient
      });
      const toolSet: RuntimeToolSet = {};
      for (const item of toolDefinitions) {
        toolSet[item.name] = tool({
          description: item.description,
          inputSchema: jsonSchema(item.inputSchema)
        });
      }
      // 当前 turn 的 availableToolNames 是 builtin + MCP 合并后的快照；pendingTools 执行阶段必须严格按该快照校验，避免越权执行旧工具。
      // TODO(plugin-phase2): 若后续 provider 引入缓存/热更新，需要把该快照显式透传到执行阶段，而不是仅从 promptContext 重新推导。
      const availableToolNames = new Set<string>(Object.keys(toolSet));

      const requestBase: RuntimeStreamRequest = {
        model,
        system: context.system || undefined,
        messages: [], // Media must be opened anew for each attempt, not stored in the shared request.
        tools: toolSet,
        // Historical system messages and compaction summaries are intentional.
        allowSystemInMessages: true,
        ...runtimeOptions.aiSdk,
        maxRetries: 0,
      };
      if (Object.keys(preparedProviderOptions).length > 0 || profile.provider.npm === "@ai-sdk/openai") {
        const providerOptions = buildProviderOptionsWithPromptCacheKey({
            providerNpm: profile.provider.npm,
            sessionId: run.sessionId,
            providerOptions: preparedProviderOptions
          });
        const jsonProviderOptions: Record<string, JSONValue> = {};
        for (const [key, value] of Object.entries(providerOptions)) {
          const jsonValue = toJsonValue(value);
          if (jsonValue !== undefined) jsonProviderOptions[key] = jsonValue;
        }
        requestBase.providerOptions = {
          [runtimeOptions.providerKey]: jsonProviderOptions,
        };
      }
      // 自定义重试策略由本文件控制,禁用 AI SDK 内建重试避免双重重试。
      if (includeRawChunks) requestBase.includeRawChunks = true;

      const materializedMessages = frozen?.materialized ?? await materializePromptAttachments({
        messages: providerMessages as PromptContext["messages"],
        attachmentStorage: this.attachmentStorage,
        run,
        providerNpm: profile.provider.npm,
      });
      return { requestBase, availableToolNames, materializedMessages, conversationStateAdapter, preparedInvocation };
    };
    const modelIdleTimeoutMs = Math.max(0, Math.floor(profile.runtime.modelIdleTimeoutMs));
    const modelTotalTimeoutMs = Math.max(0, Math.floor(profile.runtime.modelTotalTimeoutMs));
    const modelRequestMaxRetries = normalizeModelRequestMaxRetries(profile.runtime.modelRequestMaxRetries);
    const modelRequestRetryBackoffMaxMs = normalizeRetryBackoffMaxMs(profile.runtime.modelRequestRetryBackoffMaxMs);


    let attempt = await prepareAttempt(context, frozen ?? undefined);
    const debugAttempt = () => projectAssistantDebugRecord({ status: "running", request: { ...attempt.requestBase, messages: attempt.materializedMessages } }).request;
    let attemptDebugRequest = debugAttempt();
    const sharedPreparationMs = sharedPreparationStartedAt === null ? null
      : params.contextPreparationMs! + this.preparationNowMsFn() - sharedPreparationStartedAt;

    const createAssistant = async (messageId: string, retry = false) => {
      const request = {
        workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, messageId,
        ...(inputBinding ? { inputBinding } : {}),
        ...(retry ? { retry: { expectedHeadMessageId: context.headMessageId, expectedRevision: context.sessionRevision } } : {}),
        createdAt: this.nowMsFn(),
      };
      await this.retryIdempotentControlWrite("create streaming assistant", signal, () => this.apiClient.createStreamingAssistant(request));
    };
    let assistantMessageId: string;
    if (recoveryContinuation.messageId) {
      const previous = context.interactiveInput?.activeAssistantBinding;
      const sameRecoveryInput = inputBinding && previous?.messageId === recoveryContinuation.messageId
        && previous.inputBinding.snapshotHash === inputBinding.snapshotHash
        && previous.inputBinding.effectiveInputPolicyVersion === inputBinding.effectiveInputPolicyVersion
        && canonicalQueueInputJson([...previous.inputBinding.inputReceiptIds].sort()) === canonicalQueueInputJson([...inputBinding.inputReceiptIds].sort());
      // These providers cannot append a fresh stream to unknown partial replay Parts.
      const providerRequiresReplacement = profile.provider.npm === "@ai-sdk/moonshotai" || profile.provider.npm === "@ai-sdk/deepseek";
      if ((inputBinding && !sameRecoveryInput) || providerRequiresReplacement) {
        const newMessageId = newSortableId("message");
        const request = {
          workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
          oldMessageId: recoveryContinuation.messageId, newMessageId,
          ...(inputBinding ? { inputBinding: { ...inputBinding, mode: "recovery_reprepare" as const } } : {}),
          runNoticeText: "", retryCount: 0, nextRetryAt: null, createdAt: this.nowMsFn(),
        };
        const replaced = await this.retryControlWrite("replace recovery streaming assistant", signal, () => this.apiClient.replaceStreamingAssistant(request));
        assertFencedWriteUpdated("replace recovery streaming assistant", replaced);
        recoveryContinuation.messageId = null;
        assistantMessageId = newMessageId;
      } else {
        if (sameRecoveryInput) inputBinding = previous!.inputBinding;
        const resumedMessageId = recoveryContinuation.messageId;
        const request = {
          workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
          messageId: resumedMessageId, ...(inputBinding ? { inputBinding } : {}),
        };
        const claim = await this.retryControlWrite("resume streaming assistant", signal, () => this.apiClient.resumeStreamingAssistant(request));
        assertFencedWriteUpdated("resume streaming assistant", claim);
        recoveryContinuation.messageId = null;
        assistantMessageId = resumedMessageId;
      }
    } else {
      assistantMessageId = newSortableId("message");
      await createAssistant(assistantMessageId);
    }

    const assistantStreamFlushIntervalMs = 1_000;
    const assistantStreamFlushCharsThreshold = 160;
    let orderedParts: StreamingAssistantPart[] = [];
    let streamPartVersion = 0;
    let streamedCharsSinceLastFlush = 0;
    let activeAttempt: ProviderConversationStateAttempt | undefined;
    const attachPartReplay = (part: StreamingAssistantPart) => {
      try {
        const replay = activeAttempt?.createPartReplay?.({
          id: part.id, type: part.type,
          ...(part.type === "tool_call" && part.providerToolCallId ? { providerToolCallId: part.providerToolCallId } : {}),
        });
        if (!replay) return;
        if (replay.item.type !== (part.type === "tool_call" && replay.provider.npm === "@ai-sdk/openai" ? "function_call" : part.type)) {
          throw new AgentProviderReplayUpdateError("provider replay part type mismatch");
        }
        if (part.providerReplay && serializeAgentProviderReplay(part.providerReplay) !== serializeAgentProviderReplay(replay)) {
          throw new AgentProviderReplayUpdateError("provider replay part identity mismatch");
        }
        if (part.providerReplay) return;
        part.providerReplay = replay as StreamingAssistantPart["providerReplay"];
        streamPartVersion += 1;
      } catch {
        // An Adapter or serializer may throw private metadata. Never leak its message or retry the model.
        throw new AgentProviderReplayUpdateError("provider replay part materialization failed");
      }
    };
    const textFromParts = () => orderedParts
      .filter((part): part is Extract<StreamingAssistantPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
    const reasoningFromParts = () => orderedParts
      .filter((part): part is Extract<StreamingAssistantPart, { type: "reasoning" }> => part.type === "reasoning")
      .map((part) => part.text)
      .join("");
    const toolCallsFromParts = () => orderedParts
      .filter((part): part is Extract<StreamingAssistantPart, { type: "tool_call" }> => part.type === "tool_call")
      .map((part) => part.toolCall);
    // SDK IDs identify the current stream block, not a globally unique DB Part. Some
    // SDKs reuse reasoning-0 after text (and across requests). OpenAI keeps its item IDs.
    const activeStreamParts = new Map<string, string>();
    let lastStreamType: "text" | "reasoning" | null = null;
    const localStreamPartId = (type: "text" | "reasoning", id: string, start = false) => {
      if (!attempt.conversationStateAdapter?.scopeStreamPartIds || id.startsWith(`${assistantMessageId}:part:`)) return id;
      if (id.startsWith(`${assistantMessageId}:stream:`)) return id;
      if (lastStreamType !== type) activeStreamParts.clear();
      lastStreamType = type;
      const key = `${type}:${id}`;
      if (start && activeStreamParts.has(key)) {
        throw new AgentProviderReplayUpdateError("provider stream block was started twice without ending");
      }
      let partId = activeStreamParts.get(key);
      if (!partId) {
        partId = `${assistantMessageId}:stream:${orderedParts.length}`;
        activeStreamParts.set(key, partId);
      }
      return partId;
    };
    const ensureStreamTextPart = (type: "text" | "reasoning", id: string) => {
      const existing = orderedParts.find((part) => part.id === id);
      if (existing) {
        if (existing.type !== type) throw new AgentProviderReplayUpdateError("provider stream part id changed type");
        attachPartReplay(existing);
        return existing;
      }
      const part: Extract<StreamingAssistantPart, { type: typeof type }> = {
        id,
        position: orderedParts.length,
        type,
        text: "",
      } as Extract<StreamingAssistantPart, { type: typeof type }>;
      orderedParts.push(part);
      attachPartReplay(part);
      streamPartVersion += 1;
      return part;
    };
    const appendStreamText = (type: "text" | "reasoning", delta: string, streamId?: string) => {
      const last = orderedParts.at(-1);
      const id = streamId
        ? localStreamPartId(type, streamId)
        : (last?.type === type ? last.id : `${assistantMessageId}:part:${orderedParts.length}`);
      const part = ensureStreamTextPart(type, id);
      if (orderedParts.at(-1)?.id !== part.id && delta) {
        throw new AgentProviderReplayUpdateError("provider stream attempted to append text to an earlier part");
      }
      if (delta) {
        part.text += delta;
        streamPartVersion += 1;
        streamedCharsSinceLastFlush += delta.length;
      }
    };
    const upsertProviderReplayPart = (update: ProviderReplayPartUpdate) => {
      const existing = update.type === "function_call"
        ? orderedParts.find((part) => part.type === "tool_call" && part.providerToolCallId === update.providerToolCallId)
        : orderedParts.find((part) => part.id === update.id);
      if (existing) {
        if (existing.type === "text" && update.type === "text") {
          const replayChanged = existing.providerReplay == null
            || serializeAgentProviderReplay(existing.providerReplay) !== serializeAgentProviderReplay(update.providerReplay);
          if (existing.providerReplay && replayChanged) assertAgentProviderReplayUpdateCompatible(existing.providerReplay, update.providerReplay);
          if (update.text != null && !update.text.startsWith(existing.text)) {
            throw new Error("provider replay text must extend the existing cumulative text");
          }
          const textChanged = update.text != null && update.text !== existing.text;
          if (!replayChanged && !textChanged) return;
          if (update.text != null) existing.text = update.text;
          existing.providerReplay = update.providerReplay;
        } else if (existing.type === "reasoning" && update.type === "reasoning") {
          const replayChanged = existing.providerReplay == null
            || serializeAgentProviderReplay(existing.providerReplay) !== serializeAgentProviderReplay(update.providerReplay);
          if (existing.providerReplay && replayChanged) assertAgentProviderReplayUpdateCompatible(existing.providerReplay, update.providerReplay);
          if (update.text != null && !update.text.startsWith(existing.text)) {
            throw new Error("provider replay text must extend the existing cumulative text");
          }
          const textChanged = update.text != null && update.text !== existing.text;
          if (!replayChanged && !textChanged) return;
          if (update.text != null) existing.text = update.text;
          existing.providerReplay = update.providerReplay;
        } else if (existing.type === "tool_call" && update.type === "function_call") {
          if (existing.providerReplay) {
            if (serializeAgentProviderReplay(existing.providerReplay) === serializeAgentProviderReplay(update.providerReplay)) return;
            assertAgentProviderReplayUpdateCompatible(existing.providerReplay, update.providerReplay);
          }
          existing.providerReplay = update.providerReplay;
        } else {
          throw new Error("provider replay update does not match streaming part type");
        }
      } else if (update.type === "text") {
        orderedParts.push({ id: update.id, position: orderedParts.length, type: "text", text: update.text ?? "", providerReplay: update.providerReplay });
      } else if (update.type === "reasoning") {
        orderedParts.push({ id: update.id, position: orderedParts.length, type: "reasoning", text: update.text ?? "", providerReplay: update.providerReplay });
      } else {
        throw new AgentProviderReplayUpdateError("function_call replay requires a matching tool_call call_id");
      }
      // metadata-only 也是原生 Provider 输出。版本推进使 flush 与 retry replacement
      // 不再依赖可见文本长度。
      streamPartVersion += 1;
    };
    const appendToolCall = (
      toolName: string,
      toolCallId: string,
      args: Record<string, unknown>,
      providerReplay?: ProviderReplayFor<"function_call" | "tool_call">,
    ) => {
      const existing = orderedParts.find((part) => part.type === "tool_call" && part.providerToolCallId === toolCallId);
      if (existing?.type === "tool_call") {
        attachPartReplay(existing);
        const sameCall = existing.toolName === toolName && JSON.stringify(existing.input) === JSON.stringify(args);
        if (!sameCall) {
          throw new AgentProviderReplayUpdateError("tool-call call_id was reused with different name or input");
        }
        if (providerReplay) {
          if (existing.providerReplay) {
            if (serializeAgentProviderReplay(existing.providerReplay) === serializeAgentProviderReplay(providerReplay)) return;
            assertAgentProviderReplayUpdateCompatible(existing.providerReplay, providerReplay);
          }
          existing.providerReplay = providerReplay;
          streamPartVersion += 1;
        }
        return;
      }
      const callPartId = `${assistantMessageId}:part:${orderedParts.length}`;
      const toolCall: ToolCall = { toolName, toolCallId, args, callPartId };
      orderedParts.push({
        id: callPartId,
        position: orderedParts.length,
        type: "tool_call",
        toolName,
        input: args,
        providerToolCallId: toolCallId || null,
        toolCall,
        ...(providerReplay == null ? {} : { providerReplay }),
      });
      attachPartReplay(orderedParts.at(-1)!);
      streamPartVersion += 1;
    };
    const startedAt = this.nowMsFn();
    let responseTotalTokens: number | null = null;

    await writeAssistantDebugRecord({
      logger: this.logger,
      workspacePath: run.workspacePath,
      recordId: assistantMessageId,
      input: {
        status: "running",
        startedAt,
        meta: {
          workspaceId: run.workspaceId,
          sessionId: run.sessionId,
          runId: run.runId,
          turnId,
          step,
          messageId: assistantMessageId
        },
        request: attemptDebugRequest,
        retryPolicy: {
          firstBackoffMs: MODEL_RETRY_BACKOFF_BASE_MS,
          maxBackoffMs: modelRequestRetryBackoffMaxMs,
        }
      }
    });

    let retryCount = 0;
    let successfulStream: any = null;
    let lastFlushedPartVersion = 0;
    let lastFlushAt = this.nowMsFn();
    let pendingFlush = false;
    let retryNoticePendingClear = false;

    const clearRetryNoticeAfterSuccess = async () => {
      if (!retryNoticePendingClear) return;
      const request = {
        workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
        runNoticeText: "", modelRequestError: null, retryCount: 0, nextRetryAt: null, updatedAt: this.nowMsFn()
      };
      await this.retryControlWrite("clear retry notice", signal, async () =>
        await this.apiClient.updateRunNotice(request)
      );
      retryNoticePendingClear = false;
    };

    const flushAssistant = async (force = false, clearRetryNotice = true) => {
      if (!force && streamPartVersion === lastFlushedPartVersion) return;
      const parts: AgentApiFlushAssistantPartsRequest["parts"] = orderedParts.map((part) => {
        if (part.type === "text") {
          return {
            id: part.id, position: part.position, type: "text" as const, text: part.text,
            ...(part.providerReplay == null ? {} : { providerReplay: part.providerReplay }),
          };
        }
        if (part.type === "reasoning") {
          return {
            id: part.id, position: part.position, type: "reasoning" as const, text: part.text,
            ...(part.providerReplay == null ? {} : { providerReplay: part.providerReplay }),
          };
        }
        return {
          id: part.id,
          position: part.position,
          type: "tool_call" as const,
          toolName: part.toolName,
          input: part.input,
          providerToolCallId: part.providerToolCallId,
          ...(part.providerReplay == null ? {} : { providerReplay: part.providerReplay }),
        };
      });
      const request = {
        workspaceId: run.workspaceId,
        sessionId: run.sessionId,
        runId: run.runId,
        messageId: assistantMessageId,
        parts,
        updatedAt: this.nowMsFn()
      };
      await this.retryControlWrite("flush assistant parts", signal, async () =>
        await this.apiClient.flushAssistantParts(request)
      );
      lastFlushedPartVersion = streamPartVersion;
      streamedCharsSinceLastFlush = 0;
      lastFlushAt = this.nowMsFn();
      pendingFlush = false;
      if (clearRetryNotice && (hasVisibleAssistantText(textFromParts()) || reasoningFromParts().length > 0 || toolCallsFromParts().length > 0)) {
        await clearRetryNoticeAfterSuccess();
      }
    };

    const maybeFlushAssistantStreaming = async (force = false) => {
      const now = this.nowMsFn();
      const deltaChars = streamedCharsSinceLastFlush;
      if (
        force
        || deltaChars >= assistantStreamFlushCharsThreshold
        || now - lastFlushAt >= assistantStreamFlushIntervalMs
      ) {
        await flushAssistant(true);
        return;
      }
      pendingFlush = true;
    };

    let retryDelayMs = 0;
    const resetFailedAttempt = () => {
      orderedParts = [];
      activeStreamParts.clear();
      lastStreamType = null;
      streamPartVersion = 0;
      streamedCharsSinceLastFlush = 0;
      responseTotalTokens = null;
      lastFlushedPartVersion = 0;
      lastFlushAt = this.nowMsFn();
      pendingFlush = false;
      retryNoticePendingClear = true;
    };

    while (true) {
      if (signal.aborted) {
        return { aborted: true as const, assistantMessageId };
      }
      if (retryCount > 0 && (!await this.modelRetrySleepFn(retryDelayMs, signal) || signal.aborted)) {
        return { aborted: true as const, assistantMessageId };
      }
      // Retry attempts sample independently; never charge them the shared preparation again.
      const preparationSampled = retryCount === 0 ? sharedPreparationMs !== null : this.preparationRandomFn() < REQUEST_PREPARATION_SAMPLE_RATE;
      let attemptPreparationStartedAt = preparationSampled && retryCount === 0 ? this.preparationNowMsFn() : null;
      let retryPreparationMs: number | null = null;
      if (retryCount > 0) {
        // The failed attempt's Parts are kept on the superseded message for inspection,
        // not in the effective history or the next Provider replay.
        const discard = { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
          messageId: assistantMessageId, updatedAt: this.nowMsFn() };
        const discardOperation = "discard failed streaming assistant";
        const discarded = await this.retryIdempotentControlWrite(discardOperation, signal, async () => {
          const receipt = await this.apiClient.discardStreamingAssistant(discard);
          if (receipt?.result !== "updated" && receipt?.result !== "ignored" && receipt?.result !== "missing") {
            const { method, path } = AgentApiEndpoints.discardStreamingAssistant;
            throw new InternalRpcInvalidResponseError({ method, endpoint: path, stage: "schema" });
          }
          return receipt.result;
        });
        if (discarded === "ignored") throw new FencedWriteIgnoredError(discardOperation);
        if (discarded === "missing") throw new FencedWriteMissingError(discardOperation);
        const reload = () => {
          if (preparationSampled) attemptPreparationStartedAt = this.preparationNowMsFn();
          return this.readModelContext(run);
        };
        context = await reload();
        if (context.pendingTools.length) throw new FencedWriteIgnoredError("model retry boundary changed");
        context = await this.maybeApplyReadyCompaction(profile, run, context, signal, reload);
        if (signal.aborted) return { aborted: true as const, assistantMessageId };
        if (context.pendingTools.length) throw new FencedWriteIgnoredError("model retry boundary changed");
        let retryFrozen: Awaited<ReturnType<AgentRunner["evaluateInteractiveModelContext"]>> | undefined;
        if (inputBinding) {
          const nextIds = context.interactiveInput?.interactive ? context.interactiveInput.inputReceiptIds : null;
          if (!nextIds || canonicalQueueInputJson([...nextIds].sort()) !== canonicalQueueInputJson([...inputBinding.inputReceiptIds].sort())) {
            throw new ControlWritePermanentError("rebind retry input", new Error("Injected input set changed"));
          }
          retryFrozen = await this.evaluateInteractiveModelContext(profile, run, context);
          inputBinding = { ...inputBinding, inputReceiptIds: nextIds, inputRevision: context.sessionRevision, snapshotHash: retryFrozen.snapshotHash };
        }
        attempt = await prepareAttempt(context, retryFrozen);
        if (attemptPreparationStartedAt !== null) retryPreparationMs = Math.max(0, Math.round(this.preparationNowMsFn() - attemptPreparationStartedAt));
        assistantMessageId = newSortableId("message");
        await createAssistant(assistantMessageId, true);
        resetFailedAttempt();
      }
      const { requestBase, materializedMessages, conversationStateAdapter, preparedInvocation, availableToolNames } = attempt;
      if (retryCount > 0) attemptDebugRequest = debugAttempt();

      // 用独立 controller 承载“用户取消”和“空闲/总超时”中止。
      // 仅将“用户取消”(signal.aborted)视为 run cancelled。
      const requestController = new AbortController();
      let idleTimedOut = false;
      let totalTimedOut = false;
      let lastChunkAt = this.nowMsFn();
      const attemptStartPartVersion = streamPartVersion;
      const attemptProducedOutput = () => streamPartVersion > attemptStartPartVersion;
      const conversationStateAttempt = conversationStateAdapter && preparedInvocation
        ? conversationStateAdapter.createAttempt(preparedInvocation.attemptContext) : undefined;
      activeAttempt = conversationStateAttempt;
      let attemptStream: RuntimeStreamResult | null = null;
      let attemptResponseTotalTokens: number | null = null;
      let attemptReachedTerminal = false;
      let attemptSucceeded = false;
      let attemptLocalFailure = false;

      const onOuterAbort = () => {
        requestController.abort();
      };
      if (signal.aborted) {
        requestController.abort();
      } else {
        signal.addEventListener("abort", onOuterAbort, { once: true });
      }

      let idleTimer: NodeJS.Timeout | null = null;
      if (modelIdleTimeoutMs > 0) {
        const checkIntervalMs = Math.max(50, Math.min(1000, Math.floor(modelIdleTimeoutMs / 4)));
        idleTimer = setInterval(() => {
          if (requestController.signal.aborted) return;
          const elapsed = this.nowMsFn() - lastChunkAt;
          if (elapsed < modelIdleTimeoutMs) return;
          idleTimedOut = true;
          requestController.abort();
        }, checkIntervalMs);
      }

      let totalTimer: NodeJS.Timeout | null = null;
      if (modelTotalTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          if (requestController.signal.aborted) return;
          totalTimedOut = true;
          requestController.abort();
        }, modelTotalTimeoutMs);
      }

      const request = {
        ...requestBase,
        abortSignal: requestController.signal,
        messages: materializedMessages
      } satisfies RuntimeStreamRequest;

      const requestPreparationMs = retryCount > 0 ? retryPreparationMs
        : attemptPreparationStartedAt === null ? null : Math.max(0, Math.round(sharedPreparationMs! + this.preparationNowMsFn() - attemptPreparationStartedAt));
      const analyticsModelStartedAt = this.nowMsFn();
      const analyticsAttemptNo = retryCount + 1;
      const analyticsModelCallId = newSortableId("model");
      let cacheStep: CacheStep | undefined;
      let finishedSteps = 0;
      let finishEvents = 0;
      let analyticsFinishUsage: AnalyticsUsage | null = null;
      try {
        const analyticsModelPayload = { modelCallId: analyticsModelCallId, runId: run.runId, executionId: run.runId, attemptNo: analyticsAttemptNo, providerId: profile.provider.id ?? "unknown", modelId: profile.model.id ?? "unknown", startedAt: analyticsModelStartedAt, requestPreparationMs, endedAt: null, status: "running" as const, completionQuality: "unknown" as const, timeoutKind: null, inputTokens: null, cacheInputTokens: null, cacheWriteTokens: null, cacheComparable: false, cacheWriteVerified: false, failureKind: null };
        this.analyticsSignals?.emitModel(analyticsModelPayload, "model_invoked", analyticsModelCallId);
        const stream = this.streamTextFn(request);
        attemptStream = stream;
        successfulStream = attemptStream;
        for await (const chunk of stream.fullStream) {
          if (requestController.signal.aborted) break;
          lastChunkAt = this.nowMsFn();
          if (!chunk || typeof chunk !== "object") continue;
          if (chunk.type === "finish-step") {
            finishedSteps++;
            cacheStep = finishedSteps === 1 ? { usage: chunk.usage, providerMetadata: chunk.providerMetadata } : undefined;
          }
          const observedProtocolChunk = conversationStateAttempt?.observeChunk(chunk);
          const providerReplayUpdate = this.providerReplayPartFromChunkFn?.(chunk)
            ?? observedProtocolChunk?.partUpdate;
          if (providerReplayUpdate && providerReplayUpdate.type !== "function_call") {
            ensureStreamTextPart(providerReplayUpdate.type, providerReplayUpdate.id);
            upsertProviderReplayPart(providerReplayUpdate);
            await maybeFlushAssistantStreaming();
          }
          for (const terminalUpdate of observedProtocolChunk?.terminalPartUpdates ?? []) {
            upsertProviderReplayPart(terminalUpdate);
          }
          if ((observedProtocolChunk?.terminalPartUpdates?.length ?? 0) > 0) {
            await maybeFlushAssistantStreaming();
          }
          if (chunk.type === "text-start" || chunk.type === "reasoning-start") {
            const type = chunk.type === "text-start" ? "text" : "reasoning";
            ensureStreamTextPart(type, localStreamPartId(type, chunk.id, true));
            await maybeFlushAssistantStreaming();
            continue;
          }
          if (chunk.type === "text-delta") {
            const delta = chunk.text;
            if (!delta) continue;
            appendStreamText("text", delta, chunk.id);
            await maybeFlushAssistantStreaming();
            continue;
          }
          if (chunk.type === "reasoning-delta") {
            const delta = chunk.text;
            if (!delta) continue;
            appendStreamText("reasoning", delta, chunk.id);
            await maybeFlushAssistantStreaming();
            continue;
          }
          if (chunk.type === "text-end" || chunk.type === "reasoning-end") {
            if (conversationStateAdapter?.scopeStreamPartIds) {
              activeStreamParts.delete(`${chunk.type === "text-end" ? "text" : "reasoning"}:${chunk.id}`);
            }
            continue;
          }
          if (chunk.type === "tool-call") {
            if (conversationStateAdapter?.scopeStreamPartIds) {
              activeStreamParts.clear();
              lastStreamType = null;
            }
            const toolCallReplay = this.providerToolCallReplayFromChunkFn?.(chunk)
              ?? observedProtocolChunk?.toolCallReplay;
            const toolName = normalizeToolName(chunk.toolName, availableToolNames);
            if (!toolName) continue;
            const rawToolCallId = String(chunk.toolCallId || "").trim();
            const toolCallId = rawToolCallId || `${turnId}_call_${toolCallsFromParts().length + 1}`;
            if (toolCallReplay && toolCallReplay.providerToolCallId !== toolCallId) {
              throw new AgentProviderReplayUpdateError("function_call replay call_id does not match tool-call chunk");
            }
            const args = normalizeToolArgs(chunk.input);
            appendToolCall(toolName, toolCallId, args, toolCallReplay?.providerReplay);
            await maybeFlushAssistantStreaming();
            continue;
          }
          if (providerReplayUpdate?.type === "function_call") {
            upsertProviderReplayPart(providerReplayUpdate);
            await maybeFlushAssistantStreaming();
            continue;
          }
          if (chunk.type === "finish") {
            finishEvents++;
            analyticsFinishUsage = normalizeAnalyticsUsage(chunk.totalUsage);
            attemptResponseTotalTokens = extractTotalTokens(chunk.totalUsage) ?? attemptResponseTotalTokens;
            continue;
          }
          if (chunk.type === "error") {
            throw chunk.error instanceof Error ? chunk.error : new Error("Model stream failed", { cause: chunk.error });
          }
          if (chunk.type === "abort") {
            throw new Error("model stream aborted");
          }
        }
        attemptReachedTerminal = true;

        if (signal.aborted) {
          return { aborted: true as const, assistantMessageId };
        }
        if (totalTimedOut) {
          throw new Error(`model total timeout after ${modelTotalTimeoutMs}ms`);
        }
        if (idleTimedOut) {
          throw new Error(`model idle timeout after ${modelIdleTimeoutMs}ms`);
        }
        let protocolValidation: ReturnType<NonNullable<typeof conversationStateAttempt>["finalizeAttempt"]> | undefined;
        try {
          protocolValidation = conversationStateAttempt?.finalizeAttempt();
        } catch {
          throw new AgentProviderReplayUpdateError("provider protocol finalization failed");
        }
        if (protocolValidation && !protocolValidation.ok) {
          // OpenAI Responses reports remote terminal failure/missing terminal through
          // this hook. Preserve its established retry/replacement behavior; chat
          // reasoning validation is a non-retryable local protocol invariant.
          if (profile.provider.npm === "@ai-sdk/openai" && (
            protocolValidation.code === "OPENAI_RESPONSES_TERMINAL_FAILURE"
            || protocolValidation.code === "OPENAI_RESPONSES_UNKNOWN_FINISH_REASON"
            || protocolValidation.code === "OPENAI_RESPONSES_COMPLETED_MISSING"
          )) throw new Error(protocolValidation.message);
          throw new AgentProviderReplayUpdateError(protocolValidation.message);
        }
        // Terminal metadata is already in orderedParts; do not persist the final batch
        // until the provider protocol has accepted the completed stream.
        if (pendingFlush) await flushAssistant(true);
        // replay-only 必须基于本次 Assistant 已实际落地的 reasoning Part，而非 Attempt 观察到的原始 chunk。
        // 严格 round-trip 校验避免 text/function identity 或未知工具 metadata 意外放开空 Assistant。
        const hasPersistedOpenAiReasoningReplay = orderedParts.some((part) => {
          if (part.type !== "reasoning" || part.providerReplay == null) return false;
          try {
            const replay = parseAgentProviderReplay(serializeAgentProviderReplay(part.providerReplay));
            return replay?.item.type === "reasoning"
              && replay.provider.npm === "@ai-sdk/openai"
              && replay.provider.api === "responses"
              && replay.provider.providerId === profile.provider.id
              && replay.provider.model === finalOpenAiModel(profile);
          } catch {
            return false;
          }
        });
        // 仅已通过当前协议终态校验且存在已落地兼容 reasoning replay 的 Adapter 可让空可见内容完成。
        // terminal metadata 在此之前已进入 orderedParts 并经上方 flush 持久化。
        const allowsReplayOnlyAssistant = protocolValidation?.ok === true
          && hasPersistedOpenAiReasoningReplay;
        try {
          const finalReasoning = await successfulStream.reasoningText;
          const finalReasoningText = typeof finalReasoning === "string"
            ? finalReasoning
            : "";
          if (finalReasoningText && reasoningFromParts().length === 0) {
            appendStreamText("reasoning", finalReasoningText);
          }
        } catch {
          // 保留流式阶段已经获取的 reasoning；收尾读取失败不应覆盖有效输出。
        }
        const isNewReasoningProvider = profile.provider.npm === "@ai-sdk/moonshotai" || profile.provider.npm === "@ai-sdk/deepseek";
        const identity = preparedInvocation?.attemptContext;
        const hasTrustedReplayOnlyReasoning = protocolValidation?.ok === true
          && protocolValidation.allowsReplayOnlyAssistant === true
          && reasoningFromParts().trim().length > 0
          && identity != null
          && orderedParts.every((part) => {
            if (!part.providerReplay) return false;
            try {
              const replay = parseAgentProviderReplay(serializeAgentProviderReplay(part.providerReplay));
              if (!replay || !sameAgentReplayProvenance(agentReplayProvenance(replay), identity)) return false;
              return replay.item.type === (part.type === "tool_call" ? "tool_call" : part.type);
            } catch {
              return false;
            }
          });
        if (!hasVisibleAssistantText(textFromParts()) && reasoningFromParts().length === 0 && toolCallsFromParts().length === 0 && !allowsReplayOnlyAssistant) {
          throw new Error("model stream completed without visible text or tool calls");
        }
        if (isNewReasoningProvider && !hasVisibleAssistantText(textFromParts()) && toolCallsFromParts().length === 0
          && !hasTrustedReplayOnlyReasoning) {
          throw new AgentProviderReplayUpdateError("reasoning-only assistant has no verified replay metadata");
        }
        if (attemptResponseTotalTokens == null && attemptStream) {
          attemptResponseTotalTokens = await readStreamTotalTokens(attemptStream);
        }
        responseTotalTokens = attemptResponseTotalTokens;

        // Includes late reasoning and terminal replay metadata; failure belongs to this
        // model Attempt, not to a subsequently completed Assistant write.
        await flushAssistant(true);
        attemptSucceeded = true;

        break;
      } catch (err) {
        if (signal.aborted) {
          await writeAssistantDebugRecord({
            logger: this.logger,
            workspacePath: run.workspacePath,
            recordId: assistantMessageId,
            input: {
              status: "failed",
              startedAt,
              meta: { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, turnId, step, messageId: assistantMessageId, failureKind: "aborted" },
              request: attemptDebugRequest,
              error: err,
            },
          });
          return { aborted: true as const, assistantMessageId };
        }
        if (err instanceof FencedWriteIgnoredError || err instanceof FencedWriteMissingError || err instanceof ControlWritePermanentError || err instanceof AgentProviderReplayUpdateError) {
          attemptLocalFailure = true;
          await writeAssistantDebugRecord({
            logger: this.logger,
            workspacePath: run.workspacePath,
            recordId: assistantMessageId,
            input: {
              status: "failed",
              startedAt,
              meta: { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, turnId, step, messageId: assistantMessageId, failureKind: attemptReachedTerminal ? "assistant-finalization" : "invariant-or-control" },
              request: attemptDebugRequest,
              error: err,
            },
          });
          throw err;
        }
        if (totalTimedOut) {
          err = new Error(`model total timeout after ${modelTotalTimeoutMs}ms`);
        } else if (idleTimedOut) {
          err = new Error(`model idle timeout after ${modelIdleTimeoutMs}ms`);
        }
        const message = safeErrorSummary(err);
        const modelRequestError = buildModelRequestError(err, {
          secrets: [profile.provider.options.apiKey ?? ""],
          ...(totalTimedOut ? { timeout: { kind: "total" as const, durationMs: modelTotalTimeoutMs } }
            : idleTimedOut ? { timeout: { kind: "idle" as const, durationMs: modelIdleTimeoutMs } } : {}),
        });

        if (retryCount >= modelRequestMaxRetries) {
          // Publish the actual final failure too (including zero-retry runs). The
          // terminal transaction preserves this entry only for failed outcomes.
          const request = {
            workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
            runNoticeText: `Request failed: ${message}`, modelRequestError,
            retryCount, nextRetryAt: null, updatedAt: this.nowMsFn(),
          };
          await this.retryControlWrite("publish final model error", signal, async () =>
            await this.apiClient.updateRunNotice(request)
          );
          throw err;
        }

        {
          const delayMs = computeRetryBackoffMs(retryCount, modelRequestRetryBackoffMaxMs);
          const retryAttempt = retryCount + 1;
          const noticeText = `Request failed, retrying in ${Math.floor(delayMs / 1000)}s (attempt ${retryAttempt}): ${message}`;
          const nextRetryAt = this.nowMsFn() + delayMs;
          retryCount = retryAttempt;
          if (attemptProducedOutput()) await flushAssistant(true, false);
          const request = {
            workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
            runNoticeText: noticeText, modelRequestError, retryCount: retryAttempt, nextRetryAt, updatedAt: this.nowMsFn(),
          };
          await this.retryControlWrite("update retry notice", signal, () => this.apiClient.updateRunNotice(request));
          retryNoticePendingClear = true;

          await writeAssistantDebugRecord({
            logger: this.logger,
            workspacePath: run.workspacePath,
            recordId: assistantMessageId,
            input: {
              status: "failed",
              meta: {
                workspaceId: run.workspaceId,
                sessionId: run.sessionId,
                runId: run.runId,
                turnId,
                step,
                messageId: assistantMessageId,
                retryAttempt,
                nextRetryInMs: delayMs
              },
              request: attemptDebugRequest,
              error: err,
            }
          });

          retryDelayMs = delayMs;
          continue;
        }
      } finally {
        // Failed/retried streams may expose a never-settling usage promise.
        // Never let an optional Analytics observation delay the retry path.
        // Only a single finish-step pairs SDK usage with its provider metadata.
        // A multi-step totalUsage must never be mixed with last-step metadata.
        const analyticsUsage = attemptReachedTerminal && attemptStream
          ? await readStreamAnalyticsUsage(attemptStream, finishedSteps === 1 ? cacheStep : undefined,
            profile.provider.npm,
            attemptSucceeded && !requestController.signal.aborted && finishedSteps === 1 && finishEvents === 1 ? analyticsFinishUsage : null,
            finishedSteps > 1)
          : normalizeAnalyticsUsage(null);
        const analyticsAttemptStatus = requestController.signal.aborted ? (idleTimedOut || totalTimedOut ? "timed_out" : "cancelled") : (attemptSucceeded ? "completed" : "failed");
        this.analyticsSignals?.emitModel({ modelCallId: analyticsModelCallId, runId: run.runId, executionId: run.runId, attemptNo: analyticsAttemptNo, providerId: profile.provider.id ?? "unknown", modelId: profile.model.id ?? "unknown", startedAt: analyticsModelStartedAt, requestPreparationMs, endedAt: this.nowMsFn(), status: analyticsAttemptStatus, completionQuality: "observed", timeoutKind: idleTimedOut ? "idle" : totalTimedOut ? "total" : null, ...analyticsUsage, failureKind: analyticsAttemptStatus === "completed" ? null : analyticsAttemptStatus === "timed_out" ? "timeout" : analyticsAttemptStatus === "cancelled" ? "cancelled" : attemptLocalFailure ? "other" : "provider" }, "model_finished", analyticsModelCallId);

        if (idleTimer) clearInterval(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        try {
          signal.removeEventListener("abort", onOuterAbort);
        } catch {
          // ignore
        }
      }
    }

    const recognizedCalls = toolCallsFromParts();
    let terminalFailureLogged = false;
    const writeTerminalFailure = async (failureKind: string, error: unknown) => {
      if (terminalFailureLogged) return;
      terminalFailureLogged = true;
      await writeAssistantDebugRecord({
        logger: this.logger,
        workspacePath: run.workspacePath,
        recordId: assistantMessageId,
        input: {
          status: "failed",
          startedAt,
          meta: {
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            runId: run.runId,
            turnId,
            step,
            messageId: assistantMessageId,
            failureKind,
          },
          request: attemptDebugRequest,
          response: {
            text: textFromParts(),
            reasoningText: reasoningFromParts(),
            toolCalls: recognizedCalls,
          },
          error,
        },
      });
    };
    let terminalAssistantCommitted = false;
    let interactiveContinue = false;
    let interactiveDecisionCommitted = false;
    try {
      const executions: Array<{ id: string; callPartId: string; originSessionId: string; originRunId: string; status: "queued" }> = [];
      for (const call of recognizedCalls) {
        const signature = toolSignature(call.toolName, call.args);
        const count = (repeatedToolCallCounter.get(signature) ?? 0) + 1;
        repeatedToolCallCounter.set(signature, count);
        if (LOOP_REPEAT_TOOL_CALL_THRESHOLD > 0 && count > LOOP_REPEAT_TOOL_CALL_THRESHOLD) {
          throw new Error(`repeated tool call threshold exceeded: ${call.toolName}`);
        }

        executions.push({
          id: newSortableId("tool-execution"),
          callPartId: call.callPartId,
          originSessionId: run.sessionId,
          originRunId: run.runId,
          status: "queued"
        });
      }

      // 已在有效输出校验前读取收尾 reasoning，确保 reasoning-only 响应可正常完成。

      const completeRequest = {
        workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
        messageId: assistantMessageId, executions,
        responseTotalTokens, updatedAt: this.nowMsFn()
      };
      const hasVisibleText = hasVisibleAssistantText(textFromParts()) || reasoningFromParts().length > 0;
      const terminalAssistant = executions.length === 0 && (hasVisibleText || emptyResponseCount + 1 >= EMPTY_RESPONSE_COMPLETE_THRESHOLD);
      if (terminalAssistant && inputBinding) {
        const request = { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId, operationId: newSortableId("queue-complete"),
          messageId: assistantMessageId, responseTotalTokens, updatedAt: completeRequest.updatedAt };
        let uncertain = false;
        try {
          const result = await this.retryIdempotentControlWrite("complete interactive assistant", signal, async () => {
            try { return await this.apiClient.completeInteractiveAssistant(request); }
            catch (error) { if (isRetryableControlWriteError(error) || error instanceof InternalRpcInvalidResponseError || signal.aborted) uncertain = true; throw error; }
          });
          interactiveDecisionCommitted = true;
          interactiveContinue = result.decision === "continue";
          terminalAssistantCommitted = !interactiveContinue;
        } catch (error) { if (uncertain) throw new TerminalAssistantOutcomeUncertainError(); throw error; }
      } else if (terminalAssistant) {
        const code: "run_completed" | "subtask_completed" = run.runKind === "subtask" ? "subtask_completed" : "run_completed";
        const terminalRequest = {
          workspaceId: completeRequest.workspaceId,
          sessionId: completeRequest.sessionId,
          runId: completeRequest.runId,
          messageId: completeRequest.messageId,
          responseTotalTokens: completeRequest.responseTotalTokens,
          intent: { status: "completed" as const, code, detail: null },
          updatedAt: completeRequest.updatedAt,
        };
        let outcomeMayHaveCommitted = false;
        try {
          await this.retryControlWrite("complete terminal assistant", signal, async () => {
            try {
              return await this.apiClient.completeTerminalAssistant(terminalRequest);
            } catch (error) {
              // Preserve uncertainty across retries. A later permanent error
              // or cancellation cannot disprove an earlier lost response.
              if (isRetryableControlWriteError(error) || error instanceof InternalRpcInvalidResponseError || signal.aborted) outcomeMayHaveCommitted = true;
              throw error;
            }
          });
        } catch (error) {
          if (outcomeMayHaveCommitted) throw new TerminalAssistantOutcomeUncertainError();
          throw error;
        }
        terminalAssistantCommitted = true;
      } else {
        await this.retryControlWrite("complete assistant", signal, async () =>
          await this.apiClient.completeAssistant(completeRequest)
        );
      }

      await writeAssistantDebugRecord({
        logger: this.logger,
        workspacePath: run.workspacePath,
        recordId: assistantMessageId,
        input: {
          status: "completed",
          startedAt,
          finishedAt: this.nowMsFn(),
          meta: {
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            runId: run.runId,
            turnId,
            step,
            messageId: assistantMessageId
          },
          request: attemptDebugRequest,
          response: {
            text: textFromParts(),
            reasoningText: reasoningFromParts(),
            toolCalls: recognizedCalls,
            usage: responseTotalTokens == null ? null : { totalTokens: responseTotalTokens }
          }
        }
      });
      await clearRetryNoticeAfterSuccess();

      return {
        aborted: false as const,
        toolCallCount: recognizedCalls.length,
        responseTotalTokens,
        assistantMessageId,
        terminalIntentPersisted: terminalAssistant && !interactiveContinue,
        interactiveContinue,
        hasVisibleText,
        availableToolNames: recognizedCalls.length > 0 ? attempt.availableToolNames : undefined
      };
    } catch (err) {
      if (interactiveDecisionCommitted && interactiveContinue) return { aborted: false as const, toolCallCount: 0, assistantMessageId,
        terminalIntentPersisted: false, interactiveContinue: true, hasVisibleText: hasVisibleAssistantText(textFromParts()) || reasoningFromParts().length > 0 };
      if (terminalAssistantCommitted) {
        // Debug/notice cleanup after the atomic commit must never replace the
        // durable completed intent, even if cancellation interrupted cleanup.
        this.logger.warn(`terminal Assistant post-commit cleanup failed: ${run.sessionId} ${run.runId}`);
        return { aborted: false as const, toolCallCount: 0, assistantMessageId,
          terminalIntentPersisted: true, hasVisibleText: hasVisibleAssistantText(textFromParts()) || reasoningFromParts().length > 0 };
      }
      await writeTerminalFailure("assistant-finalization", err);
      throw err;
    }
  }

  private async processRun(run: QueuedRun, signal: AbortSignal) {
    const analyticsExecutionStartedAt = this.nowMsFn();
    this.analyticsSignals?.emitExecution({ executionId: run.runId, runId: run.runId, runtimeKind: "agent_worker", runKind: run.runKind ?? "user", parentRunId: null, queuedAt: null, startedAt: analyticsExecutionStartedAt, endedAt: null, endTimeQuality: "unknown", endReason: null }, "execution_started");
    type TerminalStatus = "completed" | "failed" | "cancelled";
    type TerminalTuple = { status: TerminalStatus; code: import("@agent-workbench/shared").AgentTerminalResultCode; detail: null };
    let terminalTuple: TerminalTuple | null = null;
    let terminalIntentPersisted = false;
    let terminalConverged = false;
    let terminalDeadline: number | null = null;
    let terminalIntentAttempts = 0;
    let terminalConvergenceAttempts = 0;
    const terminalCode = (status: TerminalStatus) => {
      if (status === "cancelled") return "run_cancelled" as const;
      if (run.runKind === "manual_compaction") {
        if (status === "completed") throw new Error("manual compaction success requires an atomic summary commit");
        return "compaction_failed" as const;
      }
      if (run.runKind === "subtask") return status === "completed" ? "subtask_completed" as const : "subtask_failed" as const;
      return status === "completed" ? "run_completed" as const : "run_failed" as const;
    };
    const finishOnce = async (requested: TerminalStatus | TerminalTuple, options: { intentAlreadyPersisted?: boolean } = {}) => {
      if (terminalConverged) return;
      const tuple = typeof requested === "string"
        ? { status: requested, code: terminalCode(requested), detail: null } as TerminalTuple
        : requested;
      if (terminalTuple && (terminalTuple.status !== tuple.status || terminalTuple.code !== tuple.code || terminalTuple.detail !== tuple.detail)) {
        throw new Error("terminal result conflicts with an already selected tuple");
      }
      terminalTuple ??= tuple;
      terminalIntentPersisted ||= options.intentAlreadyPersisted === true;
      terminalDeadline ??= this.nowMsFn() + 10_000;
      const request = { workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId };
      const retryPhase = async (phase: "intent" | "convergence") => {
        const attempts = () => phase === "intent" ? terminalIntentAttempts : terminalConvergenceAttempts;
        const incrementAttempts = () => {
          if (phase === "intent") terminalIntentAttempts += 1;
          else terminalConvergenceAttempts += 1;
        };
        while (attempts() < 3) {
          const remaining = terminalDeadline! - this.nowMsFn();
          if (remaining <= 0) break;
          try {
            incrementAttempts();
            if (phase === "intent") {
              await this.apiClient.persistRunTerminalIntent({
                ...request,
                ...terminalTuple!,
                updatedAt: this.nowMsFn(),
              }, { timeoutMs: remaining });
            } else {
              await this.apiClient.convergeRunTerminal({
                ...request,
                updatedAt: this.nowMsFn(),
              }, { timeoutMs: remaining });
            }
            return;
          } catch (err) {
            if (!isRetryableTerminalControlError(err)) throw err;
            if (attempts() >= 3 || terminalDeadline! - this.nowMsFn() <= 250) throw err;
            await new Promise<void>((resolve) => setTimeout(resolve, 250));
          }
        }
        throw new Error(`terminal ${phase} control budget exhausted`);
      };
      if (!terminalIntentPersisted) {
        await retryPhase("intent");
        terminalIntentPersisted = true;
      }
      await retryPhase("convergence");
      terminalConverged = true;
      this.analyticsSignals?.emitExecution({ executionId: run.runId, runId: run.runId, runtimeKind: "agent_worker", runKind: run.runKind ?? "user", parentRunId: null, queuedAt: null, startedAt: analyticsExecutionStartedAt, endedAt: this.nowMsFn(), endTimeQuality: "observed", endReason: terminalTuple!.status === "completed" ? "completed" : terminalTuple!.status === "cancelled" ? "cancelled" : "failed" }, "execution_finished");
    };
    const tryFinishOnce = async (status: TerminalStatus | TerminalTuple, options?: { intentAlreadyPersisted?: boolean }) => {
      try {
        await finishOnce(status, options);
      } catch (err) {
        if (err instanceof ApiConflictError) {
          this.logger.warn(`run append conflict, stop run: ${run.sessionId} ${run.runId}`);
          return;
        }
        throw err;
      }
    };
    const convergeExistingTerminalIntent = async () => {
      // This endpoint never creates an intent: if the request was not committed
      // and no cancellation won the race, it fails without selecting a tuple.
      const deadline = this.nowMsFn() + 10_000;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const remaining = deadline - this.nowMsFn();
        if (remaining <= 0) break;
        try {
          const result = await this.apiClient.convergeRunTerminal({
            workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
            updatedAt: this.nowMsFn(),
          }, { timeoutMs: remaining });
          this.analyticsSignals?.emitExecution({ executionId: run.runId, runId: run.runId, runtimeKind: "agent_worker", runKind: run.runKind ?? "user", parentRunId: null, queuedAt: null, startedAt: analyticsExecutionStartedAt, endedAt: this.nowMsFn(), endTimeQuality: "observed", endReason: result.finalStatus }, "execution_finished");
          return;
        } catch (error) {
          if (!isRetryableTerminalControlError(error) || attempt === 3 || deadline - this.nowMsFn() <= 250) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
        }
      }
      throw new Error("existing terminal intent convergence budget exhausted");
    };
    let modelStepFailure: unknown = null;
    try {
      await this.apiClient.markRunWorkInProgress({
        workspaceId: run.workspaceId,
        sessionId: run.sessionId,
        runId: run.runId,
        updatedAt: nowMs(),
      });
      const profile = await this.apiClient.getExecutionProfile({
        workspaceId: run.workspaceId,
        sessionId: run.sessionId,
        runId: run.runId
      });

      let step = 0;
      const repeatedToolCallCounter = new Map<string, number>();
      const recoveryContinuation = run.recoveryContinuation ?? { messageId: run.resumeAssistantMessageId ?? null };
      let emptyResponseCount = 0;

      // 手动压缩: 仅执行一次 compaction,不进入正常 step 循环.
      if (run.runKind === "manual_compaction") {
        const compacted = await this.runManualCompaction(profile, run, signal);
        if (compacted.kind === "committed") {
          await finishOnce({ status: "completed", code: "compaction_completed", detail: null }, { intentAlreadyPersisted: true });
          return;
        }
        if (compacted.kind === "failed" && compacted.reason === "commit_outcome_uncertain") {
          this.logger.warn(`compaction commit outcome uncertain; stop run without selecting terminal tuple: ${run.sessionId} ${run.runId}`);
          return;
        }
        if (signal.aborted) {
          await finishOnce("cancelled");
          return;
        }
        if (compacted.kind === "busy" || compacted.kind === "incompatible") {
          await finishOnce({ status: "failed", code: compacted.kind === "busy" ? "compaction_background_in_progress" : "compaction_background_incompatible", detail: null });
          return;
        }
        if (compacted.kind === "skipped" && compacted.reason === "cas_conflict") throw new CompactionConflictError();
        if (compacted.kind === "unavailable") {
          await finishOnce({ status: "failed", code: "compaction_provider_unavailable", detail: null });
          return;
        }
        if (compacted.kind === "skipped") {
          await finishOnce({
            status: "completed",
            code: compacted.reason === "no_prefix" ? "compaction_not_needed"
              : compacted.reason === "oversized_tail" ? "compaction_oversized_tail"
              : "compaction_no_progress",
            detail: null,
          });
          return;
        }
        if (compacted.kind === "blocked") {
          await finishOnce({ status: "failed", code: "compaction_pending_tools", detail: null });
          return;
        }
        await finishOnce({ status: "failed", code: "compaction_failed", detail: null });
        return;
      }

      const stopForOrphanedRunningTools = async (context: PromptContext) => {
        if (context.pendingTools.length === 0 || context.pendingTools.some((tool) => tool.status !== "running")) return false;
        // Called only after executePendingTools awaited every local batch. Confirm
        // a fresh, unchanged snapshot; never infer ownership from elapsed time.
        const refreshed = await this.apiClient.getPromptContext({
          workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
        });
        if (signal.aborted) {
          await finishOnce("cancelled");
          return true;
        }
        if (refreshed.sessionRevision !== context.sessionRevision ||
          refreshed.pendingTools.length !== context.pendingTools.length ||
          refreshed.pendingTools.some((tool) => tool.status !== "running")) return false;
        const executionIds = context.pendingTools.map((tool) => tool.toolExecutionId).sort();
        const refreshedIds = refreshed.pendingTools.map((tool) => tool.toolExecutionId).sort();
        if (executionIds.some((id, index) => id !== refreshedIds[index])) return false;
        // Terminal detail is null by contract. Keep the actionable diagnostic in
        // logs, without tool arguments, and let API convergence mark running unknown.
        this.logger.error(`[agent-worker] orphaned running tool executions; no local batch or state progress: ${JSON.stringify({
          sessionId: run.sessionId, runId: run.runId, executionIds,
        })}`);
        await finishOnce("failed");
        return true;
      };

      let pendingToolNamesSnapshot: ReadonlySet<string> | undefined;
      // Only a successful tool-calling response in this Run can request compaction.
      // Wait for its tools to close, then consume the request exactly once.
      let autoCompactionPending = false;
      let afterInteractiveContinue = false;
      while (!signal.aborted) {
        // Decide before reading context so unselected requests do not call the timing clock.
        const contextPreparationStartedAt = this.preparationRandomFn() < REQUEST_PREPARATION_SAMPLE_RATE ? this.preparationNowMsFn() : null;
        let context = await this.readModelContext(run);

        let contextPreparationMs = contextPreparationStartedAt === null
          ? null
          : this.preparationNowMsFn() - contextPreparationStartedAt;

        // 快照只允许命中“紧接着的一次 pending-tools 检查机会”；若本轮没有 pendingTools，必须立刻丢弃，避免跨 compaction/下一模型 step 泄漏。
        const nextPendingToolNamesSnapshot = pendingToolNamesSnapshot;
        pendingToolNamesSnapshot = undefined;
        if (context.pendingTools.length > 0) {
          const pendingResult = await this.executePendingTools({
            profile,
            run,
            availableToolNames: nextPendingToolNamesSnapshot,
            context,
            signal
          });
          if (pendingResult.paused || signal.aborted) {
            if (signal.aborted) await finishOnce("cancelled");
            return;
          }
          if (await stopForOrphanedRunningTools(context)) return;
          continue;
        }

        if (shouldStopForMaxSteps(step, LOOP_MAX_STEPS)) {
          if (context.interactiveInput?.interactive) {
            try { await this.apiClient.updateRunNotice({ workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
              runNoticeText: "budget_exhausted", terminalFailure: true, updatedAt: this.nowMsFn() }); } catch { /* Keep terminal convergence authoritative. */ }
          }
          await finishOnce("failed");
          return;
        }

        if (recoveryContinuation.messageId == null && !afterInteractiveContinue && !signal.aborted) {
          const reload = async () => {
            const started = this.preparationRandomFn() < REQUEST_PREPARATION_SAMPLE_RATE ? this.preparationNowMsFn() : null;
            const fresh = await this.readModelContext(run);
            contextPreparationMs = started === null ? null : this.preparationNowMsFn() - started;
            return fresh;
          };
          if (autoCompactionPending) {
            autoCompactionPending = false;
            if (await this.startBackgroundCompaction(profile, run, context, signal)) context = await reload();
          }
          context = await this.maybeApplyReadyCompaction(profile, run, context, signal, reload);
          if (context.pendingTools.length > 0) continue;
        }
        if (signal.aborted) break;
        afterInteractiveContinue = false;

        step += 1;
        const result = await this.runModelStep({
          profile,
          run,
          context,
          contextPreparationMs,
          step,
          emptyResponseCount,
          signal,
          recoveryContinuation,
          repeatedToolCallCounter
        }).catch((err: unknown) => {
          if (profile.provider.npm === "@ai-sdk/moonshotai" || profile.provider.npm === "@ai-sdk/deepseek") {
            modelStepFailure = err;
          }
          throw err;
        });
        // A terminal Assistant transaction already persisted the completed
        // intent. A cancellation arriving after that commit cannot select a
        // conflicting cancelled tuple, for either user or subtask runs.
        if (result.terminalIntentPersisted === true) {
          await finishOnce("completed", { intentAlreadyPersisted: true });
          return;
        }
        if (result.aborted || signal.aborted) {
          await finishOnce("cancelled");
          return;
        }
        if (result.toolCallCount > 0) {
          emptyResponseCount = 0;
          autoCompactionPending = this.shouldAutoCompact({ responseTotalTokens: result.responseTotalTokens, model: profile.model, runtime: profile.runtime });
          pendingToolNamesSnapshot = result.availableToolNames;
          continue;
        }
        if ("interactiveContinue" in result && result.interactiveContinue) { emptyResponseCount = 0; afterInteractiveContinue = true; continue; }
        if (result.hasVisibleText) {
          emptyResponseCount = 0;
          await finishOnce("completed");
          return;
        }
        emptyResponseCount += 1;
        if (emptyResponseCount >= EMPTY_RESPONSE_COMPLETE_THRESHOLD) {
          await finishOnce("completed");
          return;
        }
      }
      if (signal.aborted) {
        await finishOnce("cancelled");
      }
    } catch (err) {
      if (terminalTuple) {
        this.logger.error(`terminal control failed after tuple selection: ${run.sessionId} ${run.runId}`);
        return;
      }
      if (err instanceof InternalRpcHttpError && err.status === 404 && err.apiCode === "SESSION_NOT_FOUND") {
        const slot = this.compactionSlots.get(run);
        if (slot) this.compactionSlots.replace(run, slot);
        return;
      }
      if (err instanceof CompactionCommitPendingError) {
        this.logger.warn(`compaction commit outcome uncertain; stop run without selecting terminal tuple: ${run.sessionId} ${run.runId}`);
        return;
      }
      if (err instanceof TerminalAssistantOutcomeUncertainError) {
        // Neither an abort nor a failed replay proves the atomic completion
        // did not commit. Resolve only a durable intent; never persist a guess.
        try {
          await convergeExistingTerminalIntent();
        } catch {
          this.logger.warn(`terminal Assistant outcome uncertain; stop without selecting terminal tuple: ${run.sessionId} ${run.runId}`);
        }
        return;
      }
      if (isAbortLikeError(err, signal)) {
        this.logger.info(`run aborted: ${run.sessionId} ${run.runId}`);
        await tryFinishOnce("cancelled");
        return;
      }
      if (err instanceof FencedWriteIgnoredError || err instanceof CompactionNoticeFenceLostError) {
        this.logger.info(`run fenced write ignored, stop run: ${run.sessionId} ${run.runId}`);
        return;
      }
      if (err instanceof ApiConflictError) {
        this.logger.warn(`run append conflict, stop run: ${run.sessionId} ${run.runId}`);
        return;
      }

      if (err instanceof QueueInputBudgetError) {
        try { await this.apiClient.updateRunNotice({ workspaceId: run.workspaceId, sessionId: run.sessionId, runId: run.runId,
          runNoticeText: err.reason, terminalFailure: true, updatedAt: this.nowMsFn() }); } catch { /* Terminal convergence still pauses generically if the control RPC is unavailable. */ }
      }
      const cause = err;
      const failedTuple: TerminalTuple = err instanceof CompactionConflictError && (run.runKind === "user" || run.runKind === "manual_compaction")
        ? { status: "failed", code: "compaction_conflict", detail: null }
        : { status: "failed", code: (run.runKind ?? "user") === "user" && modelStepFailure === err
          ? providerFailureTerminalCode(err) ?? terminalCode("failed")
          : terminalCode("failed"), detail: null };
      try {
        await tryFinishOnce(failedTuple);
      } catch {
        this.logger.error(`run failed and fallback append failed: ${run.sessionId} ${run.runId} ${safeErrorSummary(cause)}`);
      }
    }
  }
}

export type EnqueuePayload = {
  workspaceId: string;
  sessionId: string;
  runId: string;
  runKind?: "user" | "manual_compaction" | "subtask";
  inputText?: string;
  workspacePath: string;
  workspaceRepoDirNames?: string[];
};

export function buildProviderOptionsWithPromptCacheKeyForTest(params: {
  providerNpm: ExecutionProfile["provider"]["npm"];
  sessionId: string;
  providerOptions: Record<string, unknown>;
}) {
  return buildProviderOptionsWithPromptCacheKey(params);
}

export function hasValidPromptCacheKeyForTest(providerOptions: Record<string, unknown>) {
  return hasValidPromptCacheKey(providerOptions);
}

export function hasVisibleAssistantTextForTest(text: string) {
  return hasVisibleAssistantText(text);
}

export function getRegisteredControllerForTest(runner: AgentRunner, sessionId: string) {
  return (runner as any).controllers.get(sessionId) as AbortController | undefined;
}

export function getNestedChildrenForTest(runner: AgentRunner, sessionId: string) {
  const children = (runner as any).nestedChildrenByParent.get(sessionId) as Set<string> | undefined;
  return children ? [...children] : [];
}

export function getNestedParentForTest(runner: AgentRunner, sessionId: string) {
  return (runner as any).nestedParentByChild.get(sessionId) as string | undefined;
}

export async function processNestedRunWithControllerForTest(
  runner: AgentRunner,
  params: { parentSessionId: string; run: QueuedRun; parentSignal: AbortSignal }
) {
  return await (runner as any).processNestedRunWithController(params);
}

export async function processRunForTest(runner: AgentRunner, run: QueuedRun, signal: AbortSignal) {
  return await (runner as any).processRun(run, signal);
}

export async function executeToolForTest(runner: AgentRunner, params: Record<string, unknown>) {
  return await (runner as any).executeTool(params);
}

export async function executeToolSafelyForTest(runner: AgentRunner, params: Record<string, unknown>) {
  return await (runner as any).executeToolSafely(params);
}

export async function warnToolErrorStoreFailureForTest(
  runner: AgentRunner,
  input: { operation: string; error: unknown; relativePath?: string; workspacePath?: string }
) {
  await (runner as any).warnToolErrorStoreFailure(input);
}

export async function warnToolErrorStoreForTest(
  runner: AgentRunner,
  results: Array<{ outcome: "failed"; operation: string; error: unknown; relativePath?: string }>,
  workspacePath: string
) {
  await (runner as any).warnToolErrorStore(results, workspacePath);
}

export function shouldStopForMaxStepsForTest(step: number, maxSteps: number) {
  return shouldStopForMaxSteps(step, maxSteps);
}

export function sanitizeForDebugDumpForTest(value: unknown) {
  return sanitizeForDebugDump(value);
}

export function projectAssistantDebugRecordForTest(input: Parameters<typeof projectAssistantDebugRecord>[0]) {
  return projectAssistantDebugRecord(input);
}

export function serializeAssistantDebugRecordForTest(input: Parameters<typeof projectAssistantDebugRecord>[0]) {
  return serializeAssistantDebugRecord(projectAssistantDebugRecord(input));
}

export async function writeAssistantDebugRecordForTest(params: {
  logger: Pick<Console, "warn">;
  workspacePath: string;
  recordId?: string;
  input: Parameters<typeof projectAssistantDebugRecord>[0];
}) {
  await writeAssistantDebugRecord({ ...params, force: true });
}

export function safeErrorSummaryForTest(value: unknown) {
  return safeErrorSummary(value);
}

export async function writeItemLogForTest(params: {
  logger: Pick<Console, "warn">;
  workspacePath: string;
  kind: "assistant" | "tool";
  recordId?: string;
  payload: unknown;
  force?: boolean;
}) {
  await writeItemLog({ ...params, force: true });
}

export async function finalizeToolTextForTest(params: {
  workspacePath: string;
  toolExecutionId: string;
  toolName: string;
  text: string;
  beforeArtifactCommit?: () => Promise<void> | void;
  onArtifactWritePhase?: (phase: "before_rename" | "after_rename") => Promise<void> | void;
}) {
  return finalizeToolText(params);
}
import { readWorkspaceImage, WORKSPACE_IMAGE_MAX_BYTES, WorkspaceImageNotFoundError, WorkspaceImageTooLargeError, WorkspaceImageReadError } from "./workspaceImageReader.js";
