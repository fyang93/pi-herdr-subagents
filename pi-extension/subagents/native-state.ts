/** File protocol between native CLI observers and the supervising Pi process. */
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { writeAtomicFile } from "./sidecar-file.ts";

export const NATIVE_CLIS = ["agy", "codex"] as const;
export type NativeCli = typeof NATIVE_CLIS[number];
export const isNativeCli = (value: unknown): value is NativeCli => NATIVE_CLIS.some(kind => kind === value);

export interface NativeLoadout {
  kind: NativeCli;
  model: string | null;
  thinking?: string | null;
  run: string;
  autoExit: boolean;
}

const idPath = (base: string) => `${base}.native-id`;
const readyPath = (base: string) => `${base}.native-ready`;
const detachedPath = (base: string) => `${base}.codex-detached`;
const inputPath = (base: string) => `${base}.codex-input`;

export const isNativeSessionId = (id: unknown): id is string =>
  typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

export function nativeSessionId(base: string): string | undefined {
  try {
    const id = readFileSync(idPath(base), "utf8").trim();
    return isNativeSessionId(id) ? id : undefined;
  } catch { return undefined; }
}

/** Publish readiness only after publishing the identity it refers to. */
export function recordNativeSession(base: string, run: string, id: string): void {
  writeAtomicFile(idPath(base), id);
  writeAtomicFile(readyPath(base), run);
}

function matchesRun(file: string, run: string | undefined): boolean {
  if (run === undefined) return false;
  try { return readFileSync(file, "utf8") === run; }
  catch { return false; }
}

export function nativeRunReady(base: string, run: string | undefined): boolean {
  return matchesRun(readyPath(base), run);
}

export function codexDetached(base: string, run: string | undefined): boolean {
  return matchesRun(detachedPath(base), run);
}

export function recordCodexDetach(base: string, run: string): void {
  writeAtomicFile(detachedPath(base), run);
}

/** Codex's composer normalizes line endings and trims pasted input before submission. */
export const codexPromptHash = (message: string) => createHash("sha256").update(message.replaceAll("\r\n", "\n").trim()).digest("hex");

interface CodexReceipt {
  seq: number;
  hash: string;
  accepted: boolean | null;
}

const MAX_CODEX_RECEIPTS = 32;

function isCodexReceipt(value: any): value is CodexReceipt {
  return !!value && Number.isSafeInteger(value.seq) && typeof value.hash === "string" &&
    (typeof value.accepted === "boolean" || value.accepted === null);
}

function readCodexReceipts(base: string, run: string): { latest: CodexReceipt; recent: CodexReceipt[] } | undefined {
  try {
    const entry = JSON.parse(readFileSync(inputPath(base), "utf8"));
    if (entry?.run !== run || !isCodexReceipt(entry)) return undefined;
    const latest: CodexReceipt = { seq: entry.seq, hash: entry.hash, accepted: entry.accepted };
    const rawRecent = (entry as { recent?: unknown }).recent;
    const recent = Array.isArray(rawRecent)
      ? rawRecent.filter(isCodexReceipt).map(({ seq, hash, accepted }: CodexReceipt) => ({ seq, hash, accepted }))
      : [];
    return { latest, recent };
  } catch { /* No acknowledgment yet. */ }
}

export function codexReceipt(base: string, run: string): CodexReceipt | undefined {
  return readCodexReceipts(base, run)?.latest;
}

/** Find the latest receipt for a specific prompt after `afterSeq`, even if another message arrived afterward. */
export function codexReceiptFor(base: string, run: string, hash: string, afterSeq: number): CodexReceipt | undefined {
  const state = readCodexReceipts(base, run);
  if (!state) return undefined;
  let match: CodexReceipt | undefined;
  for (const item of [...state.recent, state.latest]) {
    if (item.seq > afterSeq && item.hash === hash && (!match || item.seq >= match.seq)) {
      match = item;
    }
  }
  return match;
}

export function recordCodexReceipt(base: string, run: string, receipt: CodexReceipt): void {
  const existing = readCodexReceipts(base, run);
  const prior = existing ? [...existing.recent, existing.latest] : [];
  const merged = [...prior.filter(item => item.seq !== receipt.seq), receipt]
    .sort((a, b) => a.seq - b.seq)
    .slice(-MAX_CODEX_RECEIPTS);
  writeAtomicFile(inputPath(base), JSON.stringify({ run, ...receipt, recent: merged }));
}

export function clearNativeInputState(base: string): void {
  for (const file of [inputPath(base), detachedPath(base)]) rmSync(file, { recursive: true, force: true });
}
