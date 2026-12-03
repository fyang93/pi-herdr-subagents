import type { ExtensionAPI, ExtensionContext, FileEntry } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  buildSubagentToolAllowlist,
  discoverAgentDefinitions,
  loadAgentDefaults,
  NO_AGENTS,
  resolveModelEnv,
  SUBAGENT_ALLOWLIST,
  type AgentDefinition,
} from "./agents.ts";
import {
  isHerdrAvailable,
  herdrSetupHint,
  ensurePiIntegration,
  piIntegrationPath,
  startAgent,
  promptAgent,
  promptCodexAgent,
  reportAgySession,
  findSessionAgent,
  type AgentLaunch,
  waitForExit,
  agentStatus,
  closePane,
  closeSurface,
} from "./herdr.ts";
import {
  formatContextUsage,
  formatElapsed,
  formatTokens,
  formatUsageSegments,
  listRenderers,
  messageRenderers,
  registerMessageRenderers,
  renderSubagentWidgetLines,
  spawnRenderers,
} from "./render.ts";
import {
  getSessionId,
  readNameRegistry,
  pendingQuestions,
  removeConsumedFile,
  publishInboxMessage,
  readSubagentLoadout,
  registerName,
  registryEntry,
  seedSubagentSessionFile,
  summarizeSessionStats,
  writeSubagentLoadout,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import { nativeLaunch, nativeSessionId, type NativeCli } from "./native-cli.ts";
import { observeAgy } from "./agy-observer.ts";

/** This file, and its directory `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const EXTENSION_FILE = fileURLToPath(import.meta.url);
const SUBAGENTS_DIR = dirname(EXTENSION_FILE);
// Decide before any process-global writes: a skipped worktree copy must not replace the
// active copy's abort controller or child counter merely by being imported.
const INERT_COPY = anotherCopyLoaded();
const launchDeps = { startAgent, promptAgent, promptCodexAgent, findSessionAgent, watchSubagent };

// Survive /reload: abort watchers from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

if (!INERT_COPY) {
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Agent profile to spawn, e.g. worker, scout or researcher (subagents_list shows all).",
  }),
  task: Type.String({ description: "Task for the subagent." }),
  name: Type.Optional(
    Type.String({
      description:
        "Display name; defaults to the agent name.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Override the agent's default model." })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the subagent.",
    }),
  ),
});

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  return sessionDir;
}

const fail = (text: string, error = text) => ({
  content: [{ type: "text" as const, text }], details: { error }, isError: true,
});

function herdrUnavailableResult() {
  return fail(`Subagents require herdr. ${herdrSetupHint()}`, "herdr not available");
}

/** The session's artifact directory, which holds its subagents' name registry: `<sessionDir>/artifacts/<session-id>/`. */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

/** Watch a running subagent in the background and steer its result into the parent. */
function watchAndDeliver(running: RunningSubagent): void {
  const pi = latestPi;
  if (!pi) return;
  const { signal } = running.abortController = new AbortController();
  const lifecycle = getModuleAbortSignal();
  // Shutdown must not start a turn on a stale pi.
  const silenced = () => signal.aborted || lifecycle.aborted;
  refreshWidget();
  unconsumed.add(running.id);
  const watching = running.watching = track(launchDeps.watchSubagent(running, signal));
  // watchSubagent reports its own failures as results; it does not reject.
  void watching
    .then((result) => {
      if (silenced()) return unconsumed.delete(running.id);
      sendTracked(pi, running.id, {
        customType: "subagent_result", content: resolveResultPresentation(result, running.name), display: true,
        details: {
          id: running.id, name: running.name, task: running.task, agent: running.agent, exitCode: result.exitCode,
          elapsed: result.elapsed, summary: result.summary, sessionFile: result.sessionFile,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
          ...(result.endedEarly ? { endedEarly: true } : {}),
          ...(result.stats ? { stats: result.stats } : {}),
        },
      });
    })
    // A pi or ctx made stale by a session switch throws; there is no one left to tell.
    .catch(() => { unconsumed.delete(running.id); })
    .finally(() => { try { refreshWidget(); } catch {} });
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage" | "endedEarly"
  >,
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nIf more work is needed, follow up with subagent_message({ name: ${JSON.stringify(name)}, message: "…" }); no reply is needed otherwise.`;

  if (result.errorMessage) {
    // A provider or agent-loop error, or an answer cut off at the output limit: surface it so the
    // orchestrator can retry, resume or change approach, with whatever the run did produce, which
    // only this text carries to its model.
    const partial = result.summary && !result.summary.startsWith("Subagent error:")
      ? `\n\nPartial answer — not a completed result:\n\n${result.summary}`
      : "\n\nThe subagent did not produce a result.";
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)}.\n\n` +
      `Error: ${result.errorMessage}${partial}\n\n` +
      `You can resume the session with subagent_message, or spawn a new subagent.${sessionRef}`
    );
  }

  if (result.endedEarly) {
    return `Sub-agent "${name}" was ended in its pane before it finished (${formatElapsed(result.elapsed)}); ` +
      `its last message may be partial.\n\n${result.summary}${sessionRef}`;
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  exitCode: number;
  elapsed: number;
  /** Why the run failed: a provider or agent-loop error, or an answer cut off at the output limit. */
  errorMessage?: string;
  /** Someone ended an autonomous subagent in its pane before it finished. */
  endedEarly?: boolean;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  /** herdr pane hosting the agent, as last seen; it changes if the pane moves. */
  surface: string;
  /** herdr agent name: follows the agent when its pane moves, so it is the supervision handle. */
  herdrName: string;
  startTime: number;
  sessionFile: string;
  claudeSession?: string;
  /** agy/Codex assign their own session id and store their transcript outside Pi. */
  native?: NativeCli;
  abortController?: AbortController;
  /**
   * When true, a blocked agent does not wake the parent: the user drives the
   * conversation in the subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /** Last herdr status, so a blocked agent is reported once per block. */
  status?: string;
  /** Settles once the watcher has reported the subagent and cleaned up after it. */
  watching?: Promise<unknown>;
  completing?: boolean;
  agyDelivering?: boolean;
  codexDelivering?: boolean;
  codexPending?: () => boolean;
  /** Delivered question files whose deletion failed; retried without sending twice. */
  questionCleanup?: Set<string>;
  noticeCleanup?: Set<string>;
}

/** Expected Herdr session. agy and Codex may not have reported an ID yet. */
const ownSession = (running: Pick<RunningSubagent, "claudeSession" | "native" | "sessionFile">) =>
  running.native ? nativeSessionId(running.sessionFile) : running.claudeSession ?? resolve(running.sessionFile);

function currentNativeMarker(base: string, suffix: string): boolean {
  try { return readFileSync(`${base}.${suffix}`, "utf8") === readSubagentLoadout(base)?.native?.run; }
  catch { return false; }
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();
// Sessions a pi is being started on, by a launch or a resume: until it is tracked in
// runningSubagents, nothing else may start another pi on the same transcript.
const startingSessions = new Set<string>();

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
// A child counts until this session has taken in its result, not just until its pane closed:
// the result can arrive as the session settles, and is processed only after that.
const unconsumed = new Set<string>();
if (!INERT_COPY) {
  (globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => new Set([...runningSubagents.keys(), ...unconsumed]).size;
}

/** Delivery ids of notices handed to Pi during the current run, for it to append when a turn ends. */
const appended = new Set<string>();

/** Between agent_start and agent_settled. */
let runActive = false;
/** From the run's last check for unanswered notices until it settles. */
let settling = false;

/** Latest ExtensionAPI, used to deliver watcher notifications to the parent. */
let latestPi: ExtensionAPI | null = null;
/** Latest UI context, for the running-subagents widget. */
let latestCtx: ExtensionContext | null = null;

let requestWidgetRender: (() => void) | undefined;

/** Show the widget while subagents run (redrawn every second), remove it when none are left. */
function refreshWidget(): void {
  const ui = latestCtx?.hasUI ? latestCtx.ui : null;
  if (!ui || runningSubagents.size === 0) {
    if (requestWidgetRender) ui?.setWidget("subagent-status", undefined);
    requestWidgetRender = undefined;
    return;
  }
  if (requestWidgetRender) return requestWidgetRender();
  ui.setWidget("subagent-status", (tui, theme) => {
    // Elapsed times and tool names change between events: redraw once a second.
    const timer = setInterval(() => tui.requestRender(), 1000);
    timer.unref();
    requestWidgetRender = () => tui.requestRender();
    return {
      invalidate() {},
      render: (width: number) => renderSubagentWidgetLines([...runningSubagents.values()], width, theme),
      dispose() {
        clearInterval(timer);
        requestWidgetRender = undefined;
      },
    };
  }, { placement: "aboveEditor" });
}

/** The APPEND_SYSTEM.md Pi itself would load in `cwd`, which children trust: the project's, else the global one. */
function discoveredAppendFile(cwd: string, agentDir: string): string | undefined {
  const project = join(cwd, ".pi", "APPEND_SYSTEM.md");
  if (existsSync(project)) return project;
  const global = join(agentDir, "APPEND_SYSTEM.md");
  return existsSync(global) ? global : undefined;
}

/**
 * Apply a loadout snapshot to pi arguments: folder trust, identity, optional tool allowlist and the
 * delegation helper. Extensions are discovered normally.
 *
 * Shared by the initial `launchSubagent` and the `subagent_message` resume path.
 * Native resume rebuilds the system prompt from the current flags, so resume must replay
 * them; replaying the tools too keeps the saved selection authoritative. Model and thinking
 * are the launch's alone: the session keeps them, including a later switch.
 * Env vars and cwd are the caller's responsibility.
 */
function applyLoadoutToArgs(
  args: string[],
  loadout: Partial<SubagentLoadout>,
  sessionFile: string,
): void {
  // Choosing a child's folder is the user's call: trust it, so no trust dialog stalls the start.
  args.push("--approve");
  if (loadout.identity && loadout.systemPromptMode) {
    // Passed as a file: herdr refuses agent arguments with line breaks. One per session, rewritten on resume.
    const identityFile = `${sessionFile}.identity.md`;
    writeFileSync(identityFile, loadout.identity, { encoding: "utf8", mode: 0o600 });
    if (loadout.systemPromptMode === "replace") {
      args.push("--system-prompt", identityFile);
    } else {
      // --append-system-prompt replaces Pi's APPEND_SYSTEM.md discovery, so pass that file along.
      const discovered = loadout.cwd && loadout.agentDir ? discoveredAppendFile(loadout.cwd, loadout.agentDir) : undefined;
      if (discovered) args.push("--append-system-prompt", discovered);
      args.push("--append-system-prompt", identityFile);
    }
  }

  if (loadout.toolAllowlist) {
    args.push("--tools", loadout.toolAllowlist);
  }

  if (loadout.spawnable?.length) {
    args.push("-e", EXTENSION_FILE);
  }
}

/** Whether two paths name the same file, as Pi compares extension paths: after resolving symlinks. */
function sameFile(a: string, b: string): boolean {
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  return real(a) === real(b);
}

/**
 * Whether this extension should stay inert: this process is a child launched with another copy of
 * it via `-e` (see applyLoadoutToArgs, subagentEnv). The variable alone is not enough: a Pi
 * started by hand from a child's shell inherits it, without loading that copy.
 */
function anotherCopyLoaded(argv = process.argv, explicit = process.env.PI_SUBAGENT_EXTENSION): boolean {
  if (!explicit || sameFile(explicit, EXTENSION_FILE)) return false;
  return argv.some((arg, i) => (arg === "-e" || arg === "--extension") && i + 1 < argv.length && sameFile(argv[i + 1], explicit));
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Claude Code arguments for a Claude subagent's launch or resume: its session, model and
 * identity, and the hooks that write its `.exit` marker (see claude-hook.ts).
 */
function claudeArgs(loadout: SubagentLoadout, sessionFile: string, opts: { autoExit: boolean; resume: boolean }): string[] {
  const { session, model, thinking } = loadout.claude!;
  const args = [opts.resume ? "--resume" : "--session-id", session, "--dangerously-skip-permissions"];
  if (model) args.push("--model", model);
  if (thinking && ["low", "medium", "high", "xhigh", "max"].includes(thinking)) args.push("--effort", thinking);
  if (loadout.identity && loadout.systemPromptMode) {
    // Passed as a file: herdr refuses agent arguments with line breaks.
    const identityFile = `${sessionFile}.identity.md`;
    writeFileSync(identityFile, loadout.identity, { encoding: "utf8", mode: 0o600 });
    args.push(loadout.systemPromptMode === "replace" ? "--system-prompt-file" : "--append-system-prompt-file", identityFile);
  }
  const hook = (...hookArgs: string[]) => [{ hooks: [{
    type: "command",
    command: [process.execPath, join(SUBAGENTS_DIR, "claude-hook.ts"), ...hookArgs, sessionFile].map(shellQuote).join(" "),
  }] }];
  const hooks = opts.autoExit
    ? { Stop: hook("stop", "auto") }
    : { Stop: hook("stop", "keep"), SessionEnd: hook("end", "keep") };
  args.push("--settings", JSON.stringify({ hooks }));
  return args;
}

/** Load herdr's Pi integration explicitly so session ownership can be recovered. */
async function integrationArgs(agentDir: string): Promise<string[]> {
  await integrationReady;
  if (!piIntegrationPath()) await ensurePiIntegration().catch(() => false);
  const integration = piIntegrationPath();
  if (!integration) throw new Error("herdr's pi integration is not installed, and subagents need it to report their sessions. Run `herdr integration install pi`.");
  const own = join(agentDir, "extensions", basename(integration));
  return ["-e", existsSync(own) ? own : integration];
}

function isValidRunName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && name.trim() === name && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name);
}

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session: among running subagents and every name in the spawner's
 * registry, which a launch writes before its first await, so parallel spawns
 * see each other. `subagent_message({ name })` then addresses any subagent of
 * this session unambiguously, running or finished.
 */
function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
  if (registryNames) for (const n of registryNames) taken.add(n);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, 64 - suffix.length) + suffix;
    if (!taken.has(name)) return name;
  }
}

const CODEX_PENDING = "Codex has not yet confirmed the submitted message. It may be queued in the pane; do not resend it. The pane stays open while its receipt is pending.";

/** A message submitted to the child's Pi. */
function steeredResult(running: RunningSubagent) {
  return {
    content: [{
      type: "text" as const,
      text:
        `Message delivered to running subagent "${running.name}". ` +
        "It picks this up at its next turn boundary. " +
        "If it exits, its result still arrives as a steer message.",
    }],
    details: { id: running.id, name: running.name, status: "steered" },
  };
}

/**
 * Steer a tracked subagent. One that is finishing — before, or while, the message was sent —
 * cannot take it: it is reported by its watcher first, and null then says: resume it instead.
 * A deleted inbox file means the child submitted the message to Pi.
 */
async function steerLive(running: RunningSubagent, message: string, signal?: AbortSignal) {
  // Escape stops the waiting, never the supervision or an already-published message.
  signal?.throwIfAborted();
  let reported = false;
  void running.watching?.then(() => { reported = true; });
  const finishing = () => !runningSubagents.has(running.id) || running.completing ||
    (running.native === "codex" ? currentNativeMarker(running.sessionFile, "codex-detached") :
      [".exit", ".exiting"].some((marker) => existsSync(running.sessionFile + marker)));
  if (finishing()) {
    while (!reported) await delay(100, undefined, { signal });
    return null;
  }
  if (running.native === "agy") {
    // The observer invalidates the old answer when agy actually forwards a
    // new message, not when Herdr merely pastes it into the composer.
    running.agyDelivering = true;
    try {
      await launchDeps.promptAgent(running.herdrName, message, signal);
      return steeredResult(running);
    } catch (error: any) {
      return fail(`Failed to deliver message to subagent "${running.name}": ${error?.message ?? String(error)}`);
    } finally { running.agyDelivering = false; }
  }
  if (running.native === "codex") {
    const pendingResult = (text: string) => ({
      content: [{ type: "text" as const, text }],
      details: { id: running.id, name: running.name, status: "pending" },
    });
    if (running.codexPending?.()) return pendingResult(`No new message was sent. ${CODEX_PENDING}`);
    // Hold auto-close both during the handshake and while Codex may still
    // process an unconfirmed submission in its own queue. Never replay it.
    running.codexDelivering = true;
    try {
      running.codexPending = await launchDeps.promptCodexAgent(running.herdrName, running.sessionFile, message, signal) || undefined;
      return running.codexPending ? pendingResult(CODEX_PENDING) : steeredResult(running);
    } catch (error: any) {
      return fail(`Failed to deliver message to subagent "${running.name}": ${error?.message ?? String(error)}`);
    } finally { running.codexDelivering = false; }
  }
  if (running.claudeSession || running.native) {
    try { await launchDeps.promptAgent(running.herdrName, message, signal); }
    catch (error: any) { return fail(`Failed to deliver message to subagent "${running.name}": ${error?.message ?? String(error)}`); }
    // Completion may race the prompt between the first check and Herdr accepting it.
    // In that case the pane is being closed: wait for the watcher and resume with
    // the message rather than acknowledge a turn that may be killed immediately.
    if (finishing()) {
      while (!reported) await delay(100, undefined, { signal });
      return null;
    }
    return steeredResult(running);
  }
  let file: string;
  try { file = publishInboxMessage(running.sessionFile, message); }
  catch (error: any) { return fail(`Failed to deliver message to subagent "${running.name}": ${error?.message ?? String(error)}`); }
  while (existsSync(file)) {
    if (reported) {
      rmSync(file, { force: true });
      return null;
    }
    await delay(100, undefined, { signal });
  }
  return steeredResult(running);
}

// Serialize delivery and resume per transcript, so resume cannot delete another sender's receipt.
const messageQueues = new Map<string, Promise<void>>();

async function messageInOrder<T>(sessionKey: string, signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  const previous = messageQueues.get(sessionKey);
  const pending = track((async () => {
    if (previous) {
      let onAbort!: () => void;
      try {
        await Promise.race([previous, new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        })]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    signal.throwIfAborted();
    return send();
  })());
  // A cancelled waiter must not let its successor overtake an earlier active sender.
  const settled = Promise.allSettled([previous, pending]).then(() => {});
  messageQueues.set(sessionKey, settled);
  void settled.then(() => {
    if (messageQueues.get(sessionKey) === settled) messageQueues.delete(sessionKey);
  });
  return pending;
}

/** How long notices wait for the run of a prompt being prepared before they are sent regardless. */
const PREPARE_GRACE = 30_000;

/** Clear the previous run's markers and inbox. */
function clearStaleMarkers(sessionFile: string): void {
  for (const marker of [".exit", ".exiting", ".paused", ".ask", ".inbox", ".answer", ".codex-input", ".codex-detached"]) rmSync(sessionFile + marker, { recursive: true, force: true });
}

/** A session file's entries, parsed leniently as Pi does; none when it cannot be read. */
function readSession(sessionFile: string): FileEntry[] {
  try { return parseSessionEntries(readFileSync(sessionFile, "utf8")); } catch { return []; }
}

export const __test__ = {
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveModelEnv,
  buildSubagentToolAllowlist,
  applyLoadoutToArgs,
  subagentEnv,
  uniqueRunningName,
  startingSessions,
  launchDeps,
  steerLive,
  deliverPendingQuestion,
  notify,
  resolveResultPresentation,
  watchSubagent,
  watchAndDeliver,
  runningSubagents,
  unconsumed,
  appended,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  formatUsageSegments,
  renderSubagentWidgetLines,
};

/**
 * Launch a subagent as a named herdr agent in its own pane. Returns a
 * RunningSubagent once it is ready for input — does NOT wait for completion.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
  params: Static<typeof SubagentParams> & { name: string },
  def: AgentDefinition,
  ctx: Pick<ExtensionContext, "sessionManager" | "cwd" | "model">,
  artifactDir: string,
  opts: { signal?: AbortSignal; toolCallId?: string; thinking?: string } = {},
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = randomUUID().slice(0, 8);
  const claude = def.cli === "claude";
  const native = def.cli === "agy" || def.cli === "codex" ? def.cli : undefined;
  const selectedModel = params.model ?? resolveModelEnv(def.model, ctx.cwd);
  // External CLIs accept their own model names and do not inherit Pi's model.
  const effectiveModel = claude ? selectedModel?.replace(/^anthropic\//, "") :
    selectedModel ?? (!def.cli && ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const thinking = def.cli ? def.thinking : def.thinking ?? opts.thinking;
  const interactive = def.interactive ?? !def.autoExit;
  const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : def.cwd ? resolve(getAgentDir(), def.cwd) : ctx.cwd;
  // cwd changes the start directory, not the parent's config/extensions directory.
  // Absolute: the child starts in `cwd`, where a relative config dir would mean another folder.
  const agentDir = resolve(getAgentDir());
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionDir = getDefaultSessionDirFor(cwd, agentDir);

  // External CLIs use the path as a base for sidecars, not as their transcript.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const sessionUuid = randomUUID();
  const subagentSessionFile = join(sessionDir, `${timestamp}_${sessionUuid}.${def.cli ?? "jsonl"}`);
  // Persist name → session before any await: it reserves the name against parallel spawns,
  // and lets subagent_message({ name }) resume this subagent after it finishes, even after
  // a pi restart. A failed write fails the launch rather than leave an unaddressable child.
  registerName(artifactDir, params.name, { sessionFile: subagentSessionFile });
  // And reserve the session: until the start finishes, a message to this name is refused as still starting.
  const sessionKey = resolve(subagentSessionFile);
  startingSessions.add(sessionKey);
  let started: Awaited<ReturnType<typeof startTracked>>;
  try {
    // External CLI sessions cannot be seeded from the parent's Pi conversation.
    const sessionMode = def.cli ? "standalone" : def.sessionMode ?? "standalone";
    if (sessionMode !== "standalone") {
      seedSubagentSessionFile({
        mode: sessionMode,
        parentSessionFile: sessionFile,
        // The active branch, not the file's tail: after /tree that may be an abandoned branch.
        parentBranch: ctx.sessionManager.getBranch(),
        forkPoint: opts.toolCallId,
        childSessionFile: subagentSessionFile,
        childCwd: cwd,
      });
    }

    // Blank sessions need task/summary instructions; forks already inherit the conversation.
    const modeHint = def.autoExit
      ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
      : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
    const summaryInstruction = def.autoExit
      ? "Your FINAL assistant message should summarize what you accomplished."
      : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
    const identity = def.body ?? null;
    // agy and Codex get the profile body in the first task, not a system prompt override.
    const systemPromptMode = native ? undefined : def.systemPromptMode;
    const identityInSystemPrompt = systemPromptMode && identity;
    const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
    const fullTask = sessionMode === "fork"
      ? `${roleBlock}\n\n${params.task}`.trimStart()
      : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;

    // Snapshot the loadout so resume preserves identity and tool restrictions.
    const loadout: SubagentLoadout = {
      agent: params.agent,
      // Pi's tools, skills and delegation do not apply to external CLIs.
      toolAllowlist: def.cli ? null : buildSubagentToolAllowlist(def.tools, { grantSpawning: !!def.subagentAgents?.length }),
      systemPromptMode: systemPromptMode ?? null,
      identity: identityInSystemPrompt ? identity : null,
      spawnable: def.cli ? null : def.subagentAgents ?? null,
      interactive,
      cwd,
      // Freeze the config dir so resume never follows a parent's later switch.
      agentDir,
      ...(claude ? { claude: { session: sessionUuid, model: effectiveModel ?? null, thinking: thinking ?? null } } : {}),
      ...(native ? { native: { kind: native, model: effectiveModel ?? null, thinking: thinking ?? null, run: randomUUID(), autoExit: !!def.autoExit } } : {}),
    };
    writeSubagentLoadout(subagentSessionFile, loadout);
    let launch: AgentLaunch;
    if (loadout.native) {
      launch = { name: params.name, cwd, ...nativeLaunch(loadout.native, subagentSessionFile) };
    } else if (claude) {
      launch = { name: params.name, kind: "claude", args: claudeArgs(loadout, subagentSessionFile, { autoExit: !!def.autoExit, resume: false }), env: {}, cwd };
    } else {
      const args = ["--session", subagentSessionFile, "-e", join(SUBAGENTS_DIR, "subagent-done.ts")];
      // Only the first launch picks them: the session keeps them, including a later switch.
      if (effectiveModel) args.push("--model", effectiveModel);
      if (thinking) args.push("--thinking", thinking);
      applyLoadoutToArgs(args, loadout, subagentSessionFile);
      args.push(...await integrationArgs(agentDir));
      const env = subagentEnv(loadout, { name: params.name, sessionFile: subagentSessionFile, autoExit: !!def.autoExit });
      // The child's helper loads them all with the task: one run, none started on a skill alone.
      if (def.skills) env.PI_SUBAGENT_SKILLS = def.skills;
      launch = { name: params.name, kind: "pi", args, env, cwd };
    }
    clearStaleMarkers(subagentSessionFile);
    started = await startTracked(launch, fullTask, opts.signal);
  } finally {
    startingSessions.delete(sessionKey);
  }

  const running: RunningSubagent = {
    id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    surface: started.surface,
    herdrName: started.agent,
    codexPending: started.codexPending,
    startTime,
    sessionFile: subagentSessionFile,
    ...(claude ? { claudeSession: sessionUuid } : {}),
    ...(native ? { native } : {}),
    interactive,
  };
  runningSubagents.set(id, running);
  return running;
}

/** Settles once herdr's Pi integration has been checked or installed. */
let integrationReady: Promise<unknown> = Promise.resolve();

/** Subagents whose pane could not be closed, so they may still be working unsupervised. */
const leftOpen: string[] = [];

/** Close a subagent's pane; one that stays open is reported at shutdown, as it may still be working. */
async function closeOrReport(name: string, surface: string, close?: (surface: string) => void | Promise<void>, session?: string): Promise<boolean> {
  try {
    await closePane(surface, close ?? ((pane) => closeSurface(pane, session)));
    return true;
  } catch (error) {
    console.warn(`Could not close subagent pane ${surface}: ${error}`);
    leftOpen.push(`${name} (herdr pane ${surface})`);
    return false;
  }
}

/** Launches and watchers still running; shutdown waits for them to close their panes. */
const inFlight = new Set<Promise<unknown>>();

function track<T>(work: Promise<T>): Promise<T> {
  inFlight.add(work);
  work.finally(() => inFlight.delete(work)).catch(() => {});
  return work;
}

/**
 * Start an agent, then hand it its task through the Pi inbox or Herdr prompt submission.
 * A failed hand-over, shutdown or cancellation
 * closes the pane rather than leave it untracked.
 */
function startTracked(launch: AgentLaunch, message: string, cancel?: AbortSignal) {
  return track((async () => {
    const signal = cancel ? AbortSignal.any([getModuleAbortSignal(), cancel]) : getModuleAbortSignal();
    signal.throwIfAborted();
    const started = await launchDeps.startAgent(launch, signal);
    try {
      signal.throwIfAborted();
      if (launch.kind === "pi") publishInboxMessage(launch.env.PI_SUBAGENT_SESSION, message);
      else if (launch.kind === "codex") {
        const codexPending = await launchDeps.promptCodexAgent(started.agent, launch.env.PI_SUBAGENT_NATIVE_BASE, message, signal);
        if (codexPending) return { ...started, codexPending };
      } else await launchDeps.promptAgent(started.agent, message, signal);
    } catch (error) {
      let session: string | undefined;
      if (launch.kind === "pi") session = resolve(launch.env.PI_SUBAGENT_SESSION);
      else if (launch.kind === "claude") session = launch.args[1];
      else if (launch.kind === "codex") session = nativeSessionId(launch.env.PI_SUBAGENT_NATIVE_BASE);
      await closeOrReport(launch.name, started.surface, undefined, session);
      throw error;
    }
    return { ...started, codexPending: undefined };
  })());
}

/** Identity, config dir and spawn allowlist a subagent pi process sees (launch and resume). */
function subagentEnv(loadout: SubagentLoadout, opts: { name: string; sessionFile: string; autoExit: boolean }): Record<string, string> {
  const env: Record<string, string> = {
    PI_SUBAGENT_ALLOWED: loadout.spawnable?.join(",") ?? "",
    // The copy of this extension a spawning child loads with `-e`, see applyLoadoutToArgs.
    PI_SUBAGENT_EXTENSION: loadout.spawnable?.length ? EXTENSION_FILE : "",
    PI_SUBAGENT_NAME: opts.name,
    PI_SUBAGENT_SESSION: opts.sessionFile,
  };
  const agentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR;
  if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
  if (loadout.agent) env.PI_SUBAGENT_AGENT = loadout.agent;
  if (opts.autoExit) env.PI_SUBAGENT_AUTO_EXIT = "1";
  return env;
}

/**
 * Notify the orchestrator of the questions a still-running subagent asked, without
 * ending it. Each subagent has its own `.ask/` and watcher, so parallel questions from
 * several subagents arrive independently. Questions asked since the last tick arrive
 * together; each is removed once delivered, and one asked meanwhile waits for the next tick.
 */
function deliverPendingQuestion(running: RunningSubagent): void {
  const cleanup = running.questionCleanup ??= new Set<string>();
  for (const file of cleanup) removeConsumedFile(file, cleanup);
  const { files, questions } = pendingQuestions(running.sessionFile, cleanup);
  if (files.length === 0) return;
  const name = running.name; // unique per session (deduped at spawn) — targets the reply
  const question = questions.join("\n\n");
  const sessionId = getSessionId(running.sessionFile);
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const replyHint = `\n\nReply with subagent_message({ name: ${JSON.stringify(name)}, message: "…" }) — the same name works whether it is still running or has since exited. It stays open until you reply.`;
  const delivered = !question || (latestPi !== null && sendTracked(latestPi, `${running.id}:question:${randomUUID()}`, {
    customType: "subagent_question",
    content: `Sub-agent "${name}" asks (${formatElapsed(elapsed)}):\n\n${question}${replyHint}`,
    display: true,
    details: { name, agent: running.agent, question, ...(sessionId ? { sessionId } : {}) },
  }));
  if (delivered) for (const file of files) removeConsumedFile(file, cleanup); // malformed ones too
}

/** Send a notice into the parent, tagged so its arrival is recognised; false when that pi is stale. */
function sendTracked(pi: ExtensionAPI, deliveryId: string, message: Parameters<ExtensionAPI["sendMessage"]>[0]): boolean {
  const tracked = { ...message, details: { ...(message.details as object), deliveryId } };
  // While a submitted prompt is prepared Pi still reports idle, and a run started now would
  // make it reject that prompt: hold the notice for the run the prompt starts. Once the run
  // has passed its last check for unanswered notices, hold it for the run's end.
  if (preparing || settling) return held.push([deliveryId, tracked]), true;
  return transmit(pi, deliveryId, tracked);
}

function transmit(pi: ExtensionAPI, deliveryId: string, tracked: Parameters<ExtensionAPI["sendMessage"]>[0]): boolean {
  // During a run Pi appends the notice when the turn ends, together with every other one that
  // arrived meanwhile, so the next model call takes them in at once; user input keeps its own
  // queue. Otherwise the notice starts a run. A stale ctx throws: treat the parent as idle.
  let batched = false;
  try { batched = runActive && !!latestCtx && !latestCtx.isIdle(); } catch {}
  try {
    pi.sendMessage(tracked, { triggerTurn: !batched });
  } catch {
    return false;
  }
  if (batched) appended.add(deliveryId);
  return true;
}

/** A notice this extension sent: results, questions and status notices carry a delivery id. */
const isNotice = (message: any): boolean => message?.role === "custom" && typeof message.details?.deliveryId === "string";

/** Set while a prompt submitted to an idle parent is prepared, until its run starts or a grace period ends. */
let preparing: ReturnType<typeof setTimeout> | undefined;
const held: Array<[string, Parameters<ExtensionAPI["sendMessage"]>[0]]> = [];

function releaseHeld(): void {
  clearTimeout(preparing);
  preparing = undefined;
  for (const [id, message] of held.splice(0)) if (latestPi) transmit(latestPi, id, message);
}

/** Steer a status notice into the parent, kept like a result until it is in; false when its pi is gone or stale. */
function notify(message: Parameters<ExtensionAPI["sendMessage"]>[0]): boolean {
  return latestPi !== null && sendTracked(latestPi, randomUUID(), message);
}

/**
 * Wake the parent once when a subagent turn is interrupted in its own pane: the marker is
 * consumed once the notice is queued, and one whose removal failed is never sent again.
 */
function reportPaused(running: RunningSubagent): void {
  const file = `${running.sessionFile}.paused`;
  const cleanup = running.noticeCleanup ??= new Set<string>();
  if (cleanup.has(file)) return void removeConsumedFile(file, cleanup);
  if (!existsSync(file)) return;
  if (notify({
    customType: "subagent_status",
    content: `Sub-agent "${running.name}" had its turn interrupted in herdr pane ${running.surface} and is waiting for input. ` +
      `subagent_message({ name: ${JSON.stringify(running.name)}, message: "…" }) continues it.`,
    display: true,
    details: { line: `${running.name}: interrupted, waiting in pane ${running.surface}` },
  })) removeConsumedFile(file, cleanup);
}

/**
 * Wake the parent once when herdr sees a subagent stuck at an approval or
 * question dialog, which only someone at its pane can answer. Interactive
 * subagents are driven by the user in their pane and are left alone.
 */
function reportBlocked(running: RunningSubagent, status: string | null): void {
  if (!status || status === running.status) return;
  running.status = status;
  if (status !== "blocked" || running.interactive) return;
  notify({
    customType: "subagent_status",
    content: `Sub-agent "${running.name}" is blocked at a confirmation or question dialog in terminal ${running.surface}. Tell the user, or inspect that terminal in herdr.`,
    display: true,
    details: { line: `${running.name}: blocked at a dialog in pane ${running.surface}` },
  });
}

/** Waits for a subagent to exit, extracts its summary and removes its pane and running entry. */
async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
  deps: { wait?: typeof waitForExit; status?: typeof agentStatus; close?: (surface: string) => void | Promise<void> } = {},
): Promise<SubagentResult> {
  const { startTime, sessionFile } = running;
  const supervision = AbortSignal.any([signal, getModuleAbortSignal()]);
  const nativeLoadout = running.native === "agy" ? readSubagentLoadout(sessionFile)?.native : undefined;
  const agy = nativeLoadout && observeAgy(sessionFile, nativeLoadout.run, nativeLoadout.autoExit);
  let preservePane = false;

  try {
    const result = await (deps.wait ?? waitForExit)(running.herdrName, supervision, {
      interval: 1000,
      sessionFile,
      session: running.native ? () => ownSession(running) : ownSession(running),
      // External TUIs can remain open after the result arrives.
      ...(running.claudeSession ? { exitGrace: 0 } : {}),
      ...(running.native ? {
        exitGrace: 1000, useAnswerOnExit: true, identityTimeout: 60_000,
        isReady: () => currentNativeMarker(sessionFile, "native-ready"),
      } : {}),
      ...(agy ? {
        observe: (pane) => agy.tick(pane, (surface, id) => reportAgySession(surface, id, supervision)),
        isReplaced: agy.isReplaced,
        holdExit: () => !!running.agyDelivering || agy.holdExit(),
      } : running.native === "agy" ? { holdExit: () => !!running.agyDelivering } : {}),
      ...(running.native === "codex" ? {
        holdExit: () => !!running.codexDelivering || !!running.codexPending?.(),
        isReplaced: () => currentNativeMarker(sessionFile, "codex-detached"),
      } : {}),
      onTick(status, pane) {
        if (pane) running.surface = pane;  // the pane may have moved
        try { deliverPendingQuestion(running); }
        catch (error) { console.warn(`Could not read subagent questions for ${running.name}: ${error}`); }
        reportPaused(running);
        // An unanswered poll is not a state change; it must not re-arm the blocked notice.
        reportBlocked(running, status);
      },
    });

    running.completing = true;
    preservePane = result.preservePane === true || (running.native === "codex" && currentNativeMarker(sessionFile, "codex-detached"));
    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    if (result.reason === "interrupted") {
      runningSubagents.delete(running.id);
      // herdr TUI panes stay open after an unexpected exit.
      const errorMessage = result.errorMessage ?? "Agent exited without a completion marker.";
      return { sessionFile, elapsed, exitCode: 1, errorMessage, summary: `Subagent interrupted: ${errorMessage}` };
    }

    // The child reports its answer from its active branch, which the file's order does not show.
    const summary = result.summary ??
      (result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0 ? `Sub-agent exited with code ${result.exitCode}` : "Sub-agent exited without output");

    const stats = existsSync(sessionFile) ? summarizeSessionStats(readSession(sessionFile)) : null;
    // A stale context (session replaced meanwhile) throws; the gauge then shows tokens only.
    try { if (stats?.provider && stats.model) stats.contextWindow = latestCtx?.modelRegistry.find(stats.provider, stats.model)?.contextWindow; } catch {}
    const subagentSessionId = running.native ? nativeSessionId(sessionFile) : running.claudeSession ?? getSessionId(sessionFile);

    // A completion receipt does not grant ownership of a pane now hosting another session.
    if (!preservePane && await closeOrReport(running.name, running.surface, deps.close, ownSession(running)) && agy) {
      try { rmSync(agy.log, { force: true }); }
      catch (error) { console.warn(`Could not remove agy log ${agy.log}: ${error}`); }
    }
    for (const marker of [".exit", ".exiting"]) {
      try { rmSync(sessionFile + marker, { force: true }); }
      catch (error) { console.warn(`Could not remove subagent marker ${sessionFile + marker}: ${error}`); }
    }
    runningSubagents.delete(running.id);

    return {
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(result.reason === "quit" ? { endedEarly: true } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    running.completing = true;
    if (!preservePane && (!agy || (supervision.aborted && !agy.isReplaced())) &&
        !(running.native === "codex" && currentNativeMarker(sessionFile, "codex-detached"))) {
      // Cancelled before the watcher saw a move or another session in the pane: look again, to close
      // the pane where the agent is now, and never one now hosting another session.
      const found = await (deps.status ?? agentStatus)(running.herdrName);
      const live = found !== null && found !== "exited";
      if (!live || !found.session || found.session === ownSession(running)) {
        await closeOrReport(running.name, live ? found.pane : running.surface, deps.close, ownSession(running));
      }
    }
    runningSubagents.delete(running.id);

    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    if (signal.aborted) return { summary: "Subagent cancelled.", exitCode: 1, elapsed, sessionFile };
    return { summary: `Subagent error: ${err?.message ?? String(err)}`, exitCode: 1, elapsed };
  }
}

export default function subagentsExtension(pi: ExtensionAPI) {
  // A spawning child loads its parent's copy with `-e`. Its folder may install another copy of
  // this package, say a git worktree with its own project settings, which Pi loads too: Pi
  // dedupes extensions by path only. That copy stays inert, so their tools do not conflict.
  if (INERT_COPY) return;
  latestPi = pi;
  pi.on("session_start", (event, ctx) => {
    latestCtx = ctx;
    if (isHerdrAvailable()) {
      integrationReady = ensurePiIntegration().then(
        (installed) => installed && ctx.ui.notify("Installed herdr's pi integration; restart this pi session so its session identity is reported.", "info"),
        () => ctx.ui.notify("Could not check/install herdr's pi integration; run `herdr integration install pi` and restart pi sessions.", "warning"),
      ).catch(() => {});
    }
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }
  });

  // A prompt submitted while idle is prepared before its run starts (extensions' hooks may take a
  // while); notices wait for that run. If none starts — the input was handled — they go anyway.
  pi.on("input", (event, ctx) => {
    if (ctx.isIdle()) {
      clearTimeout(preparing);
      preparing = setTimeout(releaseHeld, PREPARE_GRACE);
      preparing.unref();
      return;
    }
    // Submitted while idle (no streaming behavior), yet a run started while earlier input
    // handlers prepared it — say a notice's: Pi would reject the prompt. Steer it into that run.
    if (event.streamingBehavior) return;
    const content = event.images?.length ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
    pi.sendUserMessage(content, { deliverAs: "steer" });
    return { action: "handled" as const };
  });
  pi.on("agent_start", () => {
    runActive = true;
    releaseHeld();
  });
  // A notice is taken in when its message starts a run or enters one.
  pi.on("message_start", (event) => {
    if (isNotice(event.message)) unconsumed.delete((event.message as any).details.deliveryId);
  });
  // Pi appends notices sent during a run as its turns end, and tells extensions of no
  // message_start for them. Before the run settles, have the model answer any it has not.
  pi.on("agent_before_settle", (event) => {
    for (const deliveryId of appended) unconsumed.delete(deliveryId);
    appended.clear();
    if (event.context.pendingMessages.some(isNotice) || isNotice(event.context.contextMessages.at(-1))) return { continue: true };
    settling = true;
  });
  // The run continues after all, say for queued user input: notices go into it again.
  pi.on("turn_start", () => {
    settling = false;
    releaseHeld();
  });
  // Notices appended to a run the user stopped stay without starting the turn they stopped;
  // those held since the last check start a run of their own.
  pi.on("agent_settled", () => {
    for (const deliveryId of appended) unconsumed.delete(deliveryId);
    appended.clear();
    runActive = settling = false;
    releaseHeld();
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", async (event, ctx) => {
    const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    for (const agent of runningSubagents.values()) agent.abortController?.abort();
    if (moduleAbort) moduleAbort.abort();
    runningSubagents.clear();
    unconsumed.clear(); // none will be delivered here
    appended.clear();
    runActive = settling = false;
    clearTimeout(preparing);
    preparing = undefined;
    held.length = 0;
    // Let aborted launches and watchers close their panes before pi exits or switches sessions.
    await Promise.allSettled([...inFlight]);
    if (leftOpen.length === 0) return;
    const warning = `Could not close subagent pane(s), which may still be working: ${leftOpen.splice(0).join(", ")}. Close them in herdr.`;
    console.warn(warning);
    try { ctx.ui.notify(warning, "warning"); } catch {}
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the optional `--tools` allowlist;
  // PI_SUBAGENT_ALLOWED independently restricts delegation targets.

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a subagent in its own pane. Fire-and-forget: returns an acknowledgement; " +
        "completion is automatically steered back later and starts a new turn.",
      promptSnippet:
        "After spawning, end your turn or do independent work. Do not wait, poll tools or logs, or invent results.",
      parameters: SubagentParams,
      ...spawnRenderers,

      async execute(toolCallId, params, signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return fail(
            `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
            "self-spawn blocked",
          );
        }

        // Require a definition at every depth; discovery also enforces the child's allowlist.
        const agents = discoverAgentDefinitions(ctx.cwd);
        const def = agents.find(a => a.name === params.agent);
        const permittedList = agents.map(a => a.name).join(", ") || "(none)";
        if (!params.agent) {
          return fail(
            `You must specify which agent to spawn via the "agent" field. Available agents: ${permittedList}.`,
            "agent required",
          );
        }
        if (!def) {
          return fail(
            `You may not spawn the "${params.agent}" agent — it is not ` +
              `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. Available agents: ${permittedList}.`,
            SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
          );
        }

        // Validate prerequisites (need herdr + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isHerdrAvailable()) {
          return herdrUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return fail("Error: no session file. Start pi with a persistent session to use subagents.", "no session file");
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the name to the agent name, then suffix it against running subagents and
        // every name in the registry, so names stay unique across the whole session.
        const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
        const baseName = params.name?.trim() || params.agent;
        if (!isValidRunName(baseName)) return fail("Subagent name must be a single line of 1–64 characters without control characters.");
        const name = uniqueRunningName(baseName, registryNames);
        // No await before launchSubagent registers the name, so parallel spawns see it.
        const running = await launchSubagent({ ...params, name }, def, ctx, parentArtifactDir, { signal, toolCallId, thinking: pi.getThinkingLevel() });
        watchAndDeliver(running);

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${name}" launched in the background. ` +
                (running.codexPending?.() ? `${CODEX_PENDING} ` : "") +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            pane: running.surface,
            status: "started",
          },
        };
      },
    });

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List available agent profiles (project > global).",
      promptSnippet:
        "Use when unsure which agent fits; never to poll for completion.",
      parameters: Type.Object({}),

      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const list = discoverAgentDefinitions(ctx.cwd).filter((agent) => !agent.disableModelInvocation);

        const modelErrors: Array<{ name: string; error: string }> = [];
        const agents = list.map((agent) => {
          try {
            return { ...agent, model: resolveModelEnv(agent.model, ctx.cwd) };
          } catch (error) {
            modelErrors.push({ name: agent.name, error: error instanceof Error ? error.message : String(error) });
            return agent;
          }
        });
        const errors = new Map(modelErrors.map(({ name, error }) => [name, error]));
        const lines = agents.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const error = errors.get(a.name);
          const model = error ? ` [error: ${error}]` : a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.length ? lines.join("\n") : NO_AGENTS }],
          details: { agents, ...(modelErrors.length ? { modelErrors } : {}) },
        };
      },
      ...listRenderers,
    });

  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      label: "Message Subagent",
      description:
        "Message a subagent: steer it if running, resume its session if finished. " +
        "Steering waits for submission; resuming returns before completion, with the result steered back later.",
      promptSnippet:
        "After resuming, end your turn or do independent work. Do not wait, poll, or invent results.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact name returned by subagent; the same handle works after completion.",
        }),
        message: Type.String({
          description:
            "Message text.",
        }),
      }),
      ...messageRenderers,

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          return fail("Provide the subagent's `name` to steer (if running) or resume (if finished).");
        }
        const message = params.message?.trim();
        if (!message) return fail("`message` is required to steer or resume a subagent.");

        if (!isHerdrAvailable()) {
          return herdrUnavailableResult();
        }

        const name = requestedName;
        const runningMatch = [...runningSubagents.values()].find((r) => r.name === name);
        let sessionPath = runningMatch?.sessionFile;
        if (!sessionPath) {
          const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
          const registry = readNameRegistry(artifactDir);
          sessionPath = registryEntry(registry, name)?.sessionFile;
          if (!sessionPath) {
            const known = Object.keys(registry);
            return fail(`No subagent named "${name}" in this session. ` + (known.length
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet."));
          }
        }
        const sessionKey = resolve(sessionPath);
        if (startingSessions.has(sessionKey)) {
          return fail(`Subagent "${name}" is still starting; message it once it has started.`);
        }
        // Capture this lifecycle before queueing: a session switch must not send into the next session.
        const deliverySignal = signal ? AbortSignal.any([signal, getModuleAbortSignal()]) : getModuleAbortSignal();
        return messageInOrder(sessionKey, deliverySignal, async () => {
          // Look up again after the preceding delivery: it may have resumed the child.
          const runningSession = [...runningSubagents.values()].find((r) => resolve(r.sessionFile) === sessionKey);
          const steered = runningSession && await steerLive(runningSession, message, deliverySignal);
          if (steered) return steered;

          // Restore the saved identity and tool restrictions; refuse rather than lose them.
          const loadout = readSubagentLoadout(sessionPath);
          // External CLIs keep their own transcripts.
          if (!loadout?.claude && !loadout?.native && !existsSync(sessionPath)) {
            return fail(`Subagent "${name}" is registered but its session file is gone ` +
              `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`);
          }
          if (!loadout) {
            return fail(`Cannot safely resume "${name}": no loadout snapshot found for this session ` +
              `(it predates loadout snapshots, or its .loadout.json sidecar was removed). ` +
              `Resuming would drop its system prompt and tool restrictions, so this is refused. ` +
              `Re-run the task as a fresh subagent instead.`);
          }
          const claudeSession = loadout.claude?.session;
          const nativeSession = loadout.native && nativeSessionId(sessionPath);
          if (loadout.native && !nativeSession) {
            return fail(`Cannot resume "${name}": ${loadout.native.kind} did not report a session ID. Check its setup or spawn a fresh subagent.`);
          }
          const resumedSessionId = nativeSession ?? claudeSession ?? getSessionId(sessionPath) ?? name;
          startingSessions.add(sessionKey);
          // A resumed run is autonomous; a live child taken back keeps how it was launched.
          const watchRun = (surface: string, herdrName: string, interactive = false, codexPending?: () => boolean): RunningSubagent => {
            const running: RunningSubagent = {
              id: randomUUID().slice(0, 8), name, task: message, agent: loadout.agent ?? undefined,
              surface, herdrName, startTime: Date.now(), sessionFile: sessionPath, interactive, codexPending,
              ...(claudeSession ? { claudeSession } : {}),
              ...(loadout.native ? { native: loadout.native.kind } : {}),
            };
            runningSubagents.set(running.id, running);
            watchAndDeliver(running);
            return running;
          };
          let running: RunningSubagent;
          try {
            // Adopt a live child lost during a parent restart instead of opening its transcript twice.
            const live = await launchDeps.findSessionAgent(nativeSession ?? claudeSession ?? sessionKey);
            deliverySignal.throwIfAborted();
            const steeredLive = live && await steerLive(watchRun(live.pane, live.agent, loadout.interactive), message, deliverySignal);
            if (steeredLive) return steeredLive;
            const cwd = loadout.cwd ?? ctx.cwd;
            const resumedLoadout = { ...loadout, interactive: false };
            let launch: AgentLaunch;
            if (loadout.native) {
              resumedLoadout.native = { ...loadout.native, run: randomUUID(), autoExit: true };
              launch = { name, cwd, ...nativeLaunch(resumedLoadout.native, sessionPath, nativeSession) };
            } else if (claudeSession) {
              launch = { name, kind: "claude", args: claudeArgs(loadout, sessionPath, { autoExit: true, resume: true }), env: {}, cwd };
            } else {
              const args = ["--session", sessionPath, "-e", join(SUBAGENTS_DIR, "subagent-done.ts")];
              applyLoadoutToArgs(args, loadout, sessionPath);
              args.push(...await integrationArgs(loadout.agentDir ?? getAgentDir()));
              launch = { name, kind: "pi", args, env: subagentEnv(loadout, { name, sessionFile: sessionPath, autoExit: true }), cwd };
            }
            deliverySignal.throwIfAborted();
            // This run is autonomous: a parent that restarts and takes it back must see that.
            writeSubagentLoadout(sessionPath, resumedLoadout);
            clearStaleMarkers(sessionPath);
            const started = await startTracked(launch, message, deliverySignal);
            running = watchRun(started.surface, started.agent, false, started.codexPending);
          } finally {
            startingSessions.delete(sessionKey);
          }
          return {
            content: [{ type: "text", text: `Session "${name}" resumed.${running.codexPending?.() ? ` ${CODEX_PENDING}` : ""}` }],
            details: {
              id: running.id, name, sessionId: resumedSessionId, sessionFile: sessionPath,
              pane: running.surface, status: "started",
            },
          };
        });
      },
    });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName, ctx.cwd);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found among permitted project or global agents.`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: ${JSON.stringify(agentName)}, name: ${JSON.stringify(displayName)}, task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  registerMessageRenderers(pi);
}
