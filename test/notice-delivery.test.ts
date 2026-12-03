import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createNoticeDelivery } from "../pi-extension/subagents/notice-delivery.ts";

for (const held of [false, true]) {
  it(`does not count a completed child forever when Pi refuses its ${held ? "held" : "immediate"} result`, t => {
    const delivery = createNoticeDelivery(() => null);
    t.after(() => delivery.reset());
    const handlers = new Map<string, (...args: any[]) => unknown>();
    let submissions = 0;
    delivery.attach({
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      sendMessage() { submissions++; throw new Error("Pi no longer accepts messages"); },
    } as unknown as ExtensionAPI);
    if (held) handlers.get("input")!({ text: "parent prompt" }, { isIdle: () => true });
    delivery.expectResult("finished-child");
    delivery.captureSender()!("finished-child", { customType: "subagent_result", content: "finished", display: true });
    if (held) {
      assert.equal(submissions, 0);
      assert.equal(delivery.pendingChildren([]), 1, "a held result is still pending");
      handlers.get("agent_start")!();
    }
    assert.equal(submissions, 1, "do not replay a failed submission");
    assert.equal(delivery.pendingChildren(["live-child"]), 1, "only live or deliverable children count");
  });
}
