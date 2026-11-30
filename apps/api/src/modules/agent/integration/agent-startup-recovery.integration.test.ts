import { listenAgentTestApp } from "../testkit/agent-testkit.js";
import { createAgentService } from "../agent.composition.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { AgentAcceptUserMessageResponse, AgentMessageQueueSnapshot } from "@agent-workbench/shared";
import { createApp } from "../../../app/createApp.js";
import { openDb } from "../../../infra/db/db.js";
import { ensureDir, rmrf } from "../../../infra/fs/fs.js";
import { workspaceRoot } from "../../../infra/fs/paths.js";
import { insertWorkspace, getWorkspace } from "../../workspaces/workspace.store.js";
import { upsertWorkspaceDeletionIntent } from "../../workspaces/workspace-deletion.store.js";
import { resumePendingWorkspaceDeletions } from "../../workspaces/workspace.service.js";
import { workspaceDeletingFence } from "../lifecycle/workspace-deleting-fence.js";
import { recoverAfterAgentRuntimeReady } from "../agent-runtime-ready.js";
import {
  createMessageRunRecord,
  getRunRecord
} from "../agent-message.store.js";
import {
  appendMessage,
  appendStreamingAssistant,
  completeAssistantWithExecutions,
  createMessageSession,
  getMessage,
  flushStreamingParts,
  getMessageRunState,
  getMessageSession,
  getToolExecution,
  startMessageRun,
  updateToolExecution
} from "../agent-message.store.js";
import { AgentRuntimeControlService } from "../runtime-control/runtime-control.service.js";
import { AgentRuntimeControlStore } from "../runtime-control/runtime-control.store.js";
import { ModelContextResolver } from "../read-side/model-context-resolver.js";
import { RuntimeTranscriptProjector } from "../read-side/runtime-transcript-projector.js";
import { SqliteRunLifecyclePersistence } from "../lifecycle/sqlite-run-lifecycle-persistence.js";
import type { AgentRuntimePort } from "../agent.runtime-port.js";
import { newSortableId } from "../../../utils/ids.js";
import { configureDefaultAgentSettings, createAgentIntegrationFixture, createPrimarySession } from "../testkit/agent-integration-testkit.js";

async function createStartupFixture(t: TestContext) {
  const fixture = await createAgentIntegrationFixture({ agentWorkerConcurrency: 0 });
  t.after(async () => {
    await fixture.dispose();
  });
  return fixture;
}

function createRunningMessageRun(
  fixture: Awaited<ReturnType<typeof createStartupFixture>>,
  sessionId: string,
  runId: string,
  createdAt: number,
  workspaceId = fixture.workspaceId,
) {
  const head = getMessageSession(fixture.db, workspaceId, sessionId);
  assert.ok(head, "recovery fixture session must exist");
  const triggerMessageId = newSortableId("msg");
  appendMessage(fixture.db, {
    id: triggerMessageId, workspaceId, sessionId,
    expectedHeadMessageId: head.headMessageId, expectedRevision: head.revision,
    type: "user", status: "completed", originRunId: null,
    parts: [{ id: newSortableId("part"), position: 0, type: "text", text: "recovery trigger" }], createdAt
  });
  createMessageRunRecord(fixture.db, {
    runId, workspaceId, sessionId, triggerMessageId,
    agentId: "default", providerId: "ppchat", modelId: "gpt-5.2",
    subtaskDepth: null, parentRunId: null, parentToolExecutionId: null, status: "running", createdAt
  });
  startMessageRun(fixture.db, { workspaceId, sessionId, runId, updatedAt: createdAt });
}

test("API 重开旧数据库后收尾旧 Stop 和工具调用，原会话可显式发送", async () => {
  const repoRoot = path.resolve(process.cwd(), "../..");
  const testsRoot = path.join(repoRoot, ".tmp-tests");
  await ensureDir(testsRoot);
  const dataDir = await fs.mkdtemp(path.join(testsRoot, "agent-startup-recovery-it-"));
  const internalToken = "test-internal-token";

  let db = await openDb(dataDir);
  let app: FastifyInstance | null = null;
  try {
    const workspaceId = newSortableId("ws");
    const workspaceDirName = newSortableId("workspace");
    const workspacePath = workspaceRoot(dataDir, workspaceDirName);
    await ensureDir(workspacePath);

    const ts = Date.now();
    insertWorkspace(db, {
      id: workspaceId,
      dirName: workspaceDirName,
      title: "it-workspace",
      path: workspacePath,
      terminalCredentialId: null,
      createdAt: ts,
      updatedAt: ts
    });

  // 构造一个 in-flight run：真实 trigger Message + streaming assistant + ToolCall Part + queued execution。
  const sessionId = newSortableId("sess");
  createMessageSession(db, { id: sessionId, workspaceId, title: "startup-recovery-session", kind: "primary", createdAt: ts });
  const runId = newSortableId("run");
  const triggerMessageId = newSortableId("msg");
  appendMessage(db, {
    id: triggerMessageId, workspaceId, sessionId, expectedHeadMessageId: null, expectedRevision: 0,
    type: "user", status: "completed", originRunId: null,
    parts: [{ id: newSortableId("part"), position: 0, type: "text", text: "hello" }], createdAt: ts
  });
  createMessageRunRecord(db, {
    runId, workspaceId, sessionId, triggerMessageId, agentId: "default", providerId: "ppchat", modelId: "gpt-5.2",
    subtaskDepth: null, parentRunId: null, parentToolExecutionId: null, status: "running", createdAt: ts
  });
  startMessageRun(db, { workspaceId, sessionId, runId, updatedAt: ts });
  const head = getMessageSession(db, workspaceId, sessionId);
  assert.ok(head);
  const assistantMessageId = newSortableId("msg");
  appendStreamingAssistant(db, {
    id: assistantMessageId, workspaceId, sessionId, expectedHeadMessageId: head.headMessageId, expectedRevision: head.revision,
    runId, createdAt: ts + 1
  });
  const callPartId = newSortableId("part");
  const toolExecutionId = newSortableId("exec");
  const runningPartId = newSortableId("part");
  const runningExecutionId = newSortableId("exec");
  const completedPartId = newSortableId("part");
  const completedExecutionId = newSortableId("exec");
  assert.equal(flushStreamingParts(db, {
    workspaceId, sessionId, runId, messageId: assistantMessageId,
    parts: [
      { id: callPartId, position: 0, type: "tool_call", toolName: "bash", input: { command: "echo hi" }, providerToolCallId: "call_1" },
      { id: runningPartId, position: 1, type: "tool_call", toolName: "bash", input: { command: "echo interrupted" }, providerToolCallId: "call_2" },
      { id: completedPartId, position: 2, type: "tool_call", toolName: "bash", input: { command: "echo finished" }, providerToolCallId: "call_3" },
    ],
    updatedAt: ts + 2
  }), "updated");
  // complete creates the queued execution while the assistant remains nonterminal only when executions are absent;
  // retain a separate streaming assistant and create queued execution from a completed tool-call assistant.
  assert.equal(completeAssistantWithExecutions(db, {
    workspaceId, sessionId, runId, messageId: assistantMessageId,
    executions: [[toolExecutionId, callPartId], [runningExecutionId, runningPartId], [completedExecutionId, completedPartId]]
      .map(([id, part]) => ({ id: id!, callPartId: part!, originSessionId: sessionId, originRunId: runId, status: "queued" as const })),
    updatedAt: ts + 3
  }), "updated");
  // 脏数据：in-flight 但 active_run_id 为空。
  const dirtySessionId = newSortableId("sess");
  createMessageSession(db, { id: dirtySessionId, workspaceId, title: "startup-recovery-dirty-session", kind: "primary", createdAt: ts });
  // Deliberately corrupt the current Message-model run state to verify startup recovery reconciliation.
  db.prepare("update session_run_state set status='running', active_run_id=null, updated_at=? where workspace_id=? and session_id=?").run(ts, workspaceId, dirtySessionId);

  // in-flight 数据必须在 createApp 之前写入，以验证 pre-listen 阶段不会错误终态化。
  const scope = { workspaceId, sessionId, runId };
  assert.equal(updateToolExecution(db, { ...scope, executionId: runningExecutionId, status: "running", startedAt: ts + 4,
    updatedAt: ts + 4, resultPreview: "saved partial output" }), "updated");
  assert.equal(updateToolExecution(db, { ...scope, executionId: completedExecutionId, status: "running", startedAt: ts + 4, updatedAt: ts + 4 }), "updated");
  assert.equal(updateToolExecution(db, { ...scope, executionId: completedExecutionId, status: "completed",
    completedAt: ts + 5, updatedAt: ts + 5, resultPreview: "saved completed output", structuredResult: { preserved: true } }), "updated");

  const oldRuntimeInstanceId = randomUUID();
  const oldStore = new AgentRuntimeControlStore(db);
  oldStore.createInstance({ runtimeInstanceId: oldRuntimeInstanceId, ownerApiInstanceId: randomUUID(), runtimeKind: "worker" });
  oldStore.readyInstance(oldRuntimeInstanceId, { pid: 42, spawnObservedAt: ts, spawnNonce: randomUUID() });
  oldStore.bindAdmission(scope, oldRuntimeInstanceId);

  const stoppedScope = { workspaceId, sessionId: newSortableId("sess"), runId: newSortableId("run") };
  createMessageSession(db, { id: stoppedScope.sessionId, workspaceId, title: "existing unknown Stop", kind: "primary", createdAt: ts });
  createMessageRunRecord(db, { ...stoppedScope, triggerMessageId: null, agentId: "default", providerId: "ppchat",
    modelId: "gpt-5.2", status: "running", createdAt: ts });
  startMessageRun(db, { ...stoppedScope, updatedAt: ts });
  oldStore.bindAdmission(stoppedScope, oldRuntimeInstanceId);
  const oldRuntime = new AgentRuntimeControlService(oldStore, { enqueueRun() { assert.fail("unexpected old enqueue"); }, cancelSession() {},
    async stopRunsAndWait() { throw new Error("old Worker unreachable"); } });
  const { record: oldStop } = oldRuntime.stopSession({ workspaceId, rootSessionId: stoppedScope.sessionId, operationId: randomUUID() });
  oldStore.markGroupUnknown(oldStop, oldRuntimeInstanceId, "transport_unavailable");

  // Reopen a persisted database from before the additive restart-retirement table.
  db.exec("drop table agent_runtime_restart_retirement");
  db.close();
  db = await openDb(dataDir);
  assert.equal(db.prepare("select count(*) from agent_runtime_restart_retirement").pluck().get(), 0);
  assert.equal(db.prepare("select state from agent_session_stop_barrier where operation_id=?").pluck().get(oldStop.operationId), "unknown");
  app = await createApp({
    db,
    repoRoot,
    dataDir,
    fileMaxBytes: 1024 * 1024,
    version: "test",
    logLevel: "error",
    serveWeb: false,
    webDistDir: null,
      preview: { enabled: false, runtime: null },
    credentialMasterKey: Buffer.alloc(32, 7),
    credentialMasterKeySource: "generated",
    credentialMasterKeyId: "testkey",
    credentialMasterKeyCreatedAt: Date.now(),
    authToken: null,
    authCookieSecure: false,
    agentWorkerEnabled: false,
    agentWorkerHost: "127.0.0.1",
    agentWorkerPort: 0,
    agentWorkerSocketPath: path.join(dataDir, "agent-worker.sock"),
    // Leave explicit new Runs queued locally so their model history can be read deterministically.
    agentWorkerConcurrency: 0,
    agentInternalToken: internalToken,
    agentWorkerResponseValidation: "strict",
    agentApiOrigin: "http://127.0.0.1:0",
    agentPluginHostEnabled: false,
    agentPluginHostSocketPath: path.join(dataDir, "agent-plugin-host.sock")
  });

  await app.ready();

  // 当前启动策略是 fenced recovery enqueue；未监听时仅执行 pre-listen 清理。
  const run = getRunRecord(db, runId);
  assert.ok(run, "run record should exist");
  assert.equal(run?.status, "running");

  const state = getMessageRunState(db, workspaceId, sessionId);
  assert.ok(state);
  assert.equal(state.status, "running");
  assert.equal(state.activeRunId, runId);

  // 真实 Message / ToolExecution 图完整保留，供 onListen fenced recovery 接手。
  const timeline = db.prepare("select id, type, status from agent_message where workspace_id=? order by created_at, id").all(workspaceId) as Array<{ id: string; type: string; status: string }>;
  assert.ok(timeline.some((message) => message.id === assistantMessageId && message.status === "completed"));
  const execution = db.prepare("select status from agent_tool_execution where id=?").get(toolExecutionId) as { status: string } | undefined;
  assert.equal(execution?.status, "queued");

  // 脏状态的整理同样由 fenced recovery 负责，预监听阶段不应擅自改写。
  const dirty = getMessageRunState(db, workspaceId, dirtySessionId);
  assert.ok(dirty);
  assert.equal(dirty.status, "running");

  await configureDefaultAgentSettings(app);
  const fresh=await createPrimarySession({app,workspaceId});
  const message={workspaceId,text:"startup admission probe",clientRequestId:"before-listen"};
  const blocked=await app.inject({method:"POST",url:`/api/agent/sessions/${fresh.id}/messages`,payload:message});
  assert.equal(blocked.statusCode,503,blocked.body);
  assert.equal(blocked.json().code,"AGENT_WORKER_ENQUEUE_UNKNOWN");
  assert.equal((db.prepare("select count(*) as n from agent_run_runtime_admission where session_id=? and runtime_instance_id is not null").get(fresh.id) as {n:number}).n,0);
  assert.equal(getRunRecord(db,runId)?.status,"running","inject must not start global recovery");
  await listenAgentTestApp(app);
  assert.equal(getRunRecord(db,runId)?.status,"failed");
  assert.equal(getRunRecord(db,runId)?.terminalResultCode,"run_startup_recovery_failed");
  assert.equal((db.prepare("select status from agent_tool_execution where id=?").get(toolExecutionId) as {status:string}).status,"cancelled");
  assert.equal(getToolExecution(db, runningExecutionId)?.status, "unknown");
  assert.equal(getToolExecution(db, runningExecutionId)?.resultPreview, "saved partial output");
  assert.equal(getToolExecution(db, completedExecutionId)?.status, "completed");
  assert.deepEqual(getToolExecution(db, completedExecutionId)?.structuredResult, { preserved: true });
  const assistant = getMessage(db, assistantMessageId);
  assert.equal(assistant?.type, "assistant");
  assert.deepEqual(assistant.parts.map((part) => part.type === "tool_call" && part.input),
    [{ command: "echo hi" }, { command: "echo interrupted" }, { command: "echo finished" }]);
  assert.equal(db.prepare("select state from agent_session_stop_barrier where operation_id=?").pluck().get(oldStop.operationId), "unknown");
  assert.equal(db.prepare("select exit_proof_kind from agent_runtime_instance where runtime_instance_id=?").pluck().get(oldRuntimeInstanceId), null);
  assert.equal(db.prepare("select count(*) from agent_runtime_restart_retirement where runtime_instance_id=?").pluck().get(oldRuntimeInstanceId), 1);
  assert.equal(updateToolExecution(db, { ...scope, executionId: runningExecutionId, status: "completed", updatedAt: Date.now() }), "ignored");
  const countRuns = (id: string) => db.prepare("select count(*) from agent_run where session_id=?").pluck().get(id);
  for (const id of [sessionId, stoppedScope.sessionId]) {
    assert.equal(countRuns(id), 1, "startup did not rerun old input");
    const queue: LightMyRequestResponse = await app.inject({ method: "GET", url: `/api/agent/sessions/${id}/message-queue?workspaceId=${workspaceId}` });
    assert.equal(queue.statusCode, 200, queue.body);
    const snapshot = queue.json<AgentMessageQueueSnapshot>();
    assert.equal(snapshot.stop.state, "quiescent");
    const request = { method: "POST" as const, url: `/api/agent/sessions/${id}/receipts`, payload: {
      workspaceId, clientRequestId: "inspect-after-restart", text: "Inspect existing work only", stopGeneration: snapshot.stopGeneration
    } };
    const reply: LightMyRequestResponse = await app.inject(request);
    assert.equal(reply.statusCode, 202, reply.body);
    const { receipt } = reply.json<AgentAcceptUserMessageResponse>();
    assert.equal(receipt.status, "injected");
    assert.notEqual(receipt.runId, id === sessionId ? runId : stoppedScope.runId);
    assert.equal((await app.inject(request)).json().receipt.runId, receipt.runId);
    assert.equal(countRuns(id), 2, "only the explicit new send created a Run");
    if (id === sessionId) {
      const context = new ModelContextResolver(db).resolve({ workspaceId, sessionId, runId: receipt.runId! });
      const transcript = new RuntimeTranscriptProjector().project({ workspaceId, runId: receipt.runId,
        messages: context.messages, executions: context.executions, triggerMessageId: receipt.messageId });
      const toolCalls = transcript.flatMap(message => message.role === "assistant" && Array.isArray(message.content)
        ? message.content.filter(part => part.type === "tool-call") : []);
      assert.deepEqual(toolCalls.map(({ toolCallId, toolName, input }) => [toolCallId, toolName, input]), [
        ["call_1", "bash", { command: "echo hi" }],
        ["call_2", "bash", { command: "echo interrupted" }],
        ["call_3", "bash", { command: "echo finished" }],
      ]);
      const results = transcript.flatMap(message => message.role === "tool" ? message.content : []);
      const partial = results.find(part => part.toolCallId === "call_2");
      assert.equal(partial?.toolName, "bash");
      assert.ok(partial && !Array.isArray(partial.output) && partial.output.type === "error-text");
      assert.match(partial.output.value, /saved partial output/);
      assert.deepEqual(results.find(part => part.toolCallId === "call_3")?.output, { type: "text", value: "saved completed output" });
    }
  }
  assert.equal(getToolExecution(db, runningExecutionId)?.status, "unknown");
  // The unrelated pre-listen admission failure also leaves that Session usable.
  const restarted=await app.inject({method:"POST",url:`/api/agent/sessions/${fresh.id}/messages`,payload:{...message,clientRequestId:"after-listen"}});
  assert.equal(restarted.statusCode,201,restarted.body);
  assert.equal((db.prepare("select count(*) as n from agent_run where session_id=?").get(fresh.id) as {n:number}).n,2);
  const clean=await createPrimarySession({app,workspaceId});
  const accepted=await app.inject({method:"POST",url:`/api/agent/sessions/${clean.id}/messages`,payload:{...message,clientRequestId:"after-listen-clean"}});
  assert.equal(accepted.statusCode,201,accepted.body);

  await app.close();
  app = null;
  db.close();
  db = await openDb(dataDir);
  assert.equal(db.prepare("select count(*) from agent_runtime_restart_retirement where runtime_instance_id=?").pluck().get(oldRuntimeInstanceId), 1);
  assert.equal(getToolExecution(db, runningExecutionId)?.status, "unknown");
  assert.equal(countRuns(sessionId), 2);
  assert.deepEqual(db.pragma("foreign_key_check"), []);

  } finally {
    await app?.close();
    if (db.open) db.close();
    await rmrf(dataDir);
  }
});



test("runtime ready 先续作 tombstone，并跳过 deleting Run 后恢复其他 Workspace", async (t: TestContext) => {
  const fixture = await createStartupFixture(t);
  const deletingWorkspaceId = fixture.workspaceId;
  const deletingSession = await createPrimarySession(fixture);
  const now = Date.now();
  const deletingRunId = newSortableId("run");
  createRunningMessageRun(fixture, deletingSession.id, deletingRunId, now);

  const healthyWorkspaceId = newSortableId("ws");
  const healthyDirName = `workspace_${healthyWorkspaceId}`;
  const healthyPath = workspaceRoot(fixture.dataDir, healthyDirName);
  await fs.mkdir(healthyPath, { recursive: true });
  insertWorkspace(fixture.db, {
    id: healthyWorkspaceId,
    dirName: healthyDirName,
    title: "healthy recovery workspace",
    path: healthyPath,
    terminalCredentialId: null,
    createdAt: now,
    updatedAt: now,
  });
  const healthySessionId = newSortableId("sess");
  createMessageSession(fixture.db, {
    id: healthySessionId,
    workspaceId: healthyWorkspaceId,
    title: "healthy session",
    kind: "primary",
    createdAt: now,
  });
  const healthyRunId = newSortableId("run");
  createRunningMessageRun(fixture, healthySessionId, healthyRunId, now, healthyWorkspaceId);

  const deletingWorkspace = getWorkspace(fixture.db, deletingWorkspaceId);
  assert.ok(deletingWorkspace);
  upsertWorkspaceDeletionIntent(fixture.db, {
    workspaceId: deletingWorkspaceId,
    dirName: deletingWorkspace.dirName,
    now,
  });
  workspaceDeletingFence.restore(deletingWorkspaceId);
  const enqueued: string[] = [];
  try {
    await recoverAfterAgentRuntimeReady({
      runtime: {
        enqueueRun: (run) => { enqueued.push(run.runId); },
        cancelSession: () => undefined,
      },
      generation: 1,
      resumeWorkspaceDeletions: () => resumePendingWorkspaceDeletions(fixture.ctx, fixture.app.log),
      recoverRuns: ({ runtime }) => createAgentService(fixture.ctx, fixture.app.log).recoverRunsOnStartup({ runtime }),
      reconcileTerminals: async () => undefined,
      logger: fixture.app.log,
    });
  } finally {
    workspaceDeletingFence.end(deletingWorkspaceId);
    workspaceDeletingFence.end(healthyWorkspaceId);
  }

  assert.equal(getWorkspace(fixture.db, deletingWorkspaceId), null, "tombstone Workspace must resume before Run recovery");
  assert.equal(getRunRecord(fixture.db, deletingRunId), null, "deleting Run must not be recovered");
  assert.deepEqual(enqueued, [], "startup recovery must not re-enqueue business work");
  const healthyRun = getRunRecord(fixture.db, healthyRunId);
  assert.equal(healthyRun?.status, "failed");
  assert.equal(healthyRun?.terminalResultCode, "run_startup_recovery_failed");
});

test("recover 在 enqueue 前最终 DB check 中让 cancel wins", async (t: TestContext) => {
  const fixture = await createStartupFixture(t);
  try {
    const session = await createPrimarySession(fixture);
    const runId = newSortableId("run");
    const ts = Date.now();
    createRunningMessageRun(fixture, session.id, runId, ts);

    const service = createAgentService(fixture.ctx, fixture.app.log);
    const persistence = new SqliteRunLifecyclePersistence(fixture.db);
    const enqueueCalls: string[] = [];
    const runtime: AgentRuntimePort = {
      enqueueRun(run) {
        enqueueCalls.push(run.runId);
      },
      cancelSession() {}
    };
    let cancelledDuringRecovery = false;

    await service.recoverRunsOnStartup({ runtime,
      beforeFinalCheck(candidate) {
        assert.equal(candidate.runId, runId, "recovery scan should have found the in-flight candidate");
        const cancelled = persistence.cancelSessions({
          workspaceId: fixture.workspaceId,
          rootSessionId: session.id,
          updatedAt: ts + 1,
          listActiveChildSessionIds: () => []
        });
        assert.deepEqual(cancelled.runtimeCancelSessionIds, [session.id]);
        for (const intent of cancelled.terminalIntents ?? []) {
          persistence.convergeRunTerminal({ ...intent, updatedAt: ts + 1 });
        }
        cancelledDuringRecovery = true;
      }
    });

    assert.equal(cancelledDuringRecovery, true);
    assert.deepEqual(enqueueCalls, []);
    assert.equal(getRunRecord(fixture.db, runId)?.status, "cancelled");
    const state = getMessageRunState(fixture.db, fixture.workspaceId, session.id);
    assert.ok(state);
    assert.equal(state.status, "idle");
    assert.equal(state.activeRunId, null);
  } finally {
    await fixture.dispose();
  }
});

test("startup recovery 不入队并将 work run 收敛为 failed terminal", async (t: TestContext) => {
  const fixture = await createStartupFixture(t);
  try {
    const session = await createPrimarySession(fixture);
    const runId = newSortableId("run");
    const ts = Date.now();
    createRunningMessageRun(fixture, session.id, runId, ts);

    const enqueued: string[] = [];
    const runtime: AgentRuntimePort = {
      enqueueRun(run) {
        enqueued.push(run.runId);
      },
      cancelSession() {}
    };

    await createAgentService(fixture.ctx, fixture.app.log).recoverRunsOnStartup({ runtime });

    assert.deepEqual(enqueued, []);
    const run = getRunRecord(fixture.db, runId);
    assert.equal(run?.status, "failed");
    assert.equal(run?.terminalResultCode, "run_startup_recovery_failed");
    const state = getMessageRunState(fixture.db, fixture.workspaceId, session.id);
    assert.ok(state);
    assert.equal(state.status, "idle");
    assert.equal(state.activeRunId, null);
  } finally {
    await fixture.dispose();
  }
});

test("startup recovery 将多个 work candidate 分别收敛，且从不调用 runtime enqueue", async (t: TestContext) => {
  const fixture = await createStartupFixture(t);
  try {
    const firstSession = await createPrimarySession(fixture);
    const secondSession = await createPrimarySession(fixture);
    const ts = Date.now();
    const firstRunId = newSortableId("run");
    const secondRunId = newSortableId("run");
    for (const [sessionId, runId] of [[firstSession.id, firstRunId], [secondSession.id, secondRunId]] as const) {
      createRunningMessageRun(fixture, sessionId, runId, ts);
    }

    const enqueued: string[] = [];
    const runtime: AgentRuntimePort = {
      enqueueRun(run) {
        enqueued.push(run.runId);
      },
      cancelSession() {}
    };

    await createAgentService(fixture.ctx, fixture.app.log).recoverRunsOnStartup({ runtime });

    assert.deepEqual(enqueued, []);
    for (const runId of [firstRunId, secondRunId]) {
      const run = getRunRecord(fixture.db, runId);
      assert.equal(run?.status, "failed");
      assert.equal(run?.terminalResultCode, "run_startup_recovery_failed");
    }
    assert.equal(getMessageRunState(fixture.db, fixture.workspaceId, firstSession.id)?.status, "idle");
    assert.equal(getMessageRunState(fixture.db, fixture.workspaceId, secondSession.id)?.status, "idle");
  } finally {
    await fixture.dispose();
  }
});

test("runtime cancel 失败仅 warning，DB cancel 保持收敛", async (t: TestContext) => {
  const fixture = await createStartupFixture(t);
  try {
    const session = await createPrimarySession(fixture);
    const runId = newSortableId("run");
    const ts = Date.now();
    createRunningMessageRun(fixture, session.id, runId, ts);

    const warnings: unknown[][] = [];
    const service = createAgentService(fixture.ctx, {
      ...fixture.app.log,
      warn(...args: unknown[]) {
        warnings.push(args);
      }
    } as never);
    const result = await service.cancelSessionWithRuntime({
      sessionId: session.id,
      workspaceId: fixture.workspaceId,
      runtime: {
        enqueueRun() {},
        async cancelSession() {
          throw new Error("expected runtime cancellation failure");
        }
      }
    });
    assert.equal(result.runState.status, "idle");
    assert.equal(getRunRecord(fixture.db, runId)?.status, "cancelled");

    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.[1], "agent cancel runtime session failed");
    assert.equal(getRunRecord(fixture.db, runId)?.status, "cancelled");
    const finalState = getMessageRunState(fixture.db, fixture.workspaceId, session.id);
    assert.ok(finalState);
    assert.equal(finalState.status, "idle");
  } finally {
    await fixture.dispose();
  }
});
