// One-shot harnesses run in the split, not in the caller's pane. The shell only
// sees a fixed bootstrap; prompts travel through a private file and then stdin.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { authorize } from './config.mts';
import { agy, bounded, claude, codex, opencode, records, requireData } from './transcripts.mts';

const exec = promisify(execFile);
type Job = { kind: string; task: string; model?: string };
type Herdr = (...args: string[]) => Promise<unknown>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function invoke(bin: string, args: string[], input = '') {
  const child = exec(bin, args, { timeout: 120000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
  child.child.stdin?.on('error', () => {}).end(input);
  return (await child).stdout;
}

function rollout(id: string, start: number) {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex');
  // Only inspect date directories for this invocation (including midnight/timezone boundaries).
  const dates = new Set<string>();
  for (const time of [start, Date.now()]) {
    const d = new Date(time);
    dates.add(d.toISOString().slice(0, 10));
    dates.add(new Date(time - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10));
  }
  const files = [...dates].flatMap(day => {
    const dir = join(root, 'sessions', ...day.split('-'));
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(f => f.startsWith('rollout-') && f.endsWith('-' + id + '.jsonl')).map(f => join(dir, f));
  });
  requireData(files.length === 1);
  return bounded(files[0]);
}

async function launch({ kind, task, model }: Job) {
  const flags = model ? ['--model', model] : [];
  const start = Date.now();
  if (kind === 'claude') {
    const session = randomUUID();
    const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const path = join(root, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl');
    requireData(!existsSync(path));
    const reply = JSON.parse(await invoke(kind, ['-p', '--output-format', 'json', '--session-id', session, ...flags], task));
    requireData(reply.session_id === session && reply.type === 'result' && reply.subtype === 'success' &&
      !reply.is_error && reply.stop_reason === 'end_turn');
    return { session, result: claude(bounded(path), session, task) };
  }
  if (kind === 'codex') {
    const events = records(await invoke(kind, ['exec', '--json', ...flags, '-'], task));
    const session = events[0].thread_id;
    requireData(events[0].type === 'thread.started' && typeof session === 'string' && uuid.test(session) &&
      events.filter(e => e.type === 'thread.started').length === 1 && events.at(-1).type === 'turn.completed' &&
      !events.some(e => ['error', 'turn.failed'].includes(e.type)));
    return { session, result: codex(rollout(session, start), session, task, model) };
  }
  if (kind === 'opencode') {
    const events = records(await invoke(kind, ['run', '--pure', '--format', 'json', '--title', 'Herdr', ...flags], task));
    const session = events[0].sessionID;
    requireData(typeof session === 'string' && /^ses_[\w-]+$/.test(session) &&
      events.every(e => e.sessionID === session && e.type !== 'error') &&
      events.at(-1).type === 'step_finish' && events.at(-1).part.reason === 'stop');
    return { session, result: opencode(await invoke(kind, ['export', session, '--pure']), session, task, model) };
  }
  requireData(kind === 'agy');
  // Unlike the other CLIs, agy 1.6 takes the prompt as the value of --print.
  const reply = JSON.parse(await invoke(kind, ['--disable-slash-commands', '--output-format', 'json', ...flags, '--print=' + task]));
  const session = reply.conversationId ?? reply.conversation_id ?? reply.session_id;
  requireData(!reply.error && !reply.is_error && typeof session === 'string' && uuid.test(session));
  const file = join(homedir(), '.gemini/antigravity-cli/brain', session, '.system_generated/logs/transcript_full.jsonl');
  return { session, result: agy(bounded(file), task) };
}

export async function inPane() {
  const dir = process.env.HD_JOB;
  requireData(dir && /^\/tmp\/herdr-job-[a-zA-Z0-9]+$/.test(dir));
  delete process.env.HD_JOB;
  delete process.env.HD_ENTRY;
  const path = join(dir, 'request');
  const job = JSON.parse(bounded(path));
  requireData(process.env.HERDR_ENV === '1' && job.socket === process.env.HERDR_SOCKET_PATH &&
    job.pane === process.env.HERDR_PANE_ID && job.cwd === process.cwd());
  unlinkSync(path); // exactly one claimant; no retry on a lost acknowledgement
  let reply;
  try {
    requireData(authorize(job.kind, job.model) === job.model);
    console.log('Herdr:', job.kind, job.model ?? '(default)', '—', job.pane);
    reply = await launch(job);
  } catch {
    reply = { error: 'native_turn_unconfirmed' };
  }
  writeFileSync(join(dir, 'pending'), JSON.stringify({ ...reply, pane: job.pane }), { mode: 0o600, flag: 'wx' });
  renameSync(join(dir, 'pending'), join(dir, 'reply'));
}

export async function native(job: Job, split: (...env: string[]) => Promise<string>, herdr: Herdr) {
  const dir = mkdtempSync('/tmp/herdr-job-');
  try {
    const pane = await split('--env', 'HD_ENTRY=' + join(import.meta.dirname, 'herdr-delegate'), '--env', 'HD_JOB=' + dir);
    const request = { ...job, pane, cwd: process.cwd(), socket: process.env.HERDR_SOCKET_PATH };
    writeFileSync(join(dir, 'request'), JSON.stringify(request), { flag: 'wx', mode: 0o600 });
    await herdr('pane', 'run', pane, 'exec "$HD_ENTRY" internal');
    const end = Date.now() + 130000;
    const path = join(dir, 'reply');
    while (!existsSync(path)) {
      if (Date.now() >= end) throw new Error('native_timeout');
      await sleep(100);
    }
    const { session, result, pane: actual } = JSON.parse(bounded(path));
    requireData(actual === pane && typeof session === 'string' && session && typeof result === 'string' && result.trim());
    return { status: 'result_candidate' as const, pane, kind: job.kind, session, result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
