// A short-lived observer owns no terminal and never prompts. Only an interrupted
// synchronous call needs a durable pointer after its live pane disappears.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { piReply } from './pi-reply.mts';

export type Target = { name: string; anchor: string; pane: string; model?: string };
export type Binding = { target: Target; receipt: string; path: string };
type Pointer = Binding & { end: number; answerHash: string; cleanup: 'closed' | 'unconfirmed' };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const root = join(homedir(), '.herdr-delegation');
let directory: string;

export function bindParent(session?: string) {
  const scope = [process.env.HERDR_SOCKET_PATH, process.env.HERDR_PANE_ID, process.cwd(), session];
  directory = join(root, digest(JSON.stringify(scope)));
}

const file = (receipt: string) => join(directory, digest(receipt));

function available(create = false) {
  for (const dir of [root, directory]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error('unsafe_recovery_directory');
  }
  return true;
}

export function remember(pointer: Pointer) {
  available(true);
  const tmp = join(directory, '.' + randomUUID());
  writeFileSync(tmp, JSON.stringify(pointer), { flag: 'wx', mode: 0o600 });
  renameSync(tmp, file(pointer.receipt));
}

function read(path: string): Pointer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 16384 || (stat.mode & 0o077)) throw Error('receipt_damaged');
  const data: Pointer = JSON.parse(readFileSync(path, 'utf8'));
  if (file(data.receipt) !== path) throw Error('receipt_damaged');
  return data;
}

export function recovered(onDamaged: () => void) {
  if (!available()) return [];
  return readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name)).flatMap(name => {
    try {
      const { target, receipt } = read(join(directory, name));
      return [{ receipt, pane: target.pane, recovered: true }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onDamaged();
      return [];
    }
  });
}

export function archivedPane(receipt: string) {
  const path = file(receipt);
  if (available() && lstatSync(path, { throwIfNoEntry: false })) return read(path).target.pane;
}

export async function replay(receipt: string) {
  const saved = read(file(receipt));
  const [, , anchor, , id] = receipt.split('.');
  const model = id ? Buffer.from(id, 'base64url').toString() : undefined;
  const result = await piReply(saved.path, anchor, async end => {
    if (end !== saved.end) throw Error('session_changed');
  }, model);
  if (digest(result) !== saved.answerHash) throw Error('session_changed');
  const cleanup = saved.cleanup === 'closed' ? 'recovered' : 'unconfirmed';
  return { status: 'result_candidate', pane: saved.target.pane, receipt, cleanup, result };
}

export function forget(receipt: string) {
  try { unlinkSync(file(receipt)); } catch { /* An undelivered pointer is safe to replay. */ }
}

export async function observe(binding: Binding) {
  const child = spawn(join(import.meta.dirname, 'herdr-delegate'), ['internal-watch'], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => {});
  await once(child, 'spawn');
  child.stdin.write(JSON.stringify(binding) + '\n');
  const ready = await child.stdout[Symbol.asyncIterator]().next();
  if (ready.done || ready.value.toString().trim() !== 'ready') {
    child.stdin.end('cancel\n');
    throw Error('observer_unavailable');
  }
  return {
    arm() { child.stdin.write('arm\n'); },
    // A batch can be killed after an early sibling closed but before stdout.
    confirmed(end: number, result: string) {
      child.stdin.write(JSON.stringify({ end, answerHash: digest(result) }) + '\n');
    },
    finish(interrupted = false) {
      child.stdin.end(interrupted ? '' : 'cancel\n');
      child.stdout.destroy();
      child.unref();
    },
  };
}
