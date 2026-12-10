import "./isolate.ts";
import { beforeEach, it, type TestContext } from "node:test";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codexPromptHash, recordCodexReceipt } from "../pi-extension/subagents/native-state.ts";
import { writeSubagentLoadout } from "../pi-extension/subagents/session-store.ts";

// A fake herdr CLI: logs argv (calls separated by RS, args by NUL), answers from files in its dir.
const dir = mkdtempSync(join(tmpdir(), "herdr-test-"));
const log = join(dir, "log");
const fake = join(dir, "herdr");
const reply = (name: string, body: unknown) => writeFileSync(join(dir, name), JSON.stringify(body));
writeFileSync(fake, `#!/usr/bin/env bash
printf '%s\\0' "$@" >> ${JSON.stringify(log)}; printf '\\036' >> ${JSON.stringify(log)}
case "$1 $2" in
  "pane current") echo '{"result":{"pane":{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1"}}}' ;;
  "pane list"|"pane layout"|"pane split") echo '{"error":{"code":"unexpected_layout","message":"must create a dedicated tab"}}' >&2; exit 1 ;;
  "tab create") [ -e ${JSON.stringify(join(dir, "tab_slow"))} ] && sleep 0.3
    n=$(cat ${JSON.stringify(join(dir, "tab_count"))}); n=$((n + 1)); echo "$n" > ${JSON.stringify(join(dir, "tab_count"))}
    printf '{"result":{"root_pane":{"pane_id":"w1:p%s"},"tab":{}}}\\n' "$n" ;;
  "agent list") [ -e ${JSON.stringify(join(dir, "list_fail"))} ] && { echo '{"error":{"code":"server_error","message":"down"}}' >&2; exit 1; }; cat ${JSON.stringify(join(dir, "list"))} 2>/dev/null || echo '{"result":{"agents":[{"name":"scout"}]}}' ;;
  "agent start") [ -e ${JSON.stringify(join(dir, "start_hang"))} ] && sleep 5; cat ${JSON.stringify(join(dir, "start"))}; [ -s ${JSON.stringify(join(dir, "start"))} ] && grep -q error ${JSON.stringify(join(dir, "start"))} && exit 1; true ;;
  "agent get") file=${JSON.stringify(join(dir, "agent"))}; [ -e "$file-$3" ] && file="$file-$3"; cat "$file"; grep -q error "$file" && exit 1; true ;;
  "pane close") [ -e ${JSON.stringify(join(dir, "close_fail"))} ] && { echo '{"error":{"code":"server_error","message":"busy"}}' >&2; exit 1; }; echo '{"result":{}}' ;;
  "pane process-info") busy=${JSON.stringify(join(dir, "shell_busy"))}; n=$(cat "$busy" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$busy"; echo '{"result":{"process_info":{"shell_pid":7,"foreground_processes":[{"pid":7},{"pid":8}]}}}'
    else echo '{"result":{"process_info":{"shell_pid":7,"foreground_processes":[{"pid":7}]}}}'; fi ;;
  "pane read") printf '{not json\\nlast line\\n' ;;
  "integration status") cat ${JSON.stringify(join(dir, "status"))} ;;
  *) echo '{"result":{}}' ;;
esac
`);
chmodSync(fake, 0o755);
Object.assign(process.env, { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: fake });
delete process.env.HERDR_SOCKET_PATH;
const herdr = await import("../pi-extension/subagents/herdr.ts");
const calls = () => readFileSync(log, "utf8").split("\x1e").filter(Boolean).map((line) => line.split("\0").slice(0, -1));
// Only tab creation is allowed: any layout/split command below makes the fixture fail.
const opening = () => calls().filter(c => c[0] === "tab" && c[1] === "create");
const launch = { name: "Scout", kind: "pi" as const, args: ["--session", "/s s.jsonl"], env: { PI_SUBAGENT_NAME: "Scout" }, cwd: "/repo" };
beforeEach(() => writeFileSync(join(dir, "tab_count"), "7"));

it("starts a named agent in its own unfocused tab with cwd and environment preserved", async () => {
  writeFileSync(log, "");
  writeFileSync(join(dir, "start"), "");
  assert.deepEqual(await herdr.startAgent(launch), { surface: "w1:p8", agent: "scout-2" });
  const made = calls();
  assert.deepEqual(made[0], ["pane", "current", "--current"]);
  assert.deepEqual(opening(), [["tab", "create", "--workspace", "w1", "--no-focus", "--label", "Scout", "--cwd", "/repo", "--env", "PI_SUBAGENT_NAME=Scout"]]);
  assert.deepEqual(made.at(-1), ["agent", "start", "scout-2", "--kind", "pi", "--pane", "w1:p8", "--timeout", "60000", "--", "--session", "/s s.jsonl"]);
  assert.equal(made.some(c => c[0] === "agent" && c[1] === "prompt"), false);
  assert.equal(made.some(c => c[0] === "pane" && ["split", "layout", "list"].includes(c[1])), false);
});

it("gives successive agents distinct tabs without inspecting or reusing existing panes", async () => {
  writeFileSync(log, "");
  writeFileSync(join(dir, "start"), "");
  const first = await herdr.startAgent(launch);
  const second = await herdr.startAgent(launch);
  assert.notEqual(first.surface, second.surface);
  assert.equal(opening().length, 2);
  assert.ok(opening().every(c => c.includes("--no-focus")));
  assert.equal(calls().some(c => c[0] === "pane" && ["split", "layout", "list"].includes(c[1])), false);
});

it("abandons a start on abort and closes the pane it opened", async () => {
  writeFileSync(join(dir, "start_hang"), "");
  writeFileSync(log, "");
  try {
    const controller = new AbortController();
    const started = herdr.startAgent(launch, controller.signal);
    while (!calls().some((c) => c[0] === "agent" && c[1] === "start")) await delay(10);
    controller.abort();
    await assert.rejects(started);
    assert.deepEqual(calls().at(-1), ["pane", "close", "w1:p8"]);
  } finally {
    rmSync(join(dir, "start_hang"));
  }
});

it("lets tab creation finish on abort, then closes its root pane", async () => {
  writeFileSync(join(dir, "tab_slow"), "");
  writeFileSync(log, "");
  try {
    const controller = new AbortController();
    const started = herdr.startAgent(launch, controller.signal);
    while (!calls().some((c) => c[0] === "tab" && c[1] === "create")) await delay(10);
    controller.abort(); // herdr may already have created the pane
    await assert.rejects(started);
    assert.deepEqual(calls().at(-1), ["pane", "close", "w1:p8"]);
    assert.equal(calls().some((c) => c[0] === "agent" && c[1] === "start"), false);
  } finally {
    rmSync(join(dir, "tab_slow"));
  }
});

it("queues only tab creation: a slow start does not hold up the next launch", async () => {
  writeFileSync(join(dir, "start_hang"), "");
  writeFileSync(log, "");
  const controller = new AbortController();
  try {
    const slow = herdr.startAgent(launch, controller.signal);
    while (!calls().some((c) => c[0] === "agent" && c[1] === "start")) await delay(10);
    const next = herdr.startAgent(launch, controller.signal);
    while (calls().filter((c) => c[0] === "tab" && c[1] === "create").length < 2) await delay(10);
    controller.abort();
    await Promise.allSettled([slow, next]);
  } finally {
    rmSync(join(dir, "start_hang"));
  }
});

it("retries closing a failed start's pane, and says when it stays open", async () => {
  reply("start", { error: { code: "agent_start_failed", message: "no pi" } });
  writeFileSync(join(dir, "close_fail"), "");
  writeFileSync(log, "");
  try {
    await assert.rejects(herdr.startAgent(launch), /herdr pane w1:p8 could not be closed/);
    assert.equal(calls().filter((c) => c[0] === "pane" && c[1] === "close").length, 3);
  } finally {
    rmSync(join(dir, "close_fail"));
    writeFileSync(join(dir, "start"), "");
  }
});

it("refuses a pi argument with a line break before opening a pane, as herdr would", async () => {
  writeFileSync(log, "");
  await assert.rejects(herdr.startAgent({ ...launch, args: ["--append-system-prompt", "line 1\nline 2"] }), /spans lines/);
  assert.deepEqual(calls(), [], "no pane was opened");
});

it("finds the live agent running a pi session file or a Claude session id", async () => {
  const session = (value: string, kind = "path") => ({ agent: "pi", kind, source: "herdr:pi", value });
  reply("list", { result: { agents: [
    { agent: "pi", agent_session: session("/s/a.jsonl"), pane_id: "w1:p3" },            // unnamed: not ours
    { agent: "pi", name: "worker", agent_session: session("/s/x/../a.jsonl"), pane_id: "w1:p4" },
    { agent: "claude", name: "reviewer", agent_session: session("c0ffee", "id"), pane_id: "w1:p5" },
  ] } });
  try {
    assert.deepEqual(await herdr.findSessionAgent("/s/a.jsonl"), { agent: "worker", pane: "w1:p4" });
    assert.deepEqual(await herdr.findSessionAgent("c0ffee"), { agent: "reviewer", pane: "w1:p5" });
    assert.equal(await herdr.findSessionAgent("/s/b.jsonl"), null);
  } finally {
    rmSync(join(dir, "list"));
  }
});

it("closes the pane on every start failure, explaining one that never became ready", async () => {
  let pane = 8;
  for (const [code, expected] of [["agent_not_ready", /startup dialog in \/repo/], ["agent_start_failed", /agent_start_failed/]] as const) {
    reply("start", { error: { code, message: "no" } });
    writeFileSync(log, "");
    await assert.rejects(herdr.startAgent(launch), expected);
    assert.deepEqual(calls().at(-1), ["pane", "close", `w1:p${pane++}`]);
  }
  writeFileSync(join(dir, "start"), "");
});

it("picks another name once when a parallel start took it, and keeps the pane's output when pi fails to start", async () => {
  reply("start", { error: { code: "agent_name_taken", message: "taken" } });
  writeFileSync(log, "");
  await assert.rejects(herdr.startAgent(launch), (error: any) => /agent_name_taken/.test(error.message) && /last line/.test(error.message));
  assert.equal(calls().filter((c) => c[0] === "agent" && c[1] === "start").length, 2, "one retry, not more");
  reply("start", { error: { code: "timeout", message: "timed out" } });
  await assert.rejects(herdr.startAgent(launch), /timeout[\s\S]*Last output in the pane:\n\{not json\nlast line/);
  writeFileSync(join(dir, "start"), "");
});

it("starts pi only once the new pane's shell is at its prompt", async () => {
  writeFileSync(join(dir, "start"), "");
  writeFileSync(join(dir, "shell_busy"), "3");  // still running its startup
  writeFileSync(log, "");
  await herdr.startAgent(launch);
  const made = calls().map(c => c.slice(0, 2).join(" "));
  assert.equal(made.filter(c => c === "pane process-info").length, 5, "three busy, then idle twice");
  assert.ok(made.lastIndexOf("pane process-info") < made.indexOf("agent start"));
  rmSync(join(dir, "shell_busy"));
});

it("closes the pane when listing agents fails after it was created", async () => {
  writeFileSync(join(dir, "start"), "");
  writeFileSync(join(dir, "list_fail"), "");
  writeFileSync(log, "");
  await assert.rejects(herdr.startAgent(launch), /server_error/);
  assert.deepEqual(calls().at(-1), ["pane", "close", "w1:p8"]);
  rmSync(join(dir, "list_fail"));
});

it("derives herdr agent names", () => {
  assert.equal(herdr.agentName("Scout: auth middleware", new Set()), "scout-auth-middleware");
  assert.equal(herdr.agentName("42", new Set()), "subagent");
  assert.equal(herdr.agentName("a".repeat(40), new Set()).length, 28);
});

it("reads raw pane text", async () => {
  assert.equal(await herdr.readScreen("w1:p9", 5), "{not json\nlast line");
});

it("decodes a quit marker as an early end", () => {
  assert.deepEqual(herdr.interpretExitSidecar({ type: "quit" }), { reason: "quit", exitCode: 1 });
});

it("follows the agent by name across pane moves, finishes on the exit marker, and calls an agent gone twice without one interrupted", async () => {
  const session = join(dir, "child.jsonl");
  const identity = { kind: "path", value: session };
  reply("agent", { result: { agent: { name: "scout", pane_id: "w1:p9", agent_status: "working", agent_session: identity } } });
  writeFileSync(`${session}.exit`, JSON.stringify({ type: "error", errorMessage: "overloaded" }));
  const signal = new AbortController().signal;
  // The marker is the result, but pi has exited only once herdr no longer lists it.
  let settled = false;
  const first = herdr.waitForExit("scout", signal, { interval: 1, sessionFile: session });
  first.then(() => { settled = true; });
  await delay(30);
  assert.equal(settled, false, "other extensions may still be shutting down");
  reply("agent", { error: { code: "agent_not_found", message: "gone" } });
  assert.deepEqual(await first, { reason: "error", exitCode: 1, errorMessage: "overloaded" });
  reply("agent", { result: { agent: { name: "scout", pane_id: "w1:p9", agent_status: "working", agent_session: identity } } });
  // An agent herdr keeps listing is given up on after the grace period.
  assert.deepEqual(await herdr.waitForExit("scout", signal, { interval: 1, sessionFile: session, exitGrace: 20 }),
    { reason: "error", exitCode: 1, errorMessage: "overloaded" });
  assert.equal(existsSync(`${session}.exit`), true, "the caller consumes the marker once the result is delivered");
  rmSync(`${session}.exit`);

  const seen: unknown[] = [];
  let ticks = 0;
  writeFileSync(log, "");
  const done = herdr.waitForExit("scout", signal, { interval: 1, sessionFile: session, exitGrace: 0, onTick(status, pane) {
    seen.push([status, pane]);
    // The user moves the pane to another workspace: same agent name, new pane id.
    if (++ticks === 1) reply("agent", { result: { agent: { name: "scout", pane_id: "w2:p1", agent_status: "working", agent_session: identity } } });
    if (ticks === 2) writeFileSync(`${session}.exit`, JSON.stringify({ type: "done" }));
  } });
  assert.deepEqual(await done, { reason: "done", exitCode: 0 });
  assert.deepEqual(seen, [["working", "w1:p9"], ["working", "w2:p1"]]);
  rmSync(`${session}.exit`);
  assert.deepEqual([...new Set(calls().map((c) => c.join(" ")))], ["agent get scout"], "status is read by agent name, never a pane id");

  reply("agent", { error: { code: "agent_not_found", message: "gone" } }); // pi exited: herdr dropped the name
  const gone = await herdr.waitForExit("scout", signal, { interval: 1, sessionFile: session });
  assert.equal(gone.reason, "interrupted");
});

it("treats a reused name with a different session as exited, without adopting or reporting its pane", async () => {
  const session = join(dir, "original.jsonl");
  reply("agent", { result: { agent: { pane_id: "w2:p7", agent_status: "blocked", agent_session: { kind: "path", value: join(dir, "replacement.jsonl") } } } });
  assert.equal((await herdr.agentStatus("scout") as any).session, join(dir, "replacement.jsonl"));
  const ticks: unknown[] = [];
  assert.equal((await herdr.waitForExit("scout", new AbortController().signal, {
    interval: 1, sessionFile: session, onTick: (...args) => ticks.push(args),
  })).reason, "interrupted");
  assert.deepEqual(ticks, []);
  // Resolved paths establish identity; a missing report is not a mismatch.
  for (const agent_session of [undefined, { kind: "path", value: join(dir, "sub") + "/../original.jsonl" }]) {
    reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working", agent_session } } });
    const result = await herdr.waitForExit("scout", new AbortController().signal, {
      interval: 1, sessionFile: session, exitGrace: 0, onTick: () => writeFileSync(session + ".exit", '{"type":"done"}'),
    });
    assert.equal(result.reason, "done");
    rmSync(session + ".exit");
  }
});

it("fails a native launch when no session identity arrives before the readiness deadline", async () => {
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "idle" } } });
  const result = await herdr.waitForExit("scout", new AbortController().signal, {
    interval: 1, sessionFile: join(dir, "missing-native-id"), session: () => undefined, identityTimeout: 15,
  });
  assert.equal(result.reason, "error");
  assert.match(result.errorMessage!, /did not report a session ID/);
});

it("keeps an unrecognized agy pane open at the identity deadline", async () => {
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "idle" } } });
  const result = await herdr.waitForExit("agy", AbortSignal.timeout(1000), {
    interval: 1, sessionFile: join(dir, "missing-agy-id"), session: () => undefined,
    identityTimeout: 40, observe: () => {},
  });
  assert.equal(result.reason, "error");
  assert.equal(result.preservePane, true);
  assert.match(result.errorMessage!, /Could not identify agy session/);
});

it("waits through a provisional Codex receipt and never resends an unconfirmed message", async () => {
  const base = join(dir, "codex-input"), run = "native-run";
  const text = "Next task", hash = codexPromptHash(text);
  writeSubagentLoadout(base, {
    native: { kind: "codex", run, autoExit: true, model: null },
    agent: null, toolAllowlist: null, systemPromptMode: null, identity: null, spawnable: null, cwd: dir, agentDir: null,
  });
  const receipt = (seq: number, accepted: boolean | null, otherHash = hash) =>
    writeFileSync(base + ".codex-input", JSON.stringify({ run, seq, hash: otherHash, accepted }));
  const sends = () => calls().filter(c => c[0] === "agent" && c[1] === "prompt");
  writeFileSync(log, "");
  receipt(1, true); // An earlier submission of the same text is not an acknowledgment.
  let finished = false;
  const confirmation = herdr.promptCodexAgent("coder", base, text, AbortSignal.timeout(3000)).then(result => {
    finished = true;
    return result;
  });
  receipt(2, null);
  await delay(150);
  assert.equal(finished, false);
  receipt(3, true);
  assert.equal(await confirmation, undefined);
  assert.equal(sends().length, 1);

  const controller = new AbortController();
  const submitted = herdr.promptCodexAgent("coder", base, text, controller.signal);
  for (let i = 0; sends().length < 2 && i < 100; i++) await delay(10);
  assert.equal(sends().length, 2);
  receipt(4, null);
  controller.abort();
  const pending = await submitted;
  if (typeof pending !== "function") assert.fail("aborted wait must retain the submitted message's receipt guard");
  assert.ok(pending());
  receipt(5, true);
  assert.equal(pending(), false);
  receipt(6, true, "unrelated");
  assert.equal(pending(), false, "a later unrelated receipt cannot revive a settled submission");
  // Even if another receipt is recorded before the pending guard is polled, the retained history settles it.
  const controller2 = new AbortController();
  const submitted2 = herdr.promptCodexAgent("coder", base, text, controller2.signal);
  for (let i = 0; sends().length < 3 && i < 100; i++) await delay(10);
  recordCodexReceipt(base, run, { seq: 7, hash, accepted: null });
  controller2.abort();
  const pending2 = await submitted2;
  if (typeof pending2 !== "function") assert.fail("aborted wait must retain the submitted message's receipt guard");
  assert.equal(pending2(), true);
  recordCodexReceipt(base, run, { seq: 8, hash, accepted: true });
  recordCodexReceipt(base, run, { seq: 9, hash: "another-message", accepted: true });
  assert.equal(pending2(), false, "a subsequent receipt for another message must not wedge pending()");
  assert.equal(sends().length, 3, "only the TUI may retry delivery");
});

it("does not close Codex on a completion revoked while a follow-up is being accepted", async () => {
  const base = join(dir, "codex-follow-up");
  const file = base + ".exit";
  let sending = true, ticks = 0;
  writeFileSync(file, JSON.stringify({ type: "done", summary: "Previous turn" }));
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "idle" } } });
  try {
    const result = await herdr.waitForExit("scout", AbortSignal.timeout(3000), {
      interval: 1, exitGrace: 0, sessionFile: base, holdExit: () => sending,
      onTick() {
        if (++ticks === 2) { rmSync(file); sending = false; }
        if (ticks === 3) writeFileSync(file, JSON.stringify({ type: "done", summary: "Follow-up" }));
      },
    });
    assert.equal(result.summary, "Follow-up");
  } finally { rmSync(file, { force: true }); }
});

it("learns a native ID after launch and returns a cached answer only after the CLI exits", async () => {
  const base = join(dir, "native-child");
  const signal = new AbortController().signal;
  const identity = { kind: "id", value: "native-id" };
  const active = (value: string) => reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "idle", agent_session: { ...identity, value } } } });
  writeFileSync(base + ".answer", JSON.stringify({ type: "done", summary: "Native answer" }));
  active(identity.value);
  let session: string | undefined;
  const baseOptions = { interval: 1, sessionFile: base, session: () => session, useAnswerOnExit: true };
  try {
    const result = await herdr.waitForExit("scout", signal, { ...baseOptions, onTick() {
      session = identity.value;
      reply("agent", { error: { code: "agent_not_found", message: "gone" } });
    } });
    assert.deepEqual(result, { reason: "done", exitCode: 0, summary: "Native answer", preservePane: true });
    active("different-native-id");
    const replaced = await herdr.waitForExit("scout", signal, baseOptions);
    assert.equal(replaced.reason, "interrupted");
    assert.equal(replaced.preservePane, true);
  } finally {
    rmSync(base + ".answer");
  }
});

it("preserves the pane and original result when a completed session is replaced, even with no exit grace", async () => {
  const session = join(dir, "completed-original.jsonl");
  writeFileSync(session + ".exit", JSON.stringify({ type: "done", summary: "Original answer" }));
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working", agent_session: { kind: "path", value: join(dir, "replacement.jsonl") } } } });
  try {
    for (const exitGrace of [0, 30_000]) {
      const ticks: unknown[] = [];
      const result = await herdr.waitForExit("scout", new AbortController().signal, {
        interval: 1, sessionFile: session, exitGrace, onTick: (...args) => ticks.push(args),
      });
      assert.deepEqual(result, { reason: "done", exitCode: 0, summary: "Original answer", preservePane: true });
      assert.deepEqual(ticks, [], "never adopt the replacement");
    }
  } finally {
    rmSync(session + ".exit");
  }
});

async function fakeEvents(t: TestContext) {
  const path = join(dir, "events.sock");
  const requests: any[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.trim());
      buffer = "";
      requests.push(request);
      socket.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n");
      server.emit("subscription", socket);
    });
  });
  server.listen(path);
  await once(server, "listening");
  process.env.HERDR_SOCKET_PATH = path;
  t.after(async () => {
    delete process.env.HERDR_SOCKET_PATH;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { server, requests, sockets, subscribed: () => once(server, "subscription").then(([socket]) => socket as Socket) };
}

it("subscribes each watcher to its own pane, parses split/coalesced event lines, and checks only on events", { timeout: 5000 }, async t => {
  const events = await fakeEvents(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const session = join(dir, "event-child.jsonl");
  const otherSession = join(dir, "other-child.jsonl");
  const identity = { kind: "path", value: session };
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working", agent_session: identity } } });
  reply("agent-other", { result: { agent: { pane_id: "w1:p8", agent_status: "idle", agent_session: { kind: "path", value: otherSession } } } });
  t.after(() => rmSync(join(dir, "agent-other"), { force: true }));
  const seen: unknown[] = [];
  let blocked!: () => void;
  const statusChanged = new Promise<void>(resolve => { blocked = resolve; });
  const subscribed = events.subscribed();
  const main = herdr.waitForExit("scout", controller.signal, { interval: 20, sessionFile: session, exitGrace: 0, onTick(status, pane) {
    seen.push([status, pane]);
    if (status === "blocked") blocked();
  } });
  const socket = await subscribed;
  const otherSubscribed = events.subscribed();
  const other = herdr.waitForExit("other", controller.signal, { interval: 20, sessionFile: otherSession, exitGrace: 0 });
  await otherSubscribed;
  await delay(80); // let the first checks finish
  assert.deepEqual(events.requests.map(r => r.params.subscriptions[0].pane_id).sort(), ["w1:p8", "w1:p9"]);
  assert.deepEqual(events.requests[0].params.subscriptions.slice(1), [{ type: "pane.closed" }, { type: "pane.exited" }, { type: "pane.moved" }]);
  const gets = () => calls().filter(c => c[0] === "agent" && c[1] === "get" && c[2] === "scout").length;
  const before = gets();
  await delay(80);
  assert.equal(gets(), before, "a healthy subscription does not poll");
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "blocked", agent_session: identity } } });
  const line = JSON.stringify({ event: "pane_agent_status_changed", data: { pane_id: "w1:p9", agent_status: "blocked" } }) + "\n";
  socket.write(line.slice(0, 35));
  socket.write(line.slice(35) + JSON.stringify({ event: "pane_agent_status_changed", data: { pane_id: "unrelated", agent_status: "done" } }) + "\n");
  await statusChanged;
  await delay(60);
  assert.equal(gets(), before + 1, "one event, one check; other panes' events are ignored");
  assert.deepEqual(seen.at(-1), ["blocked", "w1:p9"]);
  writeFileSync(`${otherSession}.exit`, JSON.stringify({ type: "done" }));
  assert.equal((await other).reason, "done");
  rmSync(`${otherSession}.exit`);
  writeFileSync(`${session}.exit`, JSON.stringify({ type: "error", errorMessage: "provider failed" }));
  socket.write(JSON.stringify({ event: "pane_exited", data: { pane_id: "w1:p9" } }) + "\n");
  assert.deepEqual(await main, { reason: "error", exitCode: 1, errorMessage: "provider failed" });
  rmSync(`${session}.exit`);
  await delay(20);
  assert.equal(events.sockets.size, 0, "each watcher closes its socket when done");
});

it("reconciles on events_lost and disconnect, polls while unavailable, and tears down on abort", { timeout: 5000 }, async t => {
  const events = await fakeEvents(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working" } } });
  const changes = new Map<unknown, () => void>();
  const status = (value: unknown) => new Promise<void>(resolve => changes.set(value, resolve));
  const subscribed = events.subscribed();
  const done = herdr.waitForExit("scout", controller.signal, { interval: 20, onTick(value) { changes.get(value)?.(); } });
  const rejected = assert.rejects(done, /Aborted/);
  let socket = await subscribed;
  await delay(60);
  let changed = status("blocked");
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "blocked" } } });
  socket.write(JSON.stringify({ id: "subagents", error: { code: "events_lost", message: "lagged" } }) + "\n");
  await changed;
  changed = status("idle");
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "idle" } } });
  await changed; // fallback keeps today's polling until the socket reconnects
  socket = await events.subscribed();
  await delay(60);
  changed = status(null);
  reply("agent", { error: { code: "server_error", message: "unavailable" } });
  socket.destroy();
  await changed;
  controller.abort();
  await rejected;
  await delay(1100);
  assert.equal(events.requests.length, 2, "abort cancels the reconnect timer");
  assert.equal(events.sockets.size, 0);
});

it("a close event confirms interruption twice, but a late marker still wins", { timeout: 5000 }, async t => {
  const events = await fakeEvents(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const session = join(dir, "late-event.jsonl");
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working", agent_session: { kind: "path", value: session } } } });
  const subscribed = events.subscribed();
  const done = herdr.waitForExit("scout", controller.signal, { interval: 80, sessionFile: session, exitGrace: 0 });
  const socket = await subscribed;
  await delay(60);
  writeFileSync(log, "");
  reply("agent", { error: { code: "agent_not_found", message: "gone" } });
  socket.write(JSON.stringify({ event: "pane.closed", data: { pane_id: "w1:p9" } }) + "\n");
  await delay(40);
  assert.equal(calls().length, 1);
  writeFileSync(`${session}.exit`, JSON.stringify({ type: "quit" }));
  assert.deepEqual(await done, { reason: "quit", exitCode: 1 });
  assert.equal(calls().length, 2, "the late marker wins after rechecking session ownership");
  assert.equal((await herdr.waitForExit("scout", controller.signal, { interval: 20 })).reason, "interrupted");
});

it("refreshes subscriptions after a pane move and reconciles periodically even with a healthy socket", { timeout: 5000 }, async t => {
  const events = await fakeEvents(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working" } } });
  let changed!: () => void;
  const idle = new Promise<void>(resolve => { changed = resolve; });
  const subscribed = events.subscribed();
  const done = herdr.waitForExit("scout", controller.signal, { interval: 20, onTick(status) { if (status === "idle") changed(); } });
  const rejected = assert.rejects(done, /Aborted/);
  const socket = await subscribed;
  await delay(60);
  const moved = events.subscribed();
  reply("agent", { result: { agent: { pane_id: "w2:p1", agent_status: "working" } } });
  socket.write(JSON.stringify({ event: "pane_moved", data: {} }) + "\n");
  await moved;
  await delay(60);
  assert.deepEqual(events.requests.at(-1).params.subscriptions[0], { type: "pane.agent_status_changed", pane_id: "w2:p1" });
  reply("agent", { result: { agent: { pane_id: "w2:p1", agent_status: "idle" } } });
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 15_001);
  await idle; // no event: the safety reconcile alone finds the new status
  controller.abort();
  await rejected;
});

it("uses the original polling when the socket cannot connect", async t => {
  process.env.HERDR_SOCKET_PATH = join(dir, "missing.sock");
  t.after(() => { delete process.env.HERDR_SOCKET_PATH; });
  const session = join(dir, "fallback.jsonl");
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working", agent_session: { kind: "path", value: session } } } });
  let ticks = 0;
  const done = await herdr.waitForExit("scout", new AbortController().signal, { interval: 10, sessionFile: session, exitGrace: 0, onTick() {
    if (++ticks === 2) writeFileSync(`${session}.exit`, JSON.stringify({ type: "done" }));
  } });
  assert.equal(done.reason, "done");
  assert.equal(ticks, 2);
});

it("ignores invalid exit markers while live, and reports interruption once the agent exits", async () => {
  const session = join(dir, "invalid-exit.jsonl");
  const controller = new AbortController();
  writeFileSync(session + ".exit", '{"type":"unknown"}');
  reply("agent", { result: { agent: { pane_id: "w1:p9", agent_status: "working" } } });
  try {
    await assert.rejects(herdr.waitForExit("scout", controller.signal, {
      interval: 1, sessionFile: session, exitGrace: 0,
      onTick() { controller.abort(); },
    }), /Aborted/);
    reply("agent", { error: { code: "agent_not_found", message: "gone" } });
    const result = await herdr.waitForExit("scout", new AbortController().signal, {
      interval: 1, sessionFile: session, exitGrace: 0,
    });
    assert.equal(result.reason, "interrupted");
    assert.equal(result.exitCode, 1);
  } finally {
    controller.abort();
    rmSync(session + ".exit");
  }
});

it("finds where herdr installed the pi integration, so children elsewhere can load it", async () => {
  const installed = join(dir, "pi-config", "extensions", "herdr-agent-state.ts");
  mkdirSync(dirname(installed), { recursive: true });
  writeFileSync(installed, "");
  writeFileSync(join(dir, "status"), `pi: current (v9) (${installed})\nomp: not installed (/y)\n`);
  assert.equal(await herdr.ensurePiIntegration(), false);
  assert.equal(herdr.piIntegrationPath(), installed);
  rmSync(installed);
  assert.equal(herdr.piIntegrationPath(), null);
});

it("installs the pi integration only when it is not current", async () => {
  writeFileSync(join(dir, "status"), "pi: current (v9) (/x)\nomp: not installed (/y)\n");
  writeFileSync(log, "");
  assert.equal(await herdr.ensurePiIntegration(), false);
  writeFileSync(join(dir, "status"), "pi: not installed (/x)\n");
  assert.equal(await herdr.ensurePiIntegration(), true);
  assert.deepEqual(calls().slice(-2), [["integration", "install", "pi"], ["integration", "status"]], "then reads where it went");
  rmSync(dir, { recursive: true, force: true });
});
