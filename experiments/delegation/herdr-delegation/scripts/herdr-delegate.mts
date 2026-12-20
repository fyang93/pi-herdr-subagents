// Experimental read-only arm. Herdr owns the agent. The caller keeps the receipt.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { parseArgs, promisify } from 'node:util';

type Session = { agent: string; kind: string; source: string; value: string };
type Agent = {
  name: string; agent: string; cwd: string; pane_id: string;
  agent_session?: Session; interactive_ready: boolean; agent_status: string;
};
type Pane = { pane_id: string; tab_id?: string; workspace_id?: string };
type ProcessInfo = {
  pane_id: string; shell_pid: number; foreground_process_group_id: number;
  foreground_processes: { pid: number; name: string }[];
};

type Job = { name: string; kind: string; task: string; async?: boolean; native: string[] };
type Target = { name: string; kind: string; tag: string; pane: string };
type Result =
  | { status: 'submitted'; receipt: string }
  | { status: 'result_candidate'; receipt: string; result: string }
  | { status: 'unconfirmed'; reason: string; pane?: string; receipt?: string };

const exec = promisify(execFile);

const help = `From the project inside Herdr:
  batch TASK [TASK ...] [--kind KIND] [-- NATIVE_ARGS...]
  run [--name NAME] --task TEXT [--kind KIND] [--async] [-- NATIVE_ARGS...]
  collect RECEIPT
Default: pi. Batch: 1-4 tasks, same launch options, results in input order.
After --, trusted arguments go directly to the child CLI, e.g. -- --tools read
Do not pass secrets or another task. Read-only instructions are not a sandbox.
--async returns a receipt; collect it yourself. No callbacks or automatic cleanup.
Review candidate answers. On failure stop, never re-send or answer dialogs.`;

const env = Object.fromEntries(['PATH', 'HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID',
  'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'].map(key => [key, process.env[key]]));
const cwd = process.cwd();
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function herdr(...args: string[]): Promise<string> {
  try {
    const { stdout: raw } = await exec('herdr', args, {
      encoding: 'utf8', env, timeout: 125000,
    });
    // A zero exit without a valid JSON reply does not confirm dispatch.
    if (args[1] === 'prompt' || args[1] === 'wait') JSON.parse(raw);
    return raw;
  } catch (error) {
    let code: unknown;
    if (error instanceof Error && 'stderr' in error) {
      try { code = JSON.parse(String(error.stderr)).error.code; } catch {}
    }
    throw new Error(typeof code === 'string' ? code : 'herdr_failed');
  }
}

// Herdr returns JSON except for agent read. Validate identity before using a session.
async function agent(action: 'get' | 'start', ...args: string[]): Promise<Agent> {
  return JSON.parse(await herdr('agent', action, ...args)).result.agent;
}
async function paneInfo(action: 'current' | 'split', ...args: string[]): Promise<Pane> {
  return JSON.parse(await herdr('pane', action, ...args)).result.pane;
}

async function verify({ name, kind, tag, pane }: Target, initial?: Session) {
  const current = await agent('get', name);
  const session = current.agent_session;
  check(current.name === name && current.cwd === cwd && current.pane_id === pane &&
    current.agent === kind && session?.agent === kind && session.value && session.source && session.kind,
    'identity_unconfirmed');
  if (initial) check((['kind', 'source', 'value', 'agent'] as const).every(k => session[k] === initial[k]), 'session_changed');
  check(current.interactive_ready === true && ['idle', 'done'].includes(current.agent_status), 'not_ready');
  const info: ProcessInfo = JSON.parse(await herdr('pane', 'process-info', '--pane', pane)).result.process_info;
  const pid = info.foreground_process_group_id;
  check(info.pane_id === pane && pid > 0 && pid !== info.shell_pid &&
    info.foreground_processes.some(p => p.pid === pid && p.name === kind), 'foreground_unconfirmed');
  const binding = [env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID, cwd, pane, name, kind, pid,
    session.kind, session.source, session.value, tag];
  const digest = createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0, 24);
  return [name, kind, tag, digest].join('.');
}

async function main() {
  // Keep Herdr's separator and the child argv intact. Never parse these as our options.
  const argv = process.argv.slice(2);
  const boundary = argv.indexOf('--');
  const native = boundary < 0 ? [] : argv.splice(boundary);
  check(native.length !== 1, 'missing_native_args');
  const { positionals: [command, token, ...extra], values } = parseArgs({
    args: argv, allowPositionals: true, options: {
      task: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, async: { type: 'boolean' },
    },
  });
  check(command === 'batch' || command === 'run' || command === 'collect', 'invalid_command');
  check(env.HERDR_ENV === '1' && env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID &&
    !process.env.HERDR_REMOTE && !process.env.HERDR_MACHINE, 'local_herdr_required');
  const parent = await paneInfo('current', '--current');
  check(parent.pane_id === env.HERDR_PANE_ID &&
    (!env.HERDR_TAB_ID || parent.tab_id === env.HERDR_TAB_ID) &&
    (!env.HERDR_WORKSPACE_ID || parent.workspace_id === env.HERDR_WORKSPACE_ID), 'wrong_parent');

  if (command === 'collect') {
    check(!native.length && !extra.length && !Object.keys(values).length &&
      /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9-]*\.[a-f0-9]{12}\.[a-f0-9]{24}$/.test(token || ''), 'invalid_collect');
    return delegate(token);
  }
  const batch = command === 'batch';
  const tasks = batch ? [token, ...extra] : [values.task ?? ''];
  if (batch) {
    check(Object.keys(values).every(k => k === 'kind') &&
      tasks.length <= 4 && tasks.every(t => t?.trim()), 'invalid_batch');
  } else {
    check(command === 'run' && token === undefined && values.task?.trim() &&
      (values.name === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(values.name)), 'invalid_run');
  }
  const kind = values.kind ?? 'pi';
  check(/^[a-z][a-z0-9-]*$/.test(kind), 'invalid_kind');
  const jobs = tasks.map(task => delegate({
    name: values.name ?? 'hd-' + randomBytes(6).toString('hex'), task, kind, native, async: values.async,
  }));
  return batch ? Promise.all(jobs) : jobs[0];
}

async function delegate(job: Job | string): Promise<Result> {
  let pane: string | undefined, receipt: string | undefined;
  try {
    let name: string, kind: string, tag: string;
    if (typeof job === 'string') {
      receipt = job;
      [name, kind, tag] = receipt.split('.');
      pane = (await agent('get', name)).pane_id;
      await herdr('agent', 'wait', name, '--timeout', '120000');
    } else {
      ({ name, kind } = job);
      const { task, native, async: submitOnly } = job;
      pane = (await paneInfo('split', '--current', '--direction', 'right', '--cwd', cwd, '--no-focus')).pane_id;
      check(pane && pane !== env.HERDR_PANE_ID, 'invalid_split');
      const started = await agent('start', name, '--kind', kind, '--pane', pane, ...native);
      check(started.name === name && started.agent === kind && started.pane_id === pane &&
        started.cwd === cwd && started.agent_session?.value, 'startup_unconfirmed');
      tag = randomBytes(6).toString('hex');
      receipt = await verify({ name, kind, tag, pane }, started.agent_session);
      const prompt = `Read-only: no changes or delegation. Give a short plain-text answer.
Put BEGIN-${tag} and END-${tag} on their own lines around your final answer.
${task}`;
      await herdr('agent', 'prompt', name, prompt, ...(submitOnly ? [] : ['--wait', '--timeout', '120000']));
      if (submitOnly) return { status: 'submitted', receipt };
    }

    for (const source of ['visible', 'recent-unwrapped']) {
      const target = { name, kind, tag, pane };
      check(await verify(target) === receipt, 'identity_changed');
      const text = await herdr('agent', 'read', name, '--source', source, '--lines', '800');
      check(await verify(target) === receipt, 'identity_changed');
      const lines = text.split('\n').map(line => line.trim());
      const first = lines.indexOf('BEGIN-' + tag), last = lines.indexOf('END-' + tag);
      if (first < 0 || last < 0) continue;
      check(first === lines.lastIndexOf('BEGIN-' + tag) && last === lines.lastIndexOf('END-' + tag),
        'ambiguous_result');
      const result = lines.slice(first + 1, last).join('\n').trim();
      check(result, 'missing_result');
      return { status: 'result_candidate', receipt, result };
    }
    throw new Error('missing_result');
  } catch (error) {
    return failure(error, { pane, receipt });
  }
}

function failure(error: unknown, { pane, receipt }: { pane?: string; receipt?: string }): Result {
  process.exitCode = 1;
  const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_request_or_response';
  return { status: 'unconfirmed', reason, pane, receipt };
}

const [command, flag] = process.argv.slice(2);
if (command === '--help' || (flag === '--help' && ['run', 'batch', 'collect'].includes(command))) console.log(help);
else console.log(JSON.stringify(await main().catch(error => failure(error, {}))));
