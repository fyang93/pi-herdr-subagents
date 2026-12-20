#!/usr/bin/env node
// Experimental read-only arm. Herdr owns the agent. The caller keeps the receipt.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

const help = `From the project inside Herdr:
  run --name NAME --task TEXT [--kind pi] [--async]
  collect RECEIPT
Read-only requests (not a sandbox). Use separate names for concurrent runs.
--async returns a receipt; collect it yourself. No callbacks or automatic cleanup.
Review candidate answers. On failure stop, never re-send or answer dialogs.`;

const env = Object.fromEntries(['PATH', 'HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID',
  'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'].map(key => [key, process.env[key]]));
const cwd = process.cwd();
let receipt, pane;
function check(condition, message) {
  if (!condition) throw new Error(message);
}
function herdr(...args) {
  try {
    const raw = execFileSync('herdr', args, {
      encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 125000,
    });
    return args[1] === 'read' ? raw : JSON.parse(raw).result;
  } catch (error) {
    let code;
    try { code = JSON.parse(error.stderr).error.code; } catch {}
    throw new Error(code || 'herdr_failed');
  }
}
const agent = (...args) => herdr('agent', ...args);
function verify(name, kind, tag, initial) {
  const current = agent('get', name).agent;
  const session = current.agent_session;
  check(current.name === name && current.cwd === cwd && current.pane_id === pane &&
    current.agent === kind && session?.agent === kind && session.value && session.source && session.kind,
    'identity_unconfirmed');
  if (initial) check(['kind', 'source', 'value', 'agent'].every(k => session[k] === initial[k]), 'session_changed');
  check(current.interactive_ready === true && ['idle', 'done'].includes(current.agent_status), 'not_ready');
  const info = herdr('pane', 'process-info', '--pane', pane).process_info;
  const pid = info.foreground_process_group_id;
  check(info.pane_id === pane && pid > 0 && pid !== info.shell_pid &&
    info.foreground_processes.some(p => p.pid === pid && p.name === kind), 'foreground_unconfirmed');
  const binding = [env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID, cwd, pane, name, kind, pid,
    session.kind, session.source, session.value, tag];
  const digest = createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0, 24);
  return [name, kind, tag, digest].join('.');
}

function main() {
  const { positionals: [command, token, ...extra], values } = parseArgs({
    allowPositionals: true, options: {
      task: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, async: { type: 'boolean' },
    },
  });
  check(env.HERDR_ENV === '1' && env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID &&
    !process.env.HERDR_REMOTE && !process.env.HERDR_MACHINE, 'local_herdr_required');
  const parent = herdr('pane', 'current', '--current').pane;
  check(parent.pane_id === env.HERDR_PANE_ID &&
    (!env.HERDR_TAB_ID || parent.tab_id === env.HERDR_TAB_ID) &&
    (!env.HERDR_WORKSPACE_ID || parent.workspace_id === env.HERDR_WORKSPACE_ID), 'wrong_parent');

  let name, kind, tag;
  if (command === 'run') {
    ({ name, kind = 'pi' } = values);
    check(token === undefined && /^[a-z][a-z0-9_-]{0,31}$/.test(name || '') &&
      /^[a-z][a-z0-9-]*$/.test(kind) && values.task?.trim(), 'invalid_run');
    const split = herdr('pane', 'split', '--current', '--direction', 'right', '--cwd', cwd, '--no-focus');
    pane = split.pane.pane_id;
    check(pane && pane !== parent.pane_id, 'invalid_split');
    const started = agent('start', name, '--kind', kind, '--pane', pane).agent;
    check(started.name === name && started.agent === kind && started.pane_id === pane &&
      started.cwd === cwd && started.agent_session?.value, 'startup_unconfirmed');
    tag = randomBytes(6).toString('hex');
    receipt = verify(name, kind, tag, started.agent_session);
    const prompt = `Read-only: no changes or delegation. Give a short plain-text answer.
Put BEGIN-${tag} and END-${tag} on their own lines around your final answer.
${values.task}`;
    agent('prompt', name, prompt, ...(values.async ? [] : ['--wait', '--timeout', '120000']));
    if (values.async) return { status: 'submitted', receipt };
  } else {
    check(command === 'collect' && !extra.length && !Object.keys(values).length &&
      /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9-]*\.[a-f0-9]{12}\.[a-f0-9]{24}$/.test(token || ''), 'invalid_collect');
    [name, kind, tag] = token.split('.');
    receipt = token;
    pane = agent('get', name).agent.pane_id;
    agent('wait', name, '--timeout', '120000');
  }

  for (const source of ['visible', 'recent-unwrapped']) {
    check(verify(name, kind, tag) === receipt, 'identity_changed');
    const text = agent('read', name, '--source', source, '--lines', '800');
    check(verify(name, kind, tag) === receipt, 'identity_changed');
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
}

try {
  console.log(process.argv[2] === '--help' ? help : JSON.stringify(main()));
} catch (error) {
  console.log(JSON.stringify({ status: 'unconfirmed', reason: /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_request_or_response', pane, receipt }));
  process.exitCode = 1;
}
