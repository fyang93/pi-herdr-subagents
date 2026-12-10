/**
 * Claude Code hook for a Claude subagent, loaded from the claude-plugin directory: hands its
 * final answer to the parent as the `.exit` marker a pi subagent writes. The launch sets
 * PI_CLAUDE_HOOK_BASE (the session base) and PI_CLAUDE_HOOK_MODE. `auto` ends an autonomous
 * run at its first Stop; `keep` keeps the latest answer until `end`, when the user leaves
 * Claude. Stop does not fire when someone interrupts a turn, which leaves the run open.
 * Without PI_CLAUDE_HOOK_BASE (Claude started some other way) the hook does nothing.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, renameSync } from "node:fs";

import { writeAtomicFile } from "./sidecar-file.ts";

const CHUNK_SIZE = 64 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

function readHookInput(): Record<string, unknown> {
  if (process.stdin.isTTY) return {};
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function expectedSession(base: string): string | undefined {
  try {
    const session = JSON.parse(readFileSync(`${base}.loadout.json`, "utf8"))?.claude?.session;
    return typeof session === "string" && session ? session : undefined;
  } catch {
    return undefined;
  }
}

function assistantText(entry: any): string | undefined {
  if (entry?.type !== "assistant" || entry.isSidechain === true) return undefined;
  const content = entry.message?.role === "assistant" ? entry.message.content : undefined;
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((block: any) => block?.type === "text" && typeof block.text === "string" && block.text.trim() ? [block.text] : [])
    .join("\n");
  return text.trim() ? text : undefined;
}

/** Stream Claude's JSONL transcript in bounded chunks as a fallback when Stop omits last_assistant_message. */
function lastAssistantFromTranscript(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
    let pos = 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let oversized = false;
    let latest: string | undefined;
    const handleLine = (raw: Buffer) => {
      const text = raw.toString("utf8").trim();
      if (!text) return;
      try {
        const message = assistantText(JSON.parse(text));
        if (message !== undefined) latest = message;
      } catch { /* Ignore malformed/partial transcript lines in fallback mode. */ }
    };
    while (pos < stat.size) {
      const read = readSync(fd, chunk, 0, Math.min(CHUNK_SIZE, stat.size - pos), pos);
      if (read <= 0) break;
      let start = 0;
      for (let nl = chunk.indexOf(0x0a, start); nl !== -1 && nl < read; nl = chunk.indexOf(0x0a, start)) {
        const seg = chunk.subarray(start, nl);
        if (!oversized && lineBytes + seg.length <= MAX_LINE_BYTES) {
          handleLine(lineParts.length ? Buffer.concat([...lineParts, seg]) : seg);
        }
        lineParts = [];
        lineBytes = 0;
        oversized = false;
        start = nl + 1;
      }
      if (start < read && !oversized) {
        const rem = chunk.subarray(start, read);
        if (lineBytes + rem.length <= MAX_LINE_BYTES) {
          lineParts.push(Buffer.from(rem));
          lineBytes += rem.length;
        } else {
          oversized = true;
          lineParts = [];
        }
      }
      pos += read;
    }
    if (!oversized && lineBytes > 0) handleLine(Buffer.concat(lineParts));
    return latest;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

const event = process.argv[2];
const { PI_CLAUDE_HOOK_BASE: base, PI_CLAUDE_HOOK_MODE: mode } = process.env;
const answer = `${base}.answer`;
const write = (file: string, marker: object) => writeAtomicFile(file, JSON.stringify(marker));
if (!base) {
  // Not a subagent launch.
} else if (event === "stop" || (event === "end" && mode !== "auto")) {
  const input = readHookInput();
  const expected = expectedSession(base);
  const actual = typeof input.session_id === "string" && input.session_id ? input.session_id : undefined;
  if (expected && actual && actual !== expected) {
    // Another session now owns this pane (e.g. after /clear or /resume); never overwrite the original subagent.
  } else if (event === "stop") {
    const direct = typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined;
    const summary = direct && direct.trim()
      ? direct
      : (typeof input.transcript_path === "string" && input.transcript_path ? lastAssistantFromTranscript(input.transcript_path) : undefined) ?? direct ?? "";
    write(mode === "auto" ? `${base}.exit` : answer, { type: "done", summary });
  } else {
    try {
      renameSync(answer, `${base}.exit`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      write(`${base}.exit`, { type: "done" });
    }
  }
}
