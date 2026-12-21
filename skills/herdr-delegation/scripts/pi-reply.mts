// A receipt identifies one appended Pi turn. Never open history to hunt for a matching answer.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const maxTurn = 8 * 1024 * 1024;
const metadata = new Set(['usage', 'model_change', 'thinking_level_change', 'custom', 'session_info', 'label', 'compaction']);
// Interactive Pi trims the submitted input. Never normalize internal whitespace or the answer.
const promptHash = (text: string) => createHash('sha256').update(text.trim()).digest('hex').slice(0, 24);

function requireTurn(ok: unknown): asserts ok {
  if (!ok) throw new Error('pi_turn_unconfirmed');
}

export function piAnchor(path: string, prompt: string, expectedSize?: number): string {
  const file = lstatSync(path, { throwIfNoEntry: false });
  requireTurn(!file || file.isFile());
  requireTurn(expectedSize === undefined || expectedSize === file?.size);
  return `p${file?.size ?? 0}-${promptHash(prompt)}`;
}

export function piPath(session: { kind: string; source: string; value: string }): string {
  const path = session.value;
  if (session.kind !== 'path' || session.source !== 'herdr:pi' || !isAbsolute(path) || !path.endsWith('.jsonl')) {
    throw new Error('pi_session_required');
  }
  return path;
}

function answer(data: Buffer, expected: string, model?: string): string {
  requireTurn(data.at(-1) === 10);
  const records = new TextDecoder('utf-8', { fatal: true }).decode(data).slice(0, -1).split('\n');
  let started = false, previous: string | undefined, result: string | undefined;
  for (const line of records) {
    const { type, id, parentId, message } = JSON.parse(line);
    if (!started && type === 'session') continue;
    requireTurn(typeof id === 'string' && id && (!started || (parentId === previous && id !== previous)));
    previous = id;
    if (metadata.has(type)) continue;
    requireTurn(type === 'message' && result === undefined);
    const { role, content, stopReason } = message;
    if (!started && role === 'system') continue;
    if (!started) {
      requireTurn(role === 'user');
      const text = typeof content === 'string' ? content :
        Array.isArray(content) && content.length === 1 && content[0].type === 'text' && content[0].text;
      requireTurn(typeof text === 'string' && promptHash(text) === expected);
      started = true;
      continue;
    }
    if (role === 'toolResult') continue;
    if (model) requireTurn(message.provider + '/' + message.model === model);
    if (role === 'assistant' && stopReason === 'toolUse') continue;
    requireTurn(role === 'assistant' && stopReason === 'stop' && Array.isArray(content));
    requireTurn(content.every(p => p.type === 'thinking' || (p.type === 'text' && typeof p.text === 'string')));
    result = content.filter(p => p.type === 'text').map(p => p.text).join('');
  }
  requireTurn(result && result.trim());
  return result;
}

export async function piReply(path: string, anchor: string, recheck: (end: number) => Promise<unknown>, model?: string): Promise<string> {
  // Offset and request hash are covered by the already verified receipt.
  const [start, expected] = anchor.slice(1).split('-');
  const offset = Number(start);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    const length = before.size - offset;
    requireTurn(before.isFile() && Number.isSafeInteger(offset) && offset >= 0 && length > 0 && length <= maxTurn);
    if (offset > 0) {
      const boundary = Buffer.alloc(1);
      requireTurn(readSync(fd, boundary, 0, 1, offset - 1) === 1 && boundary[0] === 10);
    }
    const bytes = Buffer.allocUnsafe(length);
    requireTurn(readSync(fd, bytes, 0, length, offset) === length);
    const result = answer(bytes, expected, model);
    await recheck(before.size);
    const after = lstatSync(path);
    requireTurn(after.dev === before.dev && after.ino === before.ino && after.size === before.size &&
      after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs);
    return result;
  } finally {
    closeSync(fd);
  }
}
