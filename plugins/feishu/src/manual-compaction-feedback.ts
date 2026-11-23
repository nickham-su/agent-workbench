import type { FeishuStore } from "./store.js";

type RunAddress = { workspaceId: string; sessionId: string; runId: string };
type RunLookup = RunAddress & {
  runKind: string;
  status: string;
  code: string | null;
  detail: unknown;
};

type FeedbackDependencies = {
  store: Pick<FeishuStore, "getCompactPending" | "deleteCompactPending" | "hasSent" | "saveSent">;
  signal: AbortSignal;
  query: (input: RunAddress, signal: AbortSignal) => Promise<RunLookup>;
  replyText: (chatId: string, messageId: string, text: string, signal: AbortSignal) => Promise<void>;
};

function terminalText(result: RunLookup): string | null {
  if (result.runKind !== "manual_compaction" || result.detail !== null) return null;
  if (result.status === "cancelled" && result.code === "run_cancelled") return "本次未压缩：操作已取消";
  if (result.status === "failed" && typeof result.code === "string") {
    if (result.code === "compaction_background_in_progress") return "本次未压缩：后台压缩仍在进行，请稍后重试";
    if (result.code === "compaction_background_incompatible") return "本次未压缩：后台摘要与当前设置不相容";
    return "本次未压缩：压缩失败";
  }
  if (result.status !== "completed") return null;
  switch (result.code) {
    case "compaction_completed": return "压缩完成";
    case "compaction_not_needed": return "本次未压缩：当前上下文无需压缩";
    case "compaction_no_progress": return "本次未压缩：压缩不会产生有效收益";
    case "compaction_oversized_tail": return "本次未压缩：需要保留的原文过大";
    case "compaction_media_requires_resend": return "本次未压缩：请重新发送附件";
    default: return null;
  }
}

/** Manual runs have two read triggers (registration and terminal SSE), but only one sender. */
export function createManualCompactionFeedback({ store, signal, query, replyText }: FeedbackDependencies) {
  const active = new Map<string, { terminalSeen: boolean; task: Promise<boolean> }>();

  function refresh(input: RunAddress, fromTerminal: boolean): false | Promise<boolean> {
    if (signal.aborted) return false;
    const { workspaceId, sessionId, runId } = input;
    const pending = store.getCompactPending(runId);
    if (!pending) return false;
    const existing = active.get(runId);
    if (existing) {
      if (fromTerminal) existing.terminalSeen = true;
      return existing.task;
    }

    // A registration lookup may have already read running, even if its response
    // has not reached us. Preserve the event that arrived during that lookup.
    const flight = {
      terminalSeen: fromTerminal,
      task: Promise.resolve().then(async () => {
        try {
          signal.throwIfAborted();
          const sendKey = `manual-compaction:${runId}`;
          if (!store.hasSent(sendKey, pending.chatKey)) {
            const read = async () => {
              signal.throwIfAborted();
              const result = await query({ workspaceId, sessionId, runId }, signal);
              if (result?.workspaceId !== workspaceId || result.sessionId !== sessionId || result.runId !== runId) {
                throw new Error("manual compaction status does not match the scheduled run");
              }
              return result;
            };
            let result: RunLookup | undefined;
            try {
              result = await read();
            } catch (error) {
              // A failed registration lookup cannot consume an already received terminal trigger.
              if (fromTerminal || !flight.terminalSeen) throw error;
            }
            if (!fromTerminal && flight.terminalSeen && (!result || result.status === "running")) result = await read();
            const text = result && terminalText(result);
            if (!text) return true;
            signal.throwIfAborted();
            await replyText(pending.chatId, pending.messageId, text, signal);
            // The remote send may already have happened. Never touch SQLite after stop.
            signal.throwIfAborted();
            store.saveSent(sendKey, pending.chatKey, runId);
          }
          store.deleteCompactPending(runId);
          return true;
        } catch (error) {
          if (!signal.aborted) throw error;
          return true;
        } finally {
          active.delete(runId);
        }
      }),
    };
    active.set(runId, flight);
    return flight.task;
  }

  return {
    afterRegistration: (input: RunAddress) => refresh(input, false),
    onTerminal: (input: RunAddress) => refresh(input, true),
  };
}
