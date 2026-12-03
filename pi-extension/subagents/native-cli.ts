/** Launch native TUIs with their own settings and approvals. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { prepareAgyRun } from "./agy-observer.ts";
import { isNativeSessionId, type SubagentLoadout } from "./session.ts";

export type NativeCli = "agy" | "codex";
type NativeLoadout = NonNullable<SubagentLoadout["native"]>;

/** Backend-specific flags only. Never inherit Pi's model or bypass these CLIs' permissions. */
export function nativeLaunch(native: NativeLoadout, base: string, session?: string) {
  const { kind, model, thinking, run } = native;
  const env: Record<string, string> = {};
  let args: string[];
  if (kind === "codex") {
    // Herdr adds --remote for this launch's private app-server. No hook or trust setup.
    env.PI_SUBAGENT_NATIVE_BASE = base;
    env.PI_SUBAGENT_NATIVE_RUN = run;
    env.CODEX_HOME = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
    args = [...(session ? ["resume", session] : []), "-c", "check_for_update_on_startup=false"];
    if (thinking && ["low", "medium", "high", "xhigh"].includes(thinking)) {
      args.push("-c", `model_reasoning_effort=${thinking}`);
    }
  } else {
    // Neutralize inherited legacy result-hook variables without touching the user's hooks.
    env.PI_SUBAGENT_NATIVE_BASE = "";
    env.PI_SUBAGENT_NATIVE_RUN = "";
    args = [...(session ? ["--conversation", session] : []), "--log-file", prepareAgyRun(base, run, session)];
  }
  if (model) args.push("--model", model);
  if (kind === "agy" && thinking && ["low", "medium", "high", "xhigh", "max"].includes(thinking)) {
    args.push("--effort", thinking);
  }
  return { kind, args, env };
}

export function nativeSessionId(base: string): string | undefined {
  try {
    const id = readFileSync(`${base}.native-id`, "utf8").trim();
    return isNativeSessionId(id) ? id : undefined;
  } catch { return undefined; }
}
