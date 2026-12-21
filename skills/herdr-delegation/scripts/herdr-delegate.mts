import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { parseArgs, promisify } from 'node:util';
import { authorize, configuration, nativeTargets, resourceHelp } from './config.mts';
import { piAnchor, piPath, piReply } from './pi-reply.mts';
import { archivedPane, bindParent, forget, observe, recovered, remember, replay, type Binding, type Target } from './pi-recovery.mts';

type Session = { agent: string; kind: string; source: string; value: string };
type Agent = {
  name: string; agent: string; focused?: boolean; cwd: string; pane_id: string;
  agent_session?: Session; interactive_ready: boolean; agent_status: string;
};
type Pane = { pane_id: string; tab_id?: string; workspace_id?: string; agent_session?: Session };
type CreatedTab = {
  tab: { tab_id: string; workspace_id: string; pane_count: number; focused: boolean };
  root_pane: Pane & { focused: boolean; cwd: string };
};
type ProcessInfo = {
  pane_id: string; shell_pid: number; foreground_process_group_id: number;
  foreground_processes: { pid: number; name: string }[];
};

type Job = {
  command: string; name: string; title?: string; task?: string; receipt?: string; kind: string;
  model?: string; native: string[]; keep?: boolean; async?: boolean;
};

const exec = promisify(execFile);
const receiptPattern = /^[a-z][a-z0-9_-]{0,31}\.pi\.p\d{1,16}-[a-f0-9]{24}\.[a-f0-9]{24}(?:\.[\w-]{1,342})?$/;
const launchHelp = `From the project inside local Herdr:
  batch --label TITLE TASK [--label TITLE TASK ...]   (parallel, input order)
  run --label TITLE --task TEXT
Give each task a short public tab title (no secrets). Use one --label per task or omit all.`;
const help = `Pi default. Pi options: --name NAME (run), --async (run/batch/ask), --keep, -- PI_ARGS...
  collect RECEIPT [RECEIPT ...] [--keep]
  pending   (live Pi receipts and interrupted results; collect with original parent)
  ask RECEIPT --task TEXT [--async|--keep]
  close RECEIPT
Pi closes on confirmed collection unless kept or focused. Collect async jobs yourself.
Keep Pi integration & persistence enabled. After --: --tools read --no-mcp --thinking low
Verify candidate answers. Never resend uncertain work or approve prompts.`;

const env = Object.fromEntries(['PATH', 'HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID',
  'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'].map(key => [key, process.env[key]]));
const cwd = process.cwd();
let parentSession: string | undefined;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function herdr<T = unknown>(...args: string[]): Promise<T> {
  try {
    const { stdout: raw } = await exec('herdr', args, {
      encoding: 'utf8', env, timeout: args[1] === 'wait' ? Number(args.at(-1)) + 5000 : 125000,
    });
    if (args[0] === 'pane' && ['run', 'close', 'report-metadata'].includes(args[1]) && !raw.trim()) return undefined as T;
    const reply = JSON.parse(raw);
    if (!reply?.result) throw new Error();
    return reply.result;
  } catch (error) {
    let code: unknown;
    if (error instanceof Error && 'stderr' in error) {
      try { code = JSON.parse(String(error.stderr)).error.code; } catch {}
      if ('killed' in error && error.killed) code = 'timeout';
    }
    throw new Error(typeof code === 'string' ? code : 'herdr_failed');
  }
}

async function agent(action: 'get' | 'start', ...args: string[]): Promise<Agent> {
  return (await herdr<{ agent: Agent }>('agent', action, ...args)).agent;
}

async function verify({ name, anchor, pane, model }: Target, initial?: Session, allowWorking = false) {
  const current = await agent('get', name);
  const session = current.agent_session;
  check(current.name === name && current.cwd === cwd && current.pane_id === pane &&
    current.agent === 'pi' && session?.agent === 'pi' && session.value && session.source && session.kind,
    'identity_unconfirmed');
  if (initial) check((['kind', 'source', 'value', 'agent'] as const).every(k => session[k] === initial[k]), 'session_changed');
  check((allowWorking && current.agent_status === 'working') ||
    (current.interactive_ready === true && ['idle', 'done'].includes(current.agent_status)), 'not_ready');
  const { process_info: info } = await herdr<{ process_info: ProcessInfo }>('pane', 'process-info', '--pane', pane);
  const pid = info.foreground_process_group_id;
  check(info.pane_id === pane && pid > 0 && pid !== info.shell_pid &&
    info.foreground_processes.some(p => p.pid === pid && p.name === 'pi'), 'foreground_unconfirmed');
  const binding = [env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID, cwd, pane, name, 'pi', pid,
    session.kind, session.source, session.value, anchor, model];
  if (parentSession) binding.push(parentSession);
  const digest = createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0, 24);
  const suffix = model && Buffer.from(model).toString('base64url');
  return { session, status: current.agent_status, focused: current.focused, receipt: [name, 'pi', anchor, digest, suffix].filter(Boolean).join('.') };
}

// Exclusive bind, not a message channel. On Linux the kernel drops the name
// even on SIGKILL, so a new collector can recover without deleting stale locks.
async function guardPane(pane: string) {
  const id = createHash('sha256').update(JSON.stringify([env.HERDR_SOCKET_PATH, pane])).digest('hex');
  if (process.platform !== 'linux') {
    console.error('Experimental Pi locking outside Linux: a crash can leave the pane busy.');
  }
  const key = process.platform === 'linux' ? '\0hd-' + id : '/tmp/hd-' + id + '.sock';
  const guard = createServer(socket => socket.destroy());
  try {
    guard.listen(key);
    await once(guard, 'listening');
  } catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'pane_busy' : 'guard_unavailable');
  }
  return () => new Promise<void>(resolve => guard.close(() => resolve()));
}

async function piArgs(args: string[], model?: string) {
  // Don't let a second parser override model selection or resume an unrelated session.
  const options = args.slice(1);
  for (let i = 0; i < options.length; i++) {
    if (['--no-mcp', '--no-tools', '--no-builtin-tools', '--no-skills', '--no-prompt-templates'].includes(options[i])) continue;
    check(['--tools', '--exclude-tools', '--thinking', '--append-system-prompt'].includes(options[i]) &&
      options[++i] && !options[i].startsWith('-'), 'invalid_pi_option');
  }
  if (model) {
    // Pi also accepts fuzzy patterns. A post-turn check alone is too late to prevent billing.
    const { stdout } = await exec('pi', ['--no-extensions', '--list-models', model],
      { encoding: 'utf8', timeout: 15000, env: { ...process.env, NO_COLOR: '1' } });
    check(stdout.split('\n').some(row => {
      const [provider, id] = row.trim().split(/\s+/);
      return id && provider + '/' + id === model;
    }), 'exact_pi_model_required');
    options.unshift('--model', model);
  }
  return options.length ? ['--', ...options] : [];
}

// Pipe EOF, unlike a PID poll, also covers SIGKILL and process-group timeouts.
// Establish the binding before the caller sends anything. No prompt/retry path.
async function watch() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let bound: Binding | undefined, armed = false;
  let confirmed: { end: number; answerHash: string } | undefined;
  for await (const line of lines) {
    if (line === 'cancel') return;
    if (!bound) {
      const { target, path, receipt } = JSON.parse(line);
      check(target.pane && target.pane !== env.HERDR_PANE_ID, 'wrong_parent');
      const current = await verify(target);
      check(piPath(current.session) === path && (!receipt || current.receipt === receipt) &&
        receiptPattern.test(current.receipt), 'identity_changed');
      check(piAnchor(path, '').split('-')[0] === target.anchor.split('-')[0], 'pi_turn_unconfirmed');
      bound = { target, path, receipt: current.receipt };
      console.log('ready');
    } else if (!armed) {
      check(line === 'arm', 'not_armed');
      armed = true;
    } else {
      const { end, answerHash } = JSON.parse(line);
      check(Number.isSafeInteger(end) && end > 0 && /^[a-f0-9]{64}$/.test(answerHash), 'invalid_confirmation');
      confirmed = { end, answerHash };
    }
  }
  if (!bound || !armed) return;
  const { target, path, receipt } = bound;
  const { pane, anchor, model } = target;
  const release = await guardPane(pane);
  try {
    // A batch can lose stdout after an early sibling has already closed.
    // If the caller died just before closing, still verify the live pane below.
    if (confirmed) {
      remember({ ...bound, ...confirmed, cleanup: 'unconfirmed' });
      const { panes } = await herdr<{ panes: Pane[] }>('pane', 'list');
      if (!panes.some(p => p.pane_id === pane)) return;
    }
    const before = await verify(target, undefined, true);
    check(before.receipt === receipt && before.focused === false, 'identity_changed');
    if (before.status === 'idle' && !confirmed) {
      // The request can reach Pi before Herdr publishes "working". A normal
      // wait would return the pre-prompt idle state immediately. A turn
      // already seen by the user can also stay idle; only JSONL can prove it.
      try {
        await herdr('agent', 'wait', pane, '--until', 'working', '--until', 'done',
          '--until', 'blocked', '--timeout', '5000');
      } catch (error) {
        if (!(error instanceof Error && error.message === 'timeout')) throw error;
      }
    }
    const waited = await herdr<{ agent: Agent }>('agent', 'wait', pane, '--timeout', '3600000');
    check(waited.agent?.pane_id === pane && ['idle', 'done'].includes(waited.agent.agent_status), 'not_ready');
    let end = 0;
    const result = await piReply(path, anchor, async size => {
      const current = await verify(target);
      check(current.receipt === receipt && current.focused === false, 'identity_changed');
      end = size;
    }, model);
    const pointer = { ...bound, end, answerHash: createHash('sha256').update(result).digest('hex') };
    // A failed close (or death between these operations) must never claim success.
    remember({ ...pointer, cleanup: 'unconfirmed' });
    await herdr('pane', 'close', pane);
    remember({ ...pointer, cleanup: 'closed' });
  } finally {
    await release();
  }
}

const observers = new Set<Awaited<ReturnType<typeof observe>>>();
const consumed: string[] = [];

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'config' && argv.length === 1) return configuration();
  if (argv[0] === 'internal' && argv.length === 1) return (await import('./native.mts')).inPane();
  if (argv[0] === '--help' || (argv[1] === '--help' && ['run', 'batch', 'collect', 'ask', 'close'].includes(argv[0]))) {
    const { harnesses, pending } = configuration();
    if (pending) return 'Project configuration requires approval. See references/configure.md.';
    const usage = Object.hasOwn(harnesses, 'pi') ? help : 'Pi disabled. Select an enabled target for run --task TEXT or batch TASK...';
    return launchHelp + '\n' + usage + resourceHelp(harnesses);
  }
  const watching = argv.length === 1 && argv[0] === 'internal-watch' && process.platform === 'linux';
  const boundary = argv.indexOf('--');
  const native = boundary < 0 ? [] : argv.splice(boundary);
  check(native.length !== 1, 'missing_native_args');
  const { positionals: [command, token, ...extra], values } = parseArgs({
    args: argv, allowPositionals: true, options: {
      task: { type: 'string' }, name: { type: 'string' }, async: { type: 'boolean' }, keep: { type: 'boolean' },
      kind: { type: 'string' }, model: { type: 'string' }, label: { type: 'string', multiple: true },
    },
  });
  check(watching || ['batch', 'run', 'collect', 'ask', 'close', 'pending'].includes(command), 'invalid_command');
  check(env.HERDR_ENV === '1' && env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID &&
    !process.env.HERDR_REMOTE && !process.env.HERDR_MACHINE, 'local_herdr_required');
  const { pane: parent } = await herdr<{ pane: Pane }>('pane', 'current', '--current');
  check(parent.pane_id === env.HERDR_PANE_ID &&
    (!env.HERDR_TAB_ID || parent.tab_id === env.HERDR_TAB_ID) &&
    (!env.HERDR_WORKSPACE_ID || parent.workspace_id === env.HERDR_WORKSPACE_ID), 'wrong_parent');
  parentSession = parent.agent_session?.value;
  bindParent(parentSession);
  if (watching) return watch();
  check(!values.async || !values.keep, 'keep_on_collect');

  if (command === 'pending') {
    check(token === undefined && !native.length && !Object.keys(values).length, 'invalid_pending');
    type Listed = Pane & { cwd: string; agent?: string; tokens?: Record<string, string> };
    const { panes } = await herdr<{ panes: Listed[] }>('pane', 'list');
    // Display metadata is a recovery hint only. collect/ask/close revalidate every binding.
    const live = panes.flatMap<unknown>(p => {
      if (p.cwd !== cwd || p.agent !== 'pi' || p.tokens?.hd_parent !== parent.pane_id) return [];
      const size = Number(p.tokens.hd_size);
      if (Number.isInteger(size) && size > 0 && size <= 512) {
        const parts = Array.from({ length: Math.ceil(size / 64) }, (_, i) => p.tokens?.['hd_part' + i]);
        const receipt = parts.join('');
        if (parts.every((s, i) => s?.length === Math.min(64, size - i * 64)) &&
          receiptPattern.test(receipt)) return [{ pane: p.pane_id, receipt }];
      }
      return [failure(new Error('receipt_damaged'), { pane: p.pane_id })];
    });
    const active = new Set(panes.map(p => p.pane_id));
    const saved = recovered(() => live.push(failure(new Error('receipt_damaged'), {})));
    return [...live, ...saved.filter(r => !active.has(r.pane))];
  }
  if (['collect', 'ask', 'close'].includes(command)) {
    const keys = command === 'ask' ? ['task', 'async', 'keep'] : command === 'collect' ? ['keep'] : [];
    const receipts = [token, ...extra];
    check(!native.length && (!extra.length || command === 'collect') && Object.keys(values).every(k => keys.includes(k)) &&
      (command !== 'ask' || values.task?.trim()) && receipts.every(r => receiptPattern.test(r)) &&
      new Set(receipts).size === receipts.length, 'invalid_receipt');
    const jobs = receipts.map(receipt => {
      const [name, , , , id] = receipt.split('.');
      const model = id ? Buffer.from(id, 'base64url').toString() : undefined;
      return delegate({ ...values, command, kind: 'pi', name, native, model, receipt }, parent);
    });
    return extra.length ? Promise.all(jobs) : jobs[0];
  }
  const batch = command === 'batch';
  const tasks = batch ? [token, ...extra] : [values.task ?? ''];
  if (batch) check(values.name === undefined && values.task === undefined && tasks.every(t => t?.trim()), 'invalid_batch');
  else check(token === undefined && values.task?.trim() &&
    (values.name === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(values.name)), 'invalid_run');

  // Labels are public UI, never identity or excerpts of private task text.
  const titles = values.label?.map(s => s.trim());
  check(!titles || (titles.length === tasks.length && titles.every(s =>
    s && !s.startsWith('-') && [...s].length <= 48 && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(s))), 'invalid_label');
  const kind = values.kind ?? 'pi';
  const model = authorize(kind, values.model);
  check(kind === 'pi' || nativeTargets.has(kind), 'native_only');
  check(kind === 'pi' || (!native.length && !values.keep && !values.async && values.name === undefined), 'sync_only');
  if (kind === 'opencode' && tasks.length > 1) {
    // OpenCode 1.19 races on first-run SQLite initialization. Do it once before any prompt.
    await exec('opencode', ['db', 'path', '--pure'], { timeout: 15000 })
      .catch(() => { throw new Error('opencode_db_unconfirmed'); });
  }
  const args = kind === 'pi' ? await piArgs(native, model) : [];
  const jobs = tasks.map((task, i) => delegate({
    title: titles?.[i] ?? values.name ?? (batch ? kind + '-' + (i + 1) : kind),
    ...values, command, kind, model, task, name: values.name ?? 'hd-' + randomBytes(6).toString('hex'), native: args,
  }, parent));
  return batch ? Promise.all(jobs) : jobs[0];
}

async function delegate(job: Job, parent: Pane) {
  const { kind, name, command, model, task } = job;
  let pane: string | undefined, receipt = job.receipt;
  let release: (() => Promise<void>) | undefined;
  let observer: Awaited<ReturnType<typeof observe>> | undefined;
  let hasPointer = false;
  const newTab = async (...options: string[]) => {
    check(parent.workspace_id && parent.tab_id, 'wrong_parent');
    check(job.title, 'invalid_label');
    const { tab, root_pane: root } = await herdr<CreatedTab>('tab', 'create', '--workspace', parent.workspace_id,
      '--no-focus', '--label', job.title, '--cwd', cwd, ...options);
    check(tab?.tab_id && tab.tab_id !== parent.tab_id && tab.workspace_id === parent.workspace_id &&
      tab.pane_count === 1 && tab.focused === false && root?.tab_id === tab.tab_id &&
      root.workspace_id === parent.workspace_id && root.focused === false && root.cwd === cwd &&
      root.pane_id && root.pane_id !== parent.pane_id, 'invalid_tab');
    pane = root.pane_id;
    return pane;
  };
  try {
    if (kind !== 'pi') {
      const { native } = await import('./native.mts');
      return await native({ kind, model, task: task! }, newTab, herdr);
    }

    if (command === 'collect' && receipt) {
      const archived = archivedPane(receipt);
      if (archived) {
        hasPointer = true;
        // Writing the pointer is not proof of a successful close. A surviving
        // pane still requires normal live verification, including focus.
        pane = archived;
        release = await guardPane(pane);
        const { panes } = await herdr<{ panes: Pane[] }>('pane', 'list');
        if (!panes.some(p => p.pane_id === archived)) {
          const saved = await replay(receipt);
          consumed.push(receipt);
          return saved;
        }
      }
    }
    let target: Target;
    const confirm = async () => {
      const current = await verify(target);
      check(current.receipt === receipt, 'identity_changed');
      return current;
    };
    let canClose = false, end: number | undefined;
    const collect = async () => {
      const current = await confirm();
      return piReply(piPath(current.session), target.anchor, async size => {
        end = size;
        canClose = (await confirm()).focused === false;
      }, model);
    };
    let result: string;
    if (receipt) {
      pane ??= (await agent('get', name)).pane_id;
      release ??= await guardPane(pane);
      target = { pane, name, anchor: receipt.split('.')[2], model };
      if (command === 'collect') {
        // Do not spend the caller's wait budget on another parent's or a recycled name.
        check((await verify(target, undefined, true)).receipt === receipt, 'identity_changed');
        await herdr('agent', 'wait', pane, '--timeout', '120000');
      }
      result = await collect();
      if (hasPointer) consumed.push(receipt);
    } else {
      pane = await newTab();
      release = await guardPane(pane);
      const start = await agent('start', name, '--kind', 'pi', '--pane', pane, ...job.native);
      check(start.name === name && start.agent === 'pi' && start.pane_id === pane && start.cwd === cwd, 'startup_unconfirmed');
      check(start.agent_session?.value, 'pi_session_required');
      const anchor = piAnchor(piPath(start.agent_session), promptFor(task!));
      target = { pane, name, anchor, model };
      receipt = (await verify(target, start.agent_session)).receipt;
    }
    if (task !== undefined) {
      const prompt = promptFor(task);
      if (command === 'ask') {
        check(authorize(kind, model) === model, 'model_changed');
        const { session } = await confirm();
        target.anchor = piAnchor(piPath(session), prompt, end);
        receipt = (await verify(target, session)).receipt;
      }
      // Store the non-secret receipt on the live pane before trying to deliver.
      // Herdr 0.9.5 silently truncates individual display tokens at 80 characters.
      const parts = receipt.match(/.{1,64}/g)!;
      await herdr('pane', 'report-metadata', pane, '--source', 'herdr-delegation',
        '--token', 'hd_parent=' + env.HERDR_PANE_ID, '--token', 'hd_size=' + receipt.length,
        ...parts.flatMap((part, i) => ['--token', 'hd_part' + i + '=' + part]));
      const wait = job.async
        ? ['--until', 'working', '--until', 'done', '--until', 'blocked', '--timeout', '5000']
        : ['--timeout', '120000'];
      // Names can be recycled while publishing metadata. Recheck and address the original pane.
      const { session } = await confirm();
      if (process.platform === 'linux' && !job.async && !job.keep) {
        observer = await observe({ target, path: piPath(session), receipt });
        observers.add(observer);
      }
      check(piAnchor(piPath(session), prompt) === target.anchor, 'pi_turn_unconfirmed');
      observer?.arm();
      const sent = await herdr<{ agent: Agent }>('agent', 'prompt', pane, prompt, '--wait', ...wait);
      check(sent.agent?.pane_id === pane && sent.agent.name === name &&
        sent.agent.agent_session?.value === session.value, 'submission_unconfirmed');
      check(sent.agent?.agent_status !== 'blocked', 'agent_blocked');
      if (job.async) {
        check(['working', 'done'].includes(sent.agent?.agent_status), 'submission_unconfirmed');
        return { status: 'submitted', receipt, pane };
      }
      result = await collect();
    }
    let cleanup = 'kept';
    if (!job.keep && canClose) {
      try {
        // Close only our root pane: the user may have added another pane to this tab.
        observer?.confirmed(end!, result!);
        await herdr('pane', 'close', pane);
        cleanup = 'closed';
      } catch { cleanup = 'unconfirmed'; }
    }
    if (command === 'close') {
      check(cleanup === 'closed', 'close_unconfirmed');
      return { status: 'closed', pane };
    }
    return { status: 'result_candidate', receipt, pane, cleanup, result: result! };
  } catch (error) {
    if (observer && error instanceof Error && error.message === 'timeout') {
      await release?.();
      release = undefined;
      observers.delete(observer);
      observer.finish(true);
    }
    return failure(error, { pane, receipt });
  } finally {
    await release?.();
  }
}

function promptFor(task: string) {
  // Pi trims whitespace before interpreting shell (!) and slash commands.
  return /^[!/-]/.test(task.trimStart()) ? 'Task: ' + task : task;
}

function failure(error: unknown, { pane, receipt }: { pane?: string; receipt?: string }) {
  process.exitCode = 1;
  const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_request_or_response';
  return { status: 'unconfirmed', reason, pane, receipt };
}

const output = await main().catch(error => failure(error, {}));
if (output !== undefined) {
  const line = typeof output === 'string' ? output : JSON.stringify(output);
  process.stdout.on('error', () => { process.exitCode = 1; });
  const delivered = await new Promise<boolean>(resolve =>
    process.stdout.write(line + '\n', error => resolve(!error)));
  for (const observer of observers) observer.finish(!delivered);
  if (delivered) for (const receipt of consumed) forget(receipt);
}
