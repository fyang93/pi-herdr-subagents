/** Rebuild the child process from its saved loadout, without consulting its profile. */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePiIntegration, piIntegrationPath, type AgentLaunch } from "./herdr.ts";
import { nativeLaunch } from "./native-cli.ts";
import type { SubagentLoadout } from "./session-store.ts";

export const EXTENSION_FILE = fileURLToPath(new URL("./index.ts", import.meta.url));
const DIR = dirname(EXTENSION_FILE);

let integrationReady: Promise<unknown> = Promise.resolve();

/** Start the initial check and let the calling session report installation or failure. */
export function checkPiIntegration(report: (installed: boolean) => void, warn: () => void): void {
  integrationReady = ensurePiIntegration().then(report, warn).catch(() => {});
}

async function integrationArgs(agentDir: string): Promise<string[]> {
  await integrationReady;
  if (!piIntegrationPath()) await ensurePiIntegration().catch(() => false);
  const integration = piIntegrationPath();
  if (!integration) throw new Error("herdr's pi integration is not installed, and subagents need it to report their sessions. Run `herdr integration install pi`.");
  const own = join(agentDir, "extensions", basename(integration));
  return ["-e", existsSync(own) ? own : integration];
}

/** herdr cannot encode multiline arguments, so the identity is passed as a file. */
function identityPath(loadout: Partial<SubagentLoadout>, sessionFile: string): string | undefined {
  if (!loadout.identity || !loadout.systemPromptMode) return;
  const file = `${sessionFile}.identity.md`;
  writeFileSync(file, loadout.identity, { encoding: "utf8", mode: 0o600 });
  return file;
}

/** The APPEND_SYSTEM.md Pi itself would load in the child's trusted cwd. */
function discoveredAppendFile(cwd: string, agentDir: string): string | undefined {
  const project = join(cwd, ".pi", "APPEND_SYSTEM.md");
  if (existsSync(project)) return project;
  const global = join(agentDir, "APPEND_SYSTEM.md");
  return existsSync(global) ? global : undefined;
}

/** Replay persisted trust, identity and delegation settings, not transient model choices. */
export function applyLoadoutToArgs(args: string[], loadout: Partial<SubagentLoadout>, sessionFile: string): void {
  args.push("--approve");
  const identity = identityPath(loadout, sessionFile);
  if (identity) {
    if (loadout.systemPromptMode === "replace") {
      args.push("--system-prompt", identity);
    } else {
      // --append-system-prompt replaces Pi's discovery, so pass the discovered file along.
      const discovered = loadout.cwd && loadout.agentDir ? discoveredAppendFile(loadout.cwd, loadout.agentDir) : undefined;
      if (discovered) args.push("--append-system-prompt", discovered);
      args.push("--append-system-prompt", identity);
    }
  }
  if (loadout.toolAllowlist) args.push("--tools", loadout.toolAllowlist);
  if (loadout.spawnable?.length) args.push("-e", EXTENSION_FILE);
}

/** Environment consumed by the child extension and helper. */
export function subagentEnv(loadout: SubagentLoadout, opts: { name: string; sessionFile: string; autoExit: boolean }): Record<string, string> {
  const env: Record<string, string> = {
    PI_SUBAGENT_ALLOWED: loadout.spawnable?.join(",") ?? "",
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

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function claudeArgs(loadout: SubagentLoadout, claude: NonNullable<SubagentLoadout["claude"]>, sessionFile: string, autoExit: boolean, resume: boolean): string[] {
  const { session, model, thinking } = claude;
  const args = [resume ? "--resume" : "--session-id", session, "--dangerously-skip-permissions"];
  if (model) args.push("--model", model);
  if (thinking && ["low", "medium", "high", "xhigh", "max"].includes(thinking)) args.push("--effort", thinking);
  const identity = identityPath(loadout, sessionFile);
  if (identity) args.push(loadout.systemPromptMode === "replace" ? "--system-prompt-file" : "--append-system-prompt-file", identity);
  const hook = (...hookArgs: string[]) => [{ hooks: [{
    type: "command",
    command: [process.execPath, join(DIR, "claude-hook.ts"), ...hookArgs, sessionFile].map(shellQuote).join(" "),
  }] }];
  const hooks = autoExit
    ? { Stop: hook("stop", "auto") }
    : { Stop: hook("stop", "keep"), SessionEnd: hook("end", "keep") };
  args.push("--settings", JSON.stringify({ hooks }), ...(loadout.args ?? []));
  return args;
}

type LaunchMode =
  | { kind: "spawn"; autoExit: boolean; model?: string; thinking?: string; skills?: string }
  | { kind: "resume"; nativeSession?: string };

export async function prepareChildLaunch(
  name: string, sessionFile: string, cwd: string, loadout: SubagentLoadout, mode: LaunchMode,
): Promise<AgentLaunch> {
  const autoExit = mode.kind === "resume" || mode.autoExit;
  if (loadout.native) {
    const launch = nativeLaunch(loadout.native, sessionFile, mode.kind === "resume" ? mode.nativeSession : undefined);
    return { name, cwd, ...launch, args: [...launch.args, ...(loadout.args ?? [])] };
  }
  if (loadout.claude) {
    return { name, cwd, kind: "claude", args: claudeArgs(loadout, loadout.claude, sessionFile, autoExit, mode.kind === "resume"), env: {} };
  }

  const args = ["--session", sessionFile, "-e", join(DIR, "subagent-done.ts")];
  if (mode.kind === "spawn") {
    // On resume Pi restores the session's model/thinking, including later switches.
    if (mode.model) args.push("--model", mode.model);
    if (mode.thinking) args.push("--thinking", mode.thinking);
  }
  applyLoadoutToArgs(args, loadout, sessionFile);
  args.push(...await integrationArgs(loadout.agentDir ?? getAgentDir()));
  args.push(...(loadout.args ?? []));
  const env = subagentEnv(loadout, { name, sessionFile, autoExit });
  if (mode.kind === "spawn" && mode.skills) env.PI_SUBAGENT_SKILLS = mode.skills;
  return { name, cwd, kind: "pi", args, env };
}
