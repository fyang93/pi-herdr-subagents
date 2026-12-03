/** The Pi JSONL transcript and active-branch semantics; not the extension's sidecar store. */
import { parseSessionEntries, type FileEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SeededSubagentSessionMode = "lineage-only" | "fork";

/**
 * The active branch up to the turn that spawns the fork: the assistant message holding
 * the spawning tool call is left out, since its batch is unresolved. A run need not
 * start with a user message (a subagent's result can start one), so that is no boundary.
 * A call made from a codemode script has a nested id (`call-1/1`); the transcript holds
 * its enclosing call (`call-1`).
 */
function forkContext(branch: SessionEntry[], forkPoint?: string): SessionEntry[] {
  const encloses = (id: unknown) => typeof id === "string" && (forkPoint === id || !!forkPoint?.startsWith(`${id}/`));
  const spawning = branch.findIndex((entry) =>
    entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some((part) => part.type === "toolCall" && encloses(part.id)));
  return spawning === -1 ? branch : branch.slice(0, spawning);
}

export function seedSubagentSessionFile(params: {
  mode: SeededSubagentSessionMode;
  parentSessionFile: string;
  /** The parent's active branch (root to leaf), copied in fork mode. */
  parentBranch: SessionEntry[];
  /** The tool call spawning the fork; the branch is copied up to the message holding it. */
  forkPoint?: string;
  childSessionFile: string;
  childCwd: string;
}): void {
  const header = {
    type: "session",
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: params.childCwd,
    parentSession: params.parentSessionFile,
  };
  const entries = params.mode === "fork" ? forkContext(params.parentBranch, params.forkPoint) : [];
  mkdirSync(dirname(params.childSessionFile), { recursive: true, mode: 0o700 });
  writeFileSync(params.childSessionFile, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
}

/**
 * Read only the first line of a file: session files grow to many MB, but the
 * header is always the first JSON line. Returns it (sans newline), or null.
 */
function readFirstLine(path: string, maxBytes = 65536): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
    if (bytes <= 0) return null;
    const nl = buf.indexOf(0x0a); // '\n'
    const end = nl === -1 || nl >= bytes ? bytes : nl;
    return buf.toString("utf8", 0, end);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Read the canonical session id from a session file's header.
 *
 * pi's `--session <id>` flag resolves against this header `id` (exact match,
 * then prefix), NOT the filename — so this is the value to hand back to the
 * orchestrator for follow-ups.
 */
export function getSessionId(sessionFile: string): string | null {
  const firstLine = readFirstLine(sessionFile)?.trim();
  if (!firstLine) return null;
  try {
    const entry = JSON.parse(firstLine) as { type?: string; id?: string };
    return entry.type === "session" && typeof entry.id === "string" ? entry.id : null;
  } catch {
    return null;
  }
}

/**
 * Find the last assistant message text in a list of entries.
 *
 * Falls back to the `errorMessage` field when the last assistant message has
 * `stopReason: "error"` and no usable text content — this happens when
 * auto-retry exhausts on a provider overload / rate limit / server error, and
 * without this fallback the parent would silently see a stale earlier message.
 */
export function findLastAssistantMessage(entries: SessionEntry[]): string | null {
  const last = findLastAssistantText(entries);
  if (last === null || last.startsWith("Subagent error: ")) return last;
  // An extension message (e.g. a background fetch finishing) can start another run
  // after the agent already gave its answer; that run's short reply must not
  // replace it. Keep every completed reply since the last user input.
  const replies: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = messageOf(entries[i]);
    if (message?.role === "user") break;
    if (message?.role !== "assistant" || message.stopReason !== "stop") continue;
    const text = textOf(message);
    if (text) replies.unshift(text);
  }
  return replies.length > 1 && replies[replies.length - 1] === last ? replies.join("\n\n") : last;
}

type AgentMessage = Extract<SessionEntry, { type: "message" }>["message"];
type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

const messageOf = (entry: FileEntry): AgentMessage | undefined => entry.type === "message" ? entry.message : undefined;

function textOf(message: AssistantMessage): string {
  const text = message.content
    .flatMap((block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "" ? [block.text] : [])
    .join("\n");
  return text.trim() ? text : "";
}

function findLastAssistantText(entries: SessionEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = messageOf(entries[i]);
    if (message?.role !== "assistant") continue;
    const text = textOf(message);
    if (text) return text;
    if (message.stopReason === "error" && typeof message.errorMessage === "string" && message.errorMessage.trim() !== "") {
      return `Subagent error: ${message.errorMessage.trim()}`;
    }
  }
  return null;
}

export interface SessionStats {
  model: string | null;
  provider: string | null;
  /** The model's context window from pi's model registry, when known. */
  contextWindow?: number;
  toolCount: number;
  /** Cumulative token usage across all assistant turns. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Current context size: the last assistant turn's totalTokens. */
  contextTokens: number;
  /** Cumulative cost in USD across all assistant turns. */
  cost: number;
}

/**
 * Aggregate a completed subagent session's entries into stats for display: model,
 * tool-call count, billed token usage + cost, and current context size. Billing counts
 * what Pi's own session stats count: assistant turns, tool results that ran a model,
 * standalone usage entries, compactions and branch summaries. The context size is the
 * last assistant turn's `totalTokens` (the live context window occupancy).
 */
export function summarizeSessionStats(entries: FileEntry[]): SessionStats {
  const stats: SessionStats = {
    model: null,
    provider: null,
    toolCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextTokens: 0,
    cost: 0,
  };
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const bill = (usage: any) => {
    if (!usage || typeof usage !== "object") return;
    stats.inputTokens += num(usage.input);
    stats.outputTokens += num(usage.output);
    stats.cacheReadTokens += num(usage.cacheRead);
    stats.cacheWriteTokens += num(usage.cacheWrite);
    stats.cost += num(usage.cost?.total);
  };

  for (const entry of entries as any[]) {
    if (entry.type === "model_change") {
      if (typeof entry.modelId === "string" && entry.modelId) stats.model = entry.modelId;
      if (typeof entry.provider === "string" && entry.provider) stats.provider = entry.provider;
    } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      bill(entry.usage);
      // After a compaction the context size is unknown until the next assistant turn, as Pi treats it.
      if (entry.type === "compaction") stats.contextTokens = 0;
    } else if (entry.type === "message" && entry.message?.role === "toolResult") {
      bill(entry.message.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      const msg = entry.message;
      if (typeof msg.model === "string" && msg.model) stats.model = msg.model;
      if (typeof msg.provider === "string" && msg.provider) stats.provider = msg.provider;
      if (Array.isArray(msg.content)) stats.toolCount += msg.content.filter((block: any) => block?.type === "toolCall").length;
      bill(msg.usage);
      if (num(msg.usage?.totalTokens) > 0) stats.contextTokens = num(msg.usage.totalTokens);
    }
  }

  return stats;
}

/**
 * The tool a running session is executing: the last message is an assistant
 * tool call with no result after it. Reads only the file's tail.
 */
export function currentTool(sessionFile: string, tailBytes = 64 * 1024): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, tailBytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry: any;
      try { entry = JSON.parse(lines[i]); } catch { continue; } // blank, or cut by the tail
      if (entry?.type !== "message") continue;
      const message = entry.message;
      if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
      const calls = message.content.filter((part: any) => part?.type === "toolCall" && typeof part.name === "string");
      return calls.at(-1)?.name;
    }
  } catch {} // missing or unreadable: no tool to show
  finally { if (fd !== undefined) closeSync(fd); }
  return undefined;
}

/** None for external CLIs (which store their own transcript); lenient like Pi for existing files. */
export function readSessionStats(sessionFile: string): SessionStats | null {
  if (!existsSync(sessionFile)) return null;
  let entries: FileEntry[];
  try { entries = parseSessionEntries(readFileSync(sessionFile, "utf8")); }
  catch { entries = []; }
  return summarizeSessionStats(entries);
}
