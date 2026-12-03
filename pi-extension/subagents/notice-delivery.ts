import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";

const PREPARE_GRACE = 30_000;
type Notice = Parameters<ExtensionAPI["sendMessage"]>[0];

function deliveryIdOf(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "custom" || !("details" in message)) return;
  const { details } = message;
  if (details && typeof details === "object" && "deliveryId" in details && typeof details.deliveryId === "string") return details.deliveryId;
}

/** Parent conversation delivery, independent of the child's transport and backend. */
export function createNoticeDelivery(getContext: () => ExtensionContext | null) {
  let api: ExtensionAPI | undefined;
  let runActive = false;
  let settling = false;
  let preparing: ReturnType<typeof setTimeout> | undefined;
  const held: Array<[string, Notice]> = [];
  const appended = new Set<string>();
  // A child is pending until Pi takes its result, even after its pane is closed.
  const pendingResults = new Set<string>();

  function transmit(pi: ExtensionAPI, id: string, tracked: Notice): boolean {
    // During a run Pi appends notices after the turn, without using the user's input queue.
    let batched = false;
    try { batched = runActive && getContext()?.isIdle() === false; } catch { /* stale context */ }
    try { pi.sendMessage(tracked, { triggerTurn: !batched }); }
    catch {
      // No receipt will follow a failed send. Keep supervising live children, but
      // do not park a worker forever on the result of a child that already closed.
      pendingResults.delete(id);
      return false;
    }
    if (batched) appended.add(id);
    return true;
  }

  function send(pi: ExtensionAPI, id: string, message: Notice): boolean {
    const tracked = { ...message, details: { ...(message.details as object), deliveryId: id } };
    // Neither start a run that would steal a submitted prompt, nor append after Pi's last check.
    if (preparing || settling) {
      held.push([id, tracked]);
      return true;
    }
    return transmit(pi, id, tracked);
  }

  function releaseHeld(): void {
    clearTimeout(preparing);
    preparing = undefined;
    for (const [id, message] of held.splice(0)) if (api) transmit(api, id, message);
  }

  function consumeAppended(): void {
    for (const id of appended) pendingResults.delete(id);
    appended.clear();
  }

  return {
    attach(pi: ExtensionAPI): void {
      api = pi;
      pi.on("input", (event, ctx) => {
        if (ctx.isIdle()) {
          clearTimeout(preparing);
          preparing = setTimeout(releaseHeld, PREPARE_GRACE);
          preparing.unref();
          return;
        }
        // An earlier input handler may have prepared an idle prompt while a notice started a run.
        // Steer it into that run rather than let Pi reject it. Explicit streaming input is Pi's.
        if (event.streamingBehavior) return;
        const content = event.images?.length ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
        pi.sendUserMessage(content, { deliverAs: "steer" });
        return { action: "handled" as const };
      });
      pi.on("agent_start", () => {
        runActive = true;
        releaseHeld();
      });
      pi.on("message_start", (event) => {
        const id = deliveryIdOf(event.message);
        if (id !== undefined) pendingResults.delete(id);
      });
      pi.on("agent_before_settle", (event) => {
        // Pi does not emit message_start for notices appended to an existing run.
        consumeAppended();
        if (event.context.pendingMessages.some(message => deliveryIdOf(message) !== undefined) ||
            deliveryIdOf(event.context.contextMessages.at(-1)) !== undefined) return { continue: true };
        settling = true;
      });
      pi.on("turn_start", () => {
        settling = false;
        releaseHeld();
      });
      pi.on("agent_settled", () => {
        // Already appended notices do not restart a stopped turn; held notices can start a run.
        consumeAppended();
        runActive = settling = false;
        releaseHeld();
      });
    },
    /** Capture the parent before watching a child; do not retarget a late result to new Pi. */
    captureSender() {
      const pi = api;
      return pi && ((id: string, message: Notice) => send(pi, id, message));
    },
    notify(message: Notice, id: string = randomUUID()): boolean {
      return api !== undefined && send(api, id, message);
    },
    expectResult(id: string): void { pendingResults.add(id); },
    forgetResult(id: string): void { pendingResults.delete(id); },
    pendingChildren(liveIds: Iterable<string>): number {
      return new Set([...liveIds, ...pendingResults]).size;
    },
    reset(): void {
      pendingResults.clear();
      appended.clear();
      runActive = settling = false;
      clearTimeout(preparing);
      preparing = undefined;
      held.length = 0;
    },
  };
}
