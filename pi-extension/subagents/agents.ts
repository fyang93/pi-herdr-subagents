/**
 * Agent profiles: discovery of `.md` definitions (global, then project), their frontmatter,
 * the model name each resolves to, and the tool allowlist a child runs with.
 */
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { NATIVE_CLIS, type NativeCli } from "./native-state.ts";

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingProfile = (typeof THINKING_LEVELS)[number];

interface AgentDefaults {
  model?: string;
  tools?: string | string[];
  skills?: string;
  thinking?: ThinkingProfile;
  /** A `thinking` value that references `${NAME}`, resolved at launch like `model`. */
  thinkingRef?: string;
  /**
   * A non-empty list grants this agent the subagent spawning toolset and limits
   * it to spawning the listed agents — this, not the `tools` list, grants
   * spawning. Enforced in the child via the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  body?: string;
  disableModelInvocation?: boolean;
  /** Run the agent in a supported external CLI instead of Pi. */
  cli?: "claude" | NativeCli;
  /** Extra command-line arguments appended to the child's launch and resume. */
  args?: string[];
}

type AgentSource = "global" | "project";

export interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * Added to explicit tool allowlists when `subagent_agents` grants delegation.
 * Spawn targets are independently restricted by PI_SUBAGENT_ALLOWED.
 */
const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagents_list",
] as const;

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session); an empty set denies delegation.
 */
export const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (raw === undefined) return process.env.PI_SUBAGENT_AGENT ? new Set<string>() : null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
})();

function parseOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

/** `value` when it is one of `allowed`, else undefined. */
function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.includes(value as T) ? (value as T) : undefined;
}

/** A project's `.env` variables, read for lookups only: loading them would leak into every command pi runs. */
function projectEnv(cwd: string): Record<string, string | undefined> {
  try { return parseEnv(readFileSync(join(cwd, ".env"), "utf8")); } catch { return {}; }
}

/**
 * Expand `${NAME}` from the environment, else from the project's `.env`; `${NAME:-default}` falls back to
 * `default` when NAME is unset or blank. Report all missing names together.
 */
function resolveEnv(value: string | undefined, field: string, cwd: string): string | undefined {
  let dotenv: Record<string, string | undefined> | undefined;
  const missing = new Set<string>();
  const resolved = value?.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (match, name: string, fallback?: string) => {
    const found = process.env[name] ?? (dotenv ??= projectEnv(cwd))[name];
    if (found != null && found.trim()) return found.trim();
    if (fallback !== undefined && fallback.trim()) return fallback.trim();
    missing.add(name);
    return match;
  });
  if (missing.size) {
    const plural = missing.size > 1;
    throw new Error(`Subagent ${field} references unset environment variable${plural ? "s" : ""}: ${[...missing].join(", ")}. Set ${plural ? "them" : "it"} in the environment or the project's .env.`);
  }
  return resolved;
}

export function resolveModelEnv(model: string | undefined, cwd = process.cwd()): string | undefined {
  return resolveEnv(model, "model", cwd);
}

/** The definition's thinking level, expanding a `${NAME}` reference; an expanded value must be a known level. */
export function resolveThinkingEnv(def: Pick<AgentDefaults, "thinking" | "thinkingRef">, cwd = process.cwd()): ThinkingProfile | undefined {
  if (!def.thinkingRef) return def.thinking;
  const value = resolveEnv(def.thinkingRef, "thinking", cwd);
  const level = oneOf(value, THINKING_LEVELS);
  if (!level) throw new Error(`Subagent thinking "${value}" (from ${def.thinkingRef}) is not one of: ${THINKING_LEVELS.join(", ")}.`);
  return level;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  // Only files that open with frontmatter are agents; a README.md beside them is not.
  if (!/^---\r?\n/.test(content)) return null;
  let parsed: { frontmatter: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter<Record<string, unknown>>(content);
  } catch {
    return null;
  }
  const { frontmatter, body } = parsed;
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return null;
  const field = (key: string): string | undefined =>
    frontmatter[key] == null ? undefined : String(frontmatter[key]).trim();
  return {
    name: field("name") ?? fallbackName,
    description: field("description"),
    model: field("model"),
    tools: Array.isArray(frontmatter.tools) ? frontmatter.tools.map(String) : field("tools"),
    systemPromptMode: oneOf(field("system-prompt"), ["append", "replace"] as const),
    skills: field("skill") ?? (typeof frontmatter.skills === "boolean" ? undefined : field("skills")),
    thinking: oneOf(field("thinking"), THINKING_LEVELS),
    thinkingRef: field("thinking")?.includes("${") ? field("thinking") : undefined,
    subagentAgents: parseCommaList(field("subagent_agents")),
    autoExit: parseOptionalBoolean(frontmatter["auto-exit"]),
    interactive: parseOptionalBoolean(frontmatter.interactive),
    sessionMode: oneOf(field("session-mode"), ["standalone", "lineage-only", "fork"] as const),
    cwd: field("cwd"),
    body: body.trim() || undefined,
    disableModelInvocation: frontmatter["disable-model-invocation"] === true,
    cli: oneOf(field("cli"), ["claude", ...NATIVE_CLIS] as const),
    args: parseArgs(frontmatter.args),
  };
}

/** Each list item is one argument; a single value is one argument. */
function parseArgs(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

export function discoverAgentDefinitions(cwd = process.cwd()): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: join(getAgentDir(), "agents"), source: "global" },
    { path: join(cwd, ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      let content: string;
      try { content = readFileSync(join(dir, file), "utf8"); } catch { continue; } // e.g. a dangling link
      const parsed = parseAgentDefinition(content, file.replace(/\.md$/, ""));
      if (parsed) agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()];
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

// Same lookup as subagents_list: by declared name, project > global > package.
export function loadAgentDefaults(agentName: string, cwd?: string): AgentDefaults | null {
  return discoverAgentDefinitions(cwd).find((agent) => agent.name === agentName) ?? null;
}

const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/** Preserve Pi's allowlist or relative selector, enabling required child tools in the same mode. */
export function buildSubagentToolAllowlist(
  effectiveTools?: string | string[],
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (Array.isArray(effectiveTools) ? effectiveTools : [effectiveTools ?? ""])
    .flatMap((value) => value.trim().split(/[\s,]+/))
    .filter(Boolean);
  if (requested.length === 0) return null;

  const relative = requested.every((tool) => /^[+-]/.test(tool));
  if (!relative && requested.some((tool) => /^[+-]/.test(tool))) {
    throw new Error("tools must use either plain names or only +name/-name selectors, not both.");
  }
  for (const tool of requested) {
    if (!(relative ? /^[+-][a-zA-Z0-9_-]+$/ : /^[a-zA-Z0-9_*-]+$/).test(tool)) {
      throw new Error(`Invalid tool selector: ${tool}`);
    }
  }

  const required = [...SUBAGENT_CONTROL_TOOLS, ...(opts?.grantSpawning ? SPAWNING_TOOLS : [])];
  // Keep relative selectors ordered: Pi applies them left-to-right, so a Set
  // would incorrectly collapse sequences such as -bash,+bash,-bash.
  const allow = requested.filter((tool) => !relative || !required.some((name) => tool === `-${name}`));
  for (const tool of required) {
    const selector = relative ? `+${tool}` : tool;
    if (!allow.includes(selector)) allow.push(selector);
  }
  return allow.join(",");
}

export const NO_AGENTS = "No subagent definitions found. Add profiles to .pi/agents/ or your Pi config's agents/ directory; see examples/agents/ in this package.";
