/** Durable subagent records shared by the parent and child, independent of Pi JSONL. */
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isNativeCli, type NativeLoadout } from "./native-state.ts";
import { writeAtomicFile } from "./sidecar-file.ts";

/**
 * A snapshot of the subagent loadout used by `subagent_message({ name })`.
 *
 * Written next to the session file as `<sessionFile>.loadout.json` at spawn
 * time. Native resume restores history, model and thinking, but rebuilds the
 * system prompt and tools from the current CLI flags and patches the session
 * to match — a bare `--session` resume drops the identity and tool restriction.
 * Resume therefore replays this snapshot's `--tools` restriction, identity,
 * spawn whitelist, cwd, and config dir (not the model, which the session
 * owns). Extensions are discovered from the current configuration.
 * Storing the resolved loadout (rather than re-deriving from the agent `.md` by name) keeps
 * resume faithful even if the agent definition is later edited, moved, or
 * deleted.
 */
export interface SubagentLoadout {
  /** Agent profile name (for PI_SUBAGENT_AGENT); older snapshots may have null. */
  agent: string | null;
  /** The `--tools` allowlist string, or null when the spawn was unrestricted. */
  toolAllowlist: string | null;
  /** How the identity text was applied: append/replace, or null. */
  systemPromptMode: "append" | "replace" | null;
  /** The system-prompt/identity text, only when it lived in the system prompt. */
  identity: string | null;
  /** Agents this subagent was allowed to spawn (for PI_SUBAGENT_ALLOWED). */
  spawnable: string[] | null;
  /** Whether a human drives it, so a blocked dialog does not wake the parent; absent in older snapshots. */
  interactive?: boolean;
  /** Working directory the subagent ran in, or null. */
  cwd: string | null;
  /** PI_CODING_AGENT_DIR the subagent resolved config/extensions from, or null. */
  agentDir: string | null;
  /**
   * A Claude Code subagent's session id and model. Its session file is then only the base
   * of its sidecars: Claude keeps the transcript, and resumes it by this id.
   */
  claude?: { session: string; model: string | null; thinking?: string | null };
  /** The CLI owns its transcript and assigns the session ID, recorded separately. */
  native?: NativeLoadout;
  /** Profile `args` appended to every launch and resume; absent in older snapshots. */
  args?: string[];
}

/** Path of the loadout sidecar written next to a subagent session file. */
export function loadoutSidecarPath(sessionFile: string): string {
  return `${sessionFile}.loadout.json`;
}

/** Persist a subagent's resolved loadout beside its session file; a failure fails the launch. */
export function writeSubagentLoadout(sessionFile: string, loadout: SubagentLoadout): void {
  writeAtomicFile(loadoutSidecarPath(sessionFile), JSON.stringify(loadout));
}

const isNullableString = (value: unknown) => value === null || typeof value === "string";

/** Read a subagent's loadout snapshot, or null if absent, unparseable, or malformed. */
export function readSubagentLoadout(sessionFile: string): SubagentLoadout | null {
  try {
    const parsed = JSON.parse(readFileSync(loadoutSidecarPath(sessionFile), "utf8"));
    // A malformed snapshot must refuse resume, not launch with default prompt/tools.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const valid =
      ["agent", "toolAllowlist", "identity", "cwd", "agentDir"].every((key) => isNullableString(parsed[key])) &&
      (parsed.systemPromptMode === null || parsed.systemPromptMode === "append" || parsed.systemPromptMode === "replace") &&
      (parsed.spawnable === null || (Array.isArray(parsed.spawnable) && parsed.spawnable.every((name: unknown) => typeof name === "string"))) &&
      (parsed.interactive === undefined || typeof parsed.interactive === "boolean") &&
      (parsed.args === undefined || (Array.isArray(parsed.args) && parsed.args.every((arg: unknown) => typeof arg === "string"))) &&
      (parsed.claude === undefined || (typeof parsed.claude?.session === "string" && isNullableString(parsed.claude.model) &&
        (parsed.claude.thinking === undefined || isNullableString(parsed.claude.thinking)))) &&
      (parsed.native === undefined || (parsed.claude === undefined &&
        isNativeCli(parsed.native?.kind) && isNullableString(parsed.native.model) &&
        (parsed.native.thinking === undefined || isNullableString(parsed.native.thinking)) &&
        typeof parsed.native.run === "string" && typeof parsed.native.autoExit === "boolean"));
    return valid ? (parsed as SubagentLoadout) : null;
  } catch {
    return null;
  }
}

// ── Inbox ────────────────────────────────────────────────────────────────────

/** Publish privately by rename, with monotonic filenames preserving send order. */
function publishJson(directory: string, value: unknown): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, `${String(process.hrtime.bigint()).padStart(20, "0")}-${randomUUID()}.json`);
  writeAtomicFile(file, JSON.stringify(value));
  return file;
}

/** Publish a message atomically; the child deletes the file once it enters Pi's conversation. */
export function publishInboxMessage(sessionFile: string, message: string): string {
  return publishJson(`${sessionFile}.inbox`, { message });
}

function listPublishedFiles(directory: string): string[] {
  return readdirSync(directory).filter(name => name.endsWith(".json")).sort().map(name => join(directory, name));
}

/** Missing is undefined; malformed is null; an IO failure must remain visible. */
function readPublishedText(file: string, key: "message" | "question"): string | null | undefined {
  try {
    const text = JSON.parse(readFileSync(file, "utf8"))?.[key];
    return typeof text === "string" ? text : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Read a queued inbox message; discard malformed files, but not transient read failures. */
export function readInboxMessage(file: string): string | null | undefined {
  return readPublishedText(file, "message");
}

/** Pending message files in send order, including malformed ones. */
export function pendingInboxMessages(sessionFile: string): string[] {
  const dir = `${sessionFile}.inbox`;
  try { return listPublishedFiles(dir); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/** Failed cleanup is retried without re-delivery; warn once per file, not on every poll. */
export function removeConsumedFile(file: string, pendingCleanup: Set<string>): boolean {
  try {
    rmSync(file, { force: true });
    pendingCleanup.delete(file);
    return true;
  } catch (error) {
    if (!pendingCleanup.has(file)) console.warn(`Could not remove consumed subagent file ${file}: ${error}`);
    pendingCleanup.add(file);
    return false;
  }
}

// ── Questions ────────────────────────────────────────────────────────────────
// A subagent's questions are immutable files in `<session>.ask/`, each published by
// rename: the child never rewrites what the parent may be reading, and the parent
// removes only the questions it delivered.

/** Publish a question for the parent; throws when it cannot be written. */
export function publishQuestion(sessionFile: string, question: string): void {
  publishJson(`${sessionFile}.ask`, { question });
}

/** Questions waiting for delivery, in the order asked, and the files holding them (malformed ones included). */
export function pendingQuestions(sessionFile: string, consumed?: ReadonlySet<string>): { files: string[]; questions: string[] } {
  const dir = `${sessionFile}.ask`;
  let files: string[] = [];
  try { files = listPublishedFiles(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  files = files.filter((file) => !consumed?.has(file));
  const questions = files.flatMap((file) => {
    const question = readPublishedText(file, "question");
    return question?.trim() ? [question] : [];
  });
  return { files, questions };
}

// ── Name registry ────────────────────────────────────────────────────────────
// Each spawner session (the top-level pi session, or a worker that spawns its
// own children) gets a registry mapping a subagent's display name to the
// session file it ran in. Names are unique per spawner session and persist on
// disk, so `subagent_message({ name })` can steer a running subagent or resume
// a finished one by the same handle — even across a pi restart. The registry
// lives in the spawner's own artifact dir, which is directly addressable from
// the spawner's session id (no sessions-tree scan, so resume stays fast).

export interface NameRegistryEntry {
  /** Absolute path to the subagent's session .jsonl file; its header holds the session id. */
  sessionFile: string;
}

export type NameRegistry = Record<string, NameRegistryEntry>;

/** Path of the name registry for a given spawner session's artifact dir. */
export function nameRegistryPath(artifactDir: string): string {
  return join(artifactDir, "subagent-registry.json");
}

/** Only a missing registry is empty; damaged or unreadable registries must never be overwritten. */
export function readNameRegistry(artifactDir: string): NameRegistry {
  const file = nameRegistryPath(artifactDir);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        Object.values(parsed).some((entry: any) => !entry || typeof entry.sessionFile !== "string" || !entry.sessionFile.trim())) {
      throw new Error("Invalid name registry");
    }
    return parsed as NameRegistry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read subagent registry ${file}: ${error}`, { cause: error });
  }
}

/**
 * Register (or overwrite) a name → session mapping for a spawner session.
 * Writes atomically (temp file + rename) so a concurrent reader never sees a
 * partial registry. A failure throws: the name would otherwise not be addressable.
 */
export function registerName(
  artifactDir: string,
  name: string,
  entry: NameRegistryEntry,
): void {
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  // A computed key defines an own property for any name, `__proto__` included.
  const registry = { ...readNameRegistry(artifactDir), [name]: entry };
  writeAtomicFile(nameRegistryPath(artifactDir), JSON.stringify(registry, null, 2));
}

/** A name's entry in a registry, or null: only its own entries are names, `__proto__` included. */
export function registryEntry(registry: NameRegistry, name: string): NameRegistryEntry | null {
  const entry = Object.hasOwn(registry, name) ? registry[name] : undefined;
  return entry && typeof entry.sessionFile === "string" ? entry : null;
}
