/** Native TUI launch arguments and agy's lifecycle hooks. */
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readSubagentLoadout, writeAtomicFile, type SubagentLoadout } from "./session.ts";

export type NativeCli = "agy" | "codex";
type NativeLoadout = NonNullable<SubagentLoadout["native"]>;
const FILE = fileURLToPath(import.meta.url);
const GROUP = "pi-herdr-subagents";
const HOOK_FILES = ["native-cli.ts", "session.ts"] as const;
const EVENTS = ["SessionStart", "PreInvocation", "Stop"] as const;
const NATIVE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

function agyConfigDir(): string {
  const key = "ANTIGRAVITY_CLI_CONFIG_DIR";
  const dir = join(homedir(), ".gemini/config");
  if (process.env[key] && resolve(process.env[key]!) !== dir) {
    throw new Error(`${key} does not change where agy reads hooks. Unset it, or set it to ${dir}.`);
  }
  return dir;
}

const installedHook = () => join(agyConfigDir(), "hooks", GROUP, "native-cli.ts");
const commandSuffix = (event: string) => [installedHook(), "agy", event].map(quote).join(" ");
const ourCommand = (hook: any, event: string): boolean =>
  hook?.type === "command" && typeof hook.command === "string" && hook.command.endsWith(` ${commandSuffix(event)}`);
const runnableCommand = (hook: any, event: string): boolean => {
  if (!ourCommand(hook, event)) return false;
  const prefix = hook.command.slice(0, -(` ${commandSuffix(event)}`).length);
  // Installer-generated POSIX quoted path, including escaped single quotes.
  if (!/^'(?:[^']|'\\''\x27)*'$/.test(prefix)) return false;
  const executable = prefix.slice(1, -1).replaceAll(`'\\''`, "'");
  try { accessSync(executable, constants.X_OK); return true; } catch { return false; }
};

function readConfig(file: string): Record<string, any> {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!record(data)) throw new Error(`Expected a JSON object in ${file}`);
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function currentHookCopy(): boolean {
  return HOOK_FILES.every(name => {
    try { return readFileSync(join(dirname(installedHook()), name), "utf8") === readFileSync(join(dirname(FILE), name), "utf8"); }
    catch { return false; }
  });
}

/** Explicit setup only: preserve other hooks, and do not grant hook trust or change permissions. */
export function installNativeHooks(): string {
  const dir = agyConfigDir();
  const hookDir = dirname(installedHook());
  mkdirSync(hookDir, { recursive: true, mode: 0o700 });
  for (const name of HOOK_FILES) {
    const source = join(dirname(FILE), name);
    const target = join(hookDir, name);
    const content = readFileSync(source, "utf8");
    let current: string | undefined;
    try { current = readFileSync(target, "utf8"); } catch { /* first install */ }
    if (content !== current) writeAtomicFile(target, content);
  }
  let file = join(dir, "hooks.json");
  // Preserve a dotfiles symlink while updating its target.
  try { file = realpathSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const data = readConfig(file);
  const events = data[GROUP] ??= {};
  if (!record(events)) throw new Error(`Expected a ${GROUP} object in ${file}`);
  let changed = false;
  for (const event of EVENTS) {
    const list = events[event] ??= [];
    if (!Array.isArray(list)) throw new Error(`Expected a ${event} array in ${file}`);
    const command = `${quote(process.execPath)} ${commandSuffix(event)}`;
    const existing = list.filter(hook => ourCommand(hook, event) ||
      (hook?.type === "command" && typeof hook.command === "string" && hook.command.endsWith(` ${[FILE, "agy", event].map(quote).join(" ")}`)));
    if (existing.length) {
      for (const hook of existing) {
        if (hook.command !== command) { hook.command = command; changed = true; }
      }
      continue;
    }
    list.push({ type: "command", command, timeout: 10 });
    changed = true;
  }
  if (changed) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeAtomicFile(file, JSON.stringify(data, null, 2) + "\n");
  }
  return file;
}

/** Backend-specific flags only. Never inherit Pi's model or bypass these CLIs' permissions. */
export function nativeLaunch(native: NativeLoadout, base: string, session?: string, cwd?: string) {
  const { kind, model, run } = native;
  const env: Record<string, string> = { PI_SUBAGENT_NATIVE_BASE: base, PI_SUBAGENT_NATIVE_RUN: run };
  let args: string[];
  if (kind === "codex") {
    // Herdr adds --remote for this launch's private app-server. No hook or trust setup.
    env.CODEX_HOME = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
    args = [...(session ? ["resume", session] : []), "-c", "check_for_update_on_startup=false"];
  } else {
    const dir = env.ANTIGRAVITY_CLI_CONFIG_DIR = agyConfigDir();
    const file = join(dir, "hooks.json");
    if (cwd) {
      try {
        const rel = relative(realpathSync(cwd), realpathSync(dirname(installedHook())));
        if (!rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
          throw new Error(`Refusing agy hooks inside the agent's writable workspace: ${dirname(installedHook())}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const group = readConfig(file)[GROUP];
    if (!currentHookCopy() || group?.enabled === false ||
        !EVENTS.every(event => Array.isArray(group?.[event]) && group[event].some((hook: unknown) => runnableCommand(hook, event)))) {
      throw new Error(`Missing agy result hooks in ${file}. Run ${quote(process.execPath)} ${quote(FILE)} --install agy.`);
    }
    args = session ? ["--conversation", session] : [];
  }
  if (model) args.push("--model", model);
  return { kind, args, env };
}

export function nativeSessionId(base: string): string | undefined {
  try {
    const id = readFileSync(`${base}.native-id`, "utf8").trim();
    return NATIVE_ID.test(id) ? id : undefined;
  } catch { return undefined; }
}

/** Read only the end of agy's transcript. Never reuse an answer from before the last USER_INPUT. */
function agyAnswer(transcript: unknown, id: string): string | undefined {
  const logs = join(homedir(), ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  if (typeof transcript !== "string" || transcript !== join(logs, "transcript.jsonl")) return;
  for (const path of [join(logs, "transcript_full.jsonl"), transcript]) {
    try {
      // Reject symlinked parents and non-regular files as well as a symlinked transcript.
      if (realpathSync(logs) !== logs) return;
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let lines: string[];
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) continue;
        const { size } = stat;
        const offset = Math.max(0, size - 1024 * 1024);
        const buffer = Buffer.alloc(size - offset);
        lines = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, offset)).toString("utf8").split("\n");
        if (offset) lines.shift();
      } finally { closeSync(fd); }
      for (const line of lines.reverse()) {
        let step;
        try { step = JSON.parse(line); } catch { continue; }
        if (step?.type === "USER_INPUT") break;
        if (step?.type === "PLANNER_RESPONSE" && step.source === "MODEL" && step.status === "DONE" &&
            typeof step.content === "string" && step.content.trim()) return step.content;
      }
    } catch { /* The full transcript may not exist. */ }
  }
}

function handleHook(event: string): void {
  // Always drain stdin, even in unrelated sessions, so the CLI cannot hit EPIPE.
  const raw = readFileSync(0, "utf8");
  const base = process.env.PI_SUBAGENT_NATIVE_BASE;
  const run = process.env.PI_SUBAGENT_NATIVE_RUN;
  if (!base || !isAbsolute(base) || !run) return;
  const native = readSubagentLoadout(base)?.native;
  if (native?.kind !== "agy" || native.run !== run) return;
  const input = JSON.parse(raw);
  const id = input?.conversationId;
  if (typeof id !== "string" || !NATIVE_ID.test(id)) return;
  const existing = nativeSessionId(base);
  if (existing && existing !== id) return; // The user may have switched sessions in the pane.
  if (!existing) writeAtomicFile(`${base}.native-id`, id);
  writeAtomicFile(`${base}.native-ready`, run);

  if (event === "PreInvocation") {
    rmSync(`${base}.answer`, { force: true });
    rmSync(`${base}.paused`, { force: true });
  } else if (event === "Stop" && input.terminationReason === "USER_CANCELED") {
    rmSync(`${base}.answer`, { force: true });
    writeAtomicFile(`${base}.paused`, "");
  } else if (event === "Stop") {
    if (input.fullyIdle !== true) return;
    const summary = agyAnswer(input.transcriptPath, id);
    const stoppedEarly = ["ERROR", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"].includes(input.terminationReason);
    const errorMessage = stoppedEarly ? (input.error || `Antigravity stopped: ${input.terminationReason}.`) :
      !summary?.trim() ? "agy stopped without a final assistant message." : undefined;
    writeAtomicFile(`${base}${native.autoExit ? ".exit" : ".answer"}`, JSON.stringify({
      type: errorMessage ? "error" : "done", summary, errorMessage,
    }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === FILE) {
  const [, , kindOrCommand, arg] = process.argv;
  if (kindOrCommand === "--install" && arg === "agy") {
    console.log(`Installed agy result hooks in ${installNativeHooks()}`);
  } else if (kindOrCommand === "agy" && (EVENTS as readonly string[]).includes(arg)) {
    try { handleHook(arg); }
    catch (error) { console.error(`pi-herdr-subagents: ${error instanceof Error ? error.message : error}`); }
    console.log(arg === "Stop" ? '{"decision":"stop"}' : "{}");
  } else {
    console.error(`Usage: ${basename(process.argv[0])} ${FILE} --install agy`);
    process.exitCode = 1;
  }
}
