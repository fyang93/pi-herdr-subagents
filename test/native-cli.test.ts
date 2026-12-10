import "./isolate.ts";
import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeLaunch } from "../pi-extension/subagents/native-cli.ts";
import { observeAgy, prepareAgyRun, waitForAgyInput } from "../pi-extension/subagents/agy-observer.ts";
import { prepareChildLaunch } from "../pi-extension/subagents/child-launch.ts";
import { loadAgentDefaults } from "../pi-extension/subagents/agents.ts";
import { readSubagentLoadout, writeSubagentLoadout } from "../pi-extension/subagents/session-store.ts";
import {
  clearNativeInputState, codexDetached, codexPromptHash, codexReceipt, codexReceiptFor,
  nativeRunReady, nativeSessionId, recordCodexDetach, recordCodexReceipt, recordNativeSession, type NativeCli,
} from "../pi-extension/subagents/native-state.ts";
import { observeCodex } from "../pi-extension/subagents/codex-bridge.ts";

const id = "ccd0a168-da59-4cc1-89e2-5218333a3d27";
const other = "b83ec276-f30f-460d-a316-aed38aae0c84";
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function fixture(t: TestContext, kind: NativeCli, autoExit: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "native-cli-test-"));
  const base = join(dir, "child");
  const native = { kind, autoExit, run: "run-id", model: null };
  const loadout = { native, agent: null, toolAllowlist: null, systemPromptMode: null, identity: null, spawnable: null, cwd: dir, agentDir: null };
  writeSubagentLoadout(base, loadout);
  const key = kind === "codex" ? "CODEX_HOME" : "HOME";
  const previous = process.env[key], previousAgy = process.env.ANTIGRAVITY_CLI_CONFIG_DIR;
  process.env[key] = dir;
  if (kind === "agy") delete process.env.ANTIGRAVITY_CLI_CONFIG_DIR;
  const configDir = kind === "agy" ? join(dir, ".gemini", "config") : dir;
  mkdirSync(configDir, { recursive: true });
  t.after(() => {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    if (previousAgy === undefined) delete process.env.ANTIGRAVITY_CLI_CONFIG_DIR; else process.env.ANTIGRAVITY_CLI_CONFIG_DIR = previousAgy;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, configDir, base, native, loadout };
}

it("keeps native identity resumable but scopes readiness, detach and receipts to the matching run", t => {
  const { base, native } = fixture(t, "codex", true);
  const { run } = native;
  assert.equal(nativeRunReady(base, run), false);
  recordNativeSession(base, run, id);
  recordCodexDetach(base, run);
  recordCodexReceipt(base, run, { seq: 1, hash: codexPromptHash(" task \r\n"), accepted: null });
  assert.equal(nativeSessionId(base), id);
  assert.equal(nativeRunReady(base, run), true);
  assert.equal(codexDetached(base, run), true);
  assert.deepEqual(codexReceipt(base, run), { seq: 1, hash: codexPromptHash("task"), accepted: null });
  assert.equal(nativeRunReady(base, "next-run"), false);
  assert.equal(codexDetached(base, "next-run"), false);
  assert.equal(codexReceipt(base, "next-run"), undefined);
  clearNativeInputState(base);
  assert.equal(nativeSessionId(base), id, "cleanup must not erase the resumable ID");
  assert.equal(codexDetached(base, run), false);
  assert.equal(codexReceipt(base, run), undefined);
});

it("launches and resumes agy with a private log and never reads or updates hooks.json", t => {
  const { configDir, base, native } = fixture(t, "agy", true);
  const file = join(configDir, "hooks.json");
  writeFileSync(file, "opaque user config");
  const launch = nativeLaunch({ ...native, thinking: "minimal" }, base);
  const logPath = `${base}.agy-${native.run}.log`;
  assert.deepEqual(launch.args, ["--dangerously-skip-permissions", "--log-file", logPath]);
  assert.equal(statSync(logPath).mode & 0o777, 0o600);
  assert.equal(launch.env.PI_SUBAGENT_NATIVE_BASE, "", "disable any leftover legacy result hook for this pane");
  assert.deepEqual(nativeLaunch({ ...native, run: "resume", model: "cli-model", thinking: "high" }, base, id).args,
    ["--conversation", id, "--dangerously-skip-permissions", "--log-file", `${base}.agy-resume.log`, "--model", "cli-model", "--effort", "high"]);
  assert.equal(readFileSync(file, "utf8"), "opaque user config");
});

it("launches and resumes Codex without installing hooks or changing its config", t => {
  const { dir, base, native } = fixture(t, "codex", true);
  const file = join(dir, "hooks.json");
  const existing = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "herdr-state session" }] }] } };
  writeFileSync(file, JSON.stringify(existing));
  const first = nativeLaunch({ ...native, thinking: "high" }, base);
  const resumed = nativeLaunch({ ...native, run: "another-run", model: "cli-model", thinking: "high" }, base, id);
  assert.deepEqual(first.args, ["-c", "check_for_update_on_startup=false", "-c", "model_reasoning_effort=high"]);
  assert.deepEqual(resumed.args, ["resume", id, ...first.args, "--model", "cli-model"]);
  assert.deepEqual(nativeLaunch({ ...native, thinking: "max" }, base).args, ["-c", "check_for_update_on_startup=false"]);
  assert.equal(resumed.env.PI_SUBAGENT_NATIVE_RUN, "another-run");
  assert.equal(resumed.env.CODEX_HOME, dir);
  assert.deepEqual(readJson(file), existing);
});

it("observes only agy's exact resumed session, waits through tools and invalidates a stale answer on follow-up", async t => {
  const { dir, base, native } = fixture(t, "agy", false);
  const logs = join(dir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  const input = { type: "USER_INPUT", status: "DONE" };
  const reply = (content: string) => ({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content });
  const put = (...steps: object[]) => writeFileSync(transcript, steps.map((step, step_index) => JSON.stringify({ ...step, step_index })).join("\n"));
  put(input, reply("previous turn"));
  const launch = nativeLaunch(native, base, id);
  const observer = observeAgy(base, native.run, false)!;
  const logPath = launch.args[launch.args.indexOf("--log-file") + 1];
  assert.equal(logPath, observer.log);
  const log = (text: string) => appendFileSync(logPath, `I1203 09:07:15.780427     819 conversation_manager.go:1234] ${text}\n`);
  const prompt = () => log(`Forwarding user message to conversation ${id} (items=1, media=0)`);
  const reports: string[][] = [];
  const report = async (pane: string, session: string) => { reports.push([pane, session]); };
  const tick = (status: string, now: number) => observer.tick({ status, pane: "w1:p2", session: null }, report, now);

  log(`Streaming conversation ${id}`);
  prompt();
  await tick("done", 0);
  await tick("done", 1000);
  assert.deepEqual(reports, [["w1:p2", id]]);
  assert.equal(nativeSessionId(base), id);
  assert.equal(existsSync(base + ".answer"), false, "resume cannot return the previous turn");
  put(input, reply("previous turn"), input, reply("interim"), { type: "GENERIC", status: "DONE" });
  await tick("working", 2000);
  await tick("blocked", 3000);
  await tick("done", 4000);
  assert.equal(existsSync(base + ".answer"), false, "no answer after a tool without a later final response");
  put(input, reply("previous turn"), input, reply("interim"), { type: "GENERIC", status: "DONE" }, reply("final"));
  await tick("working", 5000);
  await tick("done", 6000);
  assert.equal(existsSync(base + ".answer"), false, "wait for a settled status");
  await tick("done", 7000);
  assert.deepEqual(readJson(base + ".answer"), { type: "done", summary: "final" });
  prompt();
  const adopted = observeAgy(base, native.run, false)!;
  await adopted.tick("exited", report, 8000);
  assert.equal(existsSync(base + ".answer"), false, "an accepted follow-up invalidates the old result even after a parent restart");
  log(`Streaming conversation ${other}`);
  await tick("done", 9000);
  assert.equal(observer.isReplaced(), true);
  assert.equal(nativeSessionId(base), id, "do not take over the user's replacement session");
});

it("observes only Codex's selected thread and clears the interactive answer on a new turn or interrupt", t => {
  const { base, native, loadout } = fixture(t, "codex", false);
  const observer = observeCodex(base, native.run);
  const request = (msg: object) => observer.request(JSON.stringify(msg));
  const response = (msg: object) => observer.response(JSON.stringify(msg));
  const event = (method: string, params: object, threadId = id) => response({ method, params: { threadId, ...params } });
  request({ id: 0, method: "thread/start" });
  response({ id: 0, result: { thread: { id } } });
  assert.equal(nativeSessionId(base), id);
  request({ id: 1, method: "thread/start", params: { ephemeral: true } });
  response({ id: 1, result: { thread: { id: other } } });
  assert.equal(existsSync(base + ".codex-detached"), false);
  request({ id: 2, method: "turn/start", params: { threadId: id, input: [{ type: "text", text: "hi\nthere" }] } });
  response({ id: 2, result: { turn: { id: "one", status: "inProgress" } } });
  assert.deepEqual(codexReceipt(base, native.run), { seq: 1, hash: codexPromptHash("hi\r\nthere"), accepted: true });
  const agent = (text: string, phase: string) => ({ turnId: "one", item: { type: "agentMessage", text, phase } });
  event("item/completed", agent("partial", "commentary"));
  event("item/completed", agent("Tests passed.", "final_answer"));
  event("item/completed", agent("other thread", "final_answer"), other);
  event("turn/completed", { turn: { id: "one", status: "completed" } }, other);
  assert.equal(existsSync(base + ".answer"), false);
  event("turn/completed", { turn: { id: "one", status: "completed" } });
  assert.equal(existsSync(base + ".exit"), false);
  assert.deepEqual(readJson(base + ".answer"), { type: "done", summary: "Tests passed." });
  event("turn/started", { turn: { id: "two" } });
  assert.equal(existsSync(base + ".answer"), false);
  event("turn/completed", { turn: { id: "two", status: "interrupted" } });
  assert.equal(existsSync(base + ".paused"), true);
  event("turn/started", { turn: { id: "three" } });
  assert.equal(existsSync(base + ".paused"), false);
  writeSubagentLoadout(base, { ...loadout, native: { ...native, run: "resumed", autoExit: true } });
  event("turn/completed", { turn: { id: "three", status: "failed", error: { message: "stale" } } });
  assert.equal(existsSync(base + ".exit"), false);
  assert.equal(existsSync(base + ".answer"), false);
  const resumed = observeCodex(base, "resumed", id);
  resumed.request(JSON.stringify({ id: 1, method: "thread/resume" }));
  resumed.response(JSON.stringify({ id: 1, result: { thread: { id } } }));
  resumed.request(JSON.stringify({ id: 3, method: "turn/start", params: { threadId: id, input: [{ type: "text", text: "work" }] } }));
  resumed.response(JSON.stringify({ method: "turn/started", params: { threadId: id, turn: { id: "four" } } }));
  resumed.response(JSON.stringify({ method: "turn/completed", params: { threadId: id, turn: { id: "four", status: "failed", error: { message: "provider error" } } } }));
  resumed.response(JSON.stringify({ id: 3, result: { turn: { id: "four", status: "inProgress" } } }));
  assert.deepEqual(readJson(base + ".exit"), { type: "error", errorMessage: "provider error" }, "late RPC acknowledgment cannot erase a completed turn");
  resumed.request(JSON.stringify({ id: 2, method: "thread/fork" }));
  resumed.response(JSON.stringify({ id: 2, result: { thread: { id: other } } }));
  assert.equal(readFileSync(base + ".codex-detached", "utf8"), "resumed");
  assert.equal(nativeSessionId(base), id);
});

it("keeps Codex TUI steer retries provisional but recognizes a definite rejection", t => {
  const { base, native } = fixture(t, "codex", true);
  const observer = observeCodex(base, native.run);
  observer.request(JSON.stringify({ id: 0, method: "thread/start" }));
  observer.response(JSON.stringify({ id: 0, result: { thread: { id } } }));
  const text = "a queued follow-up";
  const input = [{ type: "text", text }];
  const cases = [
    { message: "no active turn to steer" },
    { message: "expected active turn id `old` but found `new`" },
    { message: "cannot steer a compact turn", data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } } },
    { message: "input must not be empty" },
  ];
  for (const [index, error] of cases.entries()) {
    const seq = index + 1;
    observer.request(JSON.stringify({ id: seq, method: "turn/steer", params: { threadId: id, input } }));
    observer.response(JSON.stringify({ id: seq, error }));
    assert.deepEqual(codexReceipt(base, native.run), { seq, hash: codexPromptHash(text), accepted: seq < 4 ? null : false });
  }
  observer.request(JSON.stringify({ id: 5, method: "turn/start", params: { threadId: id, input } }));
  observer.response(JSON.stringify({ id: 5, result: { turn: { id: "next", status: "inProgress" } } }));
  assert.equal(codexReceipt(base, native.run)?.accepted, true);
});

it("refuses malformed native loadouts", t => {
  const { base, loadout } = fixture(t, "codex", true);
  for (const native of [null, { ...loadout.native, kind: "invalid" }, { ...loadout.native, autoExit: undefined }]) {
    writeFileSync(base + ".loadout.json", JSON.stringify({ ...loadout, native }));
    assert.equal(readSubagentLoadout(base), null);
  }
});

it("holds agy's first prompt until its post-login setup, then proceeds after the timeout", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-input-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "run.log");
  writeFileSync(log, "I1203 20:42:54.431721     176 manager.go:1718] Reloading system slash commands\n");
  let done = false;
  const waiting = waitForAgyInput(log, undefined, 5000).then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(done, false);
  appendFileSync(log, "I1203 20:42:58.296823     210 manager.go:1813] SetCycleMode called: auto\n");
  await waiting;
  const started = Date.now();
  await waitForAgyInput(join(dir, "missing.log"), undefined, 300);
  assert.ok(Date.now() - started >= 300);
});

it("appends profile args to every CLI's launch, unchanged and last", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-args-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  writeFileSync(join(dir, ".pi", "agents", "a.md"), "---\nname: a\nargs:\n  - -c\n  - sandbox_mode=\"x y\"\n---\n");
  writeFileSync(join(dir, ".pi", "agents", "b.md"), "---\nname: b\nargs: --flag\n---\n");
  assert.deepEqual(loadAgentDefaults("a", dir)?.args, ["-c", 'sandbox_mode="x y"']);
  assert.deepEqual(loadAgentDefaults("b", dir)?.args, ["--flag"]);
  const args = ["--extra", "a b"];
  const base = { agent: "a", toolAllowlist: null, systemPromptMode: null, identity: null, spawnable: null, cwd: dir, agentDir: dir, args } as const;
  const launches = [
    await prepareChildLaunch("p", join(dir, "p"), dir, { ...base }, { kind: "spawn", autoExit: true }),
    await prepareChildLaunch("c", join(dir, "c"), dir, { ...base, claude: { session: id, model: null } }, { kind: "spawn", autoExit: true }),
    await prepareChildLaunch("x", join(dir, "x"), dir, { ...base, native: { kind: "codex", model: null, run: "r", autoExit: true } }, { kind: "spawn", autoExit: true }),
    await prepareChildLaunch("g", join(dir, "g"), dir, { ...base, native: { kind: "agy", model: null, run: "r", autoExit: true } }, { kind: "spawn", autoExit: true }),
  ];
  for (const launch of launches) assert.deepEqual(launch.args.slice(-2), args, launch.kind);
});

it("completes agy runs whose transcript exceeds 1 MiB, handles chunk-straddling UTF-8, resumes accurately, and handles > 4 MiB logs", async t => {
  const { dir, base } = fixture(t, "agy", true);
  const logs = join(dir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  const run = "large-run";
  const logPath = prepareAgyRun(base, run);
  const header = "I1203 09:07:15.780427     819 conversation_manager.go:1234] ";
  // Include > 4 MiB of filler log noise plus an overlong line (> 8 KiB) before the real protocol lines.
  const filler = `${header}${"n".repeat(120)}\n`.repeat(30_000) + `${header}${"z".repeat(16 * 1024)}\n`;
  writeFileSync(logPath, `${filler}${header}Streaming conversation ${id}\n${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  assert.ok(statSync(logPath).size > 4 * 1024 * 1024);

  const utf8Answer = `${"汉".repeat(25_000)}🎉 final answer`;
  const steps = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "first prompt" },
    ...Array.from({ length: 18 }, () => ({ type: "GENERIC", source: "MODEL", status: "DONE", content: "x".repeat(64 * 1024) })),
    { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: utf8Answer },
  ];
  const serialized = steps.map((step, step_index) => JSON.stringify({ ...step, step_index })).join("\n") + "\n";
  assert.ok(Buffer.byteLength(serialized) > 1024 * 1024);
  writeFileSync(transcript, serialized);

  const observer = observeAgy(base, run, true)!;
  const pane = { status: "idle", session: id, pane: "w1:p2" };
  for (const now of [0, 1000, 2000]) {
    assert.equal(await observer.tick(pane, () => { throw new Error("session is already registered"); }, now), undefined);
  }
  assert.equal(existsSync(`${base}.native-ready`), true);
  assert.equal(existsSync(`${base}.agy-result.json`), true);
  assert.equal(existsSync(`${base}.exit`), true);
  assert.equal(observer.holdExit(), false);
  assert.deepEqual(readJson(`${base}.exit`), { type: "done", summary: utf8Answer });

  // Follow-up turn appended after the > 1 MiB transcript should settle cleanly via incremental scanning.
  appendFileSync(logPath, `${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  await observer.tick(pane, async () => {}, 3000);
  assert.equal(existsSync(`${base}.exit`), false);
  appendFileSync(transcript, [
    JSON.stringify({ step_index: steps.length, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "follow-up" }),
    JSON.stringify({ step_index: steps.length + 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "second answer" }),
  ].join("\n") + "\n");
  await observer.tick(pane, async () => {}, 4000);
  await observer.tick(pane, async () => {}, 5000);
  assert.deepEqual(readJson(`${base}.exit`), { type: "done", summary: "second answer" });
  assert.equal(observer.holdExit(), false);

  // Resuming from the large transcript sets `after` to the true last step index.
  rmSync(`${base}.exit`, { force: true });
  rmSync(`${base}.agy-result.json`, { force: true });
  const resumedRun = "resumed-large";
  const resumedLog = prepareAgyRun(base, resumedRun, id);
  writeFileSync(resumedLog, `${header}Streaming conversation ${id}\n${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  const resumed = observeAgy(base, resumedRun, true)!;
  await resumed.tick(pane, async () => {}, 0);
  await resumed.tick(pane, async () => {}, 1000);
  assert.equal(existsSync(`${base}.exit`), false, "resumed run must not complete on the prior > 1 MiB turn");
  appendFileSync(transcript, [
    JSON.stringify({ step_index: steps.length + 2, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "resumed prompt" }),
    JSON.stringify({ step_index: steps.length + 3, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "resumed answer" }),
  ].join("\n") + "\n");
  await resumed.tick(pane, async () => {}, 2000);
  await resumed.tick(pane, async () => {}, 3000);
  assert.deepEqual(readJson(`${base}.exit`), { type: "done", summary: "resumed answer" });
});

it("recovers from transient partial agy transcript writes and reports persistent unreadable transcripts", async t => {
  const { dir, base } = fixture(t, "agy", true);
  const logs = join(dir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  const run = "error-run";
  const logPath = prepareAgyRun(base, run);
  const header = "I1203 09:07:15.780427     819 conversation_manager.go:1234] ";
  writeFileSync(logPath, `${header}Streaming conversation ${id}\n${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  const observer = observeAgy(base, run, true)!;
  const pane = { status: "idle", session: id, pane: "w1:p2" };

  // A transient partial write resolves on the next tick once the line completes.
  const line0 = JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hi" }) + "\n";
  const line1 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "ok" }) + "\n";
  writeFileSync(transcript, line0 + line1.slice(0, 20));
  assert.equal(await observer.tick(pane, async () => {}, 0), undefined);
  assert.equal(await observer.tick(pane, async () => {}, 1000), undefined);
  writeFileSync(transcript, line0 + line1);
  assert.equal(await observer.tick(pane, async () => {}, 2000), undefined);
  assert.equal(await observer.tick(pane, async () => {}, 3000), undefined);
  assert.deepEqual(readJson(`${base}.exit`), { type: "done", summary: "ok" });

  // A sustained malformed transcript surfaces an error instead of waiting forever.
  appendFileSync(logPath, `${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  writeFileSync(transcript, '{"not":"a step"}\n');
  assert.equal(await observer.tick(pane, async () => {}, 4000), undefined);
  assert.equal(await observer.tick(pane, async () => {}, 6000), undefined);
  const err = await observer.tick(pane, async () => {}, 7000);
  assert.match(err ?? "", /Could not read agy transcript.*Unknown agy transcript format.*pane was left open/);
});

it("handles in-place agy transcript updates when a USER_INPUT transitions from RUNNING to DONE", async t => {
  const { dir, base } = fixture(t, "agy", true);
  const logs = join(dir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  const run = "inplace-run";
  const logPath = prepareAgyRun(base, run);
  const header = "I1203 09:07:15.780427     819 conversation_manager.go:1234] ";
  writeFileSync(logPath, `${header}Streaming conversation ${id}\n${header}Forwarding user message to conversation ${id} (items=1, media=0)\n`);
  const observer = observeAgy(base, run, true)!;
  const pane = { status: "idle", session: id, pane: "w1:p2" };

  writeFileSync(transcript, JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "RUNNING", content: "hi" }) + "\n");
  await observer.tick(pane, async () => {}, 0);
  assert.equal(existsSync(`${base}.exit`), false);
  writeFileSync(transcript, [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hi" }),
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "done" }),
  ].join("\n") + "\n");
  await observer.tick(pane, async () => {}, 1000);
  await observer.tick(pane, async () => {}, 2000);
  assert.deepEqual(readJson(`${base}.exit`), { type: "done", summary: "done" });
});

it("retains recent Codex receipts so a later unrelated submission cannot hide an earlier prompt's acceptance", t => {
  const { base, native } = fixture(t, "codex", true);
  const h1 = codexPromptHash("first prompt");
  const h2 = codexPromptHash("second prompt");
  recordCodexReceipt(base, native.run, { seq: 1, hash: h1, accepted: null });
  recordCodexReceipt(base, native.run, { seq: 2, hash: h1, accepted: true });
  recordCodexReceipt(base, native.run, { seq: 3, hash: h2, accepted: true });
  assert.deepEqual(codexReceipt(base, native.run), { seq: 3, hash: h2, accepted: true });
  assert.deepEqual(codexReceiptFor(base, native.run, h1, 0), { seq: 2, hash: h1, accepted: true });
  assert.equal(codexReceiptFor(base, native.run, h1, 2), undefined);
});
