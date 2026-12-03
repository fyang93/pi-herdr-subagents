/**
 * Claude Code hook for a Claude subagent, loaded from the claude-plugin directory: hands its
 * final answer to the parent as the `.exit` marker a pi subagent writes. The launch sets
 * PI_CLAUDE_HOOK_BASE (the session base) and PI_CLAUDE_HOOK_MODE. `auto` ends an autonomous
 * run at its first Stop; `keep` keeps the latest answer until `end`, when the user leaves
 * Claude. Stop does not fire when someone interrupts a turn, which leaves the run open.
 * Without PI_CLAUDE_HOOK_BASE (Claude started some other way) the hook does nothing.
 */
import { existsSync, readFileSync, renameSync } from "node:fs";

import { writeAtomicFile } from "./sidecar-file.ts";

const event = process.argv[2];
const { PI_CLAUDE_HOOK_BASE: base, PI_CLAUDE_HOOK_MODE: mode } = process.env;
const answer = `${base}.answer`;
const write = (file: string, marker: object) => writeAtomicFile(file, JSON.stringify(marker));
if (!base) {
  // Not a subagent launch.
} else if (event === "stop") {
  const input = JSON.parse(readFileSync(0, "utf8"));
  write(mode === "auto" ? `${base}.exit` : answer, { type: "done", summary: input.last_assistant_message ?? "" });
} else if (event === "end" && mode !== "auto") {
  if (existsSync(answer)) renameSync(answer, `${base}.exit`);
  else write(`${base}.exit`, { type: "done" });
}
