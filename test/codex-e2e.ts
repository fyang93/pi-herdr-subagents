// Opt-in, from a Herdr pane with Codex already logged in: npm run test:codex
// Uses the real native TUI and model; only opens/closes its own background tabs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agentStatus, closePane, findSessionAgent, isHerdrAvailable, promptCodexAgent, readScreen, startAgent, waitForExit } from "../pi-extension/subagents/herdr.ts";
import { nativeSessionId } from "../pi-extension/subagents/native-state.ts";
import { nativeLaunch } from "../pi-extension/subagents/native-cli.ts";
import { writeSubagentLoadout } from "../pi-extension/subagents/session-store.ts";

assert.ok(isHerdrAvailable(), "Run this test inside a Herdr pane.");
const dir = mkdtempSync(join(tmpdir(), "codex-e2e-"));
const cwd = process.cwd(), base = join(dir, "child");
const name = `codex-e2e-${process.pid}`;
let started: Awaited<ReturnType<typeof startAgent>> | undefined;
const controller = new AbortController();

async function wait<T>(get: () => T | Promise<T>, what: string) {
  const deadline = Date.now() + 45_000;
  do {
    const value = await get();
    if (value) return value;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${what}`);
}
const answer = () => {
  try { return JSON.parse(readFileSync(base + ".answer", "utf8")); }
  catch { return undefined; }
};
const start = async (autoExit: boolean, session?: string) => {
  const native = { kind: "codex" as const, model: process.env.CODEX_E2E_MODEL || null, autoExit, run: randomUUID() };
  writeSubagentLoadout(base, { native, agent: null, toolAllowlist: null, systemPromptMode: null, identity: null, spawnable: null, cwd, agentDir: null });
  return startAgent({ name, cwd, ...nativeLaunch(native, base, session) });
};
const watch = (session: string) => waitForExit(started!.agent, AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]), {
  interval: 250, sessionFile: base, session, exitGrace: 1000, useAnswerOnExit: true,
});
const ask = (text: string) => promptCodexAgent(started!.agent, base, text);

try {
  started = await start(false);
  const session = nativeSessionId(base);
  assert.ok(session);
  assert.equal((await findSessionAgent(session))?.agent, started.agent, "Herdr knows the native ID without a hook");
  await ask("\n\nReply with exactly CODEX_BRIDGE_TEST_A.\nDo not use tools.\n");
  assert.deepEqual(await wait(answer, "interactive answer"), { type: "done", summary: "CODEX_BRIDGE_TEST_A" });
  await ask("Reply with exactly CODEX_BRIDGE_TEST_B. Do not use tools.");
  await wait(() => answer()?.summary === "CODEX_BRIDGE_TEST_B", "live follow-up");
  await wait(async () => {
    const found = await agentStatus(started!.agent);
    return found && found !== "exited" && ["idle", "done"].includes(found.status);
  }, "TUI is ready to exit");
  execFileSync(process.env.HERDR_BIN_PATH || "herdr", ["agent", "send-keys", started.agent, "ctrl+d"]);
  assert.deepEqual(await watch(session), { reason: "done", exitCode: 0, summary: "CODEX_BRIDGE_TEST_B", preservePane: true });
  await closePane(started.surface);
  started = undefined;
  rmSync(base + ".answer", { force: true });
  started = await start(true, session);
  assert.equal(nativeSessionId(base), session);
  await ask("Which exact token did you reply with in your immediately preceding answer? Output the token only. Do not use tools.");
  assert.deepEqual(await watch(session), { reason: "done", exitCode: 0, summary: "CODEX_BRIDGE_TEST_B" });
  console.log("Codex TUI: hook-free startup, interactive result, live follow-up, exit, exact-ID resume, auto-exit receipt passed.");
} catch (error) {
  if (started) console.error((await readScreen(started.surface, 80).catch(() => "")).trim());
  throw error;
} finally {
  controller.abort();
  try { if (started) await closePane(started.surface); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
