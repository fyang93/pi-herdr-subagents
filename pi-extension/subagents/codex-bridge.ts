/** A private, transparent WebSocket ↔ stdio transport for Codex's native TUI. */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readSubagentLoadout, writeAtomicFile } from "./session.ts";

const FILE = fileURLToPath(import.meta.url);
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MAX_MESSAGE = 128 * 1024 * 1024; // Codex's own remote transport limit.
// Codex's composer trims pasted input before emitting the request.
const fingerprint = (message: string) => createHash("sha256").update(message.replaceAll("\r\n", "\n").trim()).digest("hex");
const clear = (base: string, ...suffixes: string[]) => suffixes.forEach(suffix => rmSync(`${base}.${suffix}`, { force: true }));

export function codexReceipt(base: string, run: string) {
  try {
    const entry = JSON.parse(readFileSync(`${base}.codex-input`, "utf8"));
    if (entry?.run === run && Number.isSafeInteger(entry.seq) && typeof entry.hash === "string" &&
        (typeof entry.accepted === "boolean" || entry.accepted === null)) {
      return { seq: entry.seq as number, hash: entry.hash as string, accepted: entry.accepted as boolean | null };
    }
  } catch { /* No acknowledgment yet. */ }
}
export const codexPromptHash = fingerprint;

/** Codex's TUI retries these steer races or requeues the message itself. */
function steerMayRetry(error: any): boolean {
  return !!error && (error.data?.codexErrorInfo?.activeTurnNotSteerable != null ||
    error.message === "no active turn to steer" ||
    (typeof error.message === "string" && /^expected active turn id `[^`]+` but found `[^`]+`$/.test(error.message)));
}

/** Observe only the original TUI thread. No RPCs are created or answered here. */
export function observeCodex(base: string, run: string, expected?: string, onSwitch?: (previous: string, next: string) => void) {
  type Request = { method: string; hash?: string; seq?: number };
  const pending = new Map<string | number, Request>();
  let thread: string | undefined;
  let turn: string | undefined, finished: string | undefined;
  let seq = 0, lastReceipt = 0;
  let detached = false;
  // Prefer finalAnswer; commentary may contain progress reports, not the result.
  let answer: string | undefined, unclassified: string | undefined;
  const file = (suffix: string, data: string) => writeAtomicFile(`${base}.${suffix}`, data);
  const loadout = () => {
    const native = readSubagentLoadout(base)?.native;
    return native?.kind === "codex" && native.run === run ? native : undefined;
  };
  const select = (id: unknown) => {
    if (typeof id !== "string" || !ID.test(id)) return;
    if ((expected && id !== expected) || (thread && id !== thread)) {
      detached = true;
      file("codex-detached", run);
      if (thread) onSwitch?.(thread, id);
      return;
    }
    if (!thread) {
      thread = id;
      file("native-id", id);
      file("native-ready", run);
    }
  };
  const begin = (id: unknown) => {
    if (typeof id !== "string" || id === turn || id === finished) return;
    turn = id;
    answer = unclassified = undefined;
    clear(base, "exit", "answer", "paused");
  };
  return {
    request(raw: string) {
      if (detached) return;
      const msg = JSON.parse(raw);
      const { id, method, params } = msg;
      if (typeof id !== "string" && typeof id !== "number") return;
      if (["thread/start", "thread/resume", "thread/fork"].includes(method) && !params?.ephemeral) {
        pending.set(id, { method });
      } else if ((method === "turn/start" || method === "turn/steer") && thread && params?.threadId === thread) {
        const texts = Array.isArray(params.input) && params.input.filter((part: any) => part?.type === "text" && typeof part.text === "string");
        const hash = texts && texts.length === 1 ? fingerprint(texts[0].text) : undefined;
        pending.set(id, { method, hash, seq: ++seq });
      }
    },
    response(raw: string) {
      if (detached) return;
      const msg = JSON.parse(raw);
      const request = !msg.method && pending.get(msg.id);
      if (request) pending.delete(msg.id);
      const { method, params, result } = msg;
      // Unrelated notifications include nonce-less child threads and TUI title generation.
      if (!request && (!thread || params?.threadId !== thread ||
          !["turn/started", "item/completed", "turn/completed"].includes(method))) return;
      const native = loadout();
      if (!native) return;
      if (request) {
        if (request.method.startsWith("thread/")) {
          if (!result?.thread?.ephemeral) select(result?.thread?.id);
        } else {
          if (!turn && request.method === "turn/start" && result?.turn?.status === "inProgress") begin(result.turn.id);
          if (request.hash && request.seq !== undefined && request.seq > lastReceipt) {
            lastReceipt = request.seq;
            const accepted = request.method === "turn/steer" && steerMayRetry(msg.error) ? null : !msg.error;
            file("codex-input", JSON.stringify({ run, seq: lastReceipt, hash: request.hash, accepted }));
          }
        }
      } else if (method === "turn/started") {
        begin(params.turn?.id);
      } else if (method === "item/completed" && turn && params.turnId === turn && params.item?.type === "agentMessage") {
        const { text, phase } = params.item;
        if (typeof text !== "string" || !text.trim()) return;
        if (phase === "final_answer") answer = text;
        else if (phase == null) unclassified = text;
      } else if (method === "turn/completed" && turn && params.turn?.id === turn) {
        if (params.turn.status === "interrupted") {
          file("paused", "");
        } else if (params.turn.status === "completed" || params.turn.status === "failed") {
          const summary = answer ?? unclassified;
          const errorMessage = params.turn.status === "failed"
            ? params.turn.error?.message || "Codex turn failed."
            : !summary ? "Codex completed without a final assistant message." : undefined;
          file(native.autoExit ? "exit" : "answer", JSON.stringify({ type: errorMessage ? "error" : "done", summary, errorMessage }));
        }
        finished = turn;
        turn = undefined;
      }
    },
  };
}

function reportSwitch(previous: string, next: string): void {
  if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) return;
  const herdr = process.env.HERDR_BIN_PATH || "herdr";
  const options = { encoding: "utf8" as const, timeout: 2000 };
  // Resolve from the child's inherited pane, including a pane that moved.
  execFile(herdr, ["pane", "current", "--current"], options, (error, stdout) => {
    if (error) return;
    let pane;
    try { pane = JSON.parse(stdout)?.result?.pane; } catch { return; }
    if (pane?.agent === "codex" && pane?.agent_session?.value === previous && typeof pane.pane_id === "string") {
      execFile(herdr, ["pane", "report-agent-session", pane.pane_id, "--source", "herdr:codex", "--agent", "codex", "--agent-session-id", next,
        "--session-start-source", "resume", "--seq", `${BigInt(Date.now()) * 1_000_000n}`], options, () => {});
    }
  });
}

async function relay(dir: string, expected?: string) {
  const { PI_SUBAGENT_NATIVE_BASE: base, PI_SUBAGENT_NATIVE_RUN: run } = process.env;
  if (!base || !isAbsolute(base) || !run || !isAbsolute(dir) || (expected && !ID.test(expected))) throw new Error("Invalid Codex bridge launch");
  const native = readSubagentLoadout(base)?.native;
  if (native?.kind !== "codex" || native.run !== run) throw new Error("Obsolete Codex bridge launch");
  const { WebSocketServer } = await import("ws");
  const observer = observeCodex(base, run, expected, reportSwitch);
  const http = createServer((_request, response) => response.writeHead(404).end());
  const ws = new WebSocketServer({ server: http, path: "/rpc", maxPayload: MAX_MESSAGE });
  let connected = false;
  let child: ReturnType<typeof spawn> | undefined;
  let closed = false;
  // The original TUI owns the relay lifetime. The timer covers a launcher that dies before connecting.
  const timeout = setTimeout(stop, 90_000);
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    http.close(() => { try { rmdirSync(dir); } catch { /* Already gone or not empty. */ } });
    http.closeAllConnections();
    child?.kill();
    if (child) {
      const timer = setTimeout(() => child?.kill("SIGKILL"), 2000);
      child.once("exit", () => clearTimeout(timer));
    }
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.on("error", stop);
  ws.on("connection", socket => {
    socket.on("error", () => socket.terminate());
    if (connected) return socket.terminate();
    connected = true;
    clearTimeout(timeout);
    socket.once("close", stop);
    const server = child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
    server.once("error", stop);
    server.once("close", stop);
    server.stdin.on("error", stop);
    const observe = (fn: (line: string) => void, line: string) => {
      try { fn(line); } catch { /* Observability must not alter any TUI message. */ }
    };
    socket.on("message", raw => {
      const line = raw.toString();
      observe(observer.request, line);
      if (!server.stdin.write(line + "\n")) {
        socket.pause();
        server.stdin.once("drain", () => socket.resume());
      }
    });
    createInterface({ input: server.stdout }).on("line", line => {
      socket.send(line, error => { if (error) stop(); });
      observe(observer.response, line);
    });
  });
  // The launcher owns this 0700 directory; no public listener or daemon settings.
  http.listen(join(dir, "rpc"), () => process.stdout.write("ready\n"));
  http.once("error", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === FILE) {
  relay(process.argv[2], process.argv[3]).catch(() => { process.exitCode = 1; });
}
