import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isNativeSessionId, recordNativeSession } from "./native-state.ts";
import { writeAtomicFile } from "./sidecar-file.ts";

const runLog = (base: string, run: string) => `${base}.agy-${run}.log`;
const statePath = (base: string) => `${base}.agy-start.json`;
const CHUNK_SIZE = 64 * 1024;
const FINGERPRINT_BYTES = 256;
const MAX_LOG_LINE_BYTES = 8 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 64 * 1024 * 1024;
const UNREADABLE_GRACE_MS = 3000;

interface RunStart { run: string; session?: string; after: number }
interface Step { step_index: number; type: string; source?: string; status?: string; content?: string }
interface FileFingerprint { dev: number; ino: number; head: Buffer; tail: Buffer }

/** Never follow links to arbitrary files or open pipes while polling. */
function openRegularFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Unsupported agy file");
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readSlice(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const read = readSync(fd, buffer, filled, length - filled, offset + filled);
    if (read <= 0) break;
    filled += read;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

function fingerprintRange(fd: number, dev: number, ino: number, end: number): FileFingerprint {
  const len = Math.min(FINGERPRINT_BYTES, end);
  return {
    dev,
    ino,
    head: readSlice(fd, 0, len),
    tail: readSlice(fd, Math.max(0, end - len), len),
  };
}

function matchesRange(fd: number, dev: number, ino: number, end: number, expected: FileFingerprint | undefined): boolean {
  if (!expected || expected.dev !== dev || expected.ino !== ino) return false;
  if (end === 0) return expected.head.length === 0 && expected.tail.length === 0;
  return readSlice(fd, 0, expected.head.length).equals(expected.head) &&
    readSlice(fd, end - expected.tail.length, expected.tail.length).equals(expected.tail);
}

function readBounded(path: string, bytes: number): string {
  const { fd, stat } = openRegularFile(path);
  try {
    if (stat.size > bytes) throw new Error("Unsupported agy file");
    return readSlice(fd, 0, stat.size).toString("utf8");
  } finally { closeSync(fd); }
}

/** agy drops keystrokes typed before its post-login setup selects the cycle mode. */
const INPUT_READY = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ manager\.go:\d+\] SetCycleMode called: \S+$/;
const STREAMING_CONVERSATION = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Streaming conversation (\S+)$/;
const STOPPING_STREAM = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Stopping conversation stream$/;
const FORWARDED_MESSAGE = /^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ conversation_manager\.go:\d+\] Forwarding user message to conversation (\S+) \(items=\d+, media=\d+\)$/;

/** Incrementally scan complete lines of the private per-process agy log in O(1) memory. */
function createLogScanner(expected?: string) {
  let id = expected;
  let active: string | undefined;
  let submissions = 0;
  let replaced = false;
  let ready = false;
  let offset = 0;
  let fingerprint: FileFingerprint | undefined;

  const reset = () => {
    id = expected;
    active = undefined;
    submissions = 0;
    replaced = false;
    ready = false;
    offset = 0;
    fingerprint = undefined;
  };

  const handleLine = (line: string) => {
    if (INPUT_READY.test(line)) { ready = true; return; }
    const streaming = STREAMING_CONVERSATION.exec(line)?.[1];
    if (isNativeSessionId(streaming)) {
      active = streaming;
      id ??= streaming;
      if (streaming !== id) replaced = true;
    } else if (STOPPING_STREAM.test(line)) {
      active = undefined;
    } else {
      const forwarded = FORWARDED_MESSAGE.exec(line)?.[1];
      if (forwarded && forwarded === id && active === id) submissions++;
    }
  };

  return {
    scan(path: string) {
      const { fd, stat } = openRegularFile(path);
      try {
        if (offset > 0 && (stat.size < offset || !matchesRange(fd, stat.dev, stat.ino, offset, fingerprint))) {
          reset();
        }
        const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
        let pos = offset;
        let lineParts: Buffer[] = [];
        let lineBytes = 0;
        let oversized = false;
        while (pos < stat.size) {
          const read = readSync(fd, chunk, 0, Math.min(CHUNK_SIZE, stat.size - pos), pos);
          if (read <= 0) break;
          let start = 0;
          for (let nl = chunk.indexOf(0x0a, start); nl !== -1 && nl < read; nl = chunk.indexOf(0x0a, start)) {
            const seg = chunk.subarray(start, nl);
            if (!oversized && lineBytes + seg.length <= MAX_LOG_LINE_BYTES) {
              const raw = lineParts.length ? Buffer.concat([...lineParts, seg]) : seg;
              const end = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
              handleLine(raw.toString("utf8", 0, end));
            }
            offset = pos + nl + 1;
            lineParts = [];
            lineBytes = 0;
            oversized = false;
            start = nl + 1;
          }
          if (start < read) {
            const rem = chunk.subarray(start, read);
            if (!oversized) {
              if (lineBytes + rem.length <= MAX_LOG_LINE_BYTES) {
                lineParts.push(Buffer.from(rem));
                lineBytes += rem.length;
              } else {
                oversized = true;
                lineParts = [];
              }
            }
          }
          pos += read;
        }
        fingerprint = offset > 0 ? fingerprintRange(fd, stat.dev, stat.ino, offset) : undefined;
        return { id, active, submissions, replaced, ready };
      } finally { closeSync(fd); }
    },
  };
}

interface TranscriptSnapshot {
  doneInputCount: number;
  lastDoneInputIndex: number | undefined;
  lastStep: Step | undefined;
}

function parseStep(line: string): Step {
  const step = JSON.parse(line);
  if (!Number.isSafeInteger(step?.step_index) || typeof step.type !== "string") {
    throw new Error("Unknown agy transcript format");
  }
  return step as Step;
}

function compactStep(step: Step): Step {
  const keepContent = step.type === "PLANNER_RESPONSE" && step.source === "MODEL" &&
    step.status === "DONE" && typeof step.content === "string";
  return keepContent
    ? { step_index: step.step_index, type: step.type, source: step.source, status: step.status, content: step.content }
    : { step_index: step.step_index, type: step.type, source: step.source, status: step.status };
}

/** Incrementally track transcript progress after `after` without retaining full step payloads. */
function createTranscriptScanner(after: number) {
  let sessionId: string | undefined;
  let committedOffset = 0;
  let committedFingerprint: FileFingerprint | undefined;
  let doneInputs = new Set<number>();
  let pendingInputs = new Set<number>();
  let lastDoneInputIndex: number | undefined;
  let lastStep: Step | undefined;
  let lastScan: {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    fileFingerprint: FileFingerprint;
    snapshot: TranscriptSnapshot;
  } | undefined;

  const reset = () => {
    sessionId = undefined;
    committedOffset = 0;
    committedFingerprint = undefined;
    doneInputs = new Set();
    pendingInputs = new Set();
    lastDoneInputIndex = undefined;
    lastStep = undefined;
    lastScan = undefined;
  };

  const commitStep = (step: Step) => {
    if (step.step_index <= after) return;
    if (step.type === "USER_INPUT") {
      if (step.status === "DONE") {
        doneInputs.add(step.step_index);
        pendingInputs.delete(step.step_index);
        if (lastDoneInputIndex === undefined || step.step_index > lastDoneInputIndex) {
          lastDoneInputIndex = step.step_index;
        }
      } else if (!doneInputs.has(step.step_index)) {
        pendingInputs.add(step.step_index);
      }
    }
    lastStep = compactStep(step);
  };

  const overlaySnapshot = (trailing?: Step): TranscriptSnapshot => {
    if (!trailing || trailing.step_index <= after) {
      return { doneInputCount: doneInputs.size, lastDoneInputIndex, lastStep };
    }
    let count = doneInputs.size;
    let lastInput = lastDoneInputIndex;
    if (trailing.type === "USER_INPUT" && trailing.status === "DONE") {
      if (!doneInputs.has(trailing.step_index)) count++;
      if (lastInput === undefined || trailing.step_index > lastInput) lastInput = trailing.step_index;
    }
    return { doneInputCount: count, lastDoneInputIndex: lastInput, lastStep: compactStep(trailing) };
  };

  return {
    scan(id: string): TranscriptSnapshot {
      if (!isNativeSessionId(id)) throw new Error("Invalid agy session ID");
      const dir = join(realpathSync(homedir()), ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
      let opened: ReturnType<typeof openRegularFile>;
      try {
        if (realpathSync(dir) !== dir) throw new Error("Unexpected agy transcript directory");
        opened = openRegularFile(join(dir, "transcript_full.jsonl"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          reset();
          return { doneInputCount: 0, lastDoneInputIndex: undefined, lastStep: undefined };
        }
        throw error;
      }
      const { fd, stat } = opened;
      try {
        if (sessionId === id && lastScan &&
            stat.size === lastScan.size && stat.mtimeMs === lastScan.mtimeMs && stat.ctimeMs === lastScan.ctimeMs &&
            matchesRange(fd, stat.dev, stat.ino, stat.size, lastScan.fileFingerprint)) {
          return lastScan.snapshot;
        }
        const rewrittenInPlace = !!lastScan && stat.size === lastScan.size &&
          (stat.mtimeMs !== lastScan.mtimeMs || stat.ctimeMs !== lastScan.ctimeMs);
        const canContinue = sessionId === id &&
          pendingInputs.size === 0 &&
          !rewrittenInPlace &&
          stat.size >= committedOffset &&
          (committedOffset === 0 || matchesRange(fd, stat.dev, stat.ino, committedOffset, committedFingerprint));
        if (!canContinue) {
          reset();
          sessionId = id;
        }
        const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
        let pos = committedOffset;
        let lineParts: Buffer[] = [];
        let lineBytes = 0;
        const appendPart = (seg: Buffer) => {
          if (lineBytes + seg.length > MAX_TRANSCRIPT_LINE_BYTES) {
            throw new Error("agy transcript line exceeds size limit");
          }
          if (seg.length > 0) {
            lineParts.push(Buffer.from(seg));
            lineBytes += seg.length;
          }
        };
        while (pos < stat.size) {
          const read = readSync(fd, chunk, 0, Math.min(CHUNK_SIZE, stat.size - pos), pos);
          if (read <= 0) break;
          let start = 0;
          for (let nl = chunk.indexOf(0x0a, start); nl !== -1 && nl < read; nl = chunk.indexOf(0x0a, start)) {
            const seg = chunk.subarray(start, nl);
            if (lineBytes + seg.length > MAX_TRANSCRIPT_LINE_BYTES) {
              throw new Error("agy transcript line exceeds size limit");
            }
            const raw = lineParts.length ? Buffer.concat([...lineParts, seg]) : seg;
            const text = raw.toString("utf8").trim();
            if (text) commitStep(parseStep(text));
            committedOffset = pos + nl + 1;
            lineParts = [];
            lineBytes = 0;
            start = nl + 1;
          }
          if (start < read) appendPart(chunk.subarray(start, read));
          pos += read;
        }
        committedFingerprint = committedOffset > 0 ? fingerprintRange(fd, stat.dev, stat.ino, committedOffset) : undefined;
        let trailingStep: Step | undefined;
        if (lineBytes > 0) {
          const text = Buffer.concat(lineParts).toString("utf8").trim();
          if (text) trailingStep = parseStep(text);
        }
        const snapshot = overlaySnapshot(trailingStep);
        lastScan = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          fileFingerprint: fingerprintRange(fd, stat.dev, stat.ino, stat.size),
          snapshot,
        };
        return snapshot;
      } finally { closeSync(fd); }
    },
  };
}

export function prepareAgyRun(base: string, run: string, session?: string): string {
  if (!/^[\w-]+$/.test(run)) throw new Error("Invalid agy run ID");
  // A resumed pane must never report or auto-close on the previous turn.
  const after = session ? (createTranscriptScanner(-Infinity).scan(session).lastStep?.step_index ?? -1) : -1;
  const log = runLog(base, run);
  writeFileSync(log, "", { flag: "wx", mode: 0o600 });
  try { writeAtomicFile(statePath(base), JSON.stringify({ run, session, after } satisfies RunStart)); }
  catch (error) { rmSync(log, { force: true }); throw error; }
  return log;
}

/** Wait until a fresh agy accepts input, judged from its private log; after `timeout`, proceed anyway. */
export async function waitForAgyInput(log: string, signal?: AbortSignal, timeout = 30_000): Promise<void> {
  const scanner = createLogScanner();
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try { if (scanner.scan(log).ready) return; }
    catch { /* Not written yet. */ }
    await sleep(100, undefined, { signal });
  }
}

function readRun(base: string, run: string): RunStart | undefined {
  if (!/^[\w-]+$/.test(run)) return;
  try {
    const state = JSON.parse(readBounded(statePath(base), 4096));
    if (state?.run === run && Number.isSafeInteger(state.after) &&
        (state.session === undefined || isNativeSessionId(state.session))) return state;
  } catch { /* A pane launched by an older extension may still use its hook sidecars. */ }
}

type AgyPane = { status: string; pane: string; session: string | null } | "exited" | null;

/** Collect only a new, settled turn from the exact stream owned by this launch. */
export function observeAgy(base: string, run: string, autoExit: boolean) {
  const start = readRun(base, run);
  if (!start) return;
  const log = runLog(base, run);
  const marker = `${base}${autoExit ? ".exit" : ".answer"}`;
  const logScanner = createLogScanner(start.session);
  const transcriptScanner = createTranscriptScanner(start.after);
  let reported: string | undefined, replaced = false, safeToClose = false;
  let unreadableSince: number | undefined;
  let transcriptUnreadableSince: number | undefined;
  const receipt = `${base}.agy-result.json`;
  let candidate: { key: string; since: number } | undefined;
  let published: { run: string; submissions: number; key: string } | undefined;
  try {
    const data = JSON.parse(readBounded(receipt, 4096));
    if (data?.run === run && Number.isSafeInteger(data.submissions) && typeof data.key === "string") published = data;
  } catch { /* First observation of this run. */ }
  let submissions = published?.submissions ?? 0;
  return {
    log,
    isReplaced: () => replaced,
    holdExit: () => !safeToClose,
    async tick(pane: AgyPane, report: (pane: string, id: string) => Promise<void>, now = Date.now()) {
      safeToClose = false;
      let state: ReturnType<typeof logScanner.scan>;
      try { state = logScanner.scan(log); }
      catch {
        candidate = undefined;
        transcriptUnreadableSince = undefined;
        unreadableSince ??= now;
        if (reported && pane && pane !== "exited" && now - unreadableSince >= UNREADABLE_GRACE_MS) {
          return "Could no longer read the private agy log; the pane was left open.";
        }
        if (pane === "exited") rmSync(marker, { force: true });
        return;
      }
      unreadableSince = undefined;
      const { id, active } = state;
      if (state.submissions !== submissions) {
        submissions = state.submissions;
        candidate = undefined;
        transcriptUnreadableSince = undefined;
        rmSync(marker, { force: true });
        published = undefined;
      }
      if (state.replaced) { replaced = true; return; }
      if (!id || active !== id || !pane || pane === "exited") return;
      if (pane.session && pane.session !== id) { replaced = true; return; }
      if (reported !== pane.pane) {
        try {
          if (!pane.session) await report(pane.pane, id);
          recordNativeSession(base, run, id);
          reported = pane.pane;
        } catch { return; }
      }
      if (!submissions || (pane.status !== "done" && pane.status !== "idle")) {
        candidate = undefined;
        transcriptUnreadableSince = undefined;
        return;
      }
      let transcript: TranscriptSnapshot;
      try { transcript = transcriptScanner.scan(id); }
      catch (error) {
        candidate = undefined;
        transcriptUnreadableSince ??= now;
        if (now - transcriptUnreadableSince >= UNREADABLE_GRACE_MS) {
          const detail = error instanceof Error ? error.message : String(error);
          return `Could not read agy transcript (${detail}); the pane was left open.`;
        }
        return;
      }
      transcriptUnreadableSince = undefined;
      const { doneInputCount, lastDoneInputIndex, lastStep } = transcript;
      if (doneInputCount !== submissions || lastDoneInputIndex === undefined || !lastStep ||
          lastStep.step_index <= lastDoneInputIndex ||
          lastStep.type !== "PLANNER_RESPONSE" || lastStep.source !== "MODEL" || lastStep.status !== "DONE" ||
          typeof lastStep.content !== "string" || !lastStep.content.trim()) {
        candidate = undefined;
        return;
      }
      const key = `${submissions}:${lastDoneInputIndex}:${lastStep.step_index}:${createHash("sha256").update(lastStep.content).digest("hex")}`;
      if (candidate?.key !== key) { candidate = { key, since: now }; return; }
      if (now - candidate.since < 750) return;
      if (published?.key !== key || !existsSync(marker)) {
        const result = { run, submissions, key };
        writeAtomicFile(receipt, JSON.stringify(result));
        writeAtomicFile(marker, JSON.stringify({ type: "done", summary: lastStep.content }));
        published = result;
      }
      safeToClose = true;
    },
  };
}
