import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import plugin from "../src/index.js";
import { createFeishuStore } from "../src/store.js";

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function waitFor(promise: Promise<void>, label: string) {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), 3_000);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Minimal inbound Feishu event frame: method=1, type=event, JSON payload.
function compactMessageFrame(chatId: string) {
  const encoder = new TextEncoder();
  const payload = encoder.encode(JSON.stringify({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "sender" } },
      message: { chat_id: chatId, message_id: "compact-message", message_type: "text", content: '{"text":"/c"}' },
    },
  }));
  assert.ok(payload.length >= 128 && payload.length < 16_384);
  return Uint8Array.from([
    0x20, 1, 0x2a, 13, 0x0a, 4, ...encoder.encode("type"), 0x12, 5, ...encoder.encode("event"),
    0x42, (payload.length & 0x7f) | 0x80, payload.length >>> 7, ...payload,
  ]).buffer;
}

async function startFixture(t: TestContext, gate: "overlap" | "status" | "reply") {
  const dataDir = await mkdtemp(join(tmpdir(), "feishu-manual-sse-"));
  const chatId = "chat";
  const chatKey = `feishu_default_chat_${chatId}`;
  const workspaceId = "workspace";
  const sessionId = "session";
  const store = createFeishuStore({ dataDir });
  store.upsertBinding({ chatKey, chatId, chatType: "direct", workspaceId, sessionId });
  store.mapRun("ordinary-run", chatKey, "ordinary-message");
  store.close();

  class Socket extends EventTarget {
    static readonly OPEN = 1;
    readonly readyState = Socket.OPEN;
    static current: Socket;
    constructor() { super(); Socket.current = this; }
    send() {}
    close() {}
  }
  const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: Socket });

  const firstRead = latch();
  const firstResponse = latch();
  const accepted = latch();
  const ordinaryReply = latch();
  const manualReply = latch();
  const sendResponse = latch();
  const messages: { id: string; text: string }[] = [];
  const errors: string[] = [];
  let statusReads = 0;
  let statusSignal: AbortSignal | null | undefined;
  let replySignal: AbortSignal | null | undefined;
  const closedSqlAttempts: string[] = [];
  const prepare = Database.prototype.prepare;
  t.mock.method(Database.prototype, "prepare", function (this: Database.Database, sql: string) {
    if (!this.open) closedSqlAttempts.push(sql);
    return prepare.call(this, sql);
  });
  let sse!: ReadableStreamDefaultController<Uint8Array>;
  let gateway: Awaited<ReturnType<typeof plugin.services.gateway.start>> | undefined;
  t.after(async () => {
    firstResponse.open();
    sendResponse.open();
    try {
      await gateway?.stop();
    } finally {
      Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const pathname = new URL(input).pathname;
    switch (pathname) {
      case "/callback/ws/endpoint": return Response.json({ code: 0, data: { URL: "wss://feishu.invalid" } });
      case "/open-apis/auth/v3/tenant_access_token/internal": return Response.json({ code: 0, tenant_access_token: "stub" });
      case "/api/internal/agent/channels/allowlist/check": return Response.json({ allowed: true, role: "admin" });
      case `/api/internal/agent/sessions/${sessionId}/compact`: return Response.json({ scheduled: true, runId: "manual-run" });
      case "/api/internal/agent/events/sse": return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          sse = controller;
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      }));
      case `/api/internal/agent/sessions/${sessionId}/runs/manual-run`: {
        const identity = { workspaceId, sessionId, runId: "manual-run", runKind: "manual_compaction", detail: null };
        const terminal = { ...identity, status: "cancelled", code: "run_cancelled" };
        if (++statusReads === 1) {
          statusSignal = init?.signal;
          const snapshot = gate === "overlap" ? { ...identity, status: "running", code: null } : terminal;
          firstRead.open();
          // Deliberately ignore abort to exercise the fence even if a late response arrives.
          if (gate !== "reply") await firstResponse.promise;
          return Response.json(snapshot);
        }
        return Response.json(terminal);
      }
      case "/api/internal/agent/runs/ordinary-run/final-text": return Response.json({ found: true, text: "普通回复" });
      case "/open-apis/im/v1/messages/ordinary-message/reply":
      case "/open-apis/im/v1/messages/compact-message/reply": {
        const id = pathname.split("/").at(-2)!;
        const { text } = JSON.parse(JSON.parse(String(init?.body)).content);
        messages.push({ id, text });
        if (id === "ordinary-message") ordinaryReply.open();
        else if (text === "已受理 compact") accepted.open();
        else {
          replySignal = init?.signal;
          manualReply.open();
          if (gate === "reply") await sendResponse.promise;
        }
        return Response.json({ code: 0 });
      }
      default: throw new Error(`unexpected mock request path: ${pathname}`);
    }
  });

  async function start() {
    gateway = await plugin.services.gateway.start({ config: { appId: "fixture", appSecret: "" },
      apiOrigin: "http://awb.invalid", internalToken: "", dataDir,
      logger: { info() {}, warn: (message) => errors.push(message), error: (message) => errors.push(message) } });
  }
  await start();
  Socket.current.dispatchEvent(new MessageEvent("message", { data: compactMessageFrame(chatId) }));
  await waitFor(Promise.all([firstRead.promise, accepted.promise]).then(() => {}), "manual status read and acceptance did not start");

  const eventType = "agent.run.completed.v1";
  const event = (runId: string, finalStatus: string) => `event: ${eventType}\ndata: ${JSON.stringify({
    workspaceId, sessionId, runId, finalStatus, eventId: `event-${runId}`, eventType,
  })}\n\n`;
  return {
    dataDir, chatKey, start, stop: () => gateway!.stop(), firstResponse, sendResponse, ordinaryReply, manualReply,
    messages, errors, closedSqlAttempts,
    get statusReads() { return statusReads; }, get statusSignal() { return statusSignal; }, get replySignal() { return replySignal; },
    emitOverlappingEvents() {
      sse.enqueue(new TextEncoder().encode(event("manual-run", "cancelled") + event("ordinary-run", "completed")));
    },
  };
}

test("飞书网关首查未返回时收到手动终态，同批普通完成仍立即派发", async (t) => {
  const fixture = await startFixture(t, "overlap");
  // Both events are available in one read; the first RPC is held until after the ordinary reply.
  fixture.emitOverlappingEvents();
  await waitFor(fixture.ordinaryReply.promise, "manual feedback blocked dispatch of the next SSE event");
  assert.equal(fixture.statusReads, 1);
  assert.deepEqual(fixture.messages, [
    { id: "compact-message", text: "已受理 compact" },
    { id: "ordinary-message", text: "普通回复" },
  ]);

  fixture.firstResponse.open();
  await waitFor(fixture.manualReply.promise, "the manual terminal trigger was lost");
  await setImmediate();
  assert.equal(fixture.statusReads, 2);
  assert.deepEqual(fixture.messages.slice(2), [{ id: "compact-message", text: "本次未压缩：操作已取消" }]);
  assert.deepEqual(fixture.errors, []);
});

test("网关不等待在途手动状态；停止后即使新网关已启动，旧回执也不能开始发送", async (t) => {
  const fixture = await startFixture(t, "status");
  await waitFor(fixture.stop(), "stop waited for a manual status response");
  assert.equal(fixture.statusSignal?.aborted, true);
  await fixture.start();
  fixture.firstResponse.open();
  await setImmediate();
  assert.deepEqual(fixture.messages, [{ id: "compact-message", text: "已受理 compact" }]);
  assert.deepEqual(fixture.closedSqlAttempts, []);
  assert.deepEqual(fixture.errors, []);
});

test("网关不等待在途手动发送；迟到发送回执不触碰已关闭的 SQLite", async (t) => {
  const fixture = await startFixture(t, "reply");
  await waitFor(fixture.manualReply.promise, "manual reply did not start");
  await waitFor(fixture.stop(), "stop waited for a manual reply response");
  assert.equal(fixture.replySignal?.aborted, true);
  fixture.sendResponse.open();
  await setImmediate();
  assert.equal(fixture.messages.filter((message) => message.text === "本次未压缩：操作已取消").length, 1);
  assert.deepEqual(fixture.closedSqlAttempts, []);
  assert.deepEqual(fixture.errors, []);
  const reopened = createFeishuStore({ dataDir: fixture.dataDir });
  try {
    assert.equal(reopened.hasSent("manual-compaction:manual-run", fixture.chatKey), false);
    assert.ok(reopened.getCompactPending("manual-run"));
  } finally {
    reopened.close();
  }
});
