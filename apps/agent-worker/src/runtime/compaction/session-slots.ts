import type { AgentApiCommitCompactionWithTerminalIntentRequest } from "@agent-workbench/shared/internal-contracts/agent-api";
import type { ReadyCompaction } from "./executor.js";

type Scope = { workspaceId: string; sessionId: string };
type Slot =
  | { state: "generating"; controller?: AbortController }
  | { state: "ready"; candidate: ReadyCompaction }
  | { state: "submitting"; request: AgentApiCommitCompactionWithTerminalIntentRequest };

/** Only the Worker that reserved a slot can publish its result. */
export class SessionCompactionSlots {
  private readonly slots = new Map<string, Slot>();
  private backgroundCount = 0;

  private key(scope: Scope) {
    return JSON.stringify([scope.workspaceId, scope.sessionId]);
  }

  get(scope: Scope) { return this.slots.get(this.key(scope)); }

  replace(scope: Scope, previous: Slot | undefined, next?: Slot) {
    const key = this.key(scope);
    if (this.slots.get(key) !== previous) return false;
    if (next) this.slots.set(key, next);
    else this.slots.delete(key);
    if (previous?.state === "generating" && previous.controller) {
      this.backgroundCount--;
      previous.controller.abort();
    }
    return true;
  }

  reserve(scope: Scope, backgroundLimit?: number) {
    if (backgroundLimit !== undefined && this.backgroundCount >= backgroundLimit) return null;
    const slot: Extract<Slot, { state: "generating" }> = { state: "generating",
      ...(backgroundLimit === undefined ? {} : { controller: new AbortController() }) };
    if (!this.replace(scope, undefined, slot)) return null;
    if (slot.controller) this.backgroundCount++;
    return slot;
  }

  clearSessions(sessionIds: ReadonlySet<string>) {
    for (const [key, slot] of this.slots) {
      const [workspaceId, sessionId] = JSON.parse(key) as [string, string];
      if (sessionIds.has(sessionId)) this.replace({ workspaceId, sessionId }, slot);
    }
  }

  clear() {
    const previous = [...this.slots.values()];
    this.slots.clear();
    this.backgroundCount = 0;
    for (const slot of previous) if (slot.state === "generating") slot.controller?.abort();
  }
}
