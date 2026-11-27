import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { streamText } from "ai";
import { AGENT_QUEUE_INPUT_POLICY_VERSION, primaryProjectionIdentity, samePrimaryProjectionIdentity } from "@agent-workbench/shared";
import { AgentApiEndpoints, type AgentApiCreateStreamingAssistantRequest, type AgentApiCommitCompactionWithTerminalIntentRequest as Commit, type AgentApiConfirmCompactionCommitRequest as Confirm } from "@agent-workbench/shared/internal-contracts/agent-api";
import { AgentApiClient, InternalRpcNetworkError, type ExecutionProfile, type PromptContext } from "./apiClient.js";
import { testProfile, testSource } from "./compaction/test-fixtures.js";
import { runtimeStopTargetsHash } from "@agent-workbench/shared/node/agent-run-stop";
import { MODEL_RETRY_BACKOFF_BASE_MS } from "./retry-backoff.js";
import { AgentRunner, processRunForTest } from "./runner.js";

type RunnerDeps = NonNullable<ConstructorParameters<typeof AgentRunner>[4]>;
type Request = Parameters<NonNullable<RunnerDeps["streamText"]>>[0];
const highUsage = { inputTokens: 110_000, outputTokens: 1, totalTokens: 110_001 };
const beginRun = { workspaceId: "ws", sessionId: "session", runId: "source", workspacePath: process.cwd(), workspaceRepoDirNames: [] };
const answer = { type: "text-delta", id: "answer", text: "done" };
const toolCall = { type: "tool-call", toolName: "read", toolCallId: "call", input: { path: "fixture" } };
const validFinish = { type: "raw", rawValue: { type: "response.completed", response: { output: [] } } };
const updated = { result: "updated" as const };
const notCommitted = { outcome: "not_committed" as const };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

function fixture(options: { retries?: number; timeout?: number; concurrency?: number } = {}) {
  const profile: ExecutionProfile = { ...testProfile, runtime: { ...testProfile.runtime,
    modelRequestMaxRetries: options.retries ?? 0, modelTotalTimeoutMs: options.timeout ?? 0 } };
  const calls: Request[] = [], commits: Commit[] = [], confirms: Confirm[] = [];
  const confirmModes: Array<boolean | undefined> = [];
  const snapshots: Array<{ runId: string; expected?: { headMessageId: string | null; sessionRevision: number } }> = [];
  type Terminal = { runId: string; status: string; code: string };
  const terminalAssistants: Terminal[] = [];
  const terminals: Terminal[] = [], converged: string[] = [];
  const beginRequests: Array<{ messageId: string; retry?: { expectedHeadMessageId: string | null; expectedRevision: number } }> = [];
  const events: string[] = [];
  const discarded: string[] = [], notices: Array<Record<string, unknown>> = [], flushes: Array<{ messageId: string; parts: Array<{ text?: string }> }> = [];
  const summaryCalls: Array<{ system?: string; messages: unknown; signal: AbortSignal; model: string }> = [];
  const steps: Array<() => AsyncGenerator<unknown>> = [];
  let pending = false;
  const f = {
    prompt: {
      messages: [{ role: "user", content: "old projection" }], tools: [], pendingTools: [], system: "main system",
      historyEpoch: 0, headMessageId: "m2", sessionRevision: 7, uiLocale: "en-US", lastResponseTotalTokens: null, workspaceRepoNames: [], externalSkills: [],
    } as PromptContext,
    source: testSource({ texts: ["history ".repeat(20_000), "retained original ".repeat(3_200)] }),
    summarize: async () => ({ text: "new summary" }),
    commit: async (request: Commit): Promise<{ result: string; summaryMessageId: string | null }> => {
      apply(request);
      return { result: "updated", summaryMessageId: request.messageId };
    },
    confirm: async (_request: Confirm): Promise<{ outcome: string }> => notCommitted,
    retrySleep: async () => true,
    controlSleep: async () => true,
    resolveProfile: async () => profile,
    beforeTools: async () => {},
    sendMainRequest: false,
    summaryStarted: deferred(),
  };
  function apply(request: Commit) {
    f.prompt = { ...f.prompt, historyEpoch: f.prompt.historyEpoch + 1, headMessageId: request.messageId,
      sessionRevision: f.prompt.sessionRevision + 1,
      messages: [{ role: "system", content: request.summaryText }, { role: "user", content: "retained original" }] };
  }
  const api = {
    async markRunWorkInProgress() { return updated; },
    async getExecutionProfile() { return f.resolveProfile(); },
    async checkRuntimeAdmission() { return { bindingMatches: true }; },
    async getPromptContext() { return { ...f.prompt, pendingTools: pending ? [{ status: "queued", toolExecutionId: "tool" }] : [] }; },
    async getCompactionSource(input: (typeof snapshots)[number]) {
      assert.equal(pending, false, "never freeze while a ToolExecution is queued");
      snapshots.push(input);
      if (input.expected) assert.deepEqual(input.expected, { headMessageId: f.prompt.headMessageId, sessionRevision: f.prompt.sessionRevision });
      return { ...f.source, headMessageId: f.prompt.headMessageId, sessionRevision: f.prompt.sessionRevision, historyEpoch: f.prompt.historyEpoch };
    },
    async commitCompactionWithTerminalIntent(input: Commit) { commits.push(input); return f.commit(input); },
    async confirmCompactionCommit(input: Confirm, options?: { singleAttempt?: boolean }) {
      confirms.push(input); confirmModes.push(options?.singleAttempt); return f.confirm(input);
    },
    async createStreamingAssistant(input: (typeof beginRequests)[number]) { beginRequests.push(input); return updated; },
    async discardStreamingAssistant(input: { messageId: string }) {
      discarded.push(input.messageId);
      f.prompt = { ...f.prompt, sessionRevision: f.prompt.sessionRevision + 2 };
      return updated;
    },
    async flushAssistantParts(input: (typeof flushes)[number]) { flushes.push(input); events.push(`flush:${input.messageId}`); return updated; },
    async completeAssistant(input: { executions: unknown[] }) { pending = input.executions.length > 0; return updated; },
    async completeTerminalAssistant({ runId, intent }: { runId: string; intent: Omit<Terminal, "runId"> }) {
      terminalAssistants.push({ runId, status: intent.status, code: intent.code });
      return updated;
    },
    async updateRunNotice(input: Record<string, unknown>) { notices.push(input); events.push(`notice:${input.retryCount}`); return updated; },
    async persistRunTerminalIntent(input: Terminal) { terminals.push(input); return updated; },
    async convergeRunTerminal(input: { runId: string }) { converged.push(input.runId); return { finalStatus: "completed" }; },
  };
  class TestRunner extends AgentRunner {
    protected override async generateSingleCallSummary({ input, profile }: Parameters<AgentRunner["generateSingleCallSummary"]>[0]) {
      summaryCalls.push({ system: input.system, messages: input.messages, signal: input.abortSignal, model: profile.model.id });
      f.summaryStarted.resolve();
      return { ...await f.summarize(), totalTokens: null };
    }
  }
  const runner = new TestRunner(api as any, {} as any, { info() {}, warn() {}, error() {} }, options.concurrency ?? 1, {
    modelRetrySleep: async () => f.retrySleep(),
    controlWriteSleep: async () => f.controlSleep(),
    streamText: ((request: Request) => {
      assert.equal(request.maxRetries, 0);
      calls.push(request);
      if (f.sendMainRequest) return streamText(request);
      const step = steps.shift();
      assert.ok(step, "unexpected main model request");
      return { fullStream: step(), usage: Promise.resolve(null), totalUsage: Promise.resolve(null), response: Promise.resolve(null) };
    }) as unknown as NonNullable<RunnerDeps["streamText"]>,
  });
  const seams = runner as any;
  seams.executePendingTools = async () => { await f.beforeTools(); pending = false; return { paused: false }; };
  seams.toolRegistry.listTools = async () => [{ name: "read", description: "read", inputSchema: { type: "object" }, source: "builtin" }];
  const run = (runId: string, manual = false, signal = new AbortController().signal, sessionId = beginRun.sessionId, resumeAssistantMessageId?: string) =>
    processRunForTest(runner, { ...beginRun, runId, sessionId, runKind: manual ? "manual_compaction" : "user", resumeAssistantMessageId }, signal);
  const finish = async function* () { yield answer; yield validFinish; yield { type: "finish" }; };
  const trigger = async function* () { yield toolCall; yield validFinish; yield { type: "finish", totalUsage: highUsage }; };
  return Object.assign(f, { runner, api, calls, commits, confirms, profile, snapshots, terminals, terminalAssistants, converged, beginRequests,
    discarded, notices, flushes, events, summaryCalls, confirmModes, run, steps, trigger, finish, apply });
}

async function leaveGenerating(f: ReturnType<typeof fixture>, controller?: AbortController, sessionId = beginRun.sessionId) {
  const precedingCalls = f.calls.length, precedingCommits = f.commits.length;
  const summary = deferred<{ text: string }>();
  f.summarize = () => summary.promise;
  f.steps.push(f.trigger, f.finish);
  await f.run("source", false, controller?.signal, sessionId);
  await f.summaryStarted.promise;
  assert.equal(f.calls.length, precedingCalls + 2, "foreground finished without waiting for the summary");
  assert.equal(f.commits.length, precedingCommits);
  return async () => { summary.resolve({ text: "new summary" }); await nextTurn(); };
}

test("background summary freezes after tools, crosses Run/Stop, and commits just before the next real request", { timeout: 5000 }, async () => {
  const f = fixture();
  const sourceRun = new AbortController();
  const ready = await leaveGenerating(f, sourceRun);
  assert.deepEqual(f.snapshots.map(item => item.expected), [{ headMessageId: "m2", sessionRevision: 7 }]);
  sourceRun.abort();
  assert.equal(f.summaryCalls[0]!.signal.aborted, false);
  await f.run("busy-manual", true);
  assert.equal(f.terminals.at(-1)?.code, "compaction_background_in_progress");
  assert.equal(f.confirms.length, 0, "generating never confirms a commit");
  assert.equal(f.snapshots.length, 1);
  await ready();
  assert.equal(f.commits.length, 0, "no idle writes");
  f.prompt = { ...f.prompt, headMessageId: "new-user", sessionRevision: 11 };
  f.steps.push(f.finish);
  await f.run("claimant");
  assert.equal(f.commits.length, 1);
  const committed = f.commits[0]!;
  assert.equal(committed.runId, "claimant");
  assert.equal(committed.candidate?.cutoffMessageId, "m2");
  assert.deepEqual(committed.candidate?.projectionIdentity, primaryProjectionIdentity(f.profile));
  assert.equal(committed.expectedHeadMessageId, "new-user");
  assert.equal(committed.expectedRevision, 11);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
  assert.equal(f.calls.at(-1)?.system, "main system");
  assert.equal(f.summaryCalls.length, 1);
  assert.deepEqual(f.notices, []);
});

test("a failed source Run leaves its pending summary for the next Run without writing while idle", { timeout: 5000 }, async () => {
  const f = fixture();
  const summary = deferred<{ text: string }>();
  f.summarize = () => summary.promise;
  f.steps.push(f.trigger, async function* () {
    await f.summaryStarted.promise;
    throw new Error("fixture foreground stream failure");
  });
  await f.run("failed-source");
  assert.deepEqual(f.terminals.map(({ runId, status, code }) => ({ runId, status, code })), [
    { runId: "failed-source", status: "failed", code: "run_failed" },
  ]);
  assert.deepEqual(f.converged, ["failed-source"]);
  assert.equal(f.summaryCalls[0]?.signal.aborted, false);

  summary.resolve({ text: "summary after failure" });
  await nextTurn();
  assert.equal(f.calls.length, 2);
  assert.equal(f.commits.length, 0);
  assert.equal(f.confirms.length, 0);

  f.steps.push(f.finish);
  await f.run("next-run-after-failure");
  assert.equal(f.summaryCalls.length, 1);
  assert.deepEqual(f.commits.map(({ runId, summaryText }) => ({ runId, summaryText })), [
    { runId: "next-run-after-failure", summaryText: "summary after failure" },
  ]);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

test("ordinary Stop interrupts an active source Run without discarding its eventual summary", { timeout: 5000 }, async () => {
  const f = fixture();
  const summary = deferred<{ text: string }>();
  const inProgress = deferred();
  f.summarize = () => summary.promise;
  f.steps.push(f.trigger, async function* () {
    const signal = f.calls.at(-1)!.abortSignal!;
    inProgress.resolve();
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new DOMException("stopped", "AbortError");
  });
  f.runner.enqueueRun({ ...beginRun, runKind: "user" });
  await Promise.all([inProgress.promise, f.summaryStarted.promise]);
  try {
    assert.equal(f.runner.analyticsLiveSnapshot().activeCount, 1);
    const runtimeInstanceId = f.runner.runtimeInstanceId;
    const scope = { workspaceId: beginRun.workspaceId, rootSessionId: beginRun.sessionId, operationId: "stop-active-source" };
    const targets = [{ sessionId: beginRun.sessionId, runId: beginRun.runId }];
    const proof = await f.runner.stopRunsAndWait({ ...scope, runtimeInstanceId, targets, timeoutMs: 1000,
      targetsHash: runtimeStopTargetsHash({ ...scope, targets: targets.map(target => ({ ...target, runtimeInstanceId })) }) });
    assert.equal(proof.state, "quiescent");
    assert.equal(f.runner.analyticsLiveSnapshot().activeCount, 0);
    assert.equal(f.calls.at(-1)!.abortSignal?.aborted, true);
    assert.equal(f.summaryCalls[0]!.signal.aborted, false);
    assert.equal(f.terminals.at(-1)?.code, "run_cancelled");
  } finally {
    summary.resolve({ text: "summary ready after Stop" });
  }
  await nextTurn();
  assert.equal(f.commits.length, 0);
  assert.deepEqual(f.confirms, []);
  f.steps.push(f.finish);
  await f.run("new-run-after-stop");
  assert.deepEqual(f.commits.map(request => request.runId), ["new-run-after-stop"]);
  assert.equal(f.summaryCalls.length, 1);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

for (const kind of ["below threshold", "without usage", "final text"] as const) {
  test(`automatic compaction does not freeze for ${kind}`, { timeout: 5000 }, async () => {
    const f = fixture();
    f.steps.push(async function* () {
      yield kind === "final text" ? answer : toolCall;
      yield validFinish;
      yield { type: "finish", totalUsage: kind === "final text" ? highUsage
        : kind === "below threshold" ? { inputTokens: 1, outputTokens: 1, totalTokens: 2 } : undefined };
    });
    if (kind !== "final text") f.steps.push(f.finish);
    await f.run("negative-trigger");
    assert.equal(f.calls.length, kind === "final text" ? 1 : 2);
    assert.deepEqual(f.snapshots, []);
    assert.deepEqual(f.commits, []);
  });
}

test("compatible manual intent shares the ready slot; different locale does not consume it", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.prompt = { ...f.prompt, uiLocale: "zh-CN" };
  await f.run("different-language", true);
  assert.equal(f.terminals.at(-1)?.code, "compaction_background_incompatible");
  assert.equal(f.commits.length, 0);
  f.prompt = { ...f.prompt, uiLocale: "en-US" };
  await f.run("manual", true);
  assert.equal(f.summaryCalls.length, 1);
  assert.equal(f.commits.length, 1);
  assert.equal(f.commits[0]?.runId, "manual");
  assert.equal(f.commits[0]?.intent?.code, "compaction_completed");
  assert.ok(f.converged.includes("manual"));
  assert.ok(f.terminals.every(result => result.runId !== "manual"));
});

test("background quota is independent of requests and shutdown cancels the slot", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  f.steps.push(f.trigger, f.finish);
  await f.run("other-source", false, undefined, "other-session");
  assert.equal(f.calls.length, 4);
  assert.equal(f.snapshots.length, 1, "second session did not fetch a snapshot above quota");
  await f.runner.shutdownRetirements();
  assert.equal(f.summaryCalls[0]?.signal.aborted, true);
  await ready();
  assert.equal(f.commits.length, 0);
});

for (const compact of [false, true]) test(`retry rebuilds the request and retains backoff state until useful output, with summary: ${compact}`, { timeout: 5000 }, async () => {
  const f = fixture({ retries: 1 });
  const ready = compact ? await leaveGenerating(f) : undefined;
  const retryEntered = deferred(), allowOutput = deferred();
  f.steps.push(async function* () {
    yield { type: "text-delta", id: "bad", text: "failed fragment" };
    throw Object.assign(new Error("context exceeded"), { code: "context_length_exceeded" });
  }, async function* () {
    yield { type: "text-delta", id: "empty", text: "" };
    retryEntered.resolve();
    await allowOutput.promise;
    yield* f.finish();
  });
  const initialRequests = f.calls.length;
  let backoff: Record<string, unknown> | undefined;
  f.retrySleep = async () => {
    assert.equal(f.discarded.length, 0, "do not tear down the attempt before the original delay");
    assert.equal(f.notices.at(-1)?.retryCount, 1);
    backoff = structuredClone(f.notices.at(-1));
    await ready?.();
    return true;
  };
  const retry = f.run("retry");
  await retryEntered.promise;
  assert.equal(f.notices.length, 1, "retry begin and an empty stream event do not clear the notice");
  assert.deepEqual(f.notices[0], backoff);
  assert.equal(f.notices[0]?.retryCount, 1);
  assert.ok(f.notices[0]?.runNoticeText && f.notices[0]?.modelRequestError && f.notices[0]?.nextRetryAt);
  allowOutput.resolve();
  await retry;
  assert.equal(f.calls.length, initialRequests + 2);
  assert.deepEqual(f.calls[initialRequests]?.messages, [{ role: "user", content: "old projection" }]);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
  assert.equal(f.commits.length, compact ? 1 : 0);
  assert.equal(f.commits[0]?.runId, compact ? "retry" : undefined);
  assert.equal(f.discarded[0], f.beginRequests.at(-2)?.messageId);
  assert.equal(f.beginRequests.at(-1)?.retry?.expectedHeadMessageId, f.prompt.headMessageId);
  const cleared = f.notices.at(-1);
  assert.equal(cleared?.retryCount, 0);
  assert.equal(cleared?.runNoticeText, "");
  assert.equal(cleared?.nextRetryAt, null);
  assert.equal(cleared?.modelRequestError, null);
  const retryFlush = f.events.indexOf(`flush:${f.beginRequests.at(-1)?.messageId}`);
  assert.ok(retryFlush >= 0 && retryFlush < f.events.indexOf("notice:0"));
  assert.ok(f.flushes.some(item => item.messageId === f.discarded[0] && item.parts.some(part => part.text === "failed fragment")));
});

for (const committed of [true, false]) test(`unknown attempt retains the exact identity, manual-only followup: ${committed ? "landed" : "closed"}`, { timeout: 8000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async (request) => {
    if (!request.candidate) { f.apply(request); return { result: "updated", summaryMessageId: request.messageId }; }
    if (f.commits.length === 1) throw new InternalRpcNetworkError({ method: "POST", endpoint: "/compaction" });
    return { result: "coordinates_changed", summaryMessageId: null };
  };
  await f.run("old-writer");
  assert.equal(f.commits.length, 2);
  assert.deepEqual(f.commits[0], f.commits[1]);
  assert.equal(f.calls.length, 2, "unknown write never sends a main Model request");
  assert.ok(f.terminals.every(item => item.runId !== "old-writer"));
  assert.equal(f.confirms.length, 1);
  await f.run("unknown-manual", true);
  assert.equal(f.terminals.at(-1)?.code, "compaction_background_in_progress");
  assert.equal(f.snapshots.length, 1);
  assert.deepEqual(f.confirms[0], f.confirms[1]);
  if (committed) {
    f.apply(f.commits[0]!);
    f.source = testSource({ texts: ["only recent content"], triggerIndex: null });
  }
  f.confirm = async () => ({ outcome: committed ? "committed" : "closed_without_artifact" });
  await nextTurn();
  assert.equal(f.confirms.length, 2, "idle does not poll");
  await f.run("retry-manual", true);
  assert.deepEqual(f.confirms[0], f.confirms[2]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.commits.length, committed ? 2 : 3);
  if (committed) assert.equal(f.terminals.at(-1)?.code, "compaction_not_needed");
  else assert.equal(f.commits[2]?.runId, "retry-manual");
});

for (const changed of ["model", "adapter", "unchanged"] as const) test(`real main request keeps its resolved identity when the API projection is ${changed}`, { timeout: 5000 }, async t => {
  const matching = changed === "unchanged";
  const f = fixture();
  f.source = testSource({ texts: ["history ".repeat(20_000), "", "most recent User"], types: ["user", "assistant", "user"] });
  const anchor = f.source.blocks[1]!;
  const providerReplay = { version: 1 as const,
    provider: { npm: "@ai-sdk/openai" as const, api: "responses" as const, providerId: "openai", model: "gpt-5" },
    item: { type: "reasoning" as const, itemId: "retained-replay", encryptedContent: "fixture-opaque-history".repeat(4_000) } };
  const reason = { ...anchor.message.parts[0]!, type: "reasoning" as const, text: "" };
  anchor.message.parts = [reason];
  anchor.providerReplay = [{ partId: reason.id, envelope: providerReplay }];
  f.prompt = { ...f.prompt, headMessageId: "m3", messages: [{ role: "user", content: "old prefix" },
    { role: "assistant", content: [] }, { role: "user", content: "most recent User" }],
    providerReplay: [{ assistantOrdinal: 1, parts: [{ type: "reasoning", text: "", visibleIndex: 0, providerReplay }] }] };
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async (request) => {
    assert.equal(request.retainedFromMessageId, "m2", "this is a replay-only Assistant anchor");
    const workerIdentity = primaryProjectionIdentity(f.profile);
    assert.deepEqual(request.candidate?.projectionIdentity, workerIdentity);
    // Only the API-side configuration changes, after the Worker has resolved its profile.
    const currentApiProfile = changed === "model"
      ? { ...f.profile, model: { ...f.profile.model, providerModelId: "other-provider-model" } }
      : changed === "adapter"
        ? { ...f.profile, provider: { ...f.profile.provider, npm: "@ai-sdk/openai-compatible" as const } }
        : f.profile;
    if (!samePrimaryProjectionIdentity(workerIdentity, primaryProjectionIdentity(currentApiProfile))) {
      return { result: "projection_identity_mismatch", summaryMessageId: null };
    }
    f.prompt = { ...f.prompt, messages: [{ role: "system", content: request.summaryText }, ...f.prompt.messages.slice(1)] };
    return { result: "updated", summaryMessageId: request.messageId };
  };
  const requests: Array<{ url: string; body: { model: string; input: unknown } }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    assert.equal(typeof init?.body, "string");
    requests.push({ url, body: JSON.parse(init!.body as string) });
    const events = [
      { type: "response.created", response: { id: "resp-fixture", created_at: 1, model: "gpt-5" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg-fixture" } },
      { type: "response.output_text.delta", item_id: "msg-fixture", delta: "ok" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg-fixture" } },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 }, service_tier: null } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  f.sendMainRequest = true;
  await f.run("claimant");
  assert.equal(requests.length, 1);
  const { url, body } = requests[0]!;
  assert.equal(new URL(url).pathname, "/responses");
  assert.equal(body.model, "gpt-5");
  const wireInput = JSON.stringify(body.input);
  const replayItem = (body.input as Array<{ id?: string; encrypted_content?: string }>).find(item => item.id === providerReplay.item.itemId);
  assert.ok(replayItem?.encrypted_content === providerReplay.item.encryptedContent, "retained replay content must be unchanged");
  assert.match(wireInput, /most recent User/);
  assert.match(wireInput, matching ? /new summary/ : /old prefix/);
  assert.doesNotMatch(wireInput, matching ? /old prefix/ : /new summary/);
  const outgoing = f.calls.at(-1)!;
  assert.equal(f.commits.length, 1);
  assert.equal((outgoing.model as { modelId: string }).modelId, "gpt-5");
  assert.deepEqual(outgoing.messages?.[0], matching ? { role: "system", content: "new summary" } : { role: "user", content: "old prefix" });
  assert.match(JSON.stringify(outgoing.messages), /fixture-opaque-history/);
});

test("a summary becoming ready during injection does not change the bound request or consume a later receipt", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  f.prompt = { ...f.prompt, interactiveInput: { version: AGENT_QUEUE_INPUT_POLICY_VERSION, interactive: true,
    inputReceiptIds: [], inputs: [] } };
  const queued = new Map([["first", "first queued input"]]);
  const injections: string[][] = [];
  const bindings: Array<NonNullable<AgentApiCreateStreamingAssistantRequest["inputBinding"]>> = [];
  const begin = f.api.createStreamingAssistant;
  Object.assign(f.api, {
    async prepareInteractiveInput() {
      return { decision: "prepare", context: structuredClone(f.prompt),
        candidates: Array.from(queued, ([id, text]) => ({ receipt: { id }, text, attachments: [] })) };
    },
    async injectInteractiveInput({ receiptIds }: { receiptIds: string[] }) {
      injections.push(receiptIds);
      assert.deepEqual(receiptIds, ["first"]);
      const messageId = "message-queued-first";
      f.prompt = { ...f.prompt, headMessageId: messageId, sessionRevision: f.prompt.sessionRevision + 1,
        messages: [...f.prompt.messages, { role: "user", content: queued.get("first")! }], interactiveInput: {
          ...f.prompt.interactiveInput!, inputReceiptIds: ["first"], inputs: [{ receiptId: "first", messageId, currentRunInput: true, attachments: [] }],
        } };
      queued.delete("first");
      queued.set("later", "later queued input");
      await ready();
      return { headMessageId: messageId, revision: f.prompt.sessionRevision };
    },
    async createStreamingAssistant(input: AgentApiCreateStreamingAssistantRequest) {
      assert.equal(f.commits.length, 0, "no compaction across prepare/inject/begin");
      bindings.push(input.inputBinding!);
      return begin(input);
    },
    async completeInteractiveAssistant() { return { result: "updated", decision: "finish", terminalIntentPersisted: true }; },
  });
  f.steps.push(f.finish);
  await f.run("already-binding");
  assert.deepEqual(injections, [["first"]]);
  assert.deepEqual(bindings.map(binding => binding.inputReceiptIds), [["first"]]);
  assert.equal(bindings[0]!.inputRevision, f.prompt.sessionRevision);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
  assert.deepEqual([...queued.keys()], ["later"]);
  assert.equal(f.commits.length, 0);
});

test("a known CAS miss rebuilds the request and retains the candidate for the next Run", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  const apply = f.commit;
  f.commit = async request => {
    if (f.commits.length > 1) return apply(request);
    f.prompt = { ...f.prompt, sessionRevision: f.prompt.sessionRevision + 1, headMessageId: "appended-user",
      messages: [...f.prompt.messages, { role: "user", content: "append won the CAS" }] };
    return { result: "coordinates_changed", summaryMessageId: null };
  };
  f.steps.push(f.finish);
  await f.run("racing-writer");
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
  f.steps.push(f.finish);
  await f.run("next-safe-point");
  assert.equal(f.commits.length, 2);
  assert.equal(f.commits[1]?.expectedHeadMessageId, "appended-user");
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

test("interactive continue followed by queue finish sends no extra request or compaction write", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  f.prompt = { ...f.prompt, interactiveInput: { version: AGENT_QUEUE_INPUT_POLICY_VERSION, interactive: true,
    inputReceiptIds: [], inputs: [] } };
  let preparations = 0;
  Object.assign(f.api, {
    async prepareInteractiveInput() {
      preparations++;
      if (preparations === 2) return { decision: "finish" };
      return { decision: "prepare", context: f.prompt, candidates: [] };
    },
    async completeInteractiveAssistant() {
      await ready();
      return { result: "updated", decision: "continue", terminalIntentPersisted: false };
    },
  });
  f.steps.push(f.finish);
  await f.run("queue-withdrawn");
  assert.equal(preparations, 2);
  assert.equal(f.commits.length, 0);
  assert.equal(f.calls.length, 3, "continue/finish did not create an extra model attempt");
  assert.ok(f.converged.includes("queue-withdrawn"));
});

for (const outcome of ["committed", "closed_without_artifact"] as const) test(`next model boundary only confirms an old inconclusive commit: ${outcome}`, { timeout: 8000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async () => { throw new InternalRpcNetworkError({ method: "POST", endpoint: "/compaction" }); };
  await f.run("old-writer");
  const original = f.commits[0]!;
  assert.equal(f.commits.length, 2);
  if (outcome === "committed") f.apply(original);
  f.confirm = async () => ({ outcome });
  f.steps.push(f.finish);
  await f.run("fresh-claimant");
  assert.equal(f.calls.length, 3);
  assert.equal(f.commits.length, 2, "next Run never replays or resubmits an earlier identity");
  assert.deepEqual(f.confirms[0], f.confirms[1]);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

test("default background deadline frees the quota and an overdue result cannot fill a new slot", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const late = await leaveGenerating(f);
  const expiredSignal = f.summaryCalls[0]!.signal;
  t.mock.timers.tick(5 * 60_000 - 1);
  assert.equal(expiredSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(expiredSignal.aborted, true);

  const newSummary = deferred<{ text: string }>();
  const started = deferred();
  f.summarize = () => { started.resolve(); return newSummary.promise; };
  f.steps.push(f.trigger, f.finish);
  await f.run("replacement");
  await started.promise;
  await late();
  f.steps.push(f.finish);
  await f.run("while-new-generation-is-pending");
  assert.equal(f.commits.length, 0);
  newSummary.resolve({ text: "replacement summary only" });
  await nextTurn();
  f.steps.push(f.finish);
  await f.run("consume-replacement");
  assert.deepEqual(f.commits.map(item => item.summaryText), ["replacement summary only"]);
  assert.equal(f.summaryCalls.length, 2);
  assert.deepEqual(f.notices, []);
});

test("when the initial replay confirms closure, the next Run cannot reuse that candidate identity", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async () => { throw new InternalRpcNetworkError({ method: "POST", endpoint: "/compaction" }); };
  f.confirm = async () => ({ outcome: "closed_without_artifact" });
  await f.run("closed-writer");
  assert.equal(f.confirms.length, 1);
  assert.equal(f.calls.length, 2, "the closed Run did not reach the model");
  assert.equal(f.commits.length, 2);
  assert.deepEqual(f.commits[0], f.commits[1]);
  f.steps.push(f.finish);
  await f.run("next-ordinary-run");
  assert.equal(f.calls.length, 3);
  assert.equal(f.confirms.length, 1);
  assert.equal(f.commits.length, 2);
});


for (const hasOutput of [false, true]) test(`a summary ready in an active Assistant waits for the next actual step, output: ${hasOutput}`, { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  const streaming = deferred(), finish = deferred();
  f.steps.push(async function* () {
    if (hasOutput) yield answer;
    streaming.resolve();
    await finish.promise;
    if (!hasOutput) yield answer;
    yield validFinish;
    yield { type: "finish" };
  });
  const running = f.run("already-streaming");
  await streaming.promise;
  assert.equal(f.beginRequests.length, 3, "streaming Assistant already exists");
  await ready();
  assert.equal(f.commits.length, 0);
  assert.equal(f.confirms.length, 0);
  finish.resolve();
  await running;
  assert.equal(f.commits.length, 0, "completion does not add a write-only step");
  assert.equal(f.calls.length, 3);
  f.steps.push(f.finish);
  await f.run("real-next-step");
  assert.deepEqual(f.commits.map(request => request.runId), ["real-next-step"]);
});

test("a CAS reread handles newly queued tools before the next compaction and model request", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  const apply = f.commit;
  const read = f.api.getPromptContext;
  let appendedToolsPending = false;
  let toolsHandled = false;
  f.api.getPromptContext = async () => ({ ...await read(), pendingTools: appendedToolsPending
    ? [{ status: "queued", toolExecutionId: "concurrent-tool" }] : [] });
  f.beforeTools = async () => { assert.equal(f.calls.length, 2, "no new model call while the refreshed tool is pending"); appendedToolsPending = false; toolsHandled = true; };
  f.commit = async request => {
    if (f.commits.length > 1) return apply(request);
    f.prompt = { ...f.prompt, sessionRevision: f.prompt.sessionRevision + 1, headMessageId: "appended-user",
      messages: [...f.prompt.messages, { role: "user", content: "append won the CAS" }] };
    appendedToolsPending = true;
    return { result: "coordinates_changed", summaryMessageId: null };
  };
  f.steps.push(f.finish);
  await f.run("racing-writer");
  assert.ok(toolsHandled, "process newly visible tools before attempting the model");
  assert.equal(f.commits.length, 2);
  assert.equal(f.commits[1]?.expectedHeadMessageId, "appended-user");
  assert.equal(f.commits[1]?.runId, "racing-writer", "the closed tool batch gives the next safety point");
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

test("authoritative compaction fence loss stops the stale run without a model call or terminal write", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async () => ({ result: "run_fence_lost", summaryMessageId: null });
  const called = f.calls.length;
  await f.run("stale-claimant");
  assert.equal(f.commits.length, 1);
  assert.equal(f.calls.length, called);
  assert.equal(f.terminals.some(item => item.runId === "stale-claimant"), false);
  assert.equal(f.converged.includes("stale-claimant"), false);
});


test("a ready summary does not write until a running tool batch closes", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  const toolsEntered = deferred(), toolsCanFinish = deferred();
  f.beforeTools = async () => { toolsEntered.resolve(); await toolsCanFinish.promise; };
  f.steps.push(f.trigger, f.finish);
  const running = f.run("tools-in-flight");
  await toolsEntered.promise;
  await ready();
  assert.equal(f.commits.length, 0);
  assert.equal(f.calls.length, 3);
  toolsCanFinish.resolve();
  await running;
  assert.deepEqual(f.commits.map(request => request.runId), ["tools-in-flight"]);
  assert.deepEqual(f.calls.at(-1)?.messages, f.prompt.messages);
});

test("a ready summary cannot replace the Assistant being claimed for recovery", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  const claiming = deferred(), claim = deferred();
  Object.assign(f.api, { async resumeStreamingAssistant(input: { messageId: string }) {
    assert.equal(input.messageId, "existing-assistant");
    claiming.resolve();
    await claim.promise;
    return updated;
  } });
  f.steps.push(f.finish);
  const running = f.run("resuming", false, undefined, undefined, "existing-assistant");
  await claiming.promise;
  assert.equal(f.commits.length, 0);
  claim.resolve();
  await running;
  assert.equal(f.commits.length, 0);
  assert.equal(f.beginRequests.length, 2, "no new Assistant created for the resumed attempt");
  f.steps.push(f.finish);
  await f.run("not-recovering");
  assert.deepEqual(f.commits.map(request => request.runId), ["not-recovering"]);
});

test("unknown confirmation receipts never release the initial or deferred slot", { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  f.commit = async () => { throw new InternalRpcNetworkError({ method: "POST", endpoint: "/compaction" }); };
  f.confirm = async () => ({ outcome: "not_recognized" });
  await f.run("writer-without-receipt");
  await f.run("reader-without-receipt");
  await f.run("manual-without-receipt", true);
  assert.equal(f.calls.length, 2, "an uncertain old write must prevent another model request");
  assert.equal(f.commits.length, 2, "only the original fixed request and its replay were sent");
  assert.equal(f.terminals.at(-1)?.code, "compaction_background_in_progress");
  assert.deepEqual(f.confirmModes, [undefined, true, true]);
  assert.equal(f.confirms.length, 3);
  assert.ok(f.confirms.every(request => request.messageId === f.commits[0]?.messageId && request.runId === "writer-without-receipt"));
  f.confirm = async () => ({ outcome: "closed_without_artifact" });
  f.steps.push(f.finish);
  await f.run("authoritative-receipt");
  assert.equal(f.calls.length, 3);
  assert.equal(f.commits.length, 2);
});

test("deletion releases background quota without awaiting generation, while ordinary Stop preserves it", { timeout: 5000 }, async () => {
  const f = fixture();
  const late = await leaveGenerating(f);
  const generating = f.summaryCalls[0]!.signal;
  const runtimeInstanceId = f.runner.runtimeInstanceId;
  const scope = { workspaceId: beginRun.workspaceId, rootSessionId: beginRun.sessionId, operationId: "regular-stop" };
  const targets = [{ sessionId: beginRun.sessionId, runId: "source" }];
  const proof = await f.runner.stopRunsAndWait({ ...scope, runtimeInstanceId, targets, timeoutMs: 100,
    targetsHash: runtimeStopTargetsHash({ ...scope, targets: targets.map(target => ({ ...target, runtimeInstanceId })) }) });
  assert.equal(proof.state, "quiescent");
  assert.equal(generating.aborted, false);
  f.steps.push(f.trigger, f.finish);
  await f.run("quota-still-full", false, undefined, "another-session");
  assert.equal(f.snapshots.length, 1, "Stop did not return the summary's quota");

  assert.equal(await f.runner.cancelSessionAndWait({ sessionId: beginRun.sessionId, timeoutMs: 0 }), true);
  assert.equal(generating.aborted, true);
  const started = deferred();
  f.summarize = async () => { started.resolve(); return { text: "another session summary" }; };
  f.steps.push(f.trigger, f.finish);
  await f.run("quota-reclaimed", false, undefined, "another-session");
  await started.promise;
  await late();
  assert.equal(f.snapshots.length, 2);
  f.steps.push(f.finish, f.finish);
  await f.run("deleted-slot-cannot-return");
  assert.equal(f.commits.length, 0);
  await f.run("unrelated-slot-still-ready", false, undefined, "another-session");
  assert.deepEqual(f.commits.map(request => request.summaryText), ["another session summary"]);
});

for (const pending of [false, true]) test(`deletion drops ${pending ? "submitting" : "ready"} compaction without confirming it`, { timeout: 5000 }, async () => {
  const f = fixture();
  const ready = await leaveGenerating(f);
  await ready();
  if (pending) {
    f.commit = async () => { throw new InternalRpcNetworkError({ method: "POST", endpoint: "/compaction" }); };
    await f.run("unconfirmed-writer");
  }
  const commits = f.commits.length, confirms = f.confirms.length;
  assert.equal(await f.runner.cancelSessionAndWait({ sessionId: beginRun.sessionId, timeoutMs: 0 }), true);
  assert.equal(f.confirms.length, confirms);
  f.steps.push(f.finish);
  await f.run("probe-local-slot");
  assert.equal(f.calls.length, 3);
  assert.equal(f.commits.length, commits);
  assert.equal(f.confirms.length, confirms);
});

test("the foreground sends two more requests and closes a tool batch while the summary retries frozen input", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ retries: 1 });
  let toolBatches = 0;
  f.beforeTools = async () => { toolBatches++; };
  f.summarize = async () => {
    if (f.summaryCalls.length === 1) throw new Error("fixture summary failure");
    return { text: "summary from frozen inputs" };
  };
  f.steps.push(f.trigger, async function* () {
    // Let the failed summary enter backoff before the resumed foreground finishes its tool step.
    await f.summaryStarted.promise;
    await nextTurn();
    assert.equal(f.summaryCalls.length, 1);
    yield { ...toolCall, toolCallId: "after-freeze" };
    yield validFinish;
    yield { type: "finish" };
  }, f.finish);
  await f.run("freeze-source");
  assert.equal(f.calls.length, 3);
  assert.equal(toolBatches, 2);
  assert.equal(f.summaryCalls.length, 1);
  assert.equal(f.commits.length, 0);
  const first = structuredClone({ ...f.summaryCalls[0], signal: undefined });
  f.source = { ...testSource({ texts: ["changed live history", "new original"] }), uiLocale: "zh-CN", oneShotSystem: "changed system" };
  f.prompt = { ...f.prompt, headMessageId: "appended", sessionRevision: 10, uiLocale: "zh-CN" };
  f.resolveProfile = async () => ({ ...f.profile, model: { ...f.profile.model, id: "changed-live-model" } });
  t.mock.timers.tick(f.profile.runtime.modelRequestRetryBackoffMaxMs);
  await nextTurn();
  assert.equal(f.summaryCalls.length, 2);
  assert.deepEqual({ ...f.summaryCalls[1], signal: undefined }, first);
  assert.equal(f.snapshots.length, 1);
  assert.deepEqual(f.notices, []);
});

test("exhausted background summary retries leave the foreground successful and free the Session slot", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ retries: 1 });
  const foregroundEntered = deferred(), finishForeground = deferred();
  const abortedAtAttempt: boolean[] = [];
  f.summarize = async () => {
    abortedAtAttempt.push(f.summaryCalls.at(-1)!.signal.aborted);
    throw new Error("fixture summary failure");
  };
  f.steps.push(f.trigger, async function* () {
    foregroundEntered.resolve();
    await finishForeground.promise;
    yield* f.finish();
  });
  const source = f.run("exhausted-summary-source");
  try {
    await Promise.all([foregroundEntered.promise, f.summaryStarted.promise]);
    await nextTurn();
    assert.equal(f.summaryCalls.length, 1);
    // Advance only the summary backoff, not the overall background deadline.
    t.mock.timers.tick(MODEL_RETRY_BACKOFF_BASE_MS);
    await nextTurn();
    assert.deepEqual(abortedAtAttempt, [false, false], "both attempts reached generation before cancellation");
    assert.equal(f.notices.length, 0);
    assert.equal(f.terminals.length + f.terminalAssistants.length, 0, "summary failure did not end the active foreground Run");
  } finally {
    finishForeground.resolve();
    await source;
  }
  assert.ok(f.converged.includes("exhausted-summary-source"));

  f.summarize = async () => ({ text: "fresh summary" });
  f.steps.push(f.trigger, f.finish);
  await f.run("fresh-summary-source");
  await nextTurn();
  assert.deepEqual(f.snapshots.map(item => item.runId), ["exhausted-summary-source", "fresh-summary-source"]);
  assert.equal(f.summaryCalls.length, 3, "the same Session could reserve and generate again");
  assert.deepEqual(f.terminalAssistants, [
    { runId: "exhausted-summary-source", status: "completed", code: "run_completed" },
    { runId: "fresh-summary-source", status: "completed", code: "run_completed" },
  ]);
  assert.equal(f.terminals.length, 0);
  assert.equal(f.notices.length, 0);
  assert.equal(f.commits.length, 0);
});

test("retry cannot send before authoritative discard and matching real begin receipts, and replays both fixed requests", { timeout: 5000 }, async t => {
  const f = fixture({ retries: 1 });
  const paused = [deferred(), deferred()], resume = [deferred(), deferred()];
  let waits = 0;
  f.controlSleep = async () => { const index = waits++; paused[index]!.resolve(); await resume[index]!.promise; return true; };
  const client = new AgentApiClient({ apiOrigin: "https://fixture.invalid", internalToken: "fixture", internalRpcTimeoutMs: 1_000, responseValidation: "warn", logger: { warn() {} } });
  const discards: unknown[] = [], begins: AgentApiCreateStreamingAssistantRequest[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const endpoint = new URL(url).pathname;
    const input = JSON.parse(init.body as string) as AgentApiCreateStreamingAssistantRequest;
    if (endpoint === AgentApiEndpoints.discardStreamingAssistant.path) {
      discards.push(input);
      return Response.json(discards.length === 1 ? { result: "not-recognized" } : { result: "updated" });
    }
    assert.equal(endpoint, AgentApiEndpoints.createStreamingAssistant.path);
    assert.ok(input.retry);
    begins.push(input);
    return Response.json({ message: { id: begins.length === 1 ? "wrong-assistant-id" : input.messageId,
      workspaceId: input.workspaceId, type: "assistant", status: "streaming", originSessionId: input.sessionId, originRunId: input.runId,
      previousMessageId: input.retry.expectedHeadMessageId, replacesMessageId: null, depth: 2,
      updatedRevision: input.retry.expectedRevision + 1, createdAt: input.createdAt, updatedAt: input.createdAt, parts: [] } });
  });
  const baseBegin = f.api.createStreamingAssistant;
  Object.assign(f.api, {
    discardStreamingAssistant: client.discardStreamingAssistant.bind(client),
    async createStreamingAssistant(input: AgentApiCreateStreamingAssistantRequest) {
      if (input.retry) return client.createStreamingAssistant(input);
      return baseBegin(input);
    },
  });
  f.steps.push(async function* () { throw new Error("fixture provider failure"); }, f.finish);
  const running = f.run("replaying-retry-handshake");
  await paused[0]!.promise;
  assert.equal(begins.length, 0);
  assert.equal(f.calls.length, 1);
  resume[0]!.resolve();
  await paused[1]!.promise;
  assert.deepEqual(discards, [discards[0], discards[0]]);
  assert.equal(begins.length, 1);
  assert.equal(f.calls.length, 1);
  resume[1]!.resolve();
  await running;
  assert.deepEqual(begins, [begins[0], begins[0]]);
  assert.equal(f.calls.length, 2);
});
