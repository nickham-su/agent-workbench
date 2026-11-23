import { AgentQueueApiEndpoints, AgentApiPrepareInteractiveInputResponseSchema, type AgentApiPrepareInteractiveInputRequest, type AgentApiPrepareInteractiveInputResponse, AgentApiInjectInteractiveInputResponseSchema, type AgentApiInjectInteractiveInputRequest, type AgentApiInjectInteractiveInputResponse, AgentApiCompleteInteractiveAssistantResponseSchema, type AgentApiCompleteInteractiveAssistantRequest, type AgentApiCompleteInteractiveAssistantResponse } from "@agent-workbench/shared/internal-contracts/agent-api";
import { AgentApiCheckRuntimeAdmissionResponseSchema, AgentApiRetireRuntimeAdmissionResponseSchema, type AgentApiCheckRuntimeAdmissionRequest, type AgentApiCheckRuntimeAdmissionResponse, type AgentApiRetireRuntimeAdmissionResponse } from "@agent-workbench/shared/internal-contracts/agent-api";
import type {
  PluginRuntimeSnapshotsResponse,
  PluginToolRpcExecuteRequest,
  PluginToolRpcExecuteResponse,
  PluginToolRpcListRequest,
  PluginToolRpcListResponse,
} from "@agent-workbench/shared/internal-contracts/agent-api-session";
import {
  WorkspaceEnvironmentResponseSchema,
  type WorkspaceEnvironmentResponse,
} from "@agent-workbench/shared/internal-contracts/workspace-environment";
import { validateWorkspaceEnvironmentCollection } from "@agent-workbench/shared";
import { Value } from "@sinclair/typebox/value";
import type { TSchema } from "@sinclair/typebox";
import {
  AgentApiEndpoints,
  PrepareRepoGitEnvRequestSchema,
  PrepareRepoGitEnvResponseSchema,
  ReleaseRepoGitEnvRequestSchema,
  RepoGitEnvLeaseIdSchema,
  ReleaseRepoGitEnvResponseSchema,
  type PrepareRepoGitEnvRequest, type PrepareRepoGitEnvResponse,
  type ReleaseRepoGitEnvRequest, type ReleaseRepoGitEnvResponse,
  type AgentApiExecutionProfileRequest,
  type AgentApiExecutionProfileResponse,
  AgentApiExecutionProfileResponseSchema,
  type AgentApiMessagesContextRequest,
  type AgentApiMessagesContextResponse,
  AgentApiMessagesContextResponseSchema,
  type AgentApiCompactionSourceRequest,
  type AgentApiReadCompactionSourceResponse,
  AgentApiReadCompactionSourceResponseSchema,
  type AgentApiArchiveReadRequest,
  type AgentApiArchiveSearchRequest,
  type AgentApiArchivePageResponse,
  AgentApiArchivePageResponseSchema,
  type AgentApiPromptContextRequest,
  type AgentApiPromptContextResponse,
  AgentApiPromptContextResponseSchema,
  type AgentApiCreateStreamingAssistantRequest,
  type AgentApiCreateStreamingAssistantResponse,
  AgentApiCreateStreamingAssistantResponseSchema,
  type AgentApiFlushAssistantPartsRequest,
  type AgentApiResumeStreamingAssistantRequest,
  type AgentApiReplaceStreamingAssistantRequest,
  type AgentApiReplaceStreamingAssistantResponse,
  AgentApiReplaceStreamingAssistantResponseSchema,
  type AgentApiDiscardStreamingAssistantRequest,
  type AgentApiCompleteAssistantRequest,
  type AgentApiCompleteTerminalAssistantRequest,
  type AgentApiUpdateToolExecutionRequest,
  type AgentApiUpdateRunNoticeRequest,
  type AgentApiFencedWriteResponse,
  AgentApiFencedWriteResponseSchema,
  type AgentApiCommitCompactionResponse,
  AgentApiCommitCompactionResponseSchema,
  type AgentApiCommitCompactionWithTerminalIntentRequest,
  type AgentApiConfirmCompactionCommitRequest,
  type AgentApiConfirmCompactionCommitResponse,
  AgentApiConfirmCompactionCommitResponseSchema,
  AgentApiSubtaskPreforkPlanRequest,
  AgentApiSubtaskPreforkPlanResponse,
  AgentApiSubtaskPreforkPlanResponseSchema,
  AgentApiSubtaskStartRequest,
  AgentApiSubtaskStartResponse,
  AgentApiSubtaskStartResponseSchema,
  AgentApiSubtaskResultRequest,
  AgentApiSubtaskResultResponse,
  AgentApiSubtaskResultResponseSchema,
  AgentApiSubtaskStatusRequest,
  AgentApiSubtaskStatusResponse,
  AgentApiSubtaskStatusResponseSchema,
  AgentApiMarkRunWorkInProgressResponseSchema,
  type AgentApiMarkRunWorkInProgressRequest,
  type AgentApiMarkRunWorkInProgressResponse,
  AgentApiPersistTerminalIntentResponseSchema,
  type AgentApiPersistTerminalIntentRequest,
  type AgentApiPersistTerminalIntentResponse,
  AgentApiConvergeRunTerminalResponseSchema,
  type AgentApiConvergeRunTerminalRequest,
  type AgentApiConvergeRunTerminalResponse,
} from "@agent-workbench/shared/internal-contracts/agent-api";

export class ApiConflictError extends Error {}

type InternalRpcMethod = "GET" | "POST" | "PATCH";

export type AgentApiClientPolicyName =
  "controlRead" | "controlWrite" | "idempotentControlWrite" | "subtaskStart" | "terminalControl" | "excluded";

export type AgentApiClientPolicy = {
  name: AgentApiClientPolicyName;
  maxRetries: number;
  timeoutMs: number | null;
};

type InternalRpcRetryReason =
  "timeout" | "network" | "http_502" | "http_503" | "http_504";

const RETRY_DELAY_MS = 300;
const INTERNAL_RPC_ERROR_BODY_MAX_BYTES = 4 * 1024;
const INTERNAL_RPC_ERROR_CODE_MAX_CHARS = 128;
const INTERNAL_RPC_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]+$/;

const EXCLUDED_POLICY: AgentApiClientPolicy = {
  name: "excluded",
  timeoutMs: null,
  maxRetries: 0,
};

type InternalRpcSafeErrorDetails = {
  method: InternalRpcMethod;
  endpoint: string;
};

type InternalRpcSafeBusinessErrorDetails = {
  apiCode?: string;
  safeMessage?: string;
};

export class InternalRpcTimeoutError extends Error {
  readonly code = "AGENT_INTERNAL_RPC_TIMEOUT";
  readonly method: InternalRpcMethod;
  readonly endpoint: string;
  readonly timeoutMs: number;

  constructor(details: InternalRpcSafeErrorDetails & { timeoutMs: number }) {
    super(
      `internal rpc timeout: ${details.method} ${details.endpoint} timeoutMs=${details.timeoutMs}`,
    );
    this.name = "InternalRpcTimeoutError";
    this.method = details.method;
    this.endpoint = details.endpoint;
    this.timeoutMs = details.timeoutMs;
  }
}

export class InternalRpcHttpError extends Error {
  readonly code = "AGENT_INTERNAL_RPC_HTTP_ERROR";
  readonly method: InternalRpcMethod;
  readonly endpoint: string;
  readonly status: number;
  readonly apiCode?: string;
  readonly safeMessage?: string;

  constructor(details: InternalRpcSafeErrorDetails & { status: number } & InternalRpcSafeBusinessErrorDetails) {
    const diagnostics = [
      details.apiCode ? `code=${details.apiCode}` : "",
      details.safeMessage ? `message=${details.safeMessage}` : "",
    ].filter(Boolean);
    super(
      `internal rpc failed: ${details.method} ${details.endpoint} status=${details.status}${diagnostics.length ? ` ${diagnostics.join(" ")}` : ""}`,
    );
    this.name = "InternalRpcHttpError";
    this.method = details.method;
    this.endpoint = details.endpoint;
    this.status = details.status;
    this.apiCode = details.apiCode;
    this.safeMessage = details.safeMessage;
  }
}

export class InternalRpcNetworkError extends Error {
  readonly code = "AGENT_INTERNAL_RPC_NETWORK_ERROR";
  readonly method: InternalRpcMethod;
  readonly endpoint: string;

  constructor(details: InternalRpcSafeErrorDetails) {
    super(
      `internal rpc network failure: ${details.method} ${details.endpoint}`,
    );
    this.name = "InternalRpcNetworkError";
    this.method = details.method;
    this.endpoint = details.endpoint;
  }
}

export class InternalRpcInvalidResponseError extends Error {
  readonly code = "AGENT_INTERNAL_RPC_INVALID_RESPONSE";
  readonly method: InternalRpcMethod;
  readonly endpoint: string;
  readonly stage: "body-or-json" | "schema";
  declare readonly leaseId?: string;

  constructor(
    details: InternalRpcSafeErrorDetails & { stage: "body-or-json" | "schema"; leaseId?: string },
  ) {
    super(
      `internal rpc invalid response: ${details.method} ${details.endpoint} stage=${details.stage}`,
    );
    this.name = "InternalRpcInvalidResponseError";
    this.method = details.method;
    this.endpoint = details.endpoint;
    this.stage = details.stage;
    if (details.leaseId) Object.defineProperty(this, "leaseId", { value: details.leaseId, enumerable: false });
  }
}

const SENSITIVE_RESPONSE_DIAGNOSTIC_PATH_SEGMENTS = new Set([
  "apikey",
  "args",
  "authorization",
  "content",
  "input",
  "messages",
  "output",
  "prompt",
  "result",
  "runid",
  "secret",
  "sessionid",
  "token",
]);

function formatSafeResponseSchemaErrorPath(path: string) {
  const normalized = String(path || "/");
  const segments = normalized
    .split("/")
    .filter(Boolean)
    .map((segment) =>
      segment
        .replace(/~1/g, "/")
        .replace(/~0/g, "~")
        .replace(/[-_]/g, "")
        .toLowerCase(),
    );
  if (
    normalized.length > 128 ||
    segments.some((segment) =>
      SENSITIVE_RESPONSE_DIAGNOSTIC_PATH_SEGMENTS.has(segment),
    )
  ) {
    return "<redacted>";
  }
  return normalized;
}

function normalizeSafeErrorCode(raw: unknown) {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value || value.length > INTERNAL_RPC_ERROR_CODE_MAX_CHARS) return undefined;
  return INTERNAL_RPC_ERROR_CODE_PATTERN.test(value) ? value : undefined;
}

async function readSafeBusinessErrorDetails(response: Response): Promise<InternalRpcSafeBusinessErrorDetails> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > INTERNAL_RPC_ERROR_BODY_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return {};
  }
  if (!response.body) return {};

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > INTERNAL_RPC_ERROR_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return {};
      }
      chunks.push(value);
    }
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const body = parsed as Record<string, unknown>;
  const apiCode = normalizeSafeErrorCode(body.code);
  // Response message 属于不可信正文，可能回显请求、私有 replay 或 Provider raw payload。
  // 仅保留严格格式的业务码；诊断文本由调用方根据业务码本地生成。
  return {
    ...(apiCode ? { apiCode } : {}),
  };
}

export type MessagesContext = AgentApiMessagesContextResponse;
export type ExecutionProfile = AgentApiExecutionProfileResponse;

export type PromptContext = AgentApiPromptContextResponse;

export type AgentMcpSettingsPayload = {
  servers: Array<{
    id: string;
    enabled: boolean;
    config: Record<string, unknown>;
  }>;
  updatedAt: number;
};

export class AgentApiClient {
  private readonly logger: Pick<Console, "warn">;

  constructor(
    private readonly params: {
      apiOrigin: string;
      internalToken: string;
      responseValidation?: "strict" | "warn";
      internalRpcTimeoutMs: number;
      logger?: Pick<Console, "warn">;
      /** @internal Test-only seam for retry delay verification. */
      sleepFn?: (ms: number) => Promise<void>;
    },
  ) {
    this.params.responseValidation ??= "strict";
    this.logger = this.params.logger ?? console;
  }

  static readonly publicMethodPolicies = {
    prepareInteractiveInput: "idempotentControlWrite",
    injectInteractiveInput: "idempotentControlWrite",
    completeInteractiveAssistant: "idempotentControlWrite",
    createStreamingAssistant: "idempotentControlWrite",
    flushAssistantParts: "controlWrite",
    resumeStreamingAssistant: "controlWrite",
    replaceStreamingAssistant: "controlWrite",
    discardStreamingAssistant: "controlWrite",
    completeAssistant: "controlWrite",
    completeTerminalAssistant: "idempotentControlWrite",
    updateToolExecution: "controlWrite",
    updateRunNotice: "controlWrite",
    markRunWorkInProgress: "terminalControl",
    persistRunTerminalIntent: "terminalControl",
    convergeRunTerminal: "terminalControl",
    checkRuntimeAdmission: "controlRead",
    retireRuntimeAdmission: "idempotentControlWrite",
    getExecutionProfile: "controlRead",
    getWorkspaceEnvironment: "controlRead",
    getPromptContext: "controlRead",
    getMessagesContext: "controlRead",
    getCompactionSource: "controlRead",
    archiveRead: "controlRead",
    archiveSearch: "controlRead",
    commitCompactionWithTerminalIntent: "idempotentControlWrite",
    confirmCompactionCommit: "controlRead",
    getSubtaskPreforkPlan: "controlRead",
    startSubtaskRun: "subtaskStart",
    getSubtaskResult: "controlRead",
    getSubtaskStatus: "controlRead",
    getAgentMcpSettings: "controlRead",
    getPluginRuntimeSnapshots: "controlRead",
    listPluginTools: "controlRead",
    executePluginTool: "excluded",
    prepareRepoGitEnvLease: "controlWrite",
    releaseRepoGitEnvLease: "idempotentControlWrite",
  } as const satisfies Record<string, AgentApiClientPolicyName>;

  private resolvePolicy(name: AgentApiClientPolicyName): AgentApiClientPolicy {
    switch (name) {
      case "controlRead":
        return {
          name,
          timeoutMs: this.params.internalRpcTimeoutMs,
          maxRetries: 1,
        };
      case "controlWrite":
        return {
          name,
          timeoutMs: this.params.internalRpcTimeoutMs,
          maxRetries: 0,
        };
      case "idempotentControlWrite":
        return {
          name,
          timeoutMs: this.params.internalRpcTimeoutMs,
          // Runner owns retries so its AbortSignal can make cancel win.
          // The API still accepts exact response-loss replay of this request.
          maxRetries: 0,
        };
      case "subtaskStart":
        return {
          name,
          timeoutMs: this.params.internalRpcTimeoutMs,
          maxRetries: 1,
        };
      case "terminalControl":
        return {
          name,
          timeoutMs: this.params.internalRpcTimeoutMs,
          maxRetries: 0,
        };
      case "excluded":
        return EXCLUDED_POLICY;
    }
  }

  private getRetryReason(error: unknown): InternalRpcRetryReason | null {
    if (error instanceof InternalRpcTimeoutError) return "timeout";
    if (error instanceof InternalRpcNetworkError) return "network";
    if (
      error instanceof InternalRpcHttpError &&
      [502, 503, 504].includes(error.status)
    ) {
      return `http_${error.status}` as InternalRpcRetryReason;
    }
    return null;
  }

  private logFailure(
    event: "timeout" | "retry" | "recovered" | "failed",
    details: {
      method: InternalRpcMethod;
      endpoint: string;
      policy: AgentApiClientPolicy;
      attempt: number;
      elapsedMs: number;
      reason?: InternalRpcRetryReason | null;
      status?: number;
    },
  ) {
    const fields = [
      `[agent-api] ${event}`,
      `endpoint=${details.endpoint}`,
      `method=${details.method}`,
      `policy=${details.policy.name}`,
      `attempt=${details.attempt}`,
      `elapsedMs=${details.elapsedMs}`,
    ];
    if (details.policy.timeoutMs != null)
      fields.push(`timeoutMs=${details.policy.timeoutMs}`);
    if (details.reason != null) fields.push(`reason=${details.reason}`);
    if (details.status != null) fields.push(`status=${details.status}`);
    if (details.policy.name === "excluded") return;
    this.logger.warn(fields.join(" "));
  }

  private async request<T>(
    path: string,
    options: {
      method: InternalRpcMethod;
      body: unknown;
      conflictAsError?: boolean;
      responseSchema?: TSchema;
      responseEndpoint?: string;
      policy: AgentApiClientPolicyName;
      forceStrictResponseValidation?: boolean;
      abortSignal?: AbortSignal;
      timeoutMs?: number;
      singleAttempt?: boolean;
    },
  ) {
    const method = options.method;
    const endpoint = options.responseEndpoint || path;
    const configuredPolicy = this.resolvePolicy(options.policy);
    const requestedTimeoutMs = options.timeoutMs;
    const timeoutMs = requestedTimeoutMs == null
      ? configuredPolicy.timeoutMs
      : configuredPolicy.timeoutMs == null
        ? requestedTimeoutMs
        : Math.min(configuredPolicy.timeoutMs, requestedTimeoutMs);
    const policy = { ...configuredPolicy, timeoutMs, maxRetries: options.singleAttempt ? 0 : configuredPolicy.maxRetries };
    const startedAt = Date.now();
    for (let attempt = 1; attempt <= policy.maxRetries + 1; attempt += 1) {
      try {
        const result = await this.executeAttempt<T>(
          path,
          options,
          method,
          endpoint,
          policy.timeoutMs,
        );
        if (attempt > 1) {
          this.logFailure("recovered", {
            method,
            endpoint,
            policy,
            attempt,
            elapsedMs: Date.now() - startedAt,
          });
        }
        return result;
      } catch (error) {
        const retryReason = this.getRetryReason(error);
        const status =
          error instanceof InternalRpcHttpError ? error.status : undefined;
        if (error instanceof InternalRpcTimeoutError) {
          this.logFailure("timeout", {
            method,
            endpoint,
            policy,
            attempt,
            elapsedMs: Date.now() - startedAt,
            reason: retryReason,
          });
        }
        if (retryReason != null && attempt <= policy.maxRetries) {
          this.logFailure("retry", {
            method,
            endpoint,
            policy,
            attempt: attempt + 1,
            elapsedMs: Date.now() - startedAt,
            reason: retryReason,
            status,
          });
          const retryDelayCompleted = await this.sleepWithAbort(RETRY_DELAY_MS, options.abortSignal);
          if (!retryDelayCompleted) throw error;
          continue;
        }
        this.logFailure("failed", {
          method,
          endpoint,
          policy,
          attempt,
          elapsedMs: Date.now() - startedAt,
          reason: retryReason,
          status,
        });
        throw error;
      }
    }
    throw new InternalRpcNetworkError({ method, endpoint });
  }

  private async sleepWithAbort(ms: number, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    if (!signal) {
      await this.sleep(ms);
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      void this.sleep(ms).then(() => finish(true));
      const onAbort = () => finish(false);
      const finish = (completed: boolean) => {
        signal.removeEventListener("abort", onAbort);
        resolve(completed);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) finish(false);
    });
  }

  private async sleep(ms: number) {
    await (this.params.sleepFn ?? ((delay) => new Promise<void>((resolve) => setTimeout(resolve, delay))))(ms);
  }

  private async executeAttempt<T>(
    path: string,
    options: {
      method: InternalRpcMethod;
      body: unknown;
      conflictAsError?: boolean;
      responseSchema?: TSchema;
      responseEndpoint?: string;
      policy: AgentApiClientPolicyName;
      abortSignal?: AbortSignal;
      forceStrictResponseValidation?: boolean;
    },
    method: InternalRpcMethod,
    endpoint: string,
    timeoutMs: number | null,
  ) {
    const controller = timeoutMs == null && !options.abortSignal ? null : new AbortController();
    const abortFromCaller = () => controller?.abort();
    if (options.abortSignal?.aborted) controller?.abort();
    options.abortSignal?.addEventListener("abort", abortFromCaller, { once: true });
    let localTimedOut = false;
    let knownHttpStatus: number | null = null;
    let knownBusinessError: InternalRpcSafeBusinessErrorDetails = {};
    let receivedSuccessResponse = false;
    const timeout =
      timeoutMs == null
        ? null
        : setTimeout(() => {
            localTimedOut = true;
            controller?.abort();
          }, timeoutMs);

    try {
      const response = await fetch(`${this.params.apiOrigin}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-awb-agent-internal-token": this.params.internalToken,
        },
        body: JSON.stringify(options.body),
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (!response.ok) {
        knownHttpStatus = response.status;
        knownBusinessError = await readSafeBusinessErrorDetails(response);
        if (options.conflictAsError && knownHttpStatus === 409) {
          throw new ApiConflictError("context conflict");
        }
        throw new InternalRpcHttpError({
          method,
          endpoint,
          status: knownHttpStatus,
          ...knownBusinessError,
        });
      }

      receivedSuccessResponse = true;
      const parsed: unknown = await response.json();
      if (
        options.responseSchema &&
        !Value.Check(options.responseSchema, parsed)
      ) {
        const errors = [...Value.Errors(options.responseSchema, parsed)]
          .slice(0, 3)
          .map(
            (error) =>
              `path=${formatSafeResponseSchemaErrorPath(error.path)} type=${error.type}`,
          )
          .join("; ");
        if (this.params.responseValidation === "warn" && !options.forceStrictResponseValidation) {
          this.logger.warn(
            `[agent-api] response schema mismatch endpoint=${endpoint} method=${method}: ${errors}`,
          );
        } else {
          throw new InternalRpcInvalidResponseError({
            method,
            endpoint,
            stage: "schema",
            ...(endpoint === AgentApiEndpoints.prepareRepoGitEnvLease.path
              && parsed && typeof parsed === "object" && !Array.isArray(parsed)
              && Value.Check(RepoGitEnvLeaseIdSchema, (parsed as Record<string, unknown>).leaseId)
              ? { leaseId: (parsed as { leaseId: string }).leaseId } : {}),
          });
        }
      }
      return parsed as T;
    } catch (error) {
      if (knownHttpStatus != null) {
        if (options.conflictAsError && knownHttpStatus === 409) {
          throw new ApiConflictError("context conflict");
        }
        throw new InternalRpcHttpError({
          method,
          endpoint,
          status: knownHttpStatus,
          ...knownBusinessError,
        });
      }
      if (localTimedOut) {
        throw new InternalRpcTimeoutError({
          method,
          endpoint,
          timeoutMs: timeoutMs ?? 0,
        });
      }
      if (
        error instanceof ApiConflictError ||
        error instanceof InternalRpcHttpError ||
        error instanceof InternalRpcInvalidResponseError
      ) {
        throw error;
      }
      if (receivedSuccessResponse) {
        throw new InternalRpcInvalidResponseError({
          method,
          endpoint,
          stage: "body-or-json",
        });
      }
      throw new InternalRpcNetworkError({ method, endpoint });
    } finally {
      options.abortSignal?.removeEventListener("abort", abortFromCaller);
      if (timeout != null) clearTimeout(timeout);
    }
  }

  async prepareInteractiveInput(input: AgentApiPrepareInteractiveInputRequest) {
    return await this.request<AgentApiPrepareInteractiveInputResponse>(AgentQueueApiEndpoints.prepareInteractiveInput.path, {
      method: AgentQueueApiEndpoints.prepareInteractiveInput.method, body: input, conflictAsError: true, forceStrictResponseValidation: true,
      responseSchema: AgentApiPrepareInteractiveInputResponseSchema, responseEndpoint: AgentQueueApiEndpoints.prepareInteractiveInput.path,
      policy: AgentApiClient.publicMethodPolicies.prepareInteractiveInput,
    });
  }

  async injectInteractiveInput(input: AgentApiInjectInteractiveInputRequest) {
    return await this.request<AgentApiInjectInteractiveInputResponse>(AgentQueueApiEndpoints.injectInteractiveInput.path, {
      method: AgentQueueApiEndpoints.injectInteractiveInput.method, body: input, conflictAsError: true, forceStrictResponseValidation: true,
      responseSchema: AgentApiInjectInteractiveInputResponseSchema, responseEndpoint: AgentQueueApiEndpoints.injectInteractiveInput.path,
      policy: AgentApiClient.publicMethodPolicies.injectInteractiveInput,
    });
  }

  async completeInteractiveAssistant(input: AgentApiCompleteInteractiveAssistantRequest) {
    return await this.request<AgentApiCompleteInteractiveAssistantResponse>(AgentQueueApiEndpoints.completeInteractiveAssistant.path, {
      method: AgentQueueApiEndpoints.completeInteractiveAssistant.method, body: input, conflictAsError: true, forceStrictResponseValidation: true,
      responseSchema: AgentApiCompleteInteractiveAssistantResponseSchema, responseEndpoint: AgentQueueApiEndpoints.completeInteractiveAssistant.path,
      policy: AgentApiClient.publicMethodPolicies.completeInteractiveAssistant,
    });
  }

  async createStreamingAssistant(input: AgentApiCreateStreamingAssistantRequest) {
    const { path, method } = AgentApiEndpoints.createStreamingAssistant;
    const response = await this.request<AgentApiCreateStreamingAssistantResponse>(path, {
      method,
      body: input,
      conflictAsError: true,
      responseSchema: AgentApiCreateStreamingAssistantResponseSchema,
      responseEndpoint: path,
      policy: AgentApiClient.publicMethodPolicies.createStreamingAssistant,
      forceStrictResponseValidation: input.retry !== undefined,
    });
    if (input.retry) {
      const { message } = response;
      if (message.id !== input.messageId || message.workspaceId !== input.workspaceId
        || message.type !== "assistant" || message.status !== "streaming"
        || message.originSessionId !== input.sessionId || message.originRunId !== input.runId
        || message.previousMessageId !== input.retry.expectedHeadMessageId || message.replacesMessageId !== null
        || message.updatedRevision !== input.retry.expectedRevision + 1 || message.createdAt !== input.createdAt
        || message.parts.length !== 0) {
        throw new InternalRpcInvalidResponseError({ method, endpoint: path, stage: "schema" });
      }
    }
    return response;
  }

  async flushAssistantParts(input: AgentApiFlushAssistantPartsRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.flushAssistantParts.path, {
      method: AgentApiEndpoints.flushAssistantParts.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.flushAssistantParts.path,
      policy: AgentApiClient.publicMethodPolicies.flushAssistantParts,
    });
  }

  async resumeStreamingAssistant(input: AgentApiResumeStreamingAssistantRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.resumeStreamingAssistant.path, {
      method: AgentApiEndpoints.resumeStreamingAssistant.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.resumeStreamingAssistant.path,
      policy: AgentApiClient.publicMethodPolicies.resumeStreamingAssistant,
    });
  }

  async replaceStreamingAssistant(input: AgentApiReplaceStreamingAssistantRequest) {
    return await this.request<AgentApiReplaceStreamingAssistantResponse>(
      AgentApiEndpoints.replaceStreamingAssistant.path,
      {
        method: AgentApiEndpoints.replaceStreamingAssistant.method,
        body: input,
        conflictAsError: true,
        responseSchema: AgentApiReplaceStreamingAssistantResponseSchema,
        responseEndpoint: AgentApiEndpoints.replaceStreamingAssistant.path,
        policy: AgentApiClient.publicMethodPolicies.replaceStreamingAssistant,
      },
    );
  }

  async discardStreamingAssistant(input: AgentApiDiscardStreamingAssistantRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.discardStreamingAssistant.path, {
      method: AgentApiEndpoints.discardStreamingAssistant.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.discardStreamingAssistant.path,
      policy: AgentApiClient.publicMethodPolicies.discardStreamingAssistant,
      forceStrictResponseValidation: true,
    });
  }

  async completeAssistant(input: AgentApiCompleteAssistantRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.completeAssistant.path, {
      method: AgentApiEndpoints.completeAssistant.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.completeAssistant.path,
      policy: AgentApiClient.publicMethodPolicies.completeAssistant,
    });
  }

  async completeTerminalAssistant(input: AgentApiCompleteTerminalAssistantRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.completeTerminalAssistant.path, {
      method: AgentApiEndpoints.completeTerminalAssistant.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.completeTerminalAssistant.path,
      policy: AgentApiClient.publicMethodPolicies.completeTerminalAssistant,
    });
  }

  async updateToolExecution(input: AgentApiUpdateToolExecutionRequest) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.updateToolExecution.path, {
      method: AgentApiEndpoints.updateToolExecution.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.updateToolExecution.path,
      policy: AgentApiClient.publicMethodPolicies.updateToolExecution,
    });
  }

  async updateRunNotice(input: AgentApiUpdateRunNoticeRequest, options?: { abortSignal?: AbortSignal; timeoutMs?: number }) {
    return await this.request<AgentApiFencedWriteResponse>(AgentApiEndpoints.updateRunNotice.path, {
      method: AgentApiEndpoints.updateRunNotice.method,
      body: input,
      responseSchema: AgentApiFencedWriteResponseSchema,
      responseEndpoint: AgentApiEndpoints.updateRunNotice.path,
      policy: AgentApiClient.publicMethodPolicies.updateRunNotice,
      abortSignal: options?.abortSignal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async markRunWorkInProgress(input: AgentApiMarkRunWorkInProgressRequest) {
    return await this.request<AgentApiMarkRunWorkInProgressResponse>(AgentApiEndpoints.markRunWorkInProgress.path, {
      method: AgentApiEndpoints.markRunWorkInProgress.method,
      body: input,
      responseSchema: AgentApiMarkRunWorkInProgressResponseSchema,
      responseEndpoint: AgentApiEndpoints.markRunWorkInProgress.path,
      policy: AgentApiClient.publicMethodPolicies.markRunWorkInProgress,
    });
  }

  async persistRunTerminalIntent(input: AgentApiPersistTerminalIntentRequest, options?: { timeoutMs: number }) {
    return await this.request<AgentApiPersistTerminalIntentResponse>(AgentApiEndpoints.persistRunTerminalIntent.path, {
      method: AgentApiEndpoints.persistRunTerminalIntent.method,
      body: input,
      conflictAsError: true,
      responseSchema: AgentApiPersistTerminalIntentResponseSchema,
      responseEndpoint: AgentApiEndpoints.persistRunTerminalIntent.path,
      policy: AgentApiClient.publicMethodPolicies.persistRunTerminalIntent,
      timeoutMs: options?.timeoutMs,
    });
  }

  async convergeRunTerminal(input: AgentApiConvergeRunTerminalRequest, options?: { timeoutMs: number }) {
    return await this.request<AgentApiConvergeRunTerminalResponse>(AgentApiEndpoints.convergeRunTerminal.path, {
      method: AgentApiEndpoints.convergeRunTerminal.method,
      body: input,
      conflictAsError: true,
      responseSchema: AgentApiConvergeRunTerminalResponseSchema,
      responseEndpoint: AgentApiEndpoints.convergeRunTerminal.path,
      policy: AgentApiClient.publicMethodPolicies.convergeRunTerminal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async getExecutionProfile(
    input: AgentApiExecutionProfileRequest,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ) {
    return this.request<AgentApiExecutionProfileResponse>(
      AgentApiEndpoints.getExecutionProfile.path,
      {
        method: AgentApiEndpoints.getExecutionProfile.method,
        body: input,
        responseSchema: AgentApiExecutionProfileResponseSchema,
        responseEndpoint: AgentApiEndpoints.getExecutionProfile.path,
        policy: AgentApiClient.publicMethodPolicies.getExecutionProfile,
        abortSignal: options?.abortSignal,
        timeoutMs: options?.timeoutMs,
      },
    );
  }

  checkRuntimeAdmission(input: AgentApiCheckRuntimeAdmissionRequest) {
    return this.request<AgentApiCheckRuntimeAdmissionResponse>(AgentApiEndpoints.checkRuntimeAdmission.path, {
      method: "POST", body: input, responseSchema: AgentApiCheckRuntimeAdmissionResponseSchema,
      responseEndpoint: AgentApiEndpoints.checkRuntimeAdmission.path, policy: "controlRead", forceStrictResponseValidation: true
    });
  }
  retireRuntimeAdmission(input: AgentApiCheckRuntimeAdmissionRequest) {
    return this.request<AgentApiRetireRuntimeAdmissionResponse>(AgentApiEndpoints.retireRuntimeAdmission.path, {
      method: "POST", body: input, responseSchema: AgentApiRetireRuntimeAdmissionResponseSchema,
      responseEndpoint: AgentApiEndpoints.retireRuntimeAdmission.path, policy: "idempotentControlWrite", forceStrictResponseValidation: true
    });
  }

  async getPromptContext(input: AgentApiPromptContextRequest) {
    const response = await this.request<AgentApiPromptContextResponse>(
      AgentApiEndpoints.getPromptContext.path,
      {
        method: AgentApiEndpoints.getPromptContext.method,
        body: input,
        responseSchema: AgentApiPromptContextResponseSchema,
        responseEndpoint: AgentApiEndpoints.getPromptContext.path,
        policy: AgentApiClient.publicMethodPolicies.getPromptContext,
      },
    );
    // This mandatory deployment contract cannot degrade to a stale run snapshot
    // even when legacy response validation is configured to warn for other fields.
    if (!Value.Check(AgentApiPromptContextResponseSchema.properties.workspaceRepoNames, response?.workspaceRepoNames)) {
      throw new InternalRpcInvalidResponseError({
        method: AgentApiEndpoints.getPromptContext.method,
        endpoint: AgentApiEndpoints.getPromptContext.path,
        stage: "schema",
      });
    }
    return response;
  }

  async archiveRead(input: AgentApiArchiveReadRequest) {
    return this.request<AgentApiArchivePageResponse>(
      AgentApiEndpoints.archiveRead.path,
      {
        method: AgentApiEndpoints.archiveRead.method,
        body: input,
        responseSchema: AgentApiArchivePageResponseSchema,
        responseEndpoint: AgentApiEndpoints.archiveRead.path,
        policy: AgentApiClient.publicMethodPolicies.archiveRead,
      },
    );
  }

  async archiveSearch(input: AgentApiArchiveSearchRequest) {
    return this.request<AgentApiArchivePageResponse>(
      AgentApiEndpoints.archiveSearch.path,
      {
        method: AgentApiEndpoints.archiveSearch.method,
        body: input,
        responseSchema: AgentApiArchivePageResponseSchema,
        responseEndpoint: AgentApiEndpoints.archiveSearch.path,
        policy: AgentApiClient.publicMethodPolicies.archiveSearch,
      },
    );
  }

  async getWorkspaceEnvironment(workspaceId: string, options?: { abortSignal?: AbortSignal }): Promise<WorkspaceEnvironmentResponse> {
    if (options?.abortSignal?.aborted) throw new Error("aborted");
    const endpoint = "/api/internal/workspaces/:workspaceId/environment";
    const response = await this.request<WorkspaceEnvironmentResponse>(
      `/api/internal/workspaces/${encodeURIComponent(workspaceId)}/environment`,
      {
        method: "GET",
        body: undefined,
        responseSchema: WorkspaceEnvironmentResponseSchema,
        responseEndpoint: endpoint,
        policy: AgentApiClient.publicMethodPolicies.getWorkspaceEnvironment,
        forceStrictResponseValidation: true,
        abortSignal: options?.abortSignal,
      },
    );
    if (options?.abortSignal?.aborted) throw new Error("aborted");
    const variables = Object.entries(response.env).map(([name, value]) => ({ name, value, remark: "", enabled: true }));
    if (response.workspaceId !== workspaceId || validateWorkspaceEnvironmentCollection(variables)) {
      throw new InternalRpcInvalidResponseError({ method: "GET", endpoint, stage: "schema" });
    }
    return response;
  }

  async getMessagesContext(input: AgentApiMessagesContextRequest, options?: { abortSignal?: AbortSignal }) {
    return this.request<AgentApiMessagesContextResponse>(
      AgentApiEndpoints.getMessagesContext.path,
      {
        method: AgentApiEndpoints.getMessagesContext.method,
        body: input,
        responseSchema: AgentApiMessagesContextResponseSchema,
        responseEndpoint: AgentApiEndpoints.getMessagesContext.path,
        policy: AgentApiClient.publicMethodPolicies.getMessagesContext,
        abortSignal: options?.abortSignal,
      },
    );
  }

  async getCompactionSource(
    input: AgentApiCompactionSourceRequest,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ) {
    return this.request<AgentApiReadCompactionSourceResponse>(
      AgentApiEndpoints.getCompactionSource.path,
      {
        method: AgentApiEndpoints.getCompactionSource.method,
        body: input,
        responseSchema: AgentApiReadCompactionSourceResponseSchema,
        responseEndpoint: AgentApiEndpoints.getCompactionSource.path,
        policy: AgentApiClient.publicMethodPolicies.getCompactionSource,
        abortSignal: options?.abortSignal,
        timeoutMs: options?.timeoutMs,
      },
    );
  }

  async commitCompactionWithTerminalIntent(
    input: AgentApiCommitCompactionWithTerminalIntentRequest,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ) {
    const { path, method } = AgentApiEndpoints.commitCompactionWithTerminalIntent;
    let response: AgentApiCommitCompactionResponse;
    try {
      response = await this.request<AgentApiCommitCompactionResponse>(path, {
        method,
        body: input,
        responseSchema: AgentApiCommitCompactionResponseSchema,
        responseEndpoint: path,
        policy: AgentApiClient.publicMethodPolicies.commitCompactionWithTerminalIntent,
        forceStrictResponseValidation: true,
        abortSignal: options?.abortSignal,
        timeoutMs: options?.timeoutMs,
      });
    } catch (error) {
      if (error instanceof InternalRpcHttpError && error.status === 409 && error.apiCode === "SESSION_HEAD_CONFLICT") {
        throw new ApiConflictError("context conflict");
      }
      throw error;
    }
    if (response.result === "updated" && response.summaryMessageId !== input.messageId) {
      throw new InternalRpcInvalidResponseError({ method, endpoint: path, stage: "schema" });
    }
    return response;
  }

  async confirmCompactionCommit(
    input: AgentApiConfirmCompactionCommitRequest,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number; singleAttempt?: boolean },
  ) {
    return this.request<AgentApiConfirmCompactionCommitResponse>(
      AgentApiEndpoints.confirmCompactionCommit.path,
      {
        method: AgentApiEndpoints.confirmCompactionCommit.method,
        body: input,
        responseSchema: AgentApiConfirmCompactionCommitResponseSchema,
        responseEndpoint: AgentApiEndpoints.confirmCompactionCommit.path,
        policy: AgentApiClient.publicMethodPolicies.confirmCompactionCommit,
        forceStrictResponseValidation: true,
        singleAttempt: options?.singleAttempt,
        abortSignal: options?.abortSignal,
        timeoutMs: options?.timeoutMs,
      },
    );
  }

  async getSubtaskPreforkPlan(input: AgentApiSubtaskPreforkPlanRequest) {
    return this.request<AgentApiSubtaskPreforkPlanResponse>(
      AgentApiEndpoints.getSubtaskPreforkPlan.path,
      {
        method: AgentApiEndpoints.getSubtaskPreforkPlan.method,
        body: input,
        responseSchema: AgentApiSubtaskPreforkPlanResponseSchema,
        responseEndpoint: AgentApiEndpoints.getSubtaskPreforkPlan.path,
        policy: AgentApiClient.publicMethodPolicies.getSubtaskPreforkPlan,
      },
    );
  }

  async startSubtaskRun(input: AgentApiSubtaskStartRequest) {
    return this.request<AgentApiSubtaskStartResponse>(
      AgentApiEndpoints.startSubtask.path,
      {
        method: AgentApiEndpoints.startSubtask.method,
        body: input,
        responseSchema: AgentApiSubtaskStartResponseSchema,
        responseEndpoint: AgentApiEndpoints.startSubtask.path,
        policy: AgentApiClient.publicMethodPolicies.startSubtaskRun,
      },
    );
  }

  async getSubtaskResult(input: AgentApiSubtaskResultRequest) {
    return this.request<AgentApiSubtaskResultResponse>(
      AgentApiEndpoints.getSubtaskResult.path,
      {
        method: AgentApiEndpoints.getSubtaskResult.method,
        body: input,
        responseSchema: AgentApiSubtaskResultResponseSchema,
        responseEndpoint: AgentApiEndpoints.getSubtaskResult.path,
        policy: AgentApiClient.publicMethodPolicies.getSubtaskResult,
      },
    );
  }

  async getSubtaskStatus(input: AgentApiSubtaskStatusRequest) {
    return this.request<AgentApiSubtaskStatusResponse>(
      AgentApiEndpoints.getSubtaskStatus.path,
      {
        method: AgentApiEndpoints.getSubtaskStatus.method,
        body: input,
        responseSchema: AgentApiSubtaskStatusResponseSchema,
        responseEndpoint: AgentApiEndpoints.getSubtaskStatus.path,
        policy: AgentApiClient.publicMethodPolicies.getSubtaskStatus,
      },
    );
  }

  async getAgentMcpSettings() {
    return this.request<AgentMcpSettingsPayload>(
      "/api/internal/agent/mcp-settings",
      {
        method: "POST",
        body: {},
        policy: AgentApiClient.publicMethodPolicies.getAgentMcpSettings,
      },
    );
  }

  async getPluginRuntimeSnapshots() {
    return this.request<PluginRuntimeSnapshotsResponse>(
      "/api/internal/agent/plugins/runtime-snapshots",
      {
        method: "POST",
        body: {},
        policy: AgentApiClient.publicMethodPolicies.getPluginRuntimeSnapshots,
      },
    );
  }

  async listPluginTools(input: PluginToolRpcListRequest) {
    return this.request<PluginToolRpcListResponse>(
      "/api/internal/agent/plugins/tools/list",
      {
        method: "POST",
        body: input,
        policy: AgentApiClient.publicMethodPolicies.listPluginTools,
      },
    );
  }

  async executePluginTool(input: PluginToolRpcExecuteRequest) {
    return this.request<PluginToolRpcExecuteResponse>(
      "/api/internal/agent/plugins/tools/execute",
      {
        method: "POST",
        body: input,
        policy: AgentApiClient.publicMethodPolicies.executePluginTool,
      },
    );
  }

  async prepareRepoGitEnvLease(
    input: PrepareRepoGitEnvRequest,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ) {
    if (!Value.Check(PrepareRepoGitEnvRequestSchema, input)) {
      throw new Error("invalid repo Git environment prepare request");
    }
    if (options?.abortSignal?.aborted) throw new DOMException("Git environment preparation cancelled", "AbortError");
    return this.request<PrepareRepoGitEnvResponse>(AgentApiEndpoints.prepareRepoGitEnvLease.path, {
      method: AgentApiEndpoints.prepareRepoGitEnvLease.method,
      body: input,
      responseSchema: PrepareRepoGitEnvResponseSchema,
      forceStrictResponseValidation: true,
      policy: AgentApiClient.publicMethodPolicies.prepareRepoGitEnvLease,
      abortSignal: options?.abortSignal,
      timeoutMs: options?.timeoutMs,
    });
  }

  // Deliberately does not accept the run's AbortSignal. Its own bounded deadline
  // must remain usable after cancellation has already stopped the managed group.
  async releaseRepoGitEnvLease(
    input: ReleaseRepoGitEnvRequest,
    options?: { timeoutMs?: number },
  ) {
    if (!Value.Check(ReleaseRepoGitEnvRequestSchema, input)) {
      throw new Error("invalid repo Git environment release request");
    }
    return this.request<ReleaseRepoGitEnvResponse>(AgentApiEndpoints.releaseRepoGitEnvLease.path, {
      method: AgentApiEndpoints.releaseRepoGitEnvLease.method,
      body: input,
      responseSchema: ReleaseRepoGitEnvResponseSchema,
      forceStrictResponseValidation: true,
      policy: AgentApiClient.publicMethodPolicies.releaseRepoGitEnvLease,
      timeoutMs: options?.timeoutMs,
    });
  }

}
