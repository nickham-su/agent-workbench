import assert from "node:assert/strict";
import { test } from "node:test";
import { primaryProjectionIdentity } from "@agent-workbench/shared";
import { AgentApiEndpoints } from "@agent-workbench/shared/internal-contracts/agent-api";
import { createMessageRunRecord, getMessage, getMessageRunState, getMessageSessionHead, getRunRecord, persistRunTerminalIntent, startMessageRun } from "../agent-message.store.js";
import { injectJson } from "../testkit/agent-testkit.js";
import { appendMessageFixture, createMessageRunFixture, createSession } from "./context-writeback.helpers.js";
import { createP4Fixture } from "./p4-fixture.helpers.js";

const endpoints = AgentApiEndpoints;

test("protected frozen compaction routes distinguish stale coordinates, projection mismatch and durable confirmation", async t => {
  const fixture = await createP4Fixture(t);
  const session = await createSession(fixture.app, fixture.workspaceId);
  const run = createMessageRunFixture({ fixture, sessionId: session.id });
  const scope = { workspaceId: fixture.workspaceId, sessionId: session.id, runId: run.runId };
  const request = (endpoint: { method: "POST"; path: string }, payload: object) => injectJson(fixture.app, {
    method: endpoint.method, url: endpoint.path, payload, internalToken: fixture.internalToken,
  });
  const expected = { headMessageId: run.triggerMessageId, sessionRevision: 1 };
  const sourceResponse = await request(endpoints.getCompactionSource, { ...scope, expected });
  assert.equal(sourceResponse.statusCode, 200, sourceResponse.body);
  const source = sourceResponse.json();
  assert.equal(source.historyEpoch, 0);
  assert.equal(source.headMessageId, expected.headMessageId);
  assert.equal(source.sessionRevision, expected.sessionRevision);
  assert.equal((await request(endpoints.getCompactionSource, { ...scope, expected: { ...expected, unknown: true } })).statusCode, 400);

  const next = appendMessageFixture({ fixture, sessionId: session.id, type: "user", text: "appended after freezing" });
  const stale = await request(endpoints.getCompactionSource, { ...scope, expected });
  assert.equal(stale.statusCode, 200);
  assert.deepEqual(stale.json(), { outcome: "stale" });
  const profile = { provider: { id: "ppchat", npm: "@ai-sdk/openai" as const }, model: { id: "gpt-5.2" } };
  const projectionIdentity = primaryProjectionIdentity(profile);
  const commit = {
    ...scope, messageId: "frozen-summary", textPartId: "frozen-summary-text",
    summaryText: "frozen summary", retainedFromMessageId: run.triggerMessageId, createdAt: run.createdAt + 5,
    expectedHeadMessageId: next.messageId, expectedRevision: 2,
    candidate: { cutoffMessageId: source.headMessageId, contextRootMessageId: source.contextRootMessageId,
      historyEpoch: source.historyEpoch, projectionIdentity },
  };
  const confirmation = { ...scope, messageId: commit.messageId };
  assert.deepEqual((await request(endpoints.confirmCompactionCommit, confirmation)).json(), { outcome: "not_committed" });
  assert.equal((await request(endpoints.commitCompactionWithTerminalIntent, {
    ...commit, candidate: { ...commit.candidate, projectionIdentity: { ...projectionIdentity, unexpected: true } },
  })).statusCode, 400);
  for (const changedIdentity of [
    { ...projectionIdentity, providerModelId: "different-model-with-the-same-internal-id" },
    { ...projectionIdentity, adapter: "@ai-sdk/openai-compatible:default" },
  ]) {
    const mismatch = await request(endpoints.commitCompactionWithTerminalIntent, {
      ...commit, candidate: { ...commit.candidate, projectionIdentity: changedIdentity },
    });
    assert.equal(mismatch.statusCode, 200, mismatch.body);
    assert.deepEqual(mismatch.json(), { result: "projection_identity_mismatch", summaryMessageId: null });
    assert.equal(getMessage(fixture.db, commit.messageId), null);
  }
  const coordinatesChanged = await request(endpoints.commitCompactionWithTerminalIntent, {
    ...commit, expectedHeadMessageId: expected.headMessageId, expectedRevision: expected.sessionRevision,
  });
  assert.deepEqual(coordinatesChanged.json(), { result: "coordinates_changed", summaryMessageId: null });
  const { candidate: _candidate, ...legacyCommit } = commit;
  const legacyCas = await request(endpoints.commitCompactionWithTerminalIntent, {
    ...legacyCommit, expectedHeadMessageId: expected.headMessageId, expectedRevision: expected.sessionRevision,
  });
  assert.equal(legacyCas.statusCode, 409);
  assert.equal(legacyCas.json().code, "SESSION_HEAD_CONFLICT");
  const committed = await request(endpoints.commitCompactionWithTerminalIntent, commit);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual(committed.json(), { result: "updated", summaryMessageId: commit.messageId });
  assert.equal(getMessage(fixture.db, commit.messageId)?.previousMessageId, next.messageId);
  const context = await request(endpoints.getPromptContext, scope);
  assert.equal(context.statusCode, 200, context.body);
  assert.equal(context.json().historyEpoch, 1);

  const later = appendMessageFixture({ fixture, sessionId: session.id, type: "user", text: "after summary" });
  persistRunTerminalIntent(fixture.db, { ...scope, status: "cancelled", code: "run_cancelled", detail: null, updatedAt: run.createdAt + 10 });
  const replay = await request(endpoints.commitCompactionWithTerminalIntent, commit);
  assert.deepEqual(replay.json(), committed.json());
  for (const conflicting of [legacyCommit, { ...commit, candidate: { ...commit.candidate, historyEpoch: commit.candidate.historyEpoch + 1 } }]) {
    const conflict = await request(endpoints.commitCompactionWithTerminalIntent, conflicting);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().code, "compaction_conflict");
  }
  assert.equal(getMessageSessionHead(fixture.db, scope)?.headMessageId, later.messageId);
  assert.deepEqual((await request(endpoints.confirmCompactionCommit, confirmation)).json(), { outcome: "committed" });
  const stoppedConfirmation = { ...confirmation, messageId: "not-written" };
  assert.deepEqual((await request(endpoints.confirmCompactionCommit, stoppedConfirmation)).json(), { outcome: "closed_without_artifact" });
  const convergence = await request(endpoints.convergeRunTerminal, { ...scope, updatedAt: run.createdAt + 11 });
  assert.equal(convergence.statusCode, 200);
  assert.equal(convergence.json().finalStatus, "cancelled");
  const stoppedHead = getMessageSessionHead(fixture.db, scope)!;
  const late = await request(endpoints.commitCompactionWithTerminalIntent, {
    ...commit, messageId: stoppedConfirmation.messageId, textPartId: "late-summary-text",
    expectedHeadMessageId: stoppedHead.headMessageId, expectedRevision: stoppedHead.revision,
    candidate: { ...commit.candidate, historyEpoch: 1, contextRootMessageId: commit.messageId },
  });
  assert.equal(late.statusCode, 200);
  assert.deepEqual(late.json(), { result: "run_fence_lost", summaryMessageId: null });
  assert.equal(getMessage(fixture.db, stoppedConfirmation.messageId), null);
  assert.deepEqual(getMessageSessionHead(fixture.db, scope), stoppedHead);
  assert.deepEqual((await request(endpoints.confirmCompactionCommit, stoppedConfirmation)).json(), { outcome: "closed_without_artifact" });
});

test("worker terminal route cannot report manual success without its atomic summary", async t => {
  const fixture = await createP4Fixture(t);
  const session = await createSession(fixture.app, fixture.workspaceId);
  const head = appendMessageFixture({ fixture, sessionId: session.id, type: "user", text: "manual compaction input" });
  const scope = { workspaceId: fixture.workspaceId, sessionId: session.id, runId: "manual-compact" };
  createMessageRunRecord(fixture.db, { ...scope, status: "running", runKind: "manual_compaction", triggerMessageId: null,
    agentId: "default", providerId: "ppchat", modelId: "gpt-5.2", createdAt: head.createdAt + 1 });
  startMessageRun(fixture.db, { ...scope, updatedAt: head.createdAt + 1 });
  const send = (endpoint: { method: "POST"; path: string }, payload: object) => injectJson(fixture.app, {
    method: endpoint.method, url: endpoint.path, payload: { ...scope, ...payload }, internalToken: fixture.internalToken,
  });
  const intent = { status: "completed", code: "compaction_completed", detail: null };
  const before = getRunRecord(fixture.db, scope.runId);
  const rejected = await send(endpoints.persistRunTerminalIntent, { ...intent, updatedAt: head.createdAt + 2 });
  assert.equal(rejected.statusCode, 409);
  assert.equal(getRunRecord(fixture.db, scope.runId)?.intendedTerminalCode, null);
  assert.deepEqual(getRunRecord(fixture.db, scope.runId), before);
  assert.equal(getMessage(fixture.db, "manual-summary"), null);

  const write = { messageId: "manual-summary", textPartId: "manual-summary-part", summaryText: "real summary",
    expectedHeadMessageId: head.messageId, expectedRevision: 1, retainedFromMessageId: null, intent, createdAt: head.createdAt + 3 };
  assert.deepEqual((await send(endpoints.commitCompactionWithTerminalIntent, write)).json(), { result: "updated", summaryMessageId: write.messageId });
  assert.equal(getMessage(fixture.db, write.messageId)?.originRunId, scope.runId);
  assert.deepEqual((await send(endpoints.persistRunTerminalIntent, { ...intent, updatedAt: head.createdAt + 4 })).json(), { result: "already_persisted" });
  assert.equal((await send(endpoints.convergeRunTerminal, { updatedAt: head.createdAt + 5 })).json().finalStatus, "completed");
  assert.deepEqual((await send(endpoints.commitCompactionWithTerminalIntent, write)).json(), { result: "updated", summaryMessageId: write.messageId });
  const late = await send(endpoints.commitCompactionWithTerminalIntent, { ...write,
    messageId: "late-manual-summary", textPartId: "late-manual-summary-part" });
  assert.equal(late.statusCode, 200);
  assert.deepEqual(late.json(), { result: "run_fence_lost", summaryMessageId: null });
  assert.equal(getMessage(fixture.db, "late-manual-summary"), null);
});

for (const compact of [false, true]) test(`retry begin preserves backoff state after discard, with summary: ${compact}`, async t => {
  const f = await createP4Fixture(t);
  const session = await createSession(f.app, f.workspaceId);
  const run = createMessageRunFixture({ fixture: f, sessionId: session.id });
  const scope = { workspaceId: f.workspaceId, sessionId: session.id, runId: run.runId };
  const send = (endpoint: { method: "POST"; path: string }, payload: object) => injectJson(f.app, {
    method: endpoint.method, url: endpoint.path, payload: { ...scope, ...payload }, internalToken: f.internalToken,
  });
  const frozenResponse = await send(endpoints.getCompactionSource, { expected: { headMessageId: run.triggerMessageId, sessionRevision: 1 } });
  assert.equal(frozenResponse.statusCode, 200);
  const frozen = frozenResponse.json();
  assert.equal(frozen.headMessageId, run.triggerMessageId);
  const first = { messageId: "first-attempt", createdAt: run.createdAt + 1 };
  assert.equal((await send(endpoints.createStreamingAssistant, first)).statusCode, 200);
  if (!compact) {
    const active = getMessageSessionHead(f.db, scope)!;
    const response = await send(endpoints.commitCompactionWithTerminalIntent, { messageId: "old-automatic-summary",
      textPartId: "old-automatic-part", summaryText: "summary", expectedHeadMessageId: active.headMessageId,
      expectedRevision: active.revision, retainedFromMessageId: null, createdAt: run.createdAt + 2 });
    assert.deepEqual(response.json(), { result: "unsafe_boundary", summaryMessageId: null });
    assert.deepEqual(getMessage(f.db, first.messageId)?.parts, []);
    assert.deepEqual(getMessageSessionHead(f.db, scope), active);
    assert.equal(getMessage(f.db, "old-automatic-summary"), null);
  }
  const retryNotice = { runNoticeText: "fixture retry", retryCount: 1, nextRetryAt: run.createdAt + 2_000,
    modelRequestError: { statusCode: 503, responseBody: "fixture response", message: "fixture error", truncated: false } };
  const readNotice = () => {
    const { runNoticeText, retryCount, nextRetryAt, modelRequestError } = getMessageRunState(f.db, f.workspaceId, session.id)!;
    return { runNoticeText, retryCount, nextRetryAt, modelRequestError };
  };
  assert.equal((await send(endpoints.updateRunNotice, { ...retryNotice, updatedAt: run.createdAt + 2 })).statusCode, 200);
  const publishedNotice = readNotice();
  assert.deepEqual(publishedNotice, retryNotice);
  assert.equal((await send(endpoints.discardStreamingAssistant, { messageId: first.messageId, updatedAt: run.createdAt + 3 })).json().result, "updated");
  assert.deepEqual(readNotice(), publishedNotice);
  assert.equal(getMessageSessionHead(f.db, scope)?.headMessageId, frozen.headMessageId);
  if (compact) {
    const head = getMessageSessionHead(f.db, scope)!;
    const compaction = await send(endpoints.commitCompactionWithTerminalIntent, { messageId: "retry-summary", textPartId: "retry-summary-part",
      summaryText: "short summary", expectedHeadMessageId: head.headMessageId, expectedRevision: head.revision, retainedFromMessageId: run.triggerMessageId,
      candidate: { cutoffMessageId: frozen.headMessageId, contextRootMessageId: frozen.contextRootMessageId, historyEpoch: frozen.historyEpoch,
        projectionIdentity: primaryProjectionIdentity({ provider: { id: "ppchat", npm: "@ai-sdk/openai" }, model: { id: "gpt-5.2" } }) },
      createdAt: run.createdAt + 4 });
    assert.equal(compaction.statusCode, 200);
    assert.equal(compaction.json().result, "updated");
    assert.deepEqual(readNotice(), publishedNotice);
  }
  const head = getMessageSessionHead(f.db, scope)!;
  const request = { messageId: "second-attempt", createdAt: run.createdAt + 5,
    retry: { expectedHeadMessageId: head.headMessageId, expectedRevision: head.revision } };
  const stale = await send(endpoints.createStreamingAssistant, { ...request, retry: { ...request.retry, expectedRevision: head.revision - 1 } });
  assert.equal(stale.statusCode, 409);
  assert.equal(getMessage(f.db, request.messageId), null);
  assert.equal((await send(endpoints.createStreamingAssistant, request)).statusCode, 200);
  assert.equal((await send(endpoints.createStreamingAssistant, request)).statusCode, 200, "idempotent response-loss replay");
  assert.equal(getMessage(f.db, request.messageId)?.previousMessageId, head.headMessageId);
  assert.equal(getMessage(f.db, first.messageId)?.status, "superseded");
  assert.deepEqual(readNotice(), publishedNotice);
});
