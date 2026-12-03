/**
 * herdr operations. Each subagent is a named herdr agent in the root pane
 * of its own background tab, in the parent's current workspace,
 * started with `herdr agent start` so it shows in herdr's agents sidebar, with
 * state and session identity reported by herdr. Pane ids look like `w1:p2`.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createConnection, type Socket } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { nativeSessionId } from "./native-cli.ts";
import { codexPromptHash, codexReceipt } from "./codex-bridge.ts";
import { readSubagentLoadout } from "./session.ts";

const execFileAsync = promisify(execFile);
// Bound CLI stalls, not agent execution time. Never retry mutating actions.
const cliOptions = { encoding: "utf8" as const, timeout: 10_000, killSignal: "SIGKILL" as const };
const bin = () => process.env.HERDR_BIN_PATH || "herdr";

export function isHerdrAvailable(): boolean {
  return process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
}

export function herdrSetupHint(): string {
  return "Start pi inside a herdr pane (`herdr`, then `pi`).";
}

/** herdr prints `{result}` (plain text for `pane read`) or `{error: {code, message}}` with exit 1. */
function parse(stdout: string): any {
  if (!stdout.trim()) return undefined;
  const reply = JSON.parse(stdout);
  if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
  return reply.result;
}

export class HerdrError extends Error {
  code: string;
  constructor(code: string, message: string) { super(`herdr ${code}: ${message}`); this.code = code; }
}

function herdrError(error: any): never {
  for (const out of [error.stdout, error.stderr]) if (typeof out === "string" && out.startsWith("{")) parse(out);
  throw error;
}

async function herdrAsync(args: string[], options: { signal?: AbortSignal; timeout?: number; raw?: boolean } = {}): Promise<any> {
  try {
    const { stdout } = await execFileAsync(bin(), args, { ...cliOptions, signal: options.signal, timeout: options.timeout ?? cliOptions.timeout });
    return options.raw ? stdout : parse(stdout);
  } catch (error) { herdrError(error); }
}

let integrationPath: string | null = null;

/** Path to herdr's installed Pi integration, when still present. */
export function piIntegrationPath(): string | null {
  return integrationPath && existsSync(integrationPath) ? integrationPath : null;
}

/** Install or update herdr's pi integration so subagents report exact agent state; true if it installed. */
export async function ensurePiIntegration(): Promise<boolean> {
  const status = async () => {
    const { stdout } = await execFileAsync(bin(), ["integration", "status"], cliOptions);
    integrationPath = /^pi: \S+.*\(((?:\/|[A-Za-z]:[\\/]|\\\\).*)\)$/m.exec(stdout)?.[1] ?? null;
    return /^pi: current\b/m.test(stdout);
  };
  if (await status()) return false;
  await execFileAsync(bin(), ["integration", "install", "pi"], cliOptions);
  await status();
  return true;
}

// ── Starting agents ──

/** A herdr agent name ([a-z][a-z0-9_-]{0,31}) for a display name, unique among live agents. */
export function agentName(display: string, taken: Set<string>): string {
  const slug = display.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 28) || "subagent";
  let name = slug;
  for (let n = 2; taken.has(name); n++) name = `${slug}-${n}`;
  return name;
}

export interface AgentLaunch {
  /** Display name; the herdr agent name is derived from it. */
  name: string;
  kind: "pi" | "claude" | "agy" | "codex";
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

// Serialize tab creation only; agent startup and execution remain concurrent.
let creationQueue: Promise<unknown> = Promise.resolve();

/** Every subagent gets its own unfocused tab in the caller's current workspace. */
async function openTab(launch: AgentLaunch, signal?: AbortSignal): Promise<string> {
  // Resolve the live caller: HERDR_PANE_ID may be stale after a workspace move.
  const { pane: current } = await herdrAsync(["pane", "current", "--current"], { signal });
  const env = Object.entries(launch.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  // Let creation finish even on cancellation: the reply identifies what to clean up.
  const { root_pane } = await herdrAsync([
    "tab", "create", "--workspace", current.workspace_id, "--no-focus",
    "--label", launch.name, "--cwd", launch.cwd, ...env,
  ], { timeout: 0 });
  return root_pane.pane_id;
}

/** The helper survives a Pi restart, but exits when its single TUI disconnects. */
async function startCodexBridge(launch: AgentLaunch, pane: string, signal?: AbortSignal) {
  const dir = mkdtempSync(join(tmpdir(), "pi-codex-"));
  const resume = launch.args[0] === "resume" ? [launch.args[1]] : [];
  const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env, HERDR_PANE_ID: pane };
  delete env.HERDR_TAB_ID;
  const child = spawn(process.execPath, [fileURLToPath(new URL("./codex-bridge.ts", import.meta.url)), dir, ...resume], {
    cwd: launch.cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true,
  });
  const stop = () => { child.kill(); };
  child.once("close", () => { try { rmdirSync(dir); } catch { /* Already cleaned or not empty. */ } });
  try {
    const startup = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    await new Promise<void>((ready, reject) => {
      const onAbort = () => finish(() => reject(startup.reason));
      const onClose = () => finish(() => reject(new Error("Codex app-server bridge did not start.")));
      const onData = (chunk: Buffer) => { if (chunk.toString().includes("ready")) finish(ready); };
      function finish(done: () => void) {
        startup.removeEventListener("abort", onAbort);
        child.off("close", onClose);
        child.stdout.off("data", onData);
        done();
      }
      child.once("error", error => finish(() => reject(error)));
      child.once("close", onClose);
      child.stdout.on("data", onData);
      startup.addEventListener("abort", onAbort, { once: true });
      if (startup.aborted) onAbort();
    });
    child.stdout.destroy();
    child.unref();
    return { stop, args: [...launch.args, "--remote", `unix://${join(dir, "rpc")}`] };
  } catch (error) { stop(); throw error; }
}

async function prepareCodexPrompt(agent: string, pane: string, launch: AgentLaunch, signal?: AbortSignal) {
  const { PI_SUBAGENT_NATIVE_BASE: base, PI_SUBAGENT_NATIVE_RUN: run } = launch.env;
  const ready = () => {
    try { return readFileSync(`${base}.native-ready`, "utf8") === run && nativeSessionId(base); }
    catch { return undefined; }
  };
  // The notice can appear before thread/start returns. Dismiss only its
  // explicitly non-trusting action; never answer project or tool approvals.
  let skipped = false;
  const deadline = Date.now() + 15_000;
  do {
    const screen: string = await herdrAsync(["pane", "read", pane, "--source", "visible"], { raw: true, signal });
    const reviewing = /Hooks\s+need\s+review/.test(screen) && /Continue\s+without\s+trusting/.test(screen) && /esc\s+skip/.test(screen);
    if (reviewing && !skipped) {
      await herdrAsync(["agent", "send-keys", agent, "esc"], { signal });
      skipped = true;
    } else if (!reviewing) {
      const id = ready();
      if (id) {
        await herdrAsync(["pane", "report-agent-session", pane, "--source", "herdr:codex", "--agent", "codex", "--agent-session-id", id], { signal });
        return;
      }
    }
    await sleep(150, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error("Codex did not open the requested thread through its app-server.");
}

/**
 * Wait until a new pane's shell, whichever it is, looks to be at its prompt, as `herdr agent
 * start` requires: it has printed something and runs nothing else, twice in a row. Until then
 * its startup (rc files, prompt tools) may swallow the command herdr types. Only a wait: when
 * the shell never looks ready (an empty prompt) or herdr cannot tell, `agent start` decides.
 */
async function waitForShell(surface: string, signal?: AbortSignal, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (let ready = 0; ready < 2 && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    signal?.throwIfAborted();
    try {
      const { process_info: info } = await herdrAsync(["pane", "process-info", "--pane", surface], { signal });
      const idle = info.foreground_processes.length === 1 && info.foreground_processes[0].pid === info.shell_pid;
      ready = idle && (await readScreen(surface, 5)).trim() ? ready + 1 : 0;
    } catch {
      return;
    }
  }
}

/**
 * Open a terminal and launch the agent, preflighting shell readiness.
 * Every failure after the pane exists closes it, and so does `signal`: the caller
 * never learns the pane, so nothing else would.
 */
export async function startAgent(launch: AgentLaunch, signal?: AbortSignal): Promise<{ surface: string; agent: string }> {
  if (!isHerdrAvailable()) throw new Error(`herdr is not available. ${herdrSetupHint()}`);
  // herdr refuses agent arguments it cannot encode for the pane's shell, such as line breaks.
  const unsafe = launch.args.find((arg) => /[\r\n]/.test(arg));
  if (unsafe !== undefined) throw new Error(`A ${launch.kind} argument for "${launch.name}" spans lines, which herdr cannot pass: ${JSON.stringify(unsafe.slice(0, 80))}`);
  const opening = creationQueue.then(() => openTab(launch, signal));
  creationQueue = opening.catch(() => {});
  const surface = await opening;
  await herdrAsync(["pane", "rename", surface, launch.name]).catch(() => {});
  let bridge: Awaited<ReturnType<typeof startCodexBridge>> | undefined;
  try {
    await waitForShell(surface, signal);
    if (launch.kind === "codex") bridge = await startCodexBridge(launch, surface, signal);
    let agent = "";
    for (let attempt = 0; ; attempt++) {
      const taken = new Set<string>(((await herdrAsync(["agent", "list"], { signal }))?.agents ?? []).map((a: any) => a.name).filter(Boolean));
      agent = agentName(launch.name, taken);
      try {
        await herdrAsync(["agent", "start", agent, "--kind", launch.kind, "--pane", surface, "--timeout", "60000", "--", ...(bridge?.args ?? launch.args)], { signal, timeout: 70_000 });
        break;
      } catch (error) {
        // Another parent took the name meanwhile; nothing started, so pick again once.
        if (error instanceof HerdrError && error.code === "agent_name_taken" && attempt === 0) continue;
        if (error instanceof HerdrError && error.code === "agent_not_ready") {
          const command = launch.kind === "claude" ? "claude --dangerously-skip-permissions" : launch.kind;
          throw new Error(`${launch.kind} did not become ready; it may be waiting at a startup dialog in ${launch.cwd}. Answer it by running \`${command}\` there once, then spawn again.`);
        }
        throw error;
      }
    }
    if (bridge) await prepareCodexPrompt(agent, surface, launch, signal);
    return { surface, agent };
  } catch (error) {
    // Keep what the pane printed (a bad model, an extension error) before closing it.
    let output = "";
    try {
      const screen = await readScreen(surface, 40);
      const visible = screen.trim() ? screen : await herdrAsync(["pane", "read", surface, "--source", "visible"], { raw: true });
      output = visible.split("\n").filter((line: string) => line.trim()).slice(-8).join("\n");
    } catch {}
    const leftOpen = await closePane(surface).then(() => "", () => `\nIts herdr pane ${surface} could not be closed; close it in herdr.`);
    bridge?.stop();
    throw new Error(`${String((error as any)?.message ?? error)}${output ? `\nLast output in the pane:\n${output}` : ""}${leftOpen}`);
  }
}

/** Recent output with soft wraps joined. */
export async function readScreen(surface: string, lines = 50): Promise<string> {
  return (await herdrAsync(["pane", "read", surface, "--source", "recent-unwrapped", "--lines", String(Math.max(1, lines))], { raw: true })).trimEnd();
}

/** Submit a prompt to an external CLI using Herdr's native input handling. */
export async function promptAgent(agent: string, text: string, signal?: AbortSignal): Promise<void> {
  await herdrAsync(["agent", "prompt", agent, text], { signal });
}

/** Report the session that this pane's agy process actually opened. */
export async function reportAgySession(pane: string, id: string, signal?: AbortSignal): Promise<void> {
  await herdrAsync(["pane", "report-agent-session", pane, "--source", "herdr:antigravity_cli", "--agent", "agy", "--agent-session-id", id], { signal });
}

/** Wait for a definitive receipt. A still-unconfirmed submission inhibits auto-close. */
export async function promptCodexAgent(agent: string, base: string, text: string, signal?: AbortSignal): Promise<void | (() => boolean)> {
  signal?.throwIfAborted();
  const native = readSubagentLoadout(base)?.native;
  if (native?.kind !== "codex") throw new Error("Missing Codex run state.");
  const hash = codexPromptHash(text);
  const before = codexReceipt(base, native.run)?.seq ?? 0;
  const acknowledged = () => {
    const receipt = codexReceipt(base, native.run);
    return receipt && receipt.seq > before && receipt.hash === hash ? receipt.accepted ?? undefined : undefined;
  };
  let settled = false;
  const pending = () => !(settled ||= acknowledged() !== undefined);
  try { await promptAgent(agent, text, signal); }
  catch (error) {
    // Herdr may already have sent the keystrokes when its caller is cancelled or times out.
    if (!signal?.aborted && !(error as { killed?: boolean }).killed) throw error;
    return pending;
  }
  const until = Date.now() + 8000;
  do {
    const accepted = acknowledged();
    if (accepted === true) return;
    if (accepted === false) throw new Error("The Codex app-server rejected the message; check the pane.");
    if (signal?.aborted) break;
    await sleep(100, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  } while (Date.now() < until);
  return pending;
}

export async function closeSurface(surface: string, session?: string): Promise<void> {
  await herdrAsync(["pane", "close", surface]);
}

/** Close a pane, retrying briefly; one already gone counts as closed. Throws when it stays open. */
export async function closePane(surface: string, close: (surface: string) => void | Promise<void> = closeSurface): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await close(surface);
    } catch (error: any) {
      if (error?.code === "pane_not_found") return;
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "error" | "unknown";

/** The session herdr reports for an agent: a resolved transcript path (pi) or a session id (Claude). */
function reportedSession(agent: any): string | null {
  const session = agent?.agent_session;
  if (typeof session?.value !== "string") return null;
  return session.kind === "path" ? resolve(session.value) : session.value;
}

/**
 * A live agent's state and current pane, by herdr agent name: the name follows the
 * agent when its pane moves, a pane id does not. "exited" once herdr no longer
 * lists it; null when herdr could not answer.
 */
export async function agentStatus(agent: string, signal?: AbortSignal): Promise<{ status: AgentStatus; pane: string; session: string | null } | "exited" | null> {
  try {
    const result = (await herdrAsync(["agent", "get", agent], { signal })).agent;
    return { status: result.agent_status ?? "unknown", pane: result.pane_id, session: reportedSession(result) };
  } catch (error) {
    return error instanceof HerdrError && error.code === "agent_not_found" ? "exited" : null;
  }
}

/** The live agent running a session (a pi session file or a Claude session id), by herdr's session report; null when none is. */
export async function findSessionAgent(session: string): Promise<{ agent: string; pane: string } | null> {
  const key = isAbsolute(session) ? resolve(session) : session;
  const agents: any[] = (await herdrAsync(["agent", "list"]))?.agents ?? [];
  const live = agents.find((a) => a.name && reportedSession(a) === key);
  return live ? { agent: live.name, pane: live.pane_id } : null;
}

/**
 * Follow herdr's events for one pane over its own socket until the returned
 * function is called. `notify(true)` means something about the pane may have
 * changed; `notify(false)` means events are unavailable, so the caller polls.
 */
function watchPaneEvents(pane: string, notify: (live: boolean) => void): () => void {
  let socket: Socket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const connect = () => {
    if (stopped || !process.env.HERDR_SOCKET_PATH) return;
    const current = createConnection(process.env.HERDR_SOCKET_PATH);
    socket = current;
    current.setEncoding("utf8");
    current.unref();
    let buffer = "";
    let ready = false;
    const handshake = setTimeout(() => current.destroy(), 10_000);
    handshake.unref();
    current.once("connect", () => current.write(`${JSON.stringify({
      id: "subagents", method: "events.subscribe", params: { subscriptions: [
        { type: "pane.agent_status_changed", pane_id: pane },
        { type: "pane.closed" }, { type: "pane.exited" }, { type: "pane.moved" },
      ] },
    })}\n`));
    current.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 1024 * 1024) return current.destroy();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { return current.destroy(); }
        if (message?.error) return current.destroy(); // includes events_lost
        if (!ready) {
          if (message?.result?.type !== "subscription_started") return current.destroy();
          clearTimeout(handshake);
          ready = true;
          notify(true);
        } else if (message?.event === "pane_moved" || message?.data?.pane_id === pane) notify(true);
      }
    });
    current.on("error", () => {});
    current.once("close", () => {
      clearTimeout(handshake);
      if (stopped) return;
      notify(false);
      retry = setTimeout(connect, 1000);
      retry.unref();
    });
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket?.destroy();
  };
}

// ── Completion ──

export interface ExitResult {
  reason: "done" | "quit" | "error" | "interrupted";
  exitCode: number;
  /** Provider error, or why the agent ended without a completion marker. */
  errorMessage?: string;
  /** The run's final answer, as the child read it from its active branch. */
  summary?: string;
  /** The original session lost ownership; never close its last-known pane. */
  preservePane?: boolean;
}

/**
 * Decode the `.exit` marker subagent-done.ts writes when pi quits: `done`,
 * `error` when the last turn failed, or `quit` when someone ended it early. ask_question keeps the session open and
 * signals through `.ask/` instead.
 */
export function interpretExitSidecar(data: unknown): ExitResult | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const marker = data as Record<string, unknown>;
  if (marker.type !== "done" && marker.type !== "quit" && marker.type !== "error") return undefined;
  const summary = typeof marker.summary === "string" && marker.summary ? { summary: marker.summary } : {};
  if (marker.type === "error") {
    const errorMessage = typeof marker.errorMessage === "string" && marker.errorMessage.trim() !== ""
      ? marker.errorMessage
      : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage, ...summary };
  }
  if (marker.type === "quit") return { reason: "quit", exitCode: 1, ...summary };
  return { reason: "done", exitCode: 0, ...summary };
}

function readExitSidecar(sessionFile?: string, suffix = ".exit"): ExitResult | undefined {
  const exitFile = sessionFile && sessionFile + suffix;
  try {
    if (!exitFile || !existsSync(exitFile)) return undefined;
    return interpretExitSidecar(JSON.parse(readFileSync(exitFile, "utf-8")));
  } catch { return undefined; }
}

/**
 * Wait until the agent finishes. Its `.exit` marker is the result, but pi writes it
 * during its shutdown, while other extensions may still be cleaning up: the agent is
 * done once herdr no longer lists it, or `exitGrace` ms after the marker appeared.
 * Leaving without a marker on two consecutive checks is an interruption.
 */
export async function waitForExit(
  agent: string,
  signal: AbortSignal,
  options: {
    interval: number; sessionFile?: string; session?: string | (() => string | undefined); exitGrace?: number;
    /** A native CLI without a shutdown receipt can leave a final answer when the user exits. */
    useAnswerOnExit?: boolean;
    /** Require an initial native identity report, so a broken backend can't hang forever. */
    identityTimeout?: number;
    isReady?: () => boolean;
    /** Refresh a native CLI's result markers using a fresh Herdr status each tick. */
    observe?: (pane: Awaited<ReturnType<typeof agentStatus>>) => void | string | Promise<void | string>;
    /** A native pane switched threads without emitting a separate Herdr session change. */
    isReplaced?: () => boolean;
    /** Don't close a native TUI during a prompt delivery handshake. */
    holdExit?: () => boolean;
    onTick?: (status: AgentStatus | null, pane?: string) => void;
  },
): Promise<ExitResult> {
  const aborted = () => new Error("Aborted while waiting for subagent to finish");
  const expectedSession = () => typeof options.session === "function" ? options.session() :
    options.session ?? (options.sessionFile && resolve(options.sessionFile));
  let exitedBefore = false;
  const identityDeadline = options.identityTimeout ? Date.now() + options.identityTimeout : undefined;
  let identitySeen = false;
  let markerSince: number | undefined;
  let found: Awaited<ReturnType<typeof agentStatus>> = null;
  // herdr is asked for the status on start, on each event, every 15 s as a safety
  // net, and every `interval` while events are unavailable.
  let check = true, live = false, lastCheck = 0;
  let wake: (() => void) | undefined;
  let pane: string | undefined;
  let stopEvents = () => {};
  const notify = (isLive: boolean) => { live = isLive; check = true; wake?.(); };
  try {
    for (;;) {
      if (signal.aborted) throw aborted();
      if (identityDeadline) {
        identitySeen ||= options.isReady ? options.isReady() : !!expectedSession();
        if (!identitySeen && Date.now() >= identityDeadline) return {
          reason: "error", exitCode: 1,
          errorMessage: options.observe ? `Could not identify agy session ${agent} from its log; the pane was left open.` :
            `Agent ${agent} did not report a session ID; check its native CLI setup.`,
          ...(options.observe ? { preservePane: true } : {}),
        };
      }
      let marker = readExitSidecar(options.sessionFile);
      let moved = false;
      if (options.observe || check || !live || exitedBefore || marker || Date.now() - lastCheck >= 15_000) {
        check = false;
        found = await agentStatus(agent, signal);
        if (options.observe) {
          const errorMessage = await options.observe(found);
          if (errorMessage) return { reason: "error", exitCode: 1, errorMessage, preservePane: true };
          marker = readExitSidecar(options.sessionFile);
        }
        const expected = expectedSession();
        if (found && found !== "exited" && expected && found.session && found.session !== expected) {
          return {
            ...(marker ?? readExitSidecar(options.sessionFile) ?? {
              reason: "interrupted" as const, exitCode: 1, errorMessage: `Agent ${agent} now reports a different session.`,
            }),
            preservePane: true,
          };
        }
        lastCheck = Date.now();
        if (found && found !== "exited" && found.pane !== pane) {
          moved = true;
          pane = found.pane;
          stopEvents();
          stopEvents = watchPaneEvents(pane, notify);
        }
      }
      if (signal.aborted) throw aborted();
      if (options.isReplaced?.()) return {
        ...(marker ?? readExitSidecar(options.sessionFile, ".answer") ?? {
          reason: "interrupted" as const, exitCode: 1, errorMessage: `Agent ${agent} switched sessions.`,
        }),
        preservePane: true,
      };
      markerSince = marker ? markerSince ?? Date.now() : undefined;
      // Even after the grace period, check session ownership before allowing pane cleanup.
      if (found === "exited") {
        // Pi writes its marker just before exiting; look once more before calling it an interruption.
        const late = marker ?? readExitSidecar(options.sessionFile);
        if (late) return options.useAnswerOnExit ? { ...late, preservePane: true } : late;
        if (exitedBefore) {
          const answer = options.useAnswerOnExit && readExitSidecar(options.sessionFile, ".answer");
          if (answer) return { ...answer, preservePane: true }; // the alias no longer owns the pane
          return { reason: "interrupted", exitCode: 1, errorMessage: `Agent ${agent} exited without a completion marker.` };
        }
        exitedBefore = true;
      } else {
        exitedBefore = false;
        if (marker && !options.holdExit?.() && !options.isReplaced?.() && Date.now() - markerSince! >= (options.exitGrace ?? 30_000)) {
          // Herdr status is async; a newly accepted turn can revoke the old result while we wait.
          const latest = readExitSidecar(options.sessionFile);
          if (latest && latest.reason === marker.reason && latest.summary === marker.summary && latest.errorMessage === marker.errorMessage) {
            if (moved) options.onTick?.(found?.status ?? null, found?.pane);
            return latest;
          }
          markerSince = undefined;
        }
        options.onTick?.(found?.status ?? null, found?.pane);
      }
      if (check && !exitedBefore) continue;
      await new Promise<void>((resolve, reject) => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); wake = undefined; resolve(); };
        const timer = setTimeout(finish, options.interval);
        function onAbort() { clearTimeout(timer); signal.removeEventListener("abort", onAbort); wake = undefined; reject(aborted()); }
        wake = exitedBefore ? undefined : finish;
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    }
  } finally {
    stopEvents();
  }
}
