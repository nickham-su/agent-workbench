import type { ModelMessage } from "ai";
import { AgentApiEndpoints, type AgentApiCommitCompactionWithTerminalIntentRequest, type AgentApiCompactionSourceRequest } from "@agent-workbench/shared/internal-contracts/agent-api";
import { getPromptText } from "@agent-workbench/shared/prompts";
import { ApiConflictError, InternalRpcHttpError, InternalRpcInvalidResponseError, type AgentApiClient, type ExecutionProfile } from "../apiClient.js";
import { computeRetryBackoffMs, normalizeModelRequestMaxRetries } from "../retry-backoff.js";
import { estimateCompactionSummaryText } from "./estimator-v1.js";
import { computeCompactionProfileFingerprint, planCompaction } from "./planner.js";
import { CompactionSourceInvariantError } from "./source-block-invariants.js";
import { summaryInputToModelMessages } from "./summary-input-to-model-messages.js";
import {
  CompactionPlanningError,
  type CompactionExecutionResult,
  type CompactionSource,
  type SummaryInputBlock,
} from "./types.js";

const MIN_REMAINING_MS = 50;
const COMMIT_REPLAY_DELAY_MS = 1_000;
const COMMIT_CONFIRM_MAX_MS = 1_000;
const FROZEN_COMMIT_TIMEOUT_MS = 4_000;

type CommitRequest = AgentApiCommitCompactionWithTerminalIntentRequest;
type Scope = Pick<CommitRequest, "workspaceId" | "sessionId" | "runId">;
export type ReadyCompaction = Pick<NonNullable<CommitRequest["candidate"]>, "cutoffMessageId" | "contextRootMessageId" | "historyEpoch">
  & Pick<CommitRequest, "messageId" | "textPartId" | "summaryText">
  & { retainedFromMessageId: string; fingerprint: string; chinesePrompt: boolean };

type SummaryProfile = Pick<ExecutionProfile, "provider" | "model">;

class CompactionCommitOutcomeUncertainError extends Error {
  constructor(cause: unknown) {
    super("compaction commit outcome uncertain");
    this.name = "CompactionCommitOutcomeUncertainError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

export class CompactionWorkDeadlineExceededError extends Error {
  constructor() {
    super("compaction work deadline exceeded");
    this.name = "CompactionWorkDeadlineExceededError";
  }
}

class CompactionRetryNoticeWriteError extends Error {
  constructor() { super("compaction retry notice write failed"); }
}
/** A stale Run must stop, not turn a notice failure into a new terminal tuple. */
export class CompactionNoticeFenceLostError extends Error {
  constructor() { super("compaction notice run fence lost"); }
}

export type CompactionExecutorDependencies = {
  apiClient: Pick<AgentApiClient, "getExecutionProfile" | "getCompactionSource" | "commitCompactionWithTerminalIntent" | "confirmCompactionCommit">;
  logger?: Pick<Console, "warn">;
  nowMs?: () => number;
  /** Test seam only; overrides the manual compaction deadline. */
  manualDeadlineMs?: number;
  /** Test seam only; production waits must remain abortable. */
  summaryRetrySleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Test seam only for exact commit replay; production waits remain abortable. */
  commitRetrySleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Called before each summary retry wait; not part of the provider retry count. */
  onSummaryRetry?: (input: {
    expectedRevision: number;
    retryAttempt: number;
    maxRetries: number;
    delayMs: number;
    abortSignal: AbortSignal;
  }) => Promise<void>;
  newId: (prefix: string) => string;
  generateSummary: (params: {
    profile: SummaryProfile;
    system: string;
    messages: ModelMessage[];
    timeoutMs: number | null;
    abortSignal: AbortSignal;
  }) => Promise<{ text: string }>;
};

function compactionPrompt(uiLocale: "zh-CN" | "en-US" | null) {
  return getPromptText(uiLocale === "zh-CN"
    ? "agent/compaction-user-prompt.zh-CN.txt"
    : "agent/compaction-user-prompt.en-US.txt");
}


function primarySummaryProfile(profile: ExecutionProfile): SummaryProfile {
  return { provider: profile.provider, model: profile.model };
}

function selectedSummaryProfile(profile: ExecutionProfile): SummaryProfile {
  return profile.compaction ?? primarySummaryProfile(profile);
}

/**
 * Worker-only compaction orchestration. It consumes the API Resolver snapshot and
 * never reconstructs history from Timeline/messages-context or reads attachment bytes.
 */
export class CompactionExecutor {
  private readonly nowMs: () => number;

  constructor(private readonly dependencies: CompactionExecutorDependencies) {
    this.nowMs = dependencies.nowMs ?? Date.now;
  }

  async freeze(scope: Scope, expected: NonNullable<AgentApiCompactionSourceRequest["expected"]>, signal: AbortSignal) {
    const source = await this.dependencies.apiClient.getCompactionSource({ ...scope, expected }, { abortSignal: signal });
    if (signal.aborted) return null;
    if ("outcome" in source) return source;
    return { source, taskPrompt: compactionPrompt(source.uiLocale) };
  }

  async generateFromFrozen(frozen: { source: CompactionSource; taskPrompt: string }, profile: ExecutionProfile, deadline: number, signal: AbortSignal): Promise<ReadyCompaction | null> {
    this.remaining(deadline, signal, signal);
    const { source, taskPrompt } = frozen;
    const planned = planCompaction({ source, profile });
    if (planned.kind !== "planned" || !source.headMessageId) return null;
    const { plan } = planned;
    const retainedFromMessageId = plan.retainedFromMessageId;
    if (!retainedFromMessageId) return null;
    const summaryText = await this.summarize({ blocks: planned.summaryBlocks, taskPrompt,
      expectedRevision: plan.expectedRevision, profile, system: source.oneShotSystem, deadline, abortSignal: signal });
    this.remaining(deadline, signal, signal);
    if (!this.hasProgress(summaryText, plan)) return null;
    return {
      cutoffMessageId: source.headMessageId, contextRootMessageId: source.contextRootMessageId, historyEpoch: source.historyEpoch,
      retainedFromMessageId, fingerprint: plan.profileFingerprint, chinesePrompt: source.uiLocale === "zh-CN",
      summaryText, messageId: this.dependencies.newId("message"), textPartId: this.dependencies.newId("part"),
    };
  }

  async confirmCommit(request: Pick<CommitRequest, "workspaceId" | "sessionId" | "runId" | "messageId">,
    options: { budgetMs?: number; singleAttempt?: boolean } = {}) {
    const timeoutMs = Math.min(COMMIT_CONFIRM_MAX_MS, options.budgetMs ?? COMMIT_CONFIRM_MAX_MS);
    if (timeoutMs <= 0) return "not_committed" as const;
    const { workspaceId, sessionId, runId, messageId } = request;
    try {
      const receipt = await this.dependencies.apiClient.confirmCompactionCommit({ workspaceId, sessionId, runId, messageId }, {
        timeoutMs, abortSignal: AbortSignal.timeout(timeoutMs),
        ...(options.singleAttempt ? { singleAttempt: true } : {}),
      });
      const outcome = receipt?.outcome;
      return outcome === "committed" || outcome === "closed_without_artifact" ? outcome : "not_committed" as const;
    } catch {
      return "not_committed" as const;
    }
  }

  async commitFrozen(request: CommitRequest, signal: AbortSignal) {
    let attempted = false;
    const deadline = this.nowMs() + FROZEN_COMMIT_TIMEOUT_MS;
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(FROZEN_COMMIT_TIMEOUT_MS)]);
    try {
      const result = await this.commitExactReplay({ request, deadline, abortSignal, callerSignal: signal,
        onAttempt: () => { attempted = true; } });
      return result.result;
    } catch (error) {
      if (!attempted || !this.isCommitOutcomeUncertain(error)) throw error;
      const confirmation = await this.confirmCommit(request);
      if (confirmation === "committed") return "updated" as const;
      if (confirmation === "closed_without_artifact") return confirmation;
      return "unknown" as const;
    }
  }

  private hasProgress(summaryText: string, plan: { estimatedRetainedCost: number; estimatedBeforeCost: number }) {
    return summaryText.length > 0 && estimateCompactionSummaryText(summaryText) + plan.estimatedRetainedCost < plan.estimatedBeforeCost;
  }

  async executeManual(params: {
    /** Sets the work deadline; each planning attempt refetches the profile. */
    profile: ExecutionProfile;
    workspaceId: string;
    sessionId: string;
    runId: string;
    abortSignal: AbortSignal;
    onUncertainCommit?: (request: CommitRequest) => void;
  }): Promise<CompactionExecutionResult> {
    const workDeadlineMs = this.manualDeadlineMs(params.profile);
    const deadline = workDeadlineMs == null ? null : this.nowMs() + workDeadlineMs;
    let remainingReplans = 1;
    const messageId = this.dependencies.newId("message");
    const textPartId = this.dependencies.newId("part");
    const deadlineController = new AbortController();
    const abortForCallerCancellation = () => deadlineController.abort();
    params.abortSignal.addEventListener("abort", abortForCallerCancellation, { once: true });
    const deadlineTimer = workDeadlineMs == null ? null : setTimeout(() => deadlineController.abort(), workDeadlineMs);
    // A definitive non-commit may return skipped or replan only while this work
    // is still live. A confirmed commit must instead retain its success result.
    const stopAfterNonCommit = (): Extract<CompactionExecutionResult, { kind: "failed" | "unavailable" }> | null => {
      if (params.abortSignal.aborted) return { kind: "failed", reason: "cancelled" };
      if (deadline != null && (deadlineController.signal.aborted || deadline - this.nowMs() < MIN_REMAINING_MS)) {
        return { kind: "unavailable", reason: "deadline" };
      }
      return null;
    };
    let initialFingerprint: string | null = null;

    try {
      while (true) {
        // This state belongs to exactly one frozen plan / exact-replay round.
        // A definitive CAS conflict proves that round did not commit, so the next
        // replan must start without inheriting an earlier attempted-write marker.
        let commitAttempted = false;
        // The order is intentional: a frozen plan can only pair a freshly-read
        // profile with the source materialized under that profile.
        const remaining = this.remaining(deadline, deadlineController.signal, params.abortSignal);
        const profile = await this.dependencies.apiClient.getExecutionProfile({
          workspaceId: params.workspaceId, sessionId: params.sessionId, runId: params.runId,
        }, { abortSignal: deadlineController.signal, ...this.remainingTimeoutOption(remaining) });
        // Control reads can resolve normally after cancellation or the deadline.
        const sourceRemaining = this.remaining(deadline, deadlineController.signal, params.abortSignal);
        const fingerprint = computeCompactionProfileFingerprint(profile);
        if (initialFingerprint == null) initialFingerprint = fingerprint;
        else if (fingerprint !== initialFingerprint) {
          return { kind: "skipped", reason: "cas_conflict" };
        }
        const source = await this.dependencies.apiClient.getCompactionSource({
          workspaceId: params.workspaceId, sessionId: params.sessionId, runId: params.runId,
        }, { abortSignal: deadlineController.signal, ...this.remainingTimeoutOption(sourceRemaining) });
        this.remaining(deadline, deadlineController.signal, params.abortSignal);
        if ("outcome" in source) return { kind: "skipped", reason: "cas_conflict" };
        const planned = planCompaction({ source, profile });
        this.remaining(deadline, deadlineController.signal, params.abortSignal);
        if (planned.kind === "blocked") return { kind: "blocked", reason: planned.reason };
        if (planned.kind === "no_prefix") return { kind: "skipped", reason: "no_prefix" };
        if (planned.kind === "retained_tail_unavailable") {
          return { kind: "skipped", reason: planned.reason === "budget" ? "oversized_tail" : "no_prefix" };
        }

        const plan = planned.plan;
        if (plan.profileFingerprint !== fingerprint) {
          return { kind: "skipped", reason: "cas_conflict" };
        }

        let summaryText: string;
        try {
          summaryText = await this.summarize({
            blocks: planned.summaryBlocks,
            taskPrompt: compactionPrompt(source.uiLocale),
            expectedRevision: plan.expectedRevision,
            profile,
            system: source.oneShotSystem,
            deadline,
            abortSignal: deadlineController.signal,
          });
          this.remaining(deadline, deadlineController.signal, params.abortSignal);
        } catch (error) {
          if (params.abortSignal.aborted) return { kind: "failed", reason: "cancelled" };
          if (error instanceof CompactionWorkDeadlineExceededError) return { kind: "unavailable", reason: "deadline" };
          if (deadlineController.signal.aborted || (deadline != null && this.nowMs() >= deadline)) return { kind: "unavailable", reason: "deadline" };
          if (error instanceof CompactionNoticeFenceLostError) throw error;
          if (error instanceof CompactionPlanningError) return this.dataInvariantFailure(error, params);
          if (error instanceof CompactionRetryNoticeWriteError) return { kind: "failed", reason: "control" };
          return { kind: "failed", reason: "provider" };
        }
        if (!this.hasProgress(summaryText, plan)) return { kind: "skipped", reason: "no_progress" };

        const request: CommitRequest = {
          workspaceId: params.workspaceId,
          sessionId: params.sessionId,
          runId: params.runId,
          messageId,
          textPartId,
          expectedHeadMessageId: plan.expectedHeadMessageId,
          expectedRevision: plan.expectedRevision,
          retainedFromMessageId: plan.retainedFromMessageId,
          summaryText,
          intent: { status: "completed", code: "compaction_completed", detail: null },
          createdAt: this.nowMs(),
        };
        try {
          const committed = await this.commitExactReplay({
            request,
            deadline,
            abortSignal: deadlineController.signal,
            callerSignal: params.abortSignal,
            onAttempt: () => { commitAttempted = true; },
          });
          if (committed.result === "updated") return { kind: "committed", summaryMessageId: messageId, plan };
          if (committed.result === "run_fence_lost") throw new CompactionNoticeFenceLostError();
          if (committed.result !== "ignored") return stopAfterNonCommit() ?? { kind: "failed", reason: "control" };
          // Preserve legacy ignored as an uncertain response; it did not carry
          // a definitive write outcome in the original protocol.
          params.onUncertainCommit?.(request);
          return { kind: "failed", reason: "commit_outcome_uncertain" };
        } catch (error) {
          if (error instanceof CompactionNoticeFenceLostError) throw error;
          if (!(error instanceof ApiConflictError)) {
            if (commitAttempted && this.isCommitOutcomeUncertain(error)) {
              // Once sent, cancellation/timeout stops work but cannot prove the
              // write absent. A separate, bounded read may establish success.
              const confirmed = await this.confirmCommit(request, { budgetMs: deadline == null ? undefined : deadline - this.nowMs() });
              if (confirmed === "committed") return { kind: "committed", summaryMessageId: messageId, plan };
              if (confirmed === "closed_without_artifact") throw new CompactionNoticeFenceLostError();
              params.onUncertainCommit?.(request);
              return { kind: "failed", reason: "commit_outcome_uncertain" };
            }
            if (params.abortSignal.aborted) return { kind: "failed", reason: "cancelled" };
            // Before the first write request no remote state could have changed.
            if (!commitAttempted && error instanceof CompactionWorkDeadlineExceededError) {
              return { kind: "unavailable", reason: "deadline" };
            }
            return this.isControlError(error) ? { kind: "failed", reason: "control" } : this.dataInvariantFailure(error, params);
          }
          const stop = stopAfterNonCommit();
          if (stop) return stop;
          if (remainingReplans <= 0) return { kind: "skipped", reason: "cas_conflict" };
          remainingReplans -= 1;
        }
      }
    } catch (error) {
      if (params.abortSignal.aborted) return { kind: "failed", reason: "cancelled" };
      if (error instanceof CompactionWorkDeadlineExceededError || deadlineController.signal.aborted || (deadline != null && this.nowMs() >= deadline)) {
        return { kind: "unavailable", reason: "deadline" };
      }
      if (error instanceof CompactionNoticeFenceLostError) throw error;
      if (error instanceof CompactionPlanningError) return this.dataInvariantFailure(error, params);
      if (this.isTransientControlError(error)) return { kind: "unavailable", reason: "transient" };
      return this.isControlError(error) ? { kind: "failed", reason: "control" } : this.dataInvariantFailure(error, params);
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      params.abortSignal.removeEventListener("abort", abortForCallerCancellation);
    }
  }

  private dataInvariantFailure(error: unknown, context: { sessionId: string; runId: string }): CompactionExecutionResult {
    // Only controlled reason codes are logged. Error messages and source metadata
    // may contain user content, replay state or provider credentials.
    let invariant = "unknown_invariant";
    if (error instanceof CompactionSourceInvariantError) {
      invariant = error.diagnosticCode === "replay_protocol_invalid" || error.diagnosticCode === "replay_part_mismatch"
        ? error.diagnosticCode : "source_invariant";
    } else if (error instanceof CompactionPlanningError) {
      invariant = "planning_invariant";
    }
    try {
      this.dependencies.logger?.warn(`[agent-worker] compaction failed: reason=data_invariant invariant=${invariant} session=${JSON.stringify(context.sessionId)} run=${JSON.stringify(context.runId)}`);
    } catch {
      // Diagnostic failures must not change compaction's terminal classification.
    }
    return { kind: "failed", reason: "data_invariant" };
  }

  private manualDeadlineMs(profile: ExecutionProfile) {
    const testDeadlineMs = this.dependencies.manualDeadlineMs;
    if (testDeadlineMs !== undefined) return testDeadlineMs;
    const configured = Math.max(0, Math.floor(Number(profile.runtime.modelTotalTimeoutMs)));
    return configured > 0 ? configured : null;
  }

  private remaining(deadline: number | null, signal: AbortSignal, callerSignal?: AbortSignal) {
    if (callerSignal?.aborted) {
      const error = new Error("compaction cancelled");
      error.name = "AbortError";
      throw error;
    }
    if (deadline == null) return null;
    const remaining = deadline - this.nowMs();
    if (signal.aborted || remaining < MIN_REMAINING_MS) throw new CompactionWorkDeadlineExceededError();
    return remaining;
  }

  private remainingTimeoutOption(remaining: number | null) {
    return remaining == null ? {} : { timeoutMs: remaining };
  }

  private async sleepWithAbort(ms: number, signal: AbortSignal) {
    if (signal.aborted) return false;
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => done(true), ms);
      const onAbort = () => done(false);
      const done = (completed: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(completed);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async commitExactReplay(params: {
    request: Parameters<AgentApiClient["commitCompactionWithTerminalIntent"]>[0];
    deadline: number | null;
    abortSignal: AbortSignal;
    callerSignal: AbortSignal;
    onAttempt: () => void;
  }) {
    const commit = async () => {
      const remaining = this.remaining(params.deadline, params.abortSignal, params.callerSignal);
      params.onAttempt();
      const response = await this.dependencies.apiClient.commitCompactionWithTerminalIntent(
        params.request,
        { abortSignal: params.abortSignal, ...this.remainingTimeoutOption(remaining) },
      );
      // Enforce the same receipt invariant for alternate clients and test doubles.
      if (response.summaryMessageId !== (response.result === "updated" ? params.request.messageId : null)) {
        const { method, path } = AgentApiEndpoints.commitCompactionWithTerminalIntent;
        throw new InternalRpcInvalidResponseError({ method, endpoint: path, stage: "schema" });
      }
      return response;
    };
    try {
      return await commit();
    } catch (error) {
      // Only the first legacy write can use an authoritative anchor rejection
      // to replan. A rejection during exact replay cannot settle the first write.
      if (params.request.candidate === undefined && error instanceof InternalRpcHttpError
        && error.status === 409 && error.apiCode === "retained_anchor_invalid") {
        throw new ApiConflictError("context conflict");
      }
      if (!this.isRetryableControlWriteError(error) && !(params.request.candidate && error instanceof InternalRpcInvalidResponseError)) throw error;
      // Once one response is lost, a later retry failure cannot prove that the
      // original write was absent. Preserve this fact for the confirmation path.
      const sleep = this.dependencies.commitRetrySleep ?? ((ms: number, signal: AbortSignal) => this.sleepWithAbort(ms, signal));
      try {
        if (await sleep(COMMIT_REPLAY_DELAY_MS, params.abortSignal)) {
          const replay = await commit();
          if (replay.result === "updated") return replay;
        }
      } catch (retryError) {
        throw new CompactionCommitOutcomeUncertainError(retryError);
      }
      throw new CompactionCommitOutcomeUncertainError(error);
    }
  }

  private isRetryableControlWriteError(error: unknown) {
    return this.isTransientControlError(error);
  }

  private isTransientControlError(error: unknown) {
    const status = this.statusOf(error);
    return error instanceof Error && (error.name === "InternalRpcNetworkError" || error.name === "InternalRpcTimeoutError" || error.name === "FetchError" || error.name === "TimeoutError" || status === 429 || (status != null && status >= 500));
  }

  private isControlError(error: unknown) {
    if (error instanceof ApiConflictError || error instanceof InternalRpcHttpError || error instanceof InternalRpcInvalidResponseError) return true;
    const status = this.statusOf(error);
    return status != null && status >= 400 && status < 500;
  }

  private isCommitOutcomeUncertain(error: unknown) {
    // A known conflict or known 4xx response is definitive. Every other post-send
    // outcome can have reached the Store, including timeout, retry interruption,
    // malformed success responses, and locally-unclassified transport failures.
    if (error instanceof ApiConflictError) return false;
    if (error instanceof CompactionCommitOutcomeUncertainError) return true;
    if (error instanceof InternalRpcHttpError) return error.status < 400 || error.status >= 500;
    if (error instanceof CompactionWorkDeadlineExceededError) return true;
    return true;
  }

  private statusOf(error: unknown) {
    if (!error || typeof error !== "object") return null;
    const raw = error as { status?: unknown; statusCode?: unknown };
    return typeof raw.statusCode === "number" ? raw.statusCode : typeof raw.status === "number" ? raw.status : null;
  }

  private async summarize(params: {
    blocks: readonly SummaryInputBlock[];
    taskPrompt: string;
    expectedRevision: number;
    profile: ExecutionProfile;
    system: string;
    deadline: number | null;
    abortSignal: AbortSignal;
  }) {
    const messages = [...summaryInputToModelMessages(params.blocks), { role: "user" as const, content: params.taskPrompt }];
    const profile = selectedSummaryProfile(params.profile);
    const maxRetries = normalizeModelRequestMaxRetries(params.profile.runtime.modelRequestMaxRetries);
    for (let retryCount = 0; ; retryCount += 1) {
      // Validate the shared work deadline before the provider call, not in its retry catch.
      if (params.abortSignal.aborted) throw new CompactionWorkDeadlineExceededError();
      const timeoutMs = this.remaining(params.deadline, params.abortSignal);
      let response: { text: string };
      try {
        response = await this.dependencies.generateSummary({ profile, system: params.system, messages, timeoutMs, abortSignal: params.abortSignal });
      } catch (error) {
        if (params.abortSignal.aborted || (params.deadline != null && this.nowMs() >= params.deadline)) {
          throw new CompactionWorkDeadlineExceededError();
        }
        if (retryCount >= maxRetries) throw error;
        const delayMs = computeRetryBackoffMs(retryCount, params.profile.runtime.modelRequestRetryBackoffMaxMs);
        if (params.deadline != null && this.nowMs() + delayMs >= params.deadline) {
          throw new CompactionWorkDeadlineExceededError();
        }
        try {
          await this.dependencies.onSummaryRetry?.({
            expectedRevision: params.expectedRevision,
            retryAttempt: retryCount + 1,
            maxRetries,
            delayMs,
            abortSignal: params.abortSignal,
          });
        } catch (noticeError) {
          if (params.abortSignal.aborted || (params.deadline != null && this.nowMs() >= params.deadline)) {
            throw new CompactionWorkDeadlineExceededError();
          }
          if (noticeError instanceof CompactionNoticeFenceLostError) throw noticeError;
          throw new CompactionRetryNoticeWriteError();
        }
        this.remaining(params.deadline, params.abortSignal);
        const sleep = this.dependencies.summaryRetrySleep ?? ((ms: number, signal: AbortSignal) => this.sleepWithAbort(ms, signal));
        if (!await sleep(delayMs, params.abortSignal)) throw new CompactionWorkDeadlineExceededError();
        continue;
      }
      return String(response.text || "").trim();
    }
  }
}
