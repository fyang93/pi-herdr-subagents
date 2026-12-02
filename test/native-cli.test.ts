import "./isolate.ts";
import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installNativeHooks, nativeLaunch, nativeSessionId, type NativeCli } from "../pi-extension/subagents/native-cli.ts";
import { readSubagentLoadout, writeSubagentLoadout } from "../pi-extension/subagents/session.ts";
import { codexPromptHash, codexReceipt, observeCodex } from "../pi-extension/subagents/codex-bridge.ts";

const hook = fileURLToPath(new URL("../pi-extension/subagents/native-cli.ts", import.meta.url));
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
  const runHook = (event: string, input: object, run = native.run) => execFileSync(process.execPath, [hook, kind, event], {
    env: { ...process.env, PI_SUBAGENT_NATIVE_BASE: base, PI_SUBAGENT_NATIVE_RUN: run },
    input: JSON.stringify(input), encoding: "utf8",
  }).trim();
  return { dir, configDir, base, native, loadout, runHook };
}

it("installs agy hooks idempotently and detects stale or disabled hooks", t => {
  const { dir, configDir, base, native } = fixture(t, "agy", true);
  const file = join(configDir, "hooks.json");
  const custom = { Stop: [{ type: "command", command: "existing-hook" }] };
  writeFileSync(file, JSON.stringify({ custom }));
  assert.throws(() => nativeLaunch(native, base), /Missing agy result hooks/);
  assert.equal(installNativeHooks(), file);
  const installed = readJson(file);
  assert.deepEqual(installed.custom, custom);
  const stale = readJson(file);
  const entry = stale["pi-herdr-subagents"].Stop[0];
  entry.command = entry.command.replace(/^'[^']+'/u, "'/old/node'");
  writeFileSync(file, JSON.stringify(stale));
  assert.throws(() => nativeLaunch(native, base), /Missing agy result hooks/);
  installNativeHooks();
  installNativeHooks();
  assert.deepEqual(readJson(file), installed);
  assert.deepEqual(nativeLaunch({ ...native, model: "cli-model" }, base, id).args, ["--conversation", id, "--model", "cli-model"]);
  assert.throws(() => nativeLaunch(native, base, undefined, dir), /hooks inside the agent's writable workspace/);
  const disabled = readJson(file);
  disabled["pi-herdr-subagents"].enabled = false;
  writeFileSync(file, JSON.stringify(disabled));
  assert.throws(() => nativeLaunch(native, base), /Missing agy result hooks/);
  writeFileSync(file, "invalid json");
  assert.throws(() => installNativeHooks(), SyntaxError);
  assert.equal(readFileSync(file, "utf8"), "invalid json");
});

it("launches and resumes Codex without installing hooks or changing its config", t => {
  const { dir, base, native } = fixture(t, "codex", true);
  const file = join(dir, "hooks.json");
  const existing = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "herdr-state session" }] }] } };
  writeFileSync(file, JSON.stringify(existing));
  const first = nativeLaunch(native, base);
  const resumed = nativeLaunch({ ...native, run: "another-run", model: "cli-model" }, base, id);
  assert.deepEqual(first.args, ["-c", "check_for_update_on_startup=false"]);
  assert.deepEqual(resumed.args, ["resume", id, ...first.args, "--model", "cli-model"]);
  assert.equal(resumed.env.PI_SUBAGENT_NATIVE_RUN, "another-run");
  assert.equal(resumed.env.CODEX_HOME, dir);
  assert.deepEqual(readJson(file), existing);
});

it("uses agy's real conversation id and returns only the current turn's final text when fully idle", t => {
  const { dir, base, runHook } = fixture(t, "agy", true);
  const logs = join(dir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcriptPath = join(logs, "transcript.jsonl");
  const full = join(logs, "transcript_full.jsonl");
  const data = { conversationId: id, transcriptPath };
  const planner = (content: string, status = "DONE") => ({ type: "PLANNER_RESPONSE", source: "MODEL", status, content });
  const input = { type: "USER_INPUT", content: "task" };
  const put = (file: string, steps: object[]) => writeFileSync(file, steps.map(step => JSON.stringify(step)).join("\n"));
  put(full, [planner("old reply"), input, planner("full reply"), planner("partial", "GENERATING")]);
  put(transcriptPath, [input, planner("truncated reply")]);
  assert.equal(runHook("SessionStart", data), "{}");
  assert.equal(nativeSessionId(base), id);
  assert.equal(runHook("Stop", { ...data, fullyIdle: false }), '{"decision":"stop"}');
  assert.equal(existsSync(base + ".exit"), false);
  runHook("Stop", { ...data, fullyIdle: true, conversationId: other });
  runHook("Stop", { ...data, fullyIdle: true }, "stale-run");
  assert.equal(existsSync(base + ".exit"), false, "other sessions and invocations cannot complete this run");
  runHook("Stop", { ...data, fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
  assert.deepEqual(readJson(base + ".exit"), { type: "done", summary: "full reply" });
  rmSync(base + ".exit");
  put(full, [planner("old reply"), input]);
  put(transcriptPath, [planner("old reply"), input]);
  runHook("Stop", { ...data, fullyIdle: true, terminationReason: "ERROR", error: "provider error" });
  assert.deepEqual(readJson(base + ".exit"), { type: "error", errorMessage: "provider error" });
});

it("rejects agy's unsupported config-directory override", t => {
  const { dir } = fixture(t, "agy", true);
  process.env.ANTIGRAVITY_CLI_CONFIG_DIR = join(dir, "elsewhere");
  assert.throws(() => installNativeHooks(), /does not change where agy reads hooks/);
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

it("refuses malformed native loadouts", t => {
  const { base, loadout } = fixture(t, "codex", true);
  for (const native of [null, { ...loadout.native, kind: "invalid" }, { ...loadout.native, autoExit: undefined }]) {
    writeFileSync(base + ".loadout.json", JSON.stringify({ ...loadout, native }));
    assert.equal(readSubagentLoadout(base), null);
  }
});
