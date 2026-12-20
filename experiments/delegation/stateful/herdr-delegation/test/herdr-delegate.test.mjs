import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';

const CLI = path.resolve(new URL('../scripts/herdr-delegate.mjs', import.meta.url).pathname);
const NODE_DIR = path.dirname(process.execPath);
const ALLOWED_ENV = new Set([
  'PATH', 'HERDR_ENV', 'HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH',
]);
const DELIM = {
  start: '@@HD-BEGIN-{TAG}@@',
  end: '@@HD-END-{TAG}@@',
};
const DEFAULT_ANSWER = `${DELIM.start}\ncandidate answer from fake\nObserved line 4\n${DELIM.end}\npi> stale footer after answer`;
const FINAL_ANSWER = `${DELIM.start}\nanswer body from fake\n${DELIM.end}`;

function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2)); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function allFiles(dir) {
  let out = '';
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out += allFiles(full);
    else if (entry.isFile()) out += fs.readFileSync(full, 'utf8') + '\n';
  }
  return out;
}

function makeFakeHerdrSource(scenarioPath, runtimePath, logPath) {
  return `#!${process.execPath}
import fs from 'node:fs';

const scenarioPath = ${JSON.stringify(scenarioPath)};
const runtimePath = ${JSON.stringify(runtimePath)};
const logPath = ${JSON.stringify(logPath)};
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeRuntime(rt) {
  const tmp = runtimePath + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
  fs.writeFileSync(tmp, JSON.stringify(rt, null, 2));
  fs.renameSync(tmp, runtimePath);
}
function fail(code) {
  process.stderr.write(JSON.stringify({ ok: false, error: code }) + '\\n');
  process.exit(1);
}
function ok(result) {
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
  process.exit(0);
}
function log(argv) {
  let envKeys;
  try {
    envKeys = fs.readFileSync('/proc/self/environ', 'utf8').split('\\0').filter(Boolean).map((item) => {
      const eq = item.indexOf('=');
      return eq === -1 ? item : item.slice(0, eq);
    }).sort();
  } catch {
    envKeys = Object.keys(process.env).sort();
  }
  const forbidden = ['HOME', 'TMPDIR', 'OPENCODE_API_KEY', 'PI_API_KEY', 'SECRET_TOKEN', 'NODE_OPTIONS'].filter((k) => envKeys.includes(k));
  const entry = { argv, envKeys, forbidden, unknownEnv: envKeys.filter((k) => !${JSON.stringify([...ALLOWED_ENV])}.includes(k)) };
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
}
function tagOf(rt, name) {
  const text = rt.lastPrompts?.[name] || '';
  const m = text.match(/hd-[0-9a-f]{8}/);
  return m ? m[0] : 'hd-00000000';
}
function fill(template, tag) { return String(template).replaceAll('{TAG}', tag); }
function maybeDeliver(rt, scenario, name) {
  const agent = rt.agents[name];
  const delivery = rt.deliveries?.[name];
  if (!agent || !delivery || delivery.delivered || Date.now() < delivery.dueAt) return;
  const tag = tagOf(rt, name);
  rt.outputs[name] = (rt.outputs[name] || '') + fill(delivery.template, tag) + '\\n';
  agent.agent_status = delivery.finalStatus;
  delivery.delivered = true;
}
function logPrompt(rt, name, text) {
  rt.promptCount = rt.promptCount || {};
  rt.promptCount[name] = (rt.promptCount[name] || 0) + 1;
  rt.lastPrompts = rt.lastPrompts || {};
  rt.lastPrompts[name] = text;
  rt.promptTexts = rt.promptTexts || {};
  (rt.promptTexts[name] ||= []).push(text);
}
function scheduleAnswer(rt, scenario, name, tag) {
  if (scenario.noAutoDeliver === true) return;
  rt.deliveries = rt.deliveries || {};
  rt.deliveries[name] = {
    dueAt: Date.now() + (scenario.answerAfterMs ?? 1),
    template: scenario.finalAnswerTemplate || ${JSON.stringify(DEFAULT_ANSWER)},
    finalStatus: scenario.finalStatus || 'done',
  };
  maybeDeliver(rt, scenario, name);
}

const args = process.argv.slice(2);
const scenario = readJson(scenarioPath);
const rt = readJson(runtimePath);
log(args);
const command = args[0];
const sub = args[1];
try {
  if (command === 'status') {
    if (scenario.statusError) fail(scenario.statusError);
    ok({ running: true, protocol: 22 });
  }
  if (command === 'pane' && sub === 'current') {
    ok({ pane: {
      pane_id: scenario.parentPane || rt.parentPane,
      workspace_id: scenario.parentWorkspace || 'w1',
      tab_id: scenario.parentTab || 'w1:t1',
      terminal_id: 'w1:term1',
      cwd: rt.cwd,
    } });
  }
  if (command === 'pane' && sub === 'layout') {
    const paneId = args[args.indexOf('--pane') + 1];
    if (scenario.layoutError) fail(scenario.layoutError);
    const layout = scenario.layout || { width: 140, height: 40 };
    let panes = [{
      pane_id: paneId,
      rect: { x: 0, y: 0, width: layout.width, height: layout.height },
    }];
    if (scenario.layoutDecoy) {
      panes = [{
        pane_id: 'w1:decoy',
        rect: { x: 0, y: 0, width: layout.height, height: layout.width },
      }, ...panes];
    }
    if (scenario.layoutOmitCaller) panes = panes.filter((p) => p.pane_id !== paneId);
    ok({ layout: {
      area: { height: layout.height, width: layout.width },
      panes,
    } });
  }
  if (command === 'pane' && sub === 'split') {
    if (scenario.splitDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, scenario.splitDelayMs);
    if (scenario.splitError) fail(scenario.splitError);
    const paneId = 'w1:p' + rt.nextPane;
    const fgPid = 5000 + rt.nextPane;
    rt.nextPane += 1;
    rt.panes[paneId] = { foreground: scenario.splitForeground || 'bash', fgPid, shellPid: 55 };
    writeRuntime(rt);
    ok({ pane: { pane_id: paneId, cwd: rt.cwd } });
  }
  if (command === 'pane' && sub === 'process-info') {
    const paneId = args[args.indexOf('--pane') + 1];
    if (scenario.processInfoError) fail(scenario.processInfoError);
    if (scenario.processInfoLegacy) {
      ok({ foreground: { pid: 4242, command: 'pi' } });
    }
    const pane = rt.panes[paneId];
    if (!pane) fail('pane_not_found');
    const fg = pane.foreground || 'bash';
    const pid = pane.fgPid ?? 4242;
    ok({ process_info: {
      foreground_process_group_id: pid,
      foreground_processes: [{ argv: [fg], cmdline: fg, cwd: rt.cwd, name: fg, pid, pane_id: paneId }],
      pane_id: paneId,
      shell_pid: pane.shellPid ?? 55,
    } });
  }
  if (command === 'pane' && sub === 'close') {
    const paneId = args[2];
    if (scenario.closeError) fail(scenario.closeError);
    delete rt.panes[paneId];
    for (const [name, agent] of Object.entries(rt.agents)) {
      if (agent.pane_id === paneId) delete rt.agents[name];
    }
    writeRuntime(rt);
    ok({ closed: true });
  }
  if (command === 'agent' && sub === 'start') {
    const name = args[2];
    const kind = args[args.indexOf('--kind') + 1];
    const paneId = args[args.indexOf('--pane') + 1];
    if (scenario.startDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, scenario.startDelayMs);
    if (scenario.startError) fail(scenario.startError);
    const agent = {
      name,
      agent: scenario.startKind || kind,
      pane_id: scenario.paneOverride || paneId,
      cwd: scenario.cwdOverride || rt.cwd,
      agent_status: scenario.startStatus || 'idle',
      interactive_ready: scenario.startReady === undefined ? true : scenario.startReady,
    };
    if (!scenario.missingSession) {
      agent.agent_session = scenario.agentSession !== undefined ? scenario.agentSession : {
        agent: kind, kind: scenario.sessionKind || 'path', source: 'herdr:' + kind, value: '/tmp/agent/' + name + '.jsonl',
      };
    }
    rt.agents[name] = agent;
    rt.outputs[name] = scenario.initialOutput || '';
    rt.getCounts = rt.getCounts || {};
    rt.getCounts[name] = 0;
    if (rt.panes[paneId]) rt.panes[paneId].foreground = scenario.foreground || kind;
    writeRuntime(rt);
    ok({ agent });
  }
  if (command === 'agent' && sub === 'get') {
    const name = args[2];
    if (scenario.getDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, scenario.getDelayMs);
    if (scenario.getError) fail(scenario.getError);
    const agent = rt.agents[name];
    if (!agent) fail('agent_not_found');
    rt.getCounts = rt.getCounts || {};
    rt.getCounts[name] = (rt.getCounts[name] || 0) + 1;
    const idx = rt.getCounts[name] - 1;
    if (scenario.getSessionValue !== undefined && agent.agent_session) {
      agent.agent_session = { ...agent.agent_session, value: scenario.getSessionValue };
    }
    if (Array.isArray(scenario.getStatusSequence) && idx < scenario.getStatusSequence.length) {
      agent.agent_status = scenario.getStatusSequence[idx];
    }
    if (Array.isArray(scenario.getReadySequence) && idx < scenario.getReadySequence.length) {
      agent.interactive_ready = scenario.getReadySequence[idx];
    }
    maybeDeliver(rt, scenario, name);
    writeRuntime(rt);
    ok({ agent });
  }
  if (command === 'agent' && sub === 'read') {
    const name = args[2];
    if (!rt.agents[name]) fail('agent_not_found');
    maybeDeliver(rt, scenario, name);
    writeRuntime(rt);
    const linesIdx = args.indexOf('--lines');
    const lines = linesIdx === -1 ? 120 : Number(args[linesIdx + 1]);
    if (scenario.readOverride) {
      const tag = tagOf(rt, name);
      const tpl = lines <= 200 ? scenario.readOverride.smallLines : scenario.readOverride.largeLines;
      if (tpl === undefined) fail('read_override_missing');
      process.stdout.write(fill(tpl, tag) + '\\n');
      process.exit(0);
    }
    process.stdout.write(rt.outputs[name] || '');
    process.exit(0);
  }
  if (command === 'agent' && sub === 'prompt') {
    const name = args[2];
    const text = args[3];
    const agent = rt.agents[name];
    if (!agent) fail('agent_not_found');
    logPrompt(rt, name, text);
    const tag = tagOf(rt, name);
    if (scenario.promptError) {
      if (scenario.promptError === 'agent_blocked') agent.agent_status = 'blocked';
      if (scenario.afterPromptStatus) agent.agent_status = scenario.afterPromptStatus;
      if (scenario.deliverOnPromptError) {
        if (scenario.promptEcho !== false) rt.outputs[name] = (rt.outputs[name] || '') + text + '\\n';
        scheduleAnswer(rt, scenario, name, tag);
      }
      writeRuntime(rt);
      fail(scenario.promptError);
    }
    if (scenario.promptEcho !== false) rt.outputs[name] = (rt.outputs[name] || '') + text + '\\n';
    if (scenario.promptSuffix) rt.outputs[name] = (rt.outputs[name] || '') + fill(scenario.promptSuffix, tag) + '\\n';
    agent.agent_status = scenario.afterPromptStatus || 'working';
    if (scenario.dialogAfterPrompt) rt.outputs[name] = (rt.outputs[name] || '') + scenario.dialogAfterPrompt + '\\n';
    scheduleAnswer(rt, scenario, name, tag);
    writeRuntime(rt);
    ok({ agent });
  }
  if (command === 'agent' && sub === 'send-keys') fail('unexpected_send_keys');
  if (command === 'agent' && sub === 'wait') {
    const name = args[2];
    const timeoutIdx = args.indexOf('--timeout');
    const timeout = timeoutIdx === -1 ? 30000 : Number(args[timeoutIdx + 1]);
    const until = [];
    for (let i = 0; i < args.length; i++) if (args[i] === '--until') until.push(args[i + 1]);
    if (until.length === 0) until.push('idle', 'done', 'blocked');
    const deadline = Date.now() + (scenario.waitIgnoreTimeout ? Math.max(timeout, 10000) : timeout);
    for (;;) {
      maybeDeliver(rt, scenario, name);
      writeRuntime(rt);
      const agent = rt.agents[name];
      if (!agent) fail('agent_not_found');
      if (until.includes(agent.agent_status)) ok({ agent });
      if (Date.now() >= deadline) fail('timeout');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, Math.max(1, deadline - Date.now())));
    }
  }
  fail('unexpected_command');
} catch (err) {
  fail('fake_herdr_internal_error');
}
`;
}

function makeHarness(t, scenario = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-cli-test-'));
  const fakeDir = path.join(root, 'bin');
  const stateTmp = path.join(root, 'tmp');
  const workDir = path.join(root, 'work');
  for (const dir of [fakeDir, stateTmp, workDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scenarioPath = path.join(root, 'scenario.json');
  const runtimePath = path.join(root, 'runtime.json');
  const logPath = path.join(root, 'calls.jsonl');
  const fakeHerdr = path.join(fakeDir, 'herdr');
  writeJson(scenarioPath, scenario);
  writeJson(runtimePath, {
    parentPane: 'w1:p1', cwd: fs.realpathSync(workDir), nextPane: 2,
    agents: {}, panes: { 'w1:p1': { foreground: 'pi', fgPid: 4242, shellPid: 55 } },
    outputs: {}, promptCount: {}, getCounts: {},
  });
  fs.writeFileSync(fakeHerdr, makeFakeHerdrSource(scenarioPath, runtimePath, logPath), { mode: 0o755 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const baseEnv = {
    PATH: `${fakeDir}:${NODE_DIR}:/usr/bin:/bin`,
    TMPDIR: stateTmp,
    HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w1', HERDR_TAB_ID: 'w1:t1', HERDR_PANE_ID: 'w1:p1',
    HERDR_SOCKET_PATH: path.join(root, 'herdr.sock'),
    HERDR_SESSION: 'local-extra-not-passed',
    HOME: '/nonexistent/home', OPENCODE_API_KEY: 'SECRET_OPENCODE_CANARY',
    PI_API_KEY: 'SECRET_PI_CANARY', SECRET_TOKEN: 'SECRET_TOKEN_CANARY',
  };
  function envFor(overrides = {}) {
    const env = { ...baseEnv };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }
  function run(args, options = {}) {
    const res = spawnSync(process.execPath, [CLI, ...args], {
      cwd: options.cwd || workDir, env: envFor(options.env), input: options.input,
      encoding: 'utf8', timeout: options.timeout || 15000,
    });
    let json = null;
    try { json = JSON.parse(res.stdout.trim()); } catch {}
    return { res, json, stdout: res.stdout, stderr: res.stderr };
  }
  const readCalls = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const callsOf = (parts) => readCalls().filter((call) => parts.every((part, i) => call.argv[i] === part));
  const runtime = () => readJson(runtimePath);
  const patchRuntime = (fn) => { const rt = runtime(); fn(rt); writeJson(runtimePath, rt); };
  const patchScenario = (fn) => { const s = readJson(scenarioPath); fn(s); writeJson(scenarioPath, s); };
  const stateText = () => allFiles(path.join(stateTmp, fs.readdirSync(stateTmp).find((n) => n.startsWith('herdr-delegate-v1-'))));
  const bucketDir = () => {
    const stateRoot = path.join(stateTmp, fs.readdirSync(stateTmp).find((n) => n.startsWith('herdr-delegate-v1-')));
    const bucket = fs.readdirSync(stateRoot).find((n) => fs.statSync(path.join(stateRoot, n)).isDirectory());
    return path.join(stateRoot, bucket);
  };
  const stateFile = () => path.join(bucketDir(), 'state.json');
  return { root, stateTmp, workDir, envBase: baseEnv, run, readCalls, callsOf, runtime, patchRuntime, patchScenario, stateText, bucketDir, stateFile, cli: CLI };
}

function spawnCli(harness, args) {
  const child = spawn(process.execPath, [harness.cli, ...args], {
    cwd: harness.workDir, env: harness.envBase, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', () => {});
  const done = new Promise((resolve) => child.on('close', (code) => {
    let json = null;
    try { json = JSON.parse(stdout.trim()); } catch {}
    resolve({ code, stdout, json });
  }));
  return { child, done };
}

test('doctor requires socket path and verifies caller pane/workspace context', (t) => {
  const h = makeHarness(t);
  const ok = h.run(['doctor']);
  assert.equal(ok.res.status, 0, ok.stdout);
  assert.equal(ok.json.status, 'ok');
  assert.equal(ok.json.context_verified, true);
  assert.equal(ok.json.parent_pane, 'w1:p1');

  const outside = h.run(['doctor'], { env: { HERDR_ENV: undefined } });
  assert.equal(outside.json.reason, 'not_in_herdr');
  const missingPane = h.run(['doctor'], { env: { HERDR_PANE_ID: undefined } });
  assert.equal(missingPane.json.reason, 'missing_parent_pane');
  const missingSocket = h.run(['doctor'], { env: { HERDR_SOCKET_PATH: undefined } });
  assert.equal(missingSocket.json.ok, false);
  assert.equal(missingSocket.json.reason, 'missing_socket_path');

  h.patchScenario((s) => { s.parentPane = 'w1:p9'; });
  assert.equal(h.run(['doctor']).json.reason, 'parent_context_mismatch');
  h.patchScenario((s) => { s.parentPane = 'w1:p1'; s.parentWorkspace = 'w2'; });
  assert.equal(h.run(['doctor']).json.reason, 'parent_context_mismatch');
});

test('child herdr gets only needed variables; state/output keep no secrets, tasks, or raw session', (t) => {
  const h = makeHarness(t, { answerAfterMs: 1 });
  const task = 'Check rule.mjs\nTASK_CANARY_DO_NOT_STORE';
  const r = h.run(['run', '--kind', 'pi', '--name', 'reviewer', '--readonly', '--task', task, '--async']);
  assert.equal(r.res.status, 0, r.stdout);
  assert.equal(r.json.status, 'submitted');
  assert.equal(r.json.mode, 'readonly');
  assert.equal(r.json.identity_verified, true);
  const calls = h.readCalls();
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.deepEqual(call.forbidden, []);
    assert.deepEqual(call.unknownEnv, []);
    for (const key of call.envKeys) assert.ok(ALLOWED_ENV.has(key), `unexpected env ${key}`);
    assert.ok(call.envKeys.includes('HERDR_SOCKET_PATH'));
  }
  const stateText = h.stateText();
  for (const secret of ['TASK_CANARY_DO_NOT_STORE', 'SECRET_OPENCODE_CANARY', 'SECRET_PI_CANARY', '/tmp/agent/']) {
    assert.equal(stateText.includes(secret), false, `state leaked ${secret}`);
  }
  assert.equal(r.stdout.includes('TASK_CANARY_DO_NOT_STORE'), false);
  assert.equal(h.callsOf(['agent', 'send-keys']).length, 0);

  const otherService = h.run(['status'], { env: { HERDR_SOCKET_PATH: path.join(h.root, 'other.sock') } });
  assert.equal(otherService.json.delegates.length, 0);
});

test('run/collect use structured protocol, strict delimiter middle, and allow parallel readonly delegates', (t) => {
  const h = makeHarness(t, { finalAnswerTemplate: DEFAULT_ANSWER, answerAfterMs: 30 });
  const task = 'Diagnose test failure read-only';
  const first = h.run(['run', '--kind', 'pi', '--name', 'reviewer', '--readonly', '--task', task, '--async']);
  assert.equal(first.res.status, 0, first.stdout);
  assert.equal(first.json.status, 'submitted');
  assert.match(first.json.request_id, /^hd-[0-9a-f]{8}$/);
  const second = h.run(['run', '--kind', 'pi', '--name', 'auditor', '--task', 'Check policy read-only', '--async']);
  assert.equal(second.json.status, 'submitted');
  assert.notEqual(second.json.request_id, first.json.request_id);
  assert.equal(h.callsOf(['pane', 'split']).length, 2);
  const prompts = h.callsOf(['agent', 'prompt']).map((c) => c.argv[3]);
  assert.equal(prompts.length, 2);
  for (const p of prompts) {
    assert.match(p, /Mode: READ-ONLY/);
    const tag = p.match(/Tag (hd-[0-9a-f]{8})\./)[1];
    assert.equal(p.includes(`@@HD-BEGIN-${tag}@@`), false);
    assert.equal(p.includes(`@@HD-END-${tag}@@`), false);
    assert.ok(p.includes(task) || p.includes('Check policy read-only'));
    assert.equal(p.split(tag).length - 1, 1);
  }
  const collected = h.run(['collect', 'reviewer', '--timeout', '1']);
  assert.equal(collected.res.status, 0, collected.stdout);
  assert.equal(collected.json.status, 'result_candidate');
  assert.equal(collected.json.result_verified, false);
  assert.equal(collected.json.identity_verified, true);
  assert.equal(collected.json.result, 'candidate answer from fake\nObserved line 4');
  assert.equal(collected.json.result.includes('stale footer'), false);
  assert.equal(collected.json.result.includes('@@HD-'), false);
  assert.equal(h.callsOf(['agent', 'send-keys']).length, 0);
});

test('agent_session is hashed from real object fields; kind id works; missing identity fails closed', (t) => {
  const h = makeHarness(t, {
    answerAfterMs: 1,
    agentSession: { agent: 'pi', kind: 'id', source: 'herdr:pi', value: '/tmp/agent/not-read.jsonl' },
  });
  const r = h.run(['run', '--kind', 'pi', '--name', 'idsession', '--task', 'Check session id', '--async']);
  assert.equal(r.json.status, 'submitted', r.stdout);
  const state = h.stateText();
  assert.equal(state.includes('/tmp/agent/not-read.jsonl'), false);
  assert.equal(state.includes('sess-'), false);

  const missing = makeHarness(t, { missingSession: true });
  const failed = missing.run(['run', '--kind', 'pi', '--name', 'nosession', '--task', 'Must fail']);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.reason, 'start_identity_invalid');
  assert.equal(missing.callsOf(['agent', 'prompt']).length, 0);
  const close = missing.run(['close', 'nosession']);
  assert.equal(close.json.ok, false);
  assert.equal(missing.callsOf(['pane', 'close']).length, 0);
});

test('first start identity is compared fresh before sending; second get rechecks status and ready', (t) => {
  const h = makeHarness(t, { getSessionValue: '/tmp/agent/replaced-after-start.jsonl' });
  const changed = h.run(['run', '--kind', 'pi', '--name', 'freshcheck', '--task', 'Do not send if session changed']);
  assert.equal(changed.json.ok, false);
  assert.equal(changed.json.status, 'identity_lost');
  assert.equal(changed.json.reason, 'identity_session_changed');
  assert.equal(h.callsOf(['agent', 'prompt']).length, 0);

  const h2 = makeHarness(t, { getStatusSequence: ['idle', 'blocked'] });
  const blocked = h2.run(['run', '--kind', 'pi', '--name', 'recheck', '--task', 'Status changes on second get']);
  assert.equal(blocked.json.status, 'approval_blocked');
  assert.equal(blocked.json.reason, 'agent_blocked');
  assert.equal(h2.callsOf(['agent', 'prompt']).length, 0);
  const collectBlocked = h2.run(['collect', 'recheck']);
  assert.equal(collectBlocked.json.status, 'approval_blocked');
  assert.equal(h2.callsOf(['pane', 'close']).length, 0);

  const h3 = makeHarness(t, { getReadySequence: [true, false] });
  const notReady = h3.run(['run', '--kind', 'pi', '--name', 'notready', '--task', 'Ready changes on second get']);
  assert.equal(notReady.json.ok, false);
  assert.equal(notReady.json.reason, 'agent_not_ready');
  assert.equal(h3.callsOf(['agent', 'prompt']).length, 0);
});

test('Pi approval/trust prompts in idle block send, collect, and cleanup', (t) => {
  const dialog = 'Trust project folder?\nTrust (this session only)\nenter select  escape/ctrl+c cancel';
  const h = makeHarness(t, { initialOutput: dialog + '\n', startStatus: 'idle', startReady: true });
  const r = h.run(['run', '--kind', 'pi', '--name', 'trust', '--task', 'Should not send']);
  assert.equal(r.json.status, 'approval_blocked');
  assert.equal(r.json.reason, 'approval_dialog');
  assert.equal(h.callsOf(['agent', 'prompt']).length, 0);
  const close = h.run(['close', 'trust']);
  assert.equal(close.json.status, 'approval_blocked');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);

  const h2 = makeHarness(t, { answerAfterMs: 1, dialogAfterPrompt: dialog });
  const sent = h2.run(['run', '--kind', 'pi', '--name', 'later', '--task', 'Dialog after prompt', '--async']);
  assert.equal(sent.json.status, 'submitted');
  const collected = h2.run(['collect', 'later', '--timeout', '0.2']);
  assert.equal(collected.json.status, 'approval_blocked');
  assert.equal(collected.json.reason, 'approval_dialog');
  const closeBlocked = h2.run(['close', 'later']);
  assert.equal(closeBlocked.json.status, 'refused');
  assert.equal(closeBlocked.json.reason, 'not_collected');
  assert.equal(h2.callsOf(['pane', 'close']).length, 0);
});

test('collect checks real process_info, foreground object, and bound PID; legacy shape fails closed', (t) => {
  const h = makeHarness(t, { answerAfterMs: 1, afterPromptStatus: 'done', noAutoDeliver: true, promptSuffix: FINAL_ANSWER });
  h.run(['run', '--kind', 'pi', '--name', 'fgcheck', '--write', '--task', 'Edit later', '--async']);
  h.patchRuntime((rt) => { rt.panes['w1:p2'].foreground = 'bash'; });
  const collected = h.run(['collect', 'fgcheck', '--timeout', '0.2']);
  assert.equal(collected.json.status, 'identity_lost');
  assert.equal(collected.json.reason, 'foreground_mismatch');
  assert.equal(collected.json.result, null);

  const h2 = makeHarness(t, { answerAfterMs: 1, afterPromptStatus: 'done', noAutoDeliver: true, promptSuffix: FINAL_ANSWER });
  h2.run(['run', '--kind', 'pi', '--name', 'pidcheck', '--task', 'Check pid', '--async']);
  const first = h2.run(['collect', 'pidcheck', '--timeout', '0.5']);
  assert.equal(first.json.status, 'result_candidate');
  h2.patchRuntime((rt) => { rt.panes['w1:p2'].fgPid += 1; });
  const second = h2.run(['collect', 'pidcheck', '--timeout', '0.2']);
  assert.equal(second.json.status, 'identity_lost');
  assert.equal(second.json.reason, 'foreground_mismatch');

  const legacy = makeHarness(t, { processInfoLegacy: true });
  const legacyRun = legacy.run(['run', '--kind', 'pi', '--name', 'legacyfg', '--task', 'Old process info']);
  assert.equal(legacyRun.json.ok, false);
  assert.equal(legacyRun.json.reason, 'foreground_unverified');
  assert.equal(legacy.callsOf(['agent', 'prompt']).length, 0);
});

test('delimiter parser rejects echo, old output, missing/empty markers, end-only, and unclosed output', (t) => {
  const echo = makeHarness(t, { afterPromptStatus: 'idle', noAutoDeliver: true });
  echo.run(['run', '--kind', 'pi', '--name', 'echo', '--task', 'Echo only', '--async']);
  const echoRes = echo.run(['collect', 'echo', '--timeout', '0.15']);
  assert.equal(echoRes.json.status, 'unconfirmed');
  assert.equal(echoRes.json.reason, 'no_fresh_answer');
  assert.equal(echoRes.json.result, null);

  const old = makeHarness(t, {
    afterPromptStatus: 'idle', noAutoDeliver: true,
    initialOutput: '@@HD-BEGIN-hd-11111111@@\nold stale answer\n@@HD-END-hd-11111111@@\n',
  });
  old.run(['run', '--kind', 'pi', '--name', 'old', '--task', 'Old output must not count', '--async']);
  const oldRes = old.run(['collect', 'old', '--timeout', '0.15']);
  assert.equal(oldRes.json.status, 'unconfirmed');
  assert.equal(oldRes.json.reason, 'no_fresh_answer');
  assert.equal(oldRes.json.result, null);

  for (const [name, template, reason] of [
    ['unclosed', `${DELIM.start}\npartial output`, 'incomplete_or_truncated'],
    ['endonly', `partial output\n${DELIM.end}`, 'incomplete_or_truncated'],
    ['empty', `${DELIM.start}\n\n${DELIM.end}`, 'incomplete_or_truncated'],
  ]) {
    const h = makeHarness(t, {
      afterPromptStatus: 'idle', noAutoDeliver: true, promptEcho: false,
      readOverride: { smallLines: template, largeLines: template },
    });
    h.run(['run', '--kind', 'pi', '--name', name, '--task', 'Malformed ' + name, '--async']);
    const res = h.run(['collect', name, '--timeout', '0.3']);
    assert.equal(res.json.status, 'unconfirmed');
    assert.equal(res.json.reason, reason);
    assert.equal(res.json.result, null);
  }
});

test('wide read recovers only in stable state; working timeout uses bounded wait and never adopts wide answer', (t) => {
  const h = makeHarness(t, {
    afterPromptStatus: 'done', noAutoDeliver: true, promptEcho: false,
    readOverride: {
      smallLines: `${DELIM.start}\npartial`,
      largeLines: `${DELIM.start}\nrecovered wide answer\n${DELIM.end}`,
    },
  });
  h.run(['run', '--kind', 'pi', '--name', 'wide', '--task', 'Recover wide', '--async']);
  const wide = h.run(['collect', 'wide', '--timeout', '0.5']);
  assert.equal(wide.json.status, 'result_candidate', wide.stdout);
  assert.equal(wide.json.result, 'recovered wide answer');
  const sources = h.callsOf(['agent', 'read']).map(({ argv }) => argv[argv.indexOf('--source') + 1]);
  assert.deepEqual(sources, ['visible', 'visible', 'recent-unwrapped']);

  const working = makeHarness(t, {
    afterPromptStatus: 'working', noAutoDeliver: true, promptEcho: false,
    readOverride: {
      smallLines: `${DELIM.start}\npartial`,
      largeLines: `${DELIM.start}\nwide answer while working\n${DELIM.end}`,
    },
  });
  working.run(['run', '--kind', 'pi', '--name', 'busy', '--write', '--task', 'Still working', '--async']);
  const started = Date.now();
  const res = working.run(['collect', 'busy', '--timeout', '0.2']);
  assert.equal(res.json.status, 'waiting');
  assert.equal(res.json.reason, 'still_working');
  assert.equal(res.json.result, null);
  assert.ok(Date.now() - started < 2500);
  const waits = working.callsOf(['agent', 'wait']);
  assert.ok(waits.length >= 1 && waits.length <= 3, `unexpected wait count ${waits.length}`);
  for (const wait of waits) {
    assert.equal(wait.argv.includes('--until'), false);
    assert.ok(wait.argv.includes('--timeout'));
  }
  assert.ok(working.callsOf(['agent', 'get']).length <= 12);
  assert.equal(working.callsOf(['agent', 'read']).length, 1, 'only the pre-send screen may be inspected');
  const secondWriter = working.run(['run', '--kind', 'pi', '--name', 'other', '--write', '--task', 'Blocked by lock', '--async']);
  assert.equal(secondWriter.json.reason, 'write_in_progress');
});

test('echo, truncation, and prompt-error uncertainty keep write lock and forbid ask/close cleanup', (t) => {
  const h = makeHarness(t, {
    promptError: 'agent_prompt_stalled', deliverOnPromptError: true, promptEcho: false,
    afterPromptStatus: 'done', noAutoDeliver: true,
  });
  const first = h.run(['run', '--kind', 'pi', '--name', 'uncertain', '--write', '--task', 'Maybe sent', '--async']);
  assert.equal(first.json.status, 'unconfirmed');
  const collect = h.run(['collect', 'uncertain', '--timeout', '0.1']);
  assert.equal(collect.json.status, 'unconfirmed');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'other', '--write', '--task', 'Second writer', '--async']).json.reason, 'write_in_progress');
  assert.equal(h.run(['ask', 'uncertain', '--task', 'Follow up']).json.reason, 'previous_unconfirmed');
  const close = h.run(['close', 'uncertain']);
  assert.equal(close.json.ok, false);
  assert.equal(close.json.reason, 'delivery_unconfirmed');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);

  const trunc = makeHarness(t, {
    afterPromptStatus: 'idle', noAutoDeliver: true, promptEcho: false,
    readOverride: { smallLines: `${DELIM.start}\npartial`, largeLines: `${DELIM.start}\npartial` },
  });
  trunc.run(['run', '--kind', 'pi', '--name', 'truncated', '--write', '--task', 'Truncated answer', '--async']);
  const truncCollect = trunc.run(['collect', 'truncated', '--timeout', '0.2']);
  assert.equal(truncCollect.json.reason, 'incomplete_or_truncated');
  assert.equal(trunc.run(['run', '--kind', 'pi', '--name', 'other2', '--write', '--task', 'Second', '--async']).json.reason, 'write_in_progress');
  assert.equal(trunc.run(['ask', 'truncated', '--task', 'Follow up']).json.ok, false);
  assert.equal(trunc.run(['close', 'truncated']).json.ok, false);
  assert.equal(trunc.callsOf(['pane', 'close']).length, 0);
});

test('supported kinds use one Herdr contract, including session and process checks', (t) => {
  for (const kind of ['pi', 'claude', 'codex', 'agy']) {
    const h = makeHarness(t, { sessionKind: 'id' });
    const run = h.run(['run', '--name', 'peer', '--kind', kind, '--task', 'Inspect']);
    assert.equal(run.json.status, 'result_candidate', run.stdout);
    assert.deepEqual(h.callsOf(['agent', 'start'])[0].argv,
      ['agent', 'start', 'peer', '--kind', kind, '--pane', 'w1:p2']);
    h.patchRuntime(rt => { rt.panes['w1:p2'].foreground = 'bash'; });
    assert.equal(h.run(['ask', 'peer', '--task', 'Again']).json.reason, 'foreground_mismatch');
    assert.equal(h.callsOf(['agent', 'prompt']).length, 1);
  }
  const wrong = makeHarness(t, { agentSession: { agent: 'pi', kind: 'id', source: 'herdr', value: 'x' } });
  assert.equal(wrong.run(['run', '--name', 'peer', '--kind', 'agy', '--task', 'Inspect']).json.reason, 'start_identity_invalid');
  assert.equal(wrong.callsOf(['agent', 'prompt']).length, 0);
});

test('native login screens without session identity are left for the user', (t) => {
  for (const [kind, initialOutput] of [
    ['codex', 'Sign in with ChatGPT\\nPress enter to continue'],
    ['agy', 'Select login method:\\n↑/↓ Navigate · enter Select'],
  ]) {
    const h = makeHarness(t, { missingSession: true, initialOutput });
    const run = h.run(['run', '--name', 'peer', '--kind', kind, '--task', 'Inspect']);
    assert.equal(run.json.status, 'approval_blocked');
    assert.equal(run.json.identity_verified, false);
    assert.equal(run.json.requires_user, true);
    assert.equal(h.callsOf(['agent', 'prompt']).length, 0);
    assert.equal(h.callsOf(['agent', 'send-keys']).length, 0);
    assert.equal(h.callsOf(['pane', 'close']).length, 0);
  }
});

test('only in-flight or ambiguous writes hold the reservation; forget never controls a pane', (t) => {
  const h = makeHarness(t, { startError: 'agent_not_ready' });
  const write = name => h.run(['run', '--name', name, '--write', '--task', 'Write']).json;
  assert.equal(write('failed').status, 'approval_blocked');
  h.patchScenario(s => { delete s.startError; });
  assert.equal(write('first').status, 'result_candidate');
  assert.equal(write('second').status, 'result_candidate');
  assert.equal(h.run(['ask', 'first', '--write', '--task', 'More']).json.status, 'result_candidate');
  assert.equal(h.run(['forget', 'failed']).json.status, 'forgotten');
  assert.equal(h.run(['forget', 'second']).json.ok, false);
  h.patchScenario(s => { s.promptError = 'timeout'; });
  assert.equal(write('late').status, 'unconfirmed');
  assert.equal(h.run(['forget', 'late']).json.ok, false);
  assert.equal(write('unsafe').reason, 'write_in_progress');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
});

test('ask defaults to readonly, never implicit write, and explicit write respects active writer', (t) => {
  const h = makeHarness(t, { answerAfterMs: 1 });
  h.run(['run', '--kind', 'pi', '--name', 'writer', '--write', '--task', 'Initial write', '--async']);
  assert.equal(h.run(['collect', 'writer', '--timeout', '1']).json.status, 'result_candidate');
  const follow = h.run(['ask', 'writer', '--task', 'Explain without editing', '--async']);
  assert.equal(follow.json.status, 'submitted', follow.stdout);
  assert.equal(follow.json.mode, 'readonly');
  const prompts = h.callsOf(['agent', 'prompt']).map((c) => c.argv[3]);
  assert.match(prompts[1], /Mode: READ-ONLY/);
  assert.equal(h.run(['collect', 'writer', '--timeout', '1']).json.status, 'result_candidate');

  const h2 = makeHarness(t, { answerAfterMs: 1 });
  h2.run(['run', '--kind', 'pi', '--name', 'readfirst', '--task', 'Read only', '--async']);
  assert.equal(h2.run(['collect', 'readfirst', '--timeout', '1']).json.status, 'result_candidate');
  h2.run(['run', '--kind', 'pi', '--name', 'writer2', '--write', '--task', 'Own writer', '--async']);
  const denied = h2.run(['ask', 'readfirst', '--write', '--task', 'Try write', '--async']);
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.reason, 'write_in_progress');
});

test('close is allowed only for settled, identity-verified, ready agents', (t) => {
  const failedStart = makeHarness(t, { startError: 'start_timeout' });
  const runFailed = failedStart.run(['run', '--kind', 'pi', '--name', 'failed', '--task', 'Start timeout']);
  assert.equal(runFailed.json.ok, false);
  const closeFailed = failedStart.run(['close', 'failed']);
  assert.equal(closeFailed.json.ok, false);
  assert.equal(closeFailed.json.reason, 'start_failed');
  assert.equal(failedStart.callsOf(['pane', 'close']).length, 0);

  const blockedStart = makeHarness(t, { startError: 'agent_not_ready' });
  const runBlocked = blockedStart.run(['run', '--kind', 'pi', '--name', 'blocked', '--task', 'Blocked startup']);
  assert.equal(runBlocked.json.status, 'approval_blocked');
  const closeBlocked = blockedStart.run(['close', 'blocked']);
  assert.equal(closeBlocked.json.ok, false);
  assert.equal(closeBlocked.json.reason, 'not_submitted_blocked');
  assert.equal(blockedStart.callsOf(['pane', 'close']).length, 0);

  const unresolved = makeHarness(t, { afterPromptStatus: 'working', noAutoDeliver: true });
  unresolved.run(['run', '--kind', 'pi', '--name', 'pending', '--task', 'Pending', '--async']);
  const closePending = unresolved.run(['close', 'pending']);
  assert.equal(closePending.json.reason, 'not_collected');
  assert.equal(unresolved.callsOf(['pane', 'close']).length, 0);

  const h = makeHarness(t, { answerAfterMs: 1, afterPromptStatus: 'done', noAutoDeliver: true, promptSuffix: FINAL_ANSWER });
  h.run(['run', '--kind', 'pi', '--name', 'closable', '--task', 'Done', '--async']);
  assert.equal(h.run(['collect', 'closable', '--timeout', '1']).json.status, 'result_candidate');

  h.patchRuntime((rt) => { rt.agents.closable.agent_status = 'working'; });
  assert.equal(h.run(['close', 'closable']).json.reason, 'unsafe_close');
  h.patchRuntime((rt) => { rt.agents.closable.agent_status = 'idle'; });

  h.patchRuntime((rt) => { rt.agents.closable.agent_session = { ...rt.agents.closable.agent_session, value: '/tmp/agent/replaced.jsonl' }; });
  assert.equal(h.run(['close', 'closable']).json.reason, 'identity_session_changed');
  // Identity is now changed; restore it for the dialog and foreground checks.
  h.patchRuntime((rt) => { rt.agents.closable.agent_session.value = '/tmp/agent/closable.jsonl'; });
  h.patchRuntime((rt) => { rt.outputs.closable += '\nTrust project folder?\nTrust (this session only)\nenter select  escape/ctrl+c cancel\n'; });
  const dialogClose = h.run(['close', 'closable']);
  assert.equal(dialogClose.json.status, 'approval_blocked');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
  h.patchRuntime((rt) => { rt.outputs.closable = FINAL_ANSWER.replace('{TAG}', rt.lastPrompts.closable.match(/hd-[0-9a-f]{8}/)[0]); });
  h.patchRuntime((rt) => { rt.panes['w1:p2'].foreground = 'bash'; });
  const fgClose = h.run(['close', 'closable']);
  assert.equal(fgClose.json.reason, 'foreground_mismatch');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
  h.patchRuntime((rt) => { rt.panes['w1:p2'].foreground = 'pi'; });
  const closed = h.run(['close', 'closable']);
  assert.equal(closed.json.status, 'closed', closed.stdout);
  assert.equal(h.callsOf(['pane', 'close']).length, 1);
});

test('different-name concurrent writers reserve atomically; same name is busy', async (t) => {
  const h = makeHarness(t, { splitDelayMs: 300, answerAfterMs: 1 });
  const first = spawnCli(h, ['run', '--kind', 'pi', '--name', 'first', '--write', '--task', 'First writer', '--async']);
  await sleep(90);
  const second = h.run(['run', '--kind', 'pi', '--name', 'second', '--write', '--task', 'Second writer', '--async']);
  const firstRes = await first.done;
  assert.equal(firstRes.code, 0, firstRes.stdout);
  assert.equal(firstRes.json.status, 'submitted');
  assert.equal(second.json.ok, false);
  assert.equal(second.json.reason, 'write_in_progress');
  assert.equal(h.callsOf(['pane', 'split']).length, 1);

  const h2 = makeHarness(t, { splitDelayMs: 250, answerAfterMs: 1 });
  const one = spawnCli(h2, ['run', '--kind', 'pi', '--name', 'same', '--task', 'One', '--async']);
  await sleep(80);
  const two = h2.run(['run', '--kind', 'pi', '--name', 'same', '--task', 'Two', '--async']);
  const oneRes = await one.done;
  assert.equal(oneRes.json.status, 'submitted');
  assert.equal(two.json.ok, false);
  assert.equal(two.json.reason, 'busy');
  assert.equal(h2.callsOf(['pane', 'split']).length, 1);
});

test('status detects session/identity changes and reports blocked/unconfirmed states', (t) => {
  const h = makeHarness(t, { afterPromptStatus: 'idle', noAutoDeliver: true });
  h.run(['run', '--kind', 'pi', '--name', 'tracked', '--task', 'Track identity', '--async']);
  const before = h.run(['status', 'tracked']);
  assert.equal(before.json.status, 'ok');
  assert.equal(before.json.delegates[0].identity_verified, true);
  assert.equal(before.json.delegates[0].live_status, 'idle');
  h.patchRuntime((rt) => { rt.agents.tracked.agent_session.value = '/tmp/agent/other.jsonl'; });
  const after = h.run(['status', 'tracked']);
  assert.equal(after.json.delegates[0].identity_verified, false);
  assert.equal(after.json.delegates[0].reason, 'identity_session_changed');
  assert.equal(after.json.requires_user, true);
});

test('CLI validation, stdin task, and state privacy/corruption errors remain safe', (t) => {
  const h = makeHarness(t, { answerAfterMs: 1 });
  assert.equal(h.run([]).json.reason, 'missing_command');
  assert.equal(h.run(['nope']).json.reason, 'unknown_command');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'Bad Name', '--task', 'x']).json.reason, 'invalid_name');
  assert.equal(h.run(['run', '--kind', 'unknown', '--name', 'x', '--task', 'x']).json.reason, 'unsupported_kind');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'x', '--task', 'x', '--readonly', '--write']).json.reason, 'conflicting_mode');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'x', '--task', 'x', '--timeout', '0']).json.reason, 'invalid_timeout');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'x', '--task', 'x', '--bogus']).json.reason, 'unknown_flag');
  assert.equal(h.run(['run', '--kind', 'pi', '--name', 'x', '--task', '   ']).json.reason, 'empty_task');

  const stdin = h.run(['run', '--kind', 'pi', '--name', 'stdin', '--task', '-', '--async'], { input: 'Task from stdin' });
  assert.equal(stdin.json.status, 'submitted', stdin.stdout);
  assert.match(h.callsOf(['agent', 'prompt'])[0].argv[3], /Task from stdin/);

  const stateDir = path.join(h.stateTmp, fs.readdirSync(h.stateTmp).find((n) => n.startsWith('herdr-delegate-v1-')));
  const bucket = fs.readdirSync(stateDir).find((n) => fs.statSync(path.join(stateDir, n)).isDirectory());
  fs.writeFileSync(path.join(stateDir, bucket, 'state.json'), '{bad json', { mode: 0o600 });
  assert.equal(h.run(['status']).json.reason, 'state_corrupt');
  fs.chmodSync(path.join(stateDir, bucket), 0o755);
  assert.equal(h.run(['status']).json.reason, 'state_not_private');
});

test('all commands verify caller pane identity before split, prompt, or close', (t) => {
  const h = makeHarness(t, { answerAfterMs: 1, afterPromptStatus: 'done', noAutoDeliver: true, promptSuffix: FINAL_ANSWER });
  const started = h.run(['run', '--kind', 'pi', '--name', 'reviewer', '--task', 'Check context', '--async']);
  assert.equal(started.json.status, 'submitted', started.stdout);
  assert.equal(h.run(['collect', 'reviewer', '--timeout', '1']).json.status, 'result_candidate');
  const splitsBefore = h.callsOf(['pane', 'split']).length;
  const promptsBefore = h.callsOf(['agent', 'prompt']).length;
  const closesBefore = h.callsOf(['pane', 'close']).length;

  h.patchScenario((s) => { s.parentPane = 'w1:p9'; });
  for (const args of [
    ['doctor'],
    ['status', 'reviewer'],
    ['collect', 'reviewer', '--timeout', '0.2'],
    ['run', '--kind', 'pi', '--name', 'other', '--task', 'Should not split', '--async'],
    ['ask', 'reviewer', '--task', 'Should not send', '--async'],
    ['close', 'reviewer'],
  ]) {
    const res = h.run(args);
    assert.equal(res.json.ok, false, args.join(' '));
    assert.equal(res.json.reason, 'parent_context_mismatch', args.join(' '));
  }
  assert.equal(h.callsOf(['pane', 'split']).length, splitsBefore);
  assert.equal(h.callsOf(['agent', 'prompt']).length, promptsBefore);
  assert.equal(h.callsOf(['pane', 'close']).length, closesBefore);
});

test('pane layout uses caller pane rect orientation and never another pane', (t) => {
  const tall = makeHarness(t, { layout: { width: 80, height: 120 }, layoutDecoy: true });
  const tallRun = tall.run(['run', '--kind', 'pi', '--name', 'tall', '--task', 'Tall pane', '--async']);
  assert.equal(tallRun.json.status, 'submitted', tallRun.stdout);
  const tallSplit = tall.callsOf(['pane', 'split'])[0];
  assert.equal(tallSplit.argv[tallSplit.argv.indexOf('--direction') + 1], 'down');

  const wide = makeHarness(t, { layout: { width: 200, height: 40 }, layoutDecoy: true });
  const wideRun = wide.run(['run', '--kind', 'pi', '--name', 'wide', '--task', 'Wide pane', '--async']);
  assert.equal(wideRun.json.status, 'submitted', wideRun.stdout);
  const wideSplit = wide.callsOf(['pane', 'split'])[0];
  assert.equal(wideSplit.argv[wideSplit.argv.indexOf('--direction') + 1], 'right');

  const missing = makeHarness(t, { layoutOmitCaller: true });
  const missingRun = missing.run(['run', '--kind', 'pi', '--name', 'missing', '--task', 'Missing caller rect']);
  assert.equal(missingRun.json.ok, false);
  assert.equal(missingRun.json.reason, 'layout_unverified');
  assert.equal(missing.callsOf(['pane', 'split']).length, 0);
});

test('missing agent_session with matching raw start and obvious trust dialog reports approval_blocked without adopting', (t) => {
  const dialog = 'Trust project folder?\nTrust (this session only)\nenter select  escape/ctrl+c cancel\n';
  const h = makeHarness(t, { missingSession: true, initialOutput: dialog });
  const r = h.run(['run', '--kind', 'pi', '--name', 'truststart', '--task', 'Do not send']);
  assert.equal(r.json.status, 'approval_blocked', r.stdout);
  assert.equal(r.json.reason, 'approval_dialog');
  assert.equal(r.json.identity_verified, false);
  assert.equal(r.json.requires_user, true);
  assert.equal(r.json.pane_id, 'w1:p2');
  assert.equal(r.stdout.includes('Trust project folder?'), false);
  assert.equal(h.callsOf(['agent', 'prompt']).length, 0);
  assert.equal(h.callsOf(['agent', 'send-keys']).length, 0);
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
  const close = h.run(['close', 'truststart']);
  assert.equal(close.json.status, 'approval_blocked');
  assert.equal(close.json.reason, 'not_submitted_blocked');
  assert.equal(h.run(['ask', 'truststart', '--task', 'Should not send']).json.ok, false);
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
  assert.equal(h.callsOf(['agent', 'prompt']).length, 0);
  assert.equal(h.stateText().includes('agent_session": null'), true);

  const mismatch = makeHarness(t, { missingSession: true, paneOverride: 'w1:p9', initialOutput: dialog });
  const mismatchRun = mismatch.run(['run', '--kind', 'pi', '--name', 'wrongpane', '--task', 'Raw pane mismatch']);
  assert.equal(mismatchRun.json.reason, 'start_identity_invalid');
  assert.equal(mismatchRun.json.identity_verified, false);
  assert.equal(mismatch.callsOf(['agent', 'read']).length, 0);
  assert.equal(mismatch.callsOf(['agent', 'prompt']).length, 0);
  assert.equal(mismatch.callsOf(['pane', 'close']).length, 0);
});

test('collect timeout stays bounded even when wait ignores timeout and uses default stable states', (t) => {
  const h = makeHarness(t, {
    afterPromptStatus: 'working', noAutoDeliver: true, waitIgnoreTimeout: true,
  });
  h.run(['run', '--kind', 'pi', '--name', 'bounded', '--task', 'Keep working', '--async']);
  const started = Date.now();
  const res = h.run(['collect', 'bounded', '--timeout', '0.2']);
  const elapsed = Date.now() - started;
  assert.equal(res.json.status, 'waiting');
  assert.equal(res.json.result, null);
  assert.ok(elapsed < 4000, `collect exceeded bound: ${elapsed}ms`);
  const waits = h.callsOf(['agent', 'wait']);
  assert.ok(waits.length >= 1);
  for (const wait of waits) {
    assert.equal(wait.argv.includes('--until'), false);
    assert.ok(wait.argv.includes('--timeout'));
  }
});

test('collect bounds slow inspections too and never releases the ambiguous writer', (t) => {
  const h = makeHarness(t);
  h.run(['run', '--name', 'slow', '--write', '--task', 'Edit', '--async']);
  h.patchScenario(s => { s.getDelayMs = 5000; });
  const started = Date.now();
  const res = h.run(['collect', 'slow', '--timeout', '0.1']);
  assert.equal(res.json.status, 'unconfirmed');
  assert.equal(res.json.reason, 'timeout');
  assert.ok(Date.now() - started < 4000);
  assert.equal(h.run(['run', '--name', 'second', '--write', '--task', 'Wait']).json.reason, 'write_in_progress');
  assert.equal(h.callsOf(['agent', 'prompt']).length, 1);
});

test('collect cannot re-settle a record while close is closing it', async (t) => {
  const h = makeHarness(t, {
    answerAfterMs: 1, afterPromptStatus: 'done', noAutoDeliver: true, promptSuffix: FINAL_ANSWER,
  });
  h.run(['run', '--kind', 'pi', '--name', 'closing', '--task', 'Concurrent collect', '--async']);
  assert.equal(h.run(['collect', 'closing', '--timeout', '1']).json.status, 'result_candidate');
  const getBefore = h.callsOf(['agent', 'get']).length;
  h.patchScenario((s) => { s.getDelayMs = 350; });
  const child = spawnCli(h, ['collect', 'closing', '--timeout', '1']);
  for (let i = 0; i < 100; i++) {
    if (h.callsOf(['agent', 'get']).length > getBefore) break;
    await sleep(10);
  }
  const statePath = h.stateFile();
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.records.closing.phase = 'closing';
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  const finished = await child.done;
  assert.notEqual(finished.json?.status, 'result_candidate');
  assert.equal(finished.json?.reason, 'state_changed');
  const after = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(after.records.closing.phase, 'closing');
});

test('ask and close reject a stale same-name record instead of acting on a replacement', async (t) => {
  const h = makeHarness(t, { answerAfterMs: 1 });
  h.run(['run', '--kind', 'pi', '--name', 'same', '--task', 'Initial', '--async']);
  assert.equal(h.run(['collect', 'same', '--timeout', '1']).json.status, 'result_candidate');
  const promptsBefore = h.callsOf(['agent', 'prompt']).length;
  const getsBefore = h.callsOf(['agent', 'get']).length;
  h.patchScenario((s) => { s.getDelayMs = 350; });
  const asking = spawnCli(h, ['ask', 'same', '--task', 'Stale ask', '--async']);
  for (let i = 0; i < 100; i++) {
    if (h.callsOf(['agent', 'get']).length > getsBefore) break;
    await sleep(10);
  }
  const statePath = h.stateFile();
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.records.same = {
    ...state.records.same,
    pane_id: 'w1:p7', agent_session: 'replacement-session', request_id: 'hd-aaaaaaaa', phase: 'settled',
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  const askDone = await asking.done;
  assert.equal(askDone.json.ok, false);
  assert.equal(askDone.json.reason, 'record_changed');
  assert.equal(h.callsOf(['agent', 'prompt']).length, promptsBefore);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).records.same.request_id, 'hd-aaaaaaaa');

  h.patchScenario((s) => { delete s.getDelayMs; });
  const lockPath = path.join(h.bucketDir(), 'state.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
  const closing = spawnCli(h, ['close', 'same']);
  await sleep(180);
  const lockedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  lockedState.records.same = {
    ...lockedState.records.same,
    pane_id: 'w1:p8', agent_session: 'replacement-session-2', request_id: 'hd-bbbbbbbb', phase: 'settled',
  };
  fs.writeFileSync(statePath, JSON.stringify(lockedState, null, 2) + '\n', { mode: 0o600 });
  fs.unlinkSync(lockPath);
  const closeDone = await closing.done;
  assert.equal(closeDone.json.ok, false);
  assert.equal(closeDone.json.reason, 'record_changed');
  assert.equal(h.callsOf(['pane', 'close']).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).records.same.request_id, 'hd-bbbbbbbb');
});
