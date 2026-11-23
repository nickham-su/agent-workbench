import assert from "node:assert/strict";
import test from "node:test";
import { createManualCompactionFeedback } from "../src/manual-compaction-feedback.js";

const address = { workspaceId: "workspace", sessionId: "session", runId: "manual-run" };
const running = { ...address, runKind: "manual_compaction", status: "running", code: null, detail: null };
const pending = { chatKey: "chat-key", chatId: "chat", messageId: "message" };

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

type TestRunStatus = Omit<typeof running, "code"> & { code: string | null };

function fixture(initial: TestRunStatus = running, gateFirstResponse = false, registered = true) {
  let status = initial;
  let failFirstRead = false;
  let record = registered ? pending : null;
  let reads = 0;
  const firstRead = deferred();
  const firstResponse = deferred();
  const sent = new Set<string>();
  const replies: string[] = [];
  const feedback = createManualCompactionFeedback({
    signal: new AbortController().signal,
    store: {
      getCompactPending: (runId) => runId === address.runId ? record : null,
      deleteCompactPending: () => { record = null; },
      hasSent: (eventId, chatKey) => sent.has(`${eventId}/${chatKey}`),
      saveSent: (eventId, chatKey) => { sent.add(`${eventId}/${chatKey}`); return true; },
    },
    query: async (actualAddress) => {
      assert.deepEqual(actualAddress, address);
      const snapshot = status;
      if (++reads === 1) {
        firstRead.release();
        if (gateFirstResponse) await firstResponse.promise;
        if (failFirstRead) throw new Error("lookup interrupted");
      }
      return snapshot;
    },
    replyText: async (chatId, messageId, text) => {
      assert.equal(chatId, pending.chatId);
      assert.equal(messageId, pending.messageId);
      replies.push(text);
    },
  });
  return {
    feedback, replies, firstRead, firstResponse, sent,
    get reads() { return reads; }, get record() { return record; },
    register() { record = pending; },
    failFirstReply() { failFirstRead = true; },
    converge(statusName: string, code: string) { status = { ...running, status: statusName, code }; },
  };
}

for (const { status, code, text } of [
  { status: "completed", code: "compaction_completed", text: "压缩完成" },
  { status: "completed", code: "compaction_no_progress", text: "本次未压缩：压缩不会产生有效收益" },
  { status: "failed", code: "compaction_background_in_progress", text: "本次未压缩：后台压缩仍在进行，请稍后重试" },
  { status: "cancelled", code: "run_cancelled", text: "本次未压缩：操作已取消" },
]) {
  test(`手动压缩 ${code}：首查已读 running，在途终态通知只补读一次并只回复一次`, async () => {
    const f = fixture(running, true);
    const first = f.feedback.afterRegistration(address);
    await f.firstRead.promise;
    f.converge(status, code);
    const event = f.feedback.onTerminal(address);
    const duplicate = f.feedback.onTerminal(address);
    assert.equal(f.reads, 1);
    assert.deepEqual(f.replies, []);
    f.firstResponse.release();
    assert.deepEqual(await Promise.all([first, event, duplicate]), [true, true, true]);
    assert.equal(f.reads, 2);
    assert.deepEqual(f.replies, [text]);
    assert.equal(f.record, null);
    assert.equal(f.sent.size, 1);
    assert.equal(await f.feedback.onTerminal(address), false);
    // 重复登记同一去重 Run 也不能再发一条结果。
    f.register();
    await f.feedback.afterRegistration(address);
    assert.equal(f.reads, 2);
    assert.deepEqual(f.replies, [text]);
  });
}

test("首查已读到终态时，在途 SSE 不补读或重复发送", async () => {
  const f = fixture({ ...running, status: "completed", code: "compaction_completed" }, true);
  const first = f.feedback.afterRegistration(address);
  await f.firstRead.promise;
  const event = f.feedback.onTerminal(address);
  f.firstResponse.release();
  await Promise.all([first, event]);
  assert.equal(f.reads, 1);
  assert.deepEqual(f.replies, ["压缩完成"]);
});

test("终态早于登记，登记之后单靠状态首查即可回复", async () => {
  const f = fixture(running, false, false);
  f.converge("failed", "compaction_background_incompatible");
  assert.equal(await f.feedback.onTerminal(address), false);
  assert.equal(f.reads, 0);
  f.register();
  await f.feedback.afterRegistration(address);
  assert.equal(f.reads, 1);
  assert.deepEqual(f.replies, ["本次未压缩：后台摘要与当前设置不相容"]);
});

test("首查为 running 且没有终态通知时不主动补读；后到事件仍可收敛", async () => {
  const f = fixture();
  await f.feedback.afterRegistration(address);
  assert.equal(f.reads, 1);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.record, pending);
  f.converge("completed", "compaction_not_needed");
  await f.feedback.onTerminal(address);
  assert.equal(f.reads, 2);
  assert.deepEqual(f.replies, ["本次未压缩：当前上下文无需压缩"]);
});


test("在途首查失败时，已收到的终态通知仍可补读一次", async () => {
  const f = fixture(running, true);
  const first = f.feedback.afterRegistration(address);
  await f.firstRead.promise;
  f.converge("cancelled", "run_cancelled");
  const event = f.feedback.onTerminal(address);
  f.failFirstReply();
  f.firstResponse.release();
  await Promise.all([first, event]);
  assert.equal(f.reads, 2);
  assert.deepEqual(f.replies, ["本次未压缩：操作已取消"]);
});
