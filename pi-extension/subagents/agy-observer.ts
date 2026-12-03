import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isNativeSessionId, recordNativeSession } from "./native-state.ts";
import { writeAtomicFile } from "./sidecar-file.ts";

const runLog = (base: string, run: string) => `${base}.agy-${run}.log`;
const statePath = (base: string) => `${base}.agy-start.json`;
interface RunStart { run: string; session?: string; after: number }
interface Step { step_index: number; type: string; source?: string; status?: string; content?: string }

/** Never follow links to arbitrary files or open pipes while polling. */
function readBounded(path: string, bytes: number, tail = false): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (!tail && stat.size > bytes)) throw new Error("Unsupported agy file");
    const start = tail ? Math.max(0, stat.size - bytes) : 0;
    const buffer = Buffer.alloc(stat.size - start);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start)).toString("utf8");
    return start ? text.slice(text.indexOf("\n") < 0 ? text.length : text.indexOf("\n") + 1) : text;
  } finally { closeSync(fd); }
}

function agySteps(id: string): Step[] {
  if (!isNativeSessionId(id)) throw new Error("Invalid agy session ID");
  const dir = join(realpathSync(homedir()), ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  try {
    if (realpathSync(dir) !== dir) throw new Error("Unexpected agy transcript directory");
    const lines = readBounded(join(dir, "transcript_full.jsonl"), 1024 * 1024, true).trim().split("\n");
    return lines.filter(Boolean).map(line => {
      const step = JSON.parse(line);
      if (!Number.isSafeInteger(step?.step_index) || typeof step.type !== "string") throw new Error("Unknown agy transcript format");
      return step as Step;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function prepareAgyRun(base: string, run: string, session?: string): string {
  if (!/^[\w-]+$/.test(run)) throw new Error("Invalid agy run ID");
  // A resumed pane must never report or auto-close on the previous turn.
  const after = session ? (agySteps(session).at(-1)?.step_index ?? -1) : -1;
  const log = runLog(base, run);
  writeFileSync(log, "", { flag: "wx", mode: 0o600 });
  try { writeAtomicFile(statePath(base), JSON.stringify({ run, session, after } satisfies RunStart)); }
  catch (error) { rmSync(log, { force: true }); throw error; }
  return log;
}

/** agy drops keystrokes typed before its post-login setup selects the cycle mode. */
const INPUT_READY = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ manager\.go:\d+\] SetCycleMode called: \S+$/m;

/** Wait until a fresh agy accepts input, judged from its private log; after `timeout`, proceed anyway. */
export async function waitForAgyInput(log: string, signal?: AbortSignal, timeout = 30_000): Promise<void> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try { if (INPUT_READY.test(readBounded(log, 4 * 1024 * 1024, true))) return; }
    catch { /* Not written yet. */ }
    await sleep(100, undefined, { signal });
  }
}

function readRun(base: string, run: string): RunStart | undefined {
  if (!/^[\w-]+$/.test(run)) return;
  try {
    const state = JSON.parse(readBounded(statePath(base), 4096));
    if (state?.run === run && Number.isSafeInteger(state.after) &&
        (state.session === undefined || isNativeSessionId(state.session))) return state;
  } catch { /* A pane launched by an older extension may still use its hook sidecars. */ }
}

/** Only these version-dependent records in the per-process log establish ownership and receipt. */
function logState(log: string, expected?: string) {
  let id = expected, active: string | undefined, submissions = 0, replaced = false;
  for (const line of log.split("\n").slice(0, -1)) {
    const streaming = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Streaming conversation (\S+)$/.exec(line)?.[1];
    if (isNativeSessionId(streaming)) {
      active = streaming;
      id ??= streaming;
      if (streaming !== id) replaced = true;
    } else if (/^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Stopping conversation stream$/.test(line)) {
      active = undefined;
    } else {
      const forwarded = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Forwarding user message to conversation (\S+) \(items=\d+, media=\d+\)$/.exec(line)?.[1];
      if (forwarded && forwarded === id && active === id) submissions++;
    }
  }
  return { id, active, submissions, replaced };
}

type AgyPane = { status: string; pane: string; session: string | null } | "exited" | null;

/** Collect only a new, settled turn from the exact stream owned by this launch. */
export function observeAgy(base: string, run: string, autoExit: boolean) {
  const start = readRun(base, run);
  if (!start) return;
  const log = runLog(base, run);
  const marker = `${base}${autoExit ? ".exit" : ".answer"}`;
  let reported: string | undefined, replaced = false, safeToClose = false;
  let unreadableSince: number | undefined;
  const receipt = `${base}.agy-result.json`;
  let candidate: { key: string; since: number } | undefined;
  let published: { run: string; submissions: number; key: string } | undefined;
  try {
    const data = JSON.parse(readBounded(receipt, 4096));
    if (data?.run === run && Number.isSafeInteger(data.submissions) && typeof data.key === "string") published = data;
  } catch { /* First observation of this run. */ }
  let submissions = published?.submissions ?? 0;
  return {
    log,
    isReplaced: () => replaced,
    holdExit: () => !safeToClose,
    async tick(pane: AgyPane, report: (pane: string, id: string) => Promise<void>, now = Date.now()) {
      safeToClose = false;
      let state: ReturnType<typeof logState>;
      try { state = logState(readBounded(log, 4 * 1024 * 1024), start.session); }
      catch {
        candidate = undefined;
        unreadableSince ??= now;
        if (reported && pane && pane !== "exited" && now - unreadableSince >= 3000) {
          return "Could no longer read the private agy log; the pane was left open.";
        }
        if (pane === "exited") rmSync(marker, { force: true });
        return;
      }
      unreadableSince = undefined;
      const { id, active } = state;
      if (state.submissions !== submissions) {
        submissions = state.submissions;
        candidate = undefined;
        rmSync(marker, { force: true });
        published = undefined;
      }
      if (state.replaced) { replaced = true; return; }
      if (!id || active !== id || !pane || pane === "exited") return;
      if (pane.session && pane.session !== id) { replaced = true; return; }
      if (reported !== pane.pane) {
        try {
          if (!pane.session) await report(pane.pane, id);
          recordNativeSession(base, run, id);
          reported = pane.pane;
        } catch { return; }
      }
      if (!submissions || (pane.status !== "done" && pane.status !== "idle")) {
        candidate = undefined;
        return;
      }
      let steps: Step[];
      try { steps = agySteps(id).filter(step => step.step_index > start.after); }
      catch { candidate = undefined; return; }
      const inputs = steps.filter(step => step.type === "USER_INPUT" && step.status === "DONE");
      const input = inputs.at(-1), last = steps.at(-1);
      if (inputs.length !== submissions || !input || !last || last.step_index <= input.step_index ||
          last.type !== "PLANNER_RESPONSE" || last.source !== "MODEL" || last.status !== "DONE" ||
          typeof last.content !== "string" || !last.content.trim()) {
        candidate = undefined;
        return;
      }
      const key = `${submissions}:${input.step_index}:${last.step_index}:${createHash("sha256").update(last.content).digest("hex")}`;
      if (candidate?.key !== key) { candidate = { key, since: now }; return; }
      if (now - candidate.since < 750) return;
      if (published?.key !== key || !existsSync(marker)) {
        const result = { run, submissions, key };
        writeAtomicFile(receipt, JSON.stringify(result));
        writeAtomicFile(marker, JSON.stringify({ type: "done", summary: last.content }));
        published = result;
      }
      safeToClose = true;
    },
  };
}
