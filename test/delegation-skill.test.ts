import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { piAnchor, piReply } from "../skills/herdr-delegation/scripts/pi-reply.mts";

const skillDir = fileURLToPath(new URL("../skills/herdr-delegation/", import.meta.url));
const cli = join(skillDir, "scripts/herdr-delegate");

test("archived stateful experiment retains its own skill and CLI help", () => {
  const dir = fileURLToPath(new URL("../experiments/delegation/stateful/herdr-delegation/", import.meta.url));
  const { skills, diagnostics } = loadSkillsFromDir({ dir, source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(s => s.name), ["herdr-delegation"]);
  const skill = readFileSync(skills[0].filePath, "utf8");
  assert.ok(Buffer.byteLength(skill) <= 512, "keep protocol and syntax in CLI help, not the skill");
  const script = "scripts/herdr-delegate.mjs";
  assert.ok(skill.includes(script));
  const help = execFileSync(process.execPath, [join(dir, script), "--help"], { env: {}, encoding: "utf8" });
  for (const name of ["run", "collect", "ask", "close", "pi", "claude", "codex", "agy"]) {
    assert.match(help, new RegExp(`\\b${name}\\b`));
  }
});

const experiment = fileURLToPath(new URL("../experiments/delegation/", import.meta.url));

test("native arm is discoverable without the helper or the extension", () => {
  const dir = join(experiment, "native/herdr-delegation");
  const { skills, diagnostics } = loadSkillsFromDir({ dir, source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(s => s.name), ["herdr-delegation"]);
  const body = readFileSync(skills[0].filePath, "utf8").split("---").at(-1)!;
  assert.match(body, /herdr --skill/);
  assert.doesNotMatch(body, /\.mjs|subagent/);
});

// The hostile project bunfig below tests the launcher, not the fake executables.
const fakeRuntime = process.execPath + ("bun" in process.versions ? " --config=/dev/null" : "");

function statelessFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n");
  symlinkSync(process.execPath, join(dir, "node"));
  const bun = process.env.TEST_BUN || ("bun" in process.versions && process.execPath);
  if (bun) symlinkSync(bun, join(dir, "bun"));
  // Project Bun settings and .env must not change the launcher's environment.
  writeFileSync(join(dir, ".env"), "HERDR_REMOTE=1\n");
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./missing.ts"]\n');
  const env = { PATH: dir, HOME: join(dir, "home"), PI_CODING_AGENT_DIR: join(dir, "config"), HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(dir, "fake") };
  writeFileSync(join(dir, "pi"), `#!${fakeRuntime}
if (process.argv[3] !== "--list-models") process.exit(2);
console.log("a  b  64k\\nother large 128k\\nlocal small 128k");
`, { mode: 0o700 });
  // Each call is a new process, as with the real Herdr. Only the fake server stores the prompt.
  writeFileSync(join(dir, "herdr"), `#!${fakeRuntime}
const fs = require("node:fs");
const [group, command, ...args] = process.argv.slice(2);
const byPane = command === "prompt" && args[0].startsWith("w1:");
const name = byPane ? fs.readFileSync("name-" + args[0], "utf8") : args[0];
const prompt = "prompt-" + name;
const pane = byPane ? args[0] : command === "wait" ? name : command === "create" ? "w1:p" + process.pid :
  group === "pane" || command === "start" ? args[args.indexOf("--pane") + 1] :
  fs.readFileSync("pane-" + name, "utf8");
const id = fs.readFileSync("session", "utf8");
const path = process.cwd() + "/" + pane + "-" + id + ".jsonl";
const agent = { name, agent: "pi", pane_id: pane, cwd: process.cwd(),
  agent_session: id === "no-session" ? undefined : id === "no-path"
    ? { agent: "pi", kind: "id", source: "integration", value: id }
    : { agent: "pi", kind: "path", source: "herdr:pi", value: path },
  agent_status: "idle", focused: name === "focused", interactive_ready: true };
let result = { agent };
switch (group + " " + command) {
  case "pane current": result = { pane: { pane_id: process.env.HERDR_PANE_ID, workspace_id:"w1", tab_id:"w1:t1",
    agent_session: fs.existsSync("parent-session") ? {value:fs.readFileSync("parent-session", "utf8")} : undefined } }; break;
  case "tab create": {
    if (!args.includes("--no-focus") || args.includes("--focus") || args[args.indexOf("--workspace")+1] !== "w1" ||
        args[args.indexOf("--cwd")+1] !== process.cwd()) process.exit(2);
    fs.writeFileSync("tab-" + pane, JSON.stringify(args));
    const tab = { workspace_id:"w1", tab_id:"w1:t" + process.pid, focused:false, pane_count:1 };
    const root_pane = { workspace_id:"w1", tab_id:tab.tab_id, pane_id:pane, focused:false, cwd:process.cwd() };
    if (fs.existsSync("bad-tab")) Object.assign(root_pane, JSON.parse(fs.readFileSync("bad-tab")));
    result = { tab, root_pane }; break;
  }
  case "pane report-metadata": {
    const tokens = Object.fromEntries(args.filter((_, i) => args[i - 1] === "--token").map(v => { const [k, value] = v.split("="); return [k, value.slice(0,80)]; }));
    if (fs.existsSync("recycle-name")) fs.writeFileSync("pane-review", "w1:p999");
    fs.writeFileSync("token-" + name, JSON.stringify({pane_id:name, cwd:process.cwd(), agent:"pi", tokens}));
    process.exit(0);
  }
  case "pane list": {
    const panes = fs.readdirSync(".").filter(f => f.startsWith("token-")).map(f => JSON.parse(fs.readFileSync(f)));
    result = { panes }; break;
  }
  case "pane close":
    if (fs.existsSync("refuse-close")) { fs.writeFileSync("refused", ""); process.exit(1); }
    fs.rmSync("token-" + name, { force:true });
    fs.writeFileSync("closed-" + name, "", {flag:"wx"}); process.exit(0);
  case "pane run": {
    if (args[1] !== 'exec "$HD_ENTRY" internal') process.exit(2);
    const tab = JSON.parse(fs.readFileSync("tab-" + name, "utf8"));
    const env = {...process.env, HOME: process.cwd() + "/home", HERDR_PANE_ID: name};
    for (const key of ["HD_ENTRY","HD_JOB"]) env[key] = tab.find(x => x.startsWith(key + "=")).slice(key.length+1);
    if (fs.existsSync("expire-before-claim")) {
      const path = env.HD_JOB + "/request";
      const request = JSON.parse(fs.readFileSync(path));
      fs.writeFileSync(path, JSON.stringify({ ...request, deadline: Date.now() - 1 }));
    }
    require("node:child_process").execFileSync(env.HD_ENTRY, ["internal"], {env});
    process.exit(0);
  }
  case "pane process-info": result = { process_info: { pane_id: agent.pane_id, shell_pid: 1,
    foreground_process_group_id: 42, foreground_processes: [{ pid: 42, name: "pi" }] } }; break;
  case "agent start":
    if (args[1] !== "--kind" || args[2] !== "pi") process.exit(2);
    fs.writeFileSync("start-" + name, JSON.stringify(args));
    fs.writeFileSync("pane-" + name, pane, { flag: "wx" });
    fs.writeFileSync("name-" + pane, name);
    break;
  case "agent get":
    if (fs.existsSync("accepted") && fs.existsSync("working") && !fs.existsSync("lag")) agent.agent_status = "working";
    if (fs.existsSync("takeover")) agent.focused = true;
    break;
  case "agent wait":
    fs.appendFileSync("waited", name + "\\n");
    if (fs.existsSync("lag")) {
      if (args.includes("working")) { fs.unlinkSync("lag"); agent.agent_status = "working"; }
      break;
    }
    for (let i = 0; i < 250 && (fs.existsSync("pause") || (fs.existsSync("accepted") && !fs.existsSync(path))); i++)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    break;
  case "agent prompt": {
    fs.appendFileSync("delivery-attempts", name + "\\n");
    fs.writeFileSync("destination-" + name, args[0]);
    fs.writeFileSync(prompt, args[1]);
    const launch = JSON.parse(fs.readFileSync("start-" + name, "utf8"));
    const [provider, ...ids] = launch.includes("--model") ? launch[launch.indexOf("--model")+1].split("/") : ["pi","default"];
    fs.writeFileSync("wait-" + name, JSON.stringify(args.slice(2)));
    if (args.includes("working")) agent.agent_status = "working";
    if (args[1].endsWith("blocked")) { agent.agent_status = "blocked"; break; }
    if (args[1].endsWith("first")) {
      // A sequential implementation cannot get past this barrier.
      const deadline = Date.now() + 2000;
      while (!fs.existsSync("second-started")) {
        if (Date.now() > deadline) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    } else if (args[1].endsWith("second")) fs.writeFileSync("second-started", "");
    else if (args[1].endsWith("timeout")) process.exit(1);
    // Pi runs independently of the caller waiting for the prompt acknowledgement.
    if (fs.existsSync("working")) {
      fs.writeFileSync("accepted", "");
      for (let i = 0; i < 500 && fs.existsSync("working"); i++)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    const answer = args[1];
    const lines = [
      { type: "session", id: "file" },
      { type: "message", id: "u", parentId: null, message: { role: "user", content: [{ type: "text", text: args[1].trim() }] } },
      { type: "message", id: "a", parentId: "u", message: { role: "assistant", provider, model:ids.join("/"), stopReason: "stop",
        content: [{ type: "thinking", thinking: "private" }, { type: "text", text: answer }] } },
    ];
    fs.appendFileSync(path, lines.map(x => JSON.stringify(x)).join("\\n") + "\\n");
    if (fs.existsSync("server-timeout")) {
      console.error(JSON.stringify({ error: { code: "timeout" } }));
      process.exit(1);
    }
    // The model finished, but the caller never received the dispatch acknowledgement.
    if (args[1].endsWith("ack-lost")) process.exit(1);
    break;
  }
  case "agent read": fs.writeFileSync("pi-screen-read", ""); process.exit(2);
  default: process.exit(2);
}
console.log(JSON.stringify({ result }));
`, { mode: 0o700 });
  const call = (...args: string[]) => execFileSync(cli, args, {
    cwd: dir, env, encoding: "utf8", timeout: 5000,
  });
  writeFileSync(join(dir, "session"), "one");
  const started = (name: string) => JSON.parse(readFileSync(join(dir, "start-" + name), "utf8")) as string[];
  const sessionPath = (name: string) => join(dir, readFileSync(join(dir, "pane-" + name), "utf8") + "-one.jsonl");
  return { dir, call, started, sessionPath, env };
}

test("the launcher prefers Bun but never retries failed work with Node", t => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = () => execFileSync(cli, ["--help"], { cwd: dir, env: { PATH: dir }, encoding: "utf8" });
  writeFileSync(join(dir, "node"), "#!/bin/sh\necho node\n", { mode: 0o700 });
  assert.equal(call(), "node\n");
  writeFileSync(join(dir, "bun"), "#!/bin/sh\necho bun\nexit 9\n", { mode: 0o700 });
  assert.throws(call, { status: 9, stdout: "bun\n" });
});

test("help works before dispatch without swallowing child options after --", t => {
  const { call, dir, started } = statelessFixture(t);
  const help = call("--help");
  assert.match(help, /-- PI_ARGS/);
  assert.doesNotMatch(help, /--kind|--agent|preset|claude|codex|agy/);
  for (const cmd of ["batch", "run", "collect"]) assert.equal(call(cmd, "--help"), help);
  assert.equal(readdirSync(dir).some(file => file.startsWith("tab-")), false);
  call("run", "--name", "sample", "--task", "Inspect", "--", "--tools", "read");
  assert.deepEqual(started("sample").slice(5), ["--", "--tools", "read"]);
});

test("no implicit profiles: the task is the only context and no launch options are invented", t => {
  const { call, dir, started } = statelessFixture(t);
  for (const base of [".pi", "config"]) {
    const profiles = join(dir, base, "agents");
    mkdirSync(profiles, { recursive: true });
    writeFileSync(join(profiles, "review.md"), "---\nname: review\ncli: codex\n---\nUnrequested instructions");
  }
  const task = "Check the parser\nReturn an exact quote.";
  const { receipt, result } = JSON.parse(call("run", "--name", "review", "--task", task));
  assert.equal(result, task);
  assert.equal(receipt.split(".")[1], "pi");
  assert.deepEqual(started("review").slice(5), []);
  const prompt = readFileSync(join(dir, "prompt-review"), "utf8");
  assert.equal(prompt, task);
  assert.doesNotMatch(prompt, /Unrequested instructions|Role context|BEGIN-|END-|HANDOFF/);
});

test("batch preserves native argv, even values with spaces and shell syntax", t => {
  const { call, dir, started } = statelessFixture(t);
  const native = ["--", "--tools", "read", "--append-system-prompt", "A 'quote' $(touch unsafe)\nB"];
  const results = JSON.parse(call("batch", "A", "B", ...native));
  assert.deepEqual(results.map((r: { result: string }) => r.result), ["A", "B"]);
  for (const { receipt } of results) {
    const name = receipt.split(".")[0];
    assert.deepEqual(started(name).slice(5), native);
    assert.doesNotMatch(readFileSync(join(dir, "prompt-" + name), "utf8"), /--tools|touch unsafe/);
  }
  assert.ok(!readdirSync(dir).includes("unsafe"));
});

test("retired syntax, ambiguous batches and collect overrides fail before launching", t => {
  const { call, dir } = statelessFixture(t);
  const receipt = "name.pi.p0-" + "a".repeat(24) + "." + "b".repeat(24);
  for (const args of [
    ["run", "--kind", "claude", "--task", "A"], ["batch", "--kind", "agy", "A"],
    ["collect", receipt.replace(".pi.", ".codex.")],
    ["list"], ["run", "--agent", "review", "--task", "A"], ["batch", "--agent", "review", "A"],
    ["batch", "A", "--tools", "read"], ["batch", "A", "--"], ["batch", "--", "--tools", "read"],
    ["batch", "A", "  "], ["collect", receipt, "--", "--tools", "read"],
  ]) {
    assert.throws(() => call(...args), (error: unknown) =>
      JSON.parse((error as { stdout: string }).stdout).status === "unconfirmed");
  }
  assert.equal(readdirSync(dir).some(file => file.startsWith("tab-")), false);
});

function configFiles(dir: string) {
  const global = join(dir, "home/.agents");
  const project = join(dir, ".agents");
  for (const path of [global, project]) mkdirSync(path, { recursive: true });
  return [global, project].map(path => join(path, "herdr-delegation.json"));
}

test("model lists restrict launches; omission inherits, a subset narrows and no raw flag overrides", t => {
  const { call, started, dir } = statelessFixture(t);
  const [global, project] = configFiles(dir);
  assert.deepEqual(JSON.parse(call("config")), { global, project, harnesses: { pi: {} } });
  assert.throws(() => call("config", "--free"));
  assert.throws(() => call("run", "--task", "X", "--model", "a/b"));
  const models = ["a/b", "a/c", "a/d", "a/e"];
  writeFileSync(global, JSON.stringify({ harnesses: { pi: { models }, opencode: {}, extra: {} } }));
  assert.match(call("--help"), /extra: native only/);
  writeFileSync(project, JSON.stringify({ harnesses: { pi: {} } }));
  assert.deepEqual(JSON.parse(call("config")).harnesses, { pi: { models } });
  assert.doesNotMatch(call("--help"), /opencode|extra/);
  assert.throws(() => call("run", "--task", "X"));
  assert.throws(() => call("run", "--task", "X", "--kind", "opencode"));
  assert.throws(() => call("run", "--task", "X", "--model", "a/c"), (e: unknown) =>
    JSON.parse((e as {stdout: string}).stdout).reason === "exact_pi_model_required");
  for (const args of [["--model", "other"], ["--", "--model=a/c"], ["--", "--models", "*"],
    ["--", "--provider", "other"], ["--", "--session", "old"], ["--", "--tools", "--model"]]) {
    assert.throws(() => call("run", "--task", "X", "--model", "a/b", ...args));
  }
  writeFileSync(project, JSON.stringify({ harnesses: { pi: { models: ["a/b"] } } }));
  assert.throws(() => call("run", "--task", "X", "--model", "a/c"));
  assert.equal(readdirSync(dir).some(f => f.startsWith("tab-")), false);
  call("run", "--task", "X", "--name", "allowed", "--", "--thinking", "low");
  assert.deepEqual(started("allowed").slice(5), ["--", "--model", "a/b", "--thinking", "low"]);
  for (const models of [[], {}, ["*"], ["a/b", "a/b"], ["a/b", "--flag"], { fast: "a/b" }]) {
    writeFileSync(project, JSON.stringify({ harnesses: { pi: { models } } }));
    assert.throws(() => call("config"));
  }
});

test("project expansion requires global approval of the exact checkout and contents", t => {
  const { dir, call, started } = statelessFixture(t);
  const [global, project] = configFiles(dir);
  const harnesses = { pi: { models: ["local/small"] } };
  const approve = (root: string, hash: string) => writeFileSync(global, JSON.stringify({
    harnesses, trustedProjects: { [root]: hash },
  }));
  writeFileSync(global, JSON.stringify({ harnesses }));
  writeFileSync(project, JSON.stringify({ harnesses: { pi: { models: ["other/large"] }, opencode: {} } }));
  const { pending } = JSON.parse(call("config"));
  assert.equal(pending.root, dir);
  assert.match(pending.sha256, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(call("--help"), /other\/large|opencode/);
  const run = () => JSON.parse(call("run", "--name", "review", "--model", "other/large", "--task", "Inspect"));
  approve(join(dir, "other-checkout"), pending.sha256);
  assert.throws(run, (e: unknown) =>
    JSON.parse((e as { stdout: string }).stdout).reason === "project_approval_required");
  assert.equal(readdirSync(dir).some(f => f.startsWith("tab-")), false);
  approve(dir, pending.sha256);
  assert.equal(run().result, "Inspect");
  assert.deepEqual(started("review").slice(5), ["--", "--model", "other/large"]);
  appendFileSync(project, "\n");
  assert.throws(() => call("batch", "X"));
  writeFileSync(project, JSON.stringify({ trustedProjects: { [dir]: pending.sha256 } }));
  assert.throws(() => call("config"));
  writeFileSync(project, '{"harnesses":{"pi":{"command":"echo secret"}}}');
  assert.throws(() => call("config"), (e: unknown) => !(e as {stdout: string}).stdout.includes("secret"));
});

test("OpenCode launches only in a new Herdr tab; only the native session export supplies the answer", t => {
  const { dir, call } = statelessFixture(t);
  const [global] = configFiles(dir);
  writeFileSync(join(dir, "opencode"), `#!${fakeRuntime}
const fs = require("node:fs"), args = process.argv.slice(2);
const pane = process.env.HERDR_PANE_ID;
if (args[0] !== "db" && (!pane || pane === "w1:p1")) process.exit(2);
const sessionID = "ses_" + pane.replace(":", "_");
if (args.join(" ") === "db path --pure") {
  fs.appendFileSync("db-init", "init\\n");
  process.exit(0);
}
if (args[0] === "run") {
  if (!fs.existsSync("db-init")) process.exit(3);
  const task = fs.readFileSync(0, "utf8");
  fs.writeFileSync(sessionID, JSON.stringify({ task, args }), { flag: "wx" });
  console.log(JSON.stringify({type:"text",sessionID,part:{ text:"NOT THE ANSWER" }}));
  console.log(JSON.stringify({type:"step_finish",sessionID,part:{ reason:"stop" }}));
} else if (args[0] === "export" && args[1] === sessionID) {
  const { task } = JSON.parse(fs.readFileSync(sessionID, "utf8"));
  const msg = (role, id, text) => ({
    info: { role, id, sessionID, parentID:"u", providerID:"test", modelID:"demo", finish:"stop", time:{completed:1} },
    parts: [{type:"text",sessionID,messageID:id,text}]
  });
  console.log(JSON.stringify({info:{id:sessionID,directory:process.cwd()},messages:[
    msg("user","u",task === "stale" ? "other request" : task), msg("assistant","a","Reply: " + task)]}));
} else process.exit(2);
`, { mode: 0o700 });
  assert.doesNotMatch(call("--help"), /opencode/);
  const options = ["--kind", "opencode", "--model", "test/demo"];
  assert.throws(() => call("batch", "A", ...options));
  writeFileSync(global, JSON.stringify({ harnesses: { pi: {}, opencode: { models: ["test/demo"] } } }));
  assert.match(call("--help"), /--kind opencode/);
  for (const flags of [["--async"], ["--", "--auto"], ["--name", "reuse"], ["--keep"]]) {
    assert.throws(() => call("run", "--task", "A", ...options, ...flags));
  }
  const jobs = JSON.parse(call("batch", "--label", "解析输入", "A", "--label", "Check output", "B $(touch unsafe)", ...options));
  assert.deepEqual(jobs.map((job: {pane:string}) => tabTitle(dir, job.pane)), ["解析输入", "Check output"]);
  assert.deepEqual(jobs.map((r: {result:string}) => r.result), ["Reply: A", "Reply: B $(touch unsafe)"]);
  assert.notEqual(jobs[0].pane, jobs[1].pane);
  assert.equal(readFileSync(join(dir, "db-init"), "utf8"), "init\n");
  for (const job of jobs) {
    const { args } = JSON.parse(readFileSync(join(dir, job.session), "utf8"));
    assert.deepEqual(args, ["run", "--pure", "--format", "json", "--title", "Herdr", "--model", "test/demo"]);
  }
  assert.throws(() => call("batch", "stale", "good", ...options), (e: unknown) => {
    const [bad, good] = JSON.parse((e as {stdout:string}).stdout);
    return bad.status === "unconfirmed" && !bad.result && good.result === "Reply: good";
  });
  writeFileSync(join(dir, "expire-before-claim"), "");
  const before = readdirSync(dir).filter(f => f.startsWith("ses_"));
  assert.throws(() => call("run", "--task", "too late", ...options), (e: unknown) =>
    JSON.parse((e as { stdout: string }).stdout).reason === "native_timeout");
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith("ses_")), before);
  assert.ok(!readdirSync(dir).includes("unsafe"));
});

test("a claimed native job removes its private reply if its caller dies", { skip: process.platform !== "linux" }, async t => {
  const { dir, env } = statelessFixture(t);
  const [global] = configFiles(dir);
  writeFileSync(global, '{"harnesses":{"opencode":{}}}');
  writeFileSync(join(dir, "opencode"), `#!${fakeRuntime}
const fs = require("node:fs");
fs.writeFileSync("claimed", "");
for (let i = 0; i < 250 && !fs.existsSync("finish"); i++)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(1);
`, { mode: 0o700 });
  const owner = spawn(cli, ["run", "--kind", "opencode", "--task", "test"], { cwd: dir, env, stdio: "ignore" });
  const exited = once(owner, "exit");
  try {
    for (let i = 0; i < 150 && !existsSync(join(dir, "claimed")); i++) await sleep(20);
    assert.ok(existsSync(join(dir, "claimed")));
  } finally {
    owner.kill("SIGKILL");
    await exited;
    writeFileSync(join(dir, "finish"), "");
  }
  const tab = readdirSync(dir).find(f => f.startsWith("tab-"))!;
  const args: string[] = JSON.parse(readFileSync(join(dir, tab), "utf8"));
  const job = args.find(s => s.startsWith("HD_JOB="))!.slice("HD_JOB=".length);
  for (let i = 0; i < 150 && existsSync(job); i++) await sleep(20);
  assert.ok(!existsSync(job));
});

test("Claude API failures return a safe reason from this launch, never the provider's private error text", t => {
  const { dir, call } = statelessFixture(t);
  const [global] = configFiles(dir);
  writeFileSync(global, JSON.stringify({ harnesses: { claude: {} } }));
  writeFileSync(join(dir, "claude"), `#!${fakeRuntime}
const fs = require("node:fs"), path = require("node:path"), cwd = process.cwd();
const sessionId = process.argv[process.argv.indexOf("--session-id")+1];
const task = fs.readFileSync(0, "utf8");
const folder = path.join(process.env.HOME, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
fs.mkdirSync(folder, { recursive: true });
const rows = [
  { type:"user", sessionId, cwd, uuid:"u", parentUuid:null, message:{content:task} },
  { type:"assistant", sessionId:task==="foreign"?"other":sessionId, cwd, uuid:"a", parentUuid:"u",
    isApiErrorMessage:true, apiErrorStatus:task==="quota"?429:401, message:{role:"assistant",content:"secret"} },
];
fs.writeFileSync(path.join(folder, sessionId+".jsonl"), rows.map(r=>JSON.stringify(r)).join("\\n")+"\\n");
console.error("secret"); process.exit(1);
`, { mode: 0o700 });
  for (const [task, reason] of [["expired", "claude_auth_failed"], ["quota", "claude_rate_limited"], ["foreign", "session_unconfirmed"]]) {
    assert.throws(() => call("run", "--kind", "claude", "--task", task), (e: unknown) => {
      const { stdout, stderr } = e as { stdout: string; stderr: string };
      assert.doesNotMatch(stdout + stderr, /secret/);
      const row = JSON.parse(stdout);
      return row.reason === reason && row.status === "unconfirmed" && !row.result;
    });
  }
});

test("agy gets one literal --print value and needs a matching persistent transcript, not stdout", t => {
  const { dir, call } = statelessFixture(t);
  const [global] = configFiles(dir);
  writeFileSync(global, JSON.stringify({ harnesses: { agy: {} } }));
  writeFileSync(join(dir, "agy"), `#!${fakeRuntime}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
if (args.join(" ") === "login --status") process.exit(fs.existsSync("signed-out") ? 1 : 0);
if (!args.includes("--disable-slash-commands") || !args.includes("--no-server")) process.exit(2);
const id = require("node:crypto").randomUUID();
const value = args.at(-1);
if (!value.startsWith("--print=") || process.env.HERDR_PANE_ID === "w1:p1") process.exit(1);
const task = value.slice("--print=".length);
if (task === "quota") {
  console.error('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","short_error":"secret"}');
  process.exit(3);
}
const log = args[args.indexOf("--log-file") + 1];
if (log && log !== args[0] && task !== "no-log") {
  const prefix = "I1220 11:09:49.374877       1 ";
  const messages = [
    "manager.go:795] Initializing CLI store manager for workspace " + (task === "other-cwd" ? "/other" : process.cwd()),
    "server.go:1579] Created conversation " + (task === "reused" ? "other" : id) + " (backend=BACKEND_TYPE_UNSPECIFIED)",
    "session.go:221] Print mode: conversation=" + (task === "other-session" ? "other" : id) + ", sending message",
  ];
  if (task === "ambiguous") messages.push(messages[2]);
  fs.writeFileSync(log, messages.map(m => prefix + m).join("\\n") + "\\n");
}
const folder = path.join(process.env.HOME, ".gemini/antigravity-cli/brain", id, ".system_generated/logs");
if (task !== "missing") {
  fs.mkdirSync(folder, {recursive:true});
  const records = [
    {type:"USER_INPUT",source:"USER_EXPLICIT",content:"<USER_REQUEST>\\n"+task+"\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nclock\\n</ADDITIONAL_METADATA>\\n<USER_SETTINGS_CHANGE>\\nmodel\\n</USER_SETTINGS_CHANGE>",status:"DONE",step_index:0},
    {type:"PLANNER_RESPONSE",source:"MODEL",status:"DONE",content:"actual " + task,step_index:1},
  ];
  fs.writeFileSync(path.join(folder, "transcript_full.jsonl"), records.map(r => JSON.stringify(r)).join("\\n") + "\\n");
}
console.log(JSON.stringify({conversation_id:id,status:task==="failed"?"ERROR":"SUCCESS",
  finished_reason:task==="cut"?"print_timeout":undefined,response:"not a transcript"}));
`, { mode: 0o700 });
  assert.throws(() => call("run", "--task", "disallowed default"));
  const task = "first\n--flag; $(touch unsafe)";
  assert.equal(JSON.parse(call("run", "--kind", "agy", "--task", task)).result, "actual " + task);
  for (const problem of ["missing", "failed", "cut", "reused", "other-cwd", "other-session", "no-log", "ambiguous"]) {
    assert.throws(() => call("run", "--kind", "agy", "--task", problem), (e: unknown) => {
      const reply = JSON.parse((e as {stdout:string}).stdout);
      return reply.status === "unconfirmed" && !reply.result;
    });
  }
  assert.throws(() => call("run", "--kind", "agy", "--task", "quota"), (e: unknown) => {
    const { stdout, stderr } = e as { stdout: string; stderr: string };
    assert.doesNotMatch(stdout + stderr, /secret/);
    return JSON.parse(stdout).reason === "agy_rate_limited";
  });
  writeFileSync(join(dir, "signed-out"), "");
  assert.throws(() => call("run", "--kind", "agy", "--task", task), (e: unknown) =>
    JSON.parse((e as {stdout:string}).stdout).reason === "agy_auth_unconfirmed");
  assert.ok(!readdirSync(dir).includes("unsafe"));
});

test("follow-up checks the last turn, rotates the receipt and closes only its own confirmed idle pane", t => {
  const { dir, call, sessionPath } = statelessFixture(t);
  const first = JSON.parse(call("run", "--task", "edit file", "--name", "edit", "--keep"));
  assert.equal(first.cleanup, "kept");
  assert.doesNotMatch(readFileSync(join(dir, "prompt-edit"), "utf8"), /Read-only|no changes|no delegation/);
  const second = JSON.parse(call("ask", first.receipt, "--task", "check diff", "--keep"));
  assert.equal(second.result, "check diff");
  assert.equal(readFileSync(join(dir, "prompt-edit"), "utf8"), "check diff");
  assert.equal(first.pane, second.pane);
  assert.notEqual(first.receipt, second.receipt);
  assert.throws(() => call("close", first.receipt));
  assert.throws(() => call("ask", first.receipt, "--task", "again"));
  assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8"), "edit\nedit\n");
  const initial = readFileSync(sessionPath("edit"), "utf8");
  appendFileSync(sessionPath("edit"), '{"type":"message"}\n');
  assert.throws(() => call("close", second.receipt));
  assert.ok(!readdirSync(dir).some(f => f.startsWith("closed-")));
  writeFileSync(sessionPath("edit"), initial);
  assert.equal(JSON.parse(call("close", second.receipt)).status, "closed");
  assert.equal(JSON.parse(call("run", "--task", "done")).cleanup, "closed");
  const focused = JSON.parse(call("run", "--name", "focused", "--task", "user"));
  assert.equal(focused.cleanup, "kept");
  assert.throws(() => call("close", focused.receipt), (e: unknown) => {
    const failed = JSON.parse((e as { stdout: string }).stdout);
    return failed.reason === "close_unconfirmed" && failed.pane === focused.pane;
  });
  assert.ok(!readdirSync(dir).includes("closed-" + focused.pane));
});

test("Pi returns verbatim text without requiring the model to echo transport markers", t => {
  const { call, dir, sessionPath } = statelessFixture(t);
  const task = "  if ready:\n    notify('报告')\n" + JSON.stringify({ data: "abc".repeat(125) }) + "\nline".repeat(1000) + "\n";
  const { receipt } = JSON.parse(call("run", "--name", "format", "--task", task, "--async"));
  assert.equal(JSON.parse(call("collect", receipt)).result, task);
  assert.doesNotMatch(receipt, /notify|报告/);
  assert.ok(!receipt.includes(dir));
  const file = sessionPath("format");
  const data = readFileSync(file, "utf8");
  const reject = () => assert.throws(() => call("collect", receipt), (e: unknown) => {
    const { stdout, stderr } = e as { stdout: string; stderr: string };
    assert.doesNotMatch(stdout + stderr, /notify|private|secret|\.jsonl/);
    return JSON.parse(stdout).status === "unconfirmed";
  });
  for (const changed of [
    data.trimEnd(), data + '{"secret":\n', data.replace("if ready:", "if changed:"),
    data.replace('"parentId":"u"', '"parentId":"wrong"'),
    data.replace('"type":"text","text":"if', '"type":"toolCall","text":"if'),
    data + '{"type":"message","parentId":"a","id":"next","message":{"role":"user","content":"secret"}}\n',
    data + '{"type":"branch_summary","parentId":"a","id":"other"}\n',
    ...["length", "error", "aborted", "toolUse"].map(stop => data.replace('"stop"', JSON.stringify(stop))),
  ]) {
    writeFileSync(file, changed);
    reject();
  }
  rmSync(file);
  reject();
  writeFileSync(join(dir, "other"), data);
  symlinkSync(join(dir, "other"), file);
  reject();
  assert.ok(!readdirSync(dir).includes("pi-screen-read"));
});

test("Pi requires a verified session path before dispatch; no downgrade to terminal output", t => {
  const { dir, call } = statelessFixture(t);
  for (const name of ["no-path", "no-session"]) {
    writeFileSync(join(dir, "session"), name);
    assert.throws(() => call("run", "--name", name, "--task", "A"), (e: unknown) =>
      JSON.parse((e as { stdout: string }).stdout).reason === "pi_session_required");
    assert.ok(!readdirSync(dir).includes("prompt-" + name));
  }
});

test("Pi reads only the bounded new turn, handles tools, and rejects changes during recheck", async t => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, "not JSON: must not parse history\n");
  const anchor = piAnchor(file, "inspect");
  const output = " 中文\n  ".repeat(100000);
  const entries = [
    { type: "message", id: "u", message: { role: "user", content: "inspect" } },
    { type: "message", id: "a", parentId: "u", message: { role: "assistant", stopReason: "toolUse" } },
    { type: "message", id: "t", parentId: "a", message: { role: "toolResult", content: "private" } },
    { type: "message", id: "r", parentId: "t", message: { role: "assistant", stopReason: "stop",
      content: [{ type: "thinking", thinking: "private" }, { type: "text", text: output }] } },
    { type: "usage", parentId: "r", id: "usage" },
    { type: "compaction", parentId: "usage", id: "compaction" },
  ];
  appendFileSync(file, entries.map(x => JSON.stringify(x)).join("\n") + "\n");
  const stable = async () => {};
  assert.equal(await piReply(file, anchor, stable), output);
  await assert.rejects(piReply(file, anchor, async () => appendFileSync(file, "\n")), /pi_turn_unconfirmed/);
  appendFileSync(file, Buffer.alloc(8 * 1024 * 1024));
  await assert.rejects(piReply(file, anchor, stable), /pi_turn_unconfirmed/);
});

test("a recycled agent name between receipt publication and dispatch cannot redirect a task", t => {
  const { dir, call } = statelessFixture(t);
  writeFileSync(join(dir, "recycle-name"), "");
  assert.throws(() => call("run", "--name", "review", "--task", "private", "--async"), (e: unknown) =>
    JSON.parse((e as { stdout: string }).stdout).status === "unconfirmed");
  assert.ok(!readdirSync(dir).includes("delivery-attempts"));
});

test("blocked async submission returns an uncertain receipt without claiming success", t => {
  const { call } = statelessFixture(t);
  assert.throws(() => call("run", "--async", "--task", "blocked"), (e: unknown) => {
    const result = JSON.parse((e as { stdout: string }).stdout);
    return result.status === "unconfirmed" && result.reason === "agent_blocked" && !!result.receipt;
  });
});

test("async submission waits for work to start before returning a collectable receipt", t => {
  const { dir, call } = statelessFixture(t);
  const { receipt, pane } = JSON.parse(call("run", "--name", "review", "--task", "Inspect", "--async"));
  assert.equal(readFileSync(join(dir, "destination-review"), "utf8"), pane);
  const wait = JSON.parse(readFileSync(join(dir, "wait-review"), "utf8"));
  assert.ok(wait.includes("--wait") && wait.includes("working") && !wait.includes("idle"));
  assert.equal(JSON.parse(call("collect", receipt)).result, "Inspect");
  const waited = readFileSync(join(dir, "waited"), "utf8");
  assert.match(waited, /^w1:p\d+\n$/);
  const tampered = receipt.replace(/\.p\d+-/, ".p1-");
  assert.throws(() => call("collect", tampered), (error: unknown) =>
    JSON.parse((error as { stdout: string }).stdout).reason === "identity_changed");
  assert.equal(readFileSync(join(dir, "waited"), "utf8"), waited);
  writeFileSync(join(dir, "session"), "replacement");
  assert.throws(() => call("collect", receipt), (error: unknown) =>
    JSON.parse((error as { stdout: string }).stdout).reason === "identity_changed");
});

function tabTitle(dir: string, pane: string) {
  const args: string[] = JSON.parse(readFileSync(join(dir, "tab-" + pane), "utf8"));
  return args[args.indexOf("--label") + 1];
}

test("public tab titles never replace Pi identity or appear in prompts and receipts", t => {
  const { dir, call } = statelessFixture(t);
  const label = "查登录超时";
  const jobs = JSON.parse(call("batch", "--label", label, "A", "--label", label, "B", "--async"));
  assert.notEqual(jobs[0].receipt.split(".")[0], jobs[1].receipt.split(".")[0]);
  for (const job of jobs) {
    assert.equal(tabTitle(dir, job.pane), label);
    assert.match(job.receipt, /^hd-[a-f0-9]{12}\.pi\./);
  }
  assert.doesNotMatch(call("pending"), /查登录超时/);
  const collected = JSON.parse(call("collect", jobs[0].receipt, jobs[1].receipt));
  assert.deepEqual(collected.map((j: {result:string}) => j.result), ["A", "B"]);
  const single = JSON.parse(call("run", "--name", "review", "--label", "检查权限", "--task", "private"));
  assert.equal(tabTitle(dir, single.pane), "检查权限");
  assert.match(single.receipt, /^review\.pi\./);
});

test("reject missing, extra or unsafe tab titles before creating any tab", t => {
  const { dir, call } = statelessFixture(t);
  for (const args of [
    ["batch", "--label", "only one", "A", "B"],
    ["run", "--task", "A", "--label", "a", "--label", "b"],
    ...[" ", "two\nlines", "escape\x1b", "\u202ehidden", "a".repeat(49)].map(s => ["run", "--task", "A", "--label", s]),
  ]) assert.throws(() => call(...args), (e: unknown) => JSON.parse((e as {stdout:string}).stdout).reason === "invalid_label");
  assert.ok(!readdirSync(dir).some(f => f.startsWith("tab-")));
});

test("Pi protects command-like prompts on launch and follow-up, not ordinary text", t => {
  const { call } = statelessFixture(t);
  const inputs = ["!echo test", "   !!pwd", "\n/name test", "--help", "Check\n!example"];
  const jobs = JSON.parse(call("batch", ...inputs.slice(0, 3), inputs[4]));
  assert.deepEqual(jobs.map((j: {result:string}) => j.result), [
    "Task: !echo test", "Task:    !!pwd", "Task: \n/name test", inputs[4],
  ]);
  const first = JSON.parse(call("run", "--task=" + inputs[3], "--keep"));
  assert.equal(first.result, "Task: --help");
  assert.equal(JSON.parse(call("ask", first.receipt, "--task", " /clear")).result, "Task:  /clear");
});

test("new agents get dedicated background tabs; follow-ups reuse the same root pane", t => {
  const { dir, call } = statelessFixture(t);
  const job = JSON.parse(call("run", "--task", "private task", "--name", "review", "--keep"));
  const args = JSON.parse(readFileSync(join(dir, "tab-" + job.pane), "utf8"));
  assert.equal(args[args.indexOf("--label") + 1], "review");
  assert.ok(!args.join(" ").includes("private task"));
  const next = JSON.parse(call("ask", job.receipt, "--task", "next"));
  assert.equal(next.pane, job.pane);
  assert.equal(next.cleanup, "closed");
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith("tab-")), ["tab-" + job.pane]);
});

test("reject a mismatched tab root before starting or prompting an agent", t => {
  const { dir, call } = statelessFixture(t);
  for (const bad of [{ pane_id: "w1:p1" }, { workspace_id: "w2" }, { tab_id: "w1:t1" }, { focused: true }]) {
    writeFileSync(join(dir, "bad-tab"), JSON.stringify(bad));
    assert.throws(() => call("run", "--task", "never send"), (error: unknown) =>
      JSON.parse((error as { stdout: string }).stdout).reason === "invalid_tab");
  }
  assert.ok(!readdirSync(dir).some(f => /^(start-|closed-|delivery-attempts)/.test(f)));
});

test("parallel skill loads and dispatches distinct tasks concurrently in argument order", t => {
  const { skills, diagnostics } = loadSkillsFromDir({ dir: skillDir, source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(skill => skill.name), ["herdr-delegation"]);
  const skill = readFileSync(skills[0].filePath, "utf8");
  assert.ok(Buffer.byteLength(skill) <= 512);
  assert.match(skill, /scripts\/herdr-delegate (?:batch|--help)/);
  assert.match(skill, /\bPi\b/);
  assert.match(skill, /references\/configure.md/);
  assert.match(readFileSync(join(skillDir, "references/configure.md"), "utf8"), /models/);
  assert.doesNotMatch(skill, /preset|--agent|--kind|claude|codex|agy/);

  const { dir, call } = statelessFixture(t);
  const [first, second] = JSON.parse(call("batch", "first", "second"));
  assert.notEqual(first.pane, second.pane);
  assert.deepEqual([tabTitle(dir, first.pane), tabTitle(dir, second.pane)], ["pi-1", "pi-2"]);
  assert.equal(first.result, "first");
  assert.equal(second.result, "second");
  assert.notEqual(first.receipt.split(".")[0], second.receipt.split(".")[0]);
});

test("lifecycle: five completed jobs close exactly their own panes and preserve native sessions", t => {
  const { dir, call, sessionPath } = statelessFixture(t);
  const tasks = ["first", "second", "third", "fourth", "fifth"];
  const jobs: { receipt: string; result: string; pane: string; cleanup: string }[] =
    JSON.parse(call("batch", ...tasks));
  assert.deepEqual(jobs.map(j => j.result), tasks);
  const panes = jobs.map(j => j.pane);
  assert.equal(new Set(panes).size, tasks.length);
  assert.ok(!panes.includes("w1:p1"));
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith("closed-")).sort(),
    panes.map(p => "closed-" + p).sort());
  for (const job of jobs) {
    assert.equal(job.cleanup, "closed");
    const lines = readFileSync(sessionPath(job.receipt.split(".")[0]), "utf8").trim().split("\n");
    assert.equal(JSON.parse(lines.at(-1)!).message.content.at(-1).text, job.result);
  }
  assert.deepEqual(JSON.parse(call("pending")), []);
});

test("lifecycle: recover a late answer after SIGKILL during dispatch without resending",
  { skip: process.platform !== "linux" }, async t => {
    const { dir, call, env, sessionPath } = statelessFixture(t);
    const working = join(dir, "working");
    writeFileSync(working, "");
    writeFileSync(join(dir, "lag"), ""); // provider accepted, Herdr still reports idle
    const caller = spawn(cli, ["run", "--name", "late", "--task", "once"], { cwd: dir, env, stdio: "ignore" });
    const exited = once(caller, "exit");
    try {
      for (let i = 0; i < 150 && !existsSync(join(dir, "accepted")); i++) await sleep(20);
      assert.ok(existsSync(join(dir, "accepted")));
      caller.kill("SIGKILL");
      assert.equal((await exited)[1], "SIGKILL");
      const pending = JSON.parse(call("pending"));
      assert.equal(pending.length, 1);
      const { pane, receipt } = pending[0];
      for (let i = 0; i < 150 && !existsSync(join(dir, "waited")); i++) await sleep(20);
      assert.ok(existsSync(join(dir, "waited")));
      assert.ok(!existsSync(join(dir, "closed-" + pane)));
      assert.ok(!existsSync(sessionPath("late")));
      rmSync(working);
      // No CLI invocation is allowed to trigger the close.
      for (let i = 0; i < 200 && !existsSync(join(dir, "closed-" + pane)); i++) await sleep(20);
      assert.ok(existsSync(join(dir, "closed-" + pane)));
      assert.deepEqual(JSON.parse(call("pending")), [{ pane, receipt, recovered: true }]);
      env.HERDR_PANE_ID = "w1:p2";
      assert.deepEqual(JSON.parse(call("pending")), []);
      assert.throws(() => call("collect", receipt));
      env.HERDR_PANE_ID = "w1:p1";
      writeFileSync(join(dir, "parent-session"), "other");
      assert.deepEqual(JSON.parse(call("pending")), []);
      assert.throws(() => call("collect", receipt));
      rmSync(join(dir, "parent-session"));
      const original = readFileSync(sessionPath("late"), "utf8");
      const index = original.lastIndexOf("once");
      assert.ok(index > original.indexOf("once"));
      writeFileSync(sessionPath("late"), original.slice(0, index) + "evil" + original.slice(index + 4));
      assert.throws(() => call("collect", receipt));
      writeFileSync(sessionPath("late"), original);
      const recovered = JSON.parse(call("collect", receipt));
      assert.equal(recovered.result, "once");
      assert.equal(recovered.cleanup, "recovered");
      assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8"), "late\n");
      assert.deepEqual(JSON.parse(call("pending")), []);
    } finally {
      rmSync(working, { force: true });
      if (caller.exitCode === null && caller.signalCode === null) caller.kill("SIGKILL");
      await exited;
    }
  });

test("lifecycle: a timed-out dispatch cannot treat a refused close as a recovered pane",
  { skip: process.platform !== "linux" }, async t => {
    const { dir, call } = statelessFixture(t);
    writeFileSync(join(dir, "server-timeout"), "");
    writeFileSync(join(dir, "refuse-close"), "");
    assert.throws(() => call("run", "--name", "slow", "--task", "finish"), (e: unknown) =>
      JSON.parse((e as { stdout: string }).stdout).reason === "timeout");
    for (let i = 0; i < 150 && !existsSync(join(dir, "refused")); i++) await sleep(20);
    assert.ok(existsSync(join(dir, "refused")));
    const pending = JSON.parse(call("pending"));
    assert.equal(pending.length, 1);
    assert.ok(!pending[0].recovered);
    writeFileSync(join(dir, "takeover"), "");
    const job = JSON.parse(call("collect", pending[0].receipt));
    assert.equal(job.cleanup, "kept");
    assert.equal(job.result, "finish");
    assert.ok(!existsSync(join(dir, "closed-" + job.pane)));
    assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8"), "slow\n");
  });

test("lifecycle: collecting after user takeover preserves the focused pane", t => {
  const { dir, call } = statelessFixture(t);
  const { pane, receipt } = JSON.parse(call("run", "--async", "--task", "review"));
  writeFileSync(join(dir, "takeover"), "");
  const collected = JSON.parse(call("collect", receipt));
  assert.equal(collected.result, "review");
  assert.equal(collected.cleanup, "kept");
  assert.ok(!existsSync(join(dir, "closed-" + pane)));
});

// Exercise the shared reader directly: custom dispatchers also use piAnchor before sending.
test("lifecycle: Pi strips a trailing Markdown newline but internal whitespace still binds the turn",
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-markdown-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "session.jsonl");
    const task = "Review:\n    run()\n";
    const anchor = piAnchor(file, task);
    const replay = (content: string) => {
      const rows = [
        { type: "message", id: "u", message: { role: "user", content } },
        { type: "message", id: "a", parentId: "u", message: { role: "assistant", stopReason: "stop",
          content: [{ type: "text", text: "OK\n" }] } },
      ];
      writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      return piReply(file, anchor, async () => {});
    };
    await assert.rejects(replay("Review:\nrun()"), /pi_turn_unconfirmed/);
    assert.equal(await replay(task.trimEnd()), "OK\n");
  });

test("async batch receipts are recoverable in the original pane and collectable together", t => {
  const { dir, call } = statelessFixture(t);
  const [global] = configFiles(dir);
  writeFileSync(global, JSON.stringify({ harnesses: { pi: { models: ["other/large"] } } }));
  const jobs = JSON.parse(call("batch", "first", "second", "--async"));
  assert.ok(jobs.every((job: { receipt: string }) => job.receipt.length > 80));
  const receipts = jobs.map((v: { receipt: string }) => v.receipt);
  const foreign = JSON.parse(readFileSync(join(dir, "token-" + jobs[0].pane), "utf8"));
  foreign.tokens.hd_parent = "wrong";
  writeFileSync(join(dir, "token-fake"), JSON.stringify(foreign));
  const listed = JSON.parse(call("pending"));
  assert.deepEqual(listed.map((v: { receipt: string }) => v.receipt).sort(), [...receipts].sort());
  const results = JSON.parse(call("collect", ...receipts));
  assert.deepEqual(results.map((r: {result: string}) => r.result), ["first", "second"]);
  assert.deepEqual(JSON.parse(call("pending")), []);
  assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8").trim().split("\n").length, 2);
});

test("pending reports a damaged live hint without hiding its valid sibling", t => {
  const { dir, call } = statelessFixture(t);
  const [a, b] = JSON.parse(call("batch", "one", "two", "--async"));
  const path = join(dir, "token-" + a.pane);
  const meta = JSON.parse(readFileSync(path, "utf8"));
  delete meta.tokens.hd_part0;
  writeFileSync(path, JSON.stringify(meta));
  assert.throws(() => call("pending"), (e: unknown) => {
    const rows = JSON.parse((e as { stdout: string }).stdout);
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r: typeof a) => r.pane === a.pane && r.status === "unconfirmed" && !r.receipt));
    assert.ok(rows.some((r: typeof b) => r.receipt === b.receipt));
    return true;
  });
});

test("another parent or a replacement session cannot collect, ask or close", t => {
  const { call, env, dir } = statelessFixture(t);
  const { pane, receipt } = JSON.parse(call("run", "--task", "once", "--keep"));
  for (const parent of ["w1:p2", "w1:p1"]) {
    env.HERDR_PANE_ID = parent;
    if (parent === "w1:p1") writeFileSync(join(dir, "session"), "replacement");
    else assert.deepEqual(JSON.parse(call("pending")), []);
    for (const args of [["collect", receipt], ["ask", receipt, "--task", "again"], ["close", receipt]]) {
      assert.throws(() => call(...args), (e: unknown) => {
        const r = JSON.parse((e as { stdout: string }).stdout);
        return r.reason === "identity_changed" && r.pane === pane && r.receipt === receipt;
      });
    }
  }
  assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8").trim().split("\n").length, 1);
  assert.ok(!readdirSync(dir).some(f => f.startsWith("closed-") || f === "waited"));
});

test("overlapping receipt operations cannot deliver or close; SIGKILL releases the Linux guard",
  { skip: process.platform !== "linux" }, async t => {
    const { dir, env, call } = statelessFixture(t);
    const { receipt } = JSON.parse(call("run", "--task", "once", "--async"));
    writeFileSync(join(dir, "pause"), "");
    const owner = spawn(cli, ["collect", receipt], { cwd: dir, env, stdio: "ignore" });
    const exited = once(owner, "exit");
    try {
      for (let i = 0; i < 150 && !readdirSync(dir).includes("waited"); i++) await sleep(20);
      assert.ok(readdirSync(dir).includes("waited"));
      for (const args of [["ask", receipt, "--task", "again"], ["close", receipt], ["collect", receipt]]) {
        assert.throws(() => call(...args), (e: unknown) =>
          JSON.parse((e as { stdout: string }).stdout).reason === "pane_busy");
      }
    } finally {
      owner.kill("SIGKILL");
      rmSync(join(dir, "pause"));
      await exited;
    }
    assert.equal(JSON.parse(call("collect", receipt)).result, "once");
    assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8").trim().split("\n").length, 1);
  });

test("a lost acknowledgement leaves a recoverable receipt, never a second delivery", t => {
  const { dir, call } = statelessFixture(t);
  let receipt = "";
  assert.throws(() => call("run", "--name", "once", "--task", "ack-lost"), (e: unknown) => {
    const reply = JSON.parse((e as { stdout: string }).stdout);
    receipt = reply.receipt;
    return reply.status === "unconfirmed" && !!receipt && !("result" in reply);
  });
  assert.equal(JSON.parse(call("pending"))[0].receipt, receipt);
  for (let i = 0; i < 2; i++) {
    const recovered = JSON.parse(call("collect", receipt, "--keep"));
    assert.equal(recovered.status, "result_candidate");
    assert.equal(recovered.result, "ack-lost");
    assert.equal(recovered.receipt, receipt);
  }
  assert.equal(readFileSync(join(dir, "delivery-attempts"), "utf8"), "once\n");
});

test("partial batch failure keeps the successful result and reports the uncertain receipt", t => {
  const { call } = statelessFixture(t);
  assert.throws(() => call("batch", "timeout", "ok"), (error: unknown) => {
    const [failed, good] = JSON.parse((error as { stdout: string }).stdout);
    assert.equal(failed.status, "unconfirmed");
    assert.ok(failed.receipt);
    assert.equal(good.result, "ok");
    return true;
  });
});
