import assert from "node:assert/strict";
import test from "node:test";
import { agy, claude, codex, opencode } from "../skills/herdr-delegation/scripts/transcripts.mts";

// Synthetic versions of the native contracts. Never look at a user's actual sessions.
const task = "Inspect the diff", output = "  测试\n    ok\n", cwd = process.cwd();
const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const content = [{ type: "text", text: output }];
function rejectChanged(read: (raw: string) => string, raw: string, changes: [string, string][]) {
  for (const [before, after] of changes) {
    const invalid = raw.replace(before, after);
    assert.notEqual(invalid, raw);
    assert.throws(() => read(invalid), before);
  }
}

test("Claude follows only the requested chain through attachments and tool results", () => {
  const read = (s: string) => claude(s, "s", task);
  const entry = (type: string, uuid: string, parentUuid: string | null, message?: object) =>
    ({ type, sessionId: "s", cwd, uuid, parentUuid, message });
  const body = lines(
    entry("user", "u", null, { content: task }),
    entry("attachment", "x", "u"),
    entry("assistant", "a", "x", { role: "assistant", stop_reason: "tool_use" }),
    entry("user", "r", "a", { content: [{ type: "tool_result", content: "not an answer" }] }),
    { type: "api-request-blob", message: { content: "private context" } },
    entry("assistant", "b", "r", { role: "assistant", stop_reason: "end_turn",
      content: [{ type: "thinking", thinking: "private" }, ...content] }),
  );
  assert.equal(read(body), output);
  rejectChanged(read, body, [[task, "wrong"], ['"sessionId":"s"', '"sessionId":"other"'],
    ['"parentUuid":"r"', '"parentUuid":"u"'], ["end_turn", "max_tokens"], ["end_turn", "tool_use"]]);
  assert.throws(() => read(body.trimEnd()));
  assert.throws(() => read(body + lines(entry("user", "another", "b", { content: task }))));
  assert.throws(() => read(body + lines({ type: "user", message: { content: "late" } })));
});

test("Codex requires matching session, request, turn, final phase and terminal event", () => {
  const read = (s: string) => codex(s, "s", task, "test-model");
  const event = (type: string, fields: object = {}) => ({ type: "event_msg", payload: { type, turn_id: "turn", ...fields } });
  const item = (type: string, fields: object) => event("item_completed", { thread_id: "s", item: { type, ...fields } });
  const body = lines(
    { type: "session_meta", payload: { id: "s", cwd } }, event("task_started"),
    { type: "turn_context", payload: { cwd, turn_id: "turn", model: "test-model" } },
    item("UserMessage", { content: [{ type: "text", text: task }] }),
    item("AgentMessage", { phase: "commentary", content: [{ type: "Text", text: "checking" }] }),
    item("AgentMessage", { phase: "final_answer", content: [{ type: "Text", text: output }] }),
    event("task_complete", { last_agent_message: output }),
  );
  assert.equal(read(body), output);
  rejectChanged(read, body, [[task, "wrong"], ['"id":"s"', '"id":"other"'], ['"thread_id":"s"', '"thread_id":"other"'],
    ['"turn_id":"turn"', '"turn_id":"other"'], ["test-model", "wrong"], ["final_answer", "commentary"],
    ['"last_agent_message":', '"ignored":'], ["task_complete", "turn_aborted"]]);
  assert.throws(() => read(body + lines(event("task_started"))));
});

test("OpenCode checks the native export, including request and part ownership across tool steps", () => {
  const read = (s: string) => opencode(s, "ses_test", task, "test/demo");
  const message = (id: string, role: string, text: string, finish?: string) => ({
    info: { sessionID: "ses_test", id, role, ...(role === "assistant" ?
      { parentID: "u", providerID: "test", modelID: "demo", time: { completed: 42 }, finish } : {}) },
    parts: [{ sessionID: "ses_test", messageID: id, type: "text", text }],
  });
  const body = JSON.stringify({ info: { id: "ses_test", directory: cwd }, messages: [
    message("u", "user", task), message("t", "assistant", "intermediate", "tool-calls"),
    message("final", "assistant", output, "stop"),
  ] });
  assert.equal(read(body), output);
  rejectChanged(read, body, [[task, "wrong"], ["ses_test", "other"], ['"messageID":"final"', '"messageID":"t"'],
    ['"parentID":"u"', '"parentID":"v"'],
    ["stop", "length"], ["tool-calls", "stop"], ["demo", "other"]]);
});

test("agy accepts only one exact completed input and a later, completed model response", () => {
  const read = (s: string) => agy(s, task);
  const input = { type: "USER_INPUT", step_index: 2, status: "DONE", content: task };
  const body = lines(input, { type: "PLANNER_RESPONSE", step_index: 4, source: "MODEL", status: "DONE", content: output });
  assert.equal(read(body), output);
  rejectChanged(read, body, [[task, "wrong"], ["MODEL", "TOOL"], ["PLANNER_RESPONSE", "ERROR"],
    ['"step_index":4', '"step_index":1'], ['"source":"MODEL","status":"DONE"', '"source":"MODEL","status":"WORKING"']]);
  assert.throws(() => read(lines(input) + body));
  assert.throws(() => read(body + lines({ type: "TOOL_CALL", step_index: 5 })));
});
