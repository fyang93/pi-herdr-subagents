import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

test("Pi discovers the delegation skill and its portable CLI help without a Herdr session", () => {
  const dir = fileURLToPath(new URL("../skills/herdr-delegation/", import.meta.url));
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

function statelessFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(experiment, "herdr-delegation/scripts/herdr-delegate");
  symlinkSync(process.execPath, join(dir, "node"));
  if (process.env.TEST_BUN) symlinkSync(process.env.TEST_BUN, join(dir, "bun"));
  // Project Bun settings and .env must not change the launcher's environment.
  writeFileSync(join(dir, ".env"), "HERDR_REMOTE=1\n");
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./missing.ts"]\n');
  const env = { PATH: dir, PI_CODING_AGENT_DIR: join(dir, "config"), HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: join(dir, "fake") };
  // Each call is a new process, as with the real Herdr. Only the fake server stores the prompt.
  writeFileSync(join(dir, "herdr"), `#!${process.execPath}
const fs = require("node:fs");
const [group, command, ...args] = process.argv.slice(2);
const name = args[0];
const prompt = "prompt-" + name;
const pane = command === "split" ? "w1:p" + process.pid :
  group === "pane" || command === "start" ? args[args.indexOf("--pane") + 1] :
  fs.readFileSync("pane-" + name, "utf8");
const kind = command === "start" ? args[args.indexOf("--kind") + 1] :
  command === "get" || command === "process-info" ? fs.readFileSync("kind-" + pane, "utf8") : "pi";
const agent = { name, agent: kind, pane_id: pane, cwd: process.cwd(),
  agent_session: { agent: kind, kind: "id", source: "integration", value: fs.readFileSync("session", "utf8") },
  agent_status: "idle", interactive_ready: true };
let result = { agent };
switch (group + " " + command) {
  case "pane current": result = { pane: { pane_id: "w1:p1" } }; break;
  case "pane split":
    if (!args.includes("--direction") || !args.includes("--no-focus")) process.exit(2);
    fs.writeFileSync("split-" + pane, "");
    result = { pane: { pane_id: agent.pane_id } }; break;
  case "pane process-info": result = { process_info: { pane_id: agent.pane_id, shell_pid: 1,
    foreground_process_group_id: 42, foreground_processes: [{ pid: 42, name: kind }] } }; break;
  case "agent start":
    fs.writeFileSync("kind-" + pane, kind);
    fs.writeFileSync("start-" + name, JSON.stringify(args));
    fs.writeFileSync("pane-" + name, pane, { flag: "wx" });
    break;
  case "agent get": case "agent wait": break;
  case "agent prompt": {
    fs.writeFileSync(prompt, args[1], { flag: "wx" });
    if (args[1].endsWith("first")) {
      // A sequential implementation cannot get past this barrier.
      const deadline = Date.now() + 2000;
      while (!fs.existsSync("second-started")) {
        if (Date.now() > deadline) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    } else if (args[1].endsWith("second")) fs.writeFileSync("second-started", "");
    else if (args[1].endsWith("timeout")) process.exit(1);
    break;
  }
  case "agent read": {
    const body = fs.readFileSync(prompt, "utf8");
    const tag = body.match(/BEGIN-([a-f0-9]+)/)[1];
    console.log("BEGIN-" + tag + "\\n" + body.split("\\n").at(-1) + "\\nEND-" + tag);
    process.exit(0);
  }
  default: process.exit(2);
}
console.log(JSON.stringify({ result }));
`, { mode: 0o700 });
  const call = (...args: string[]) => execFileSync(cli, args, {
    cwd: dir, env, encoding: "utf8", timeout: 5000,
  });
  writeFileSync(join(dir, "session"), "one");
  const started = (name: string) => JSON.parse(readFileSync(join(dir, "start-" + name), "utf8")) as string[];
  return { dir, call, started };
}

test("the launcher prefers Bun but never retries failed work with Node", t => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(experiment, "herdr-delegation/scripts/herdr-delegate");
  const call = () => execFileSync(cli, ["--help"], { cwd: dir, env: { PATH: dir }, encoding: "utf8" });
  writeFileSync(join(dir, "node"), "#!/bin/sh\necho node\n", { mode: 0o700 });
  assert.equal(call(), "node\n");
  writeFileSync(join(dir, "bun"), "#!/bin/sh\necho bun\nexit 9\n", { mode: 0o700 });
  assert.throws(call, { status: 9, stdout: "bun\n" });
});

test("help works before dispatch without swallowing child options after --", t => {
  const { call, dir, started } = statelessFixture(t);
  const help = call("--help");
  assert.match(help, /-- NATIVE_ARGS/);
  assert.doesNotMatch(help, /--agent|preset/);
  for (const cmd of ["batch", "run", "collect"]) assert.equal(call(cmd, "--help"), help);
  assert.equal(readdirSync(dir).some(file => file.startsWith("split-")), false);
  call("run", "--name", "sample", "--task", "Inspect", "--", "--append-system-prompt", "--help");
  assert.deepEqual(started("sample").slice(5), ["--", "--append-system-prompt", "--help"]);
});

test("no implicit profiles: the task is the only context and no launch options are invented", t => {
  const { call, dir, started } = statelessFixture(t);
  for (const base of [".pi", "config"]) {
    const profiles = join(dir, base, "agents");
    mkdirSync(profiles, { recursive: true });
    writeFileSync(join(profiles, "review.md"), "---\nname: review\ncli: codex\n---\nUnrequested instructions");
  }
  const task = "Check the parser\nReturn an exact quote.";
  const { receipt } = JSON.parse(call("run", "--name", "review", "--task", task));
  assert.equal(receipt.split(".")[1], "pi");
  assert.deepEqual(started("review").slice(5), []);
  const prompt = readFileSync(join(dir, "prompt-review"), "utf8");
  assert.ok(prompt.endsWith(task));
  assert.doesNotMatch(prompt, /Unrequested instructions|Role context/);
});

test("batch preserves native argv, even values with spaces, shell syntax or another separator", t => {
  const { call, dir, started } = statelessFixture(t);
  const native = ["--", "--tools", "read", "--append-system-prompt", "A 'quote' $(touch unsafe)\nB", "--", "x"];
  const results = JSON.parse(call("batch", "A", "B", ...native));
  assert.deepEqual(results.map((r: { result: string }) => r.result), ["A", "B"]);
  for (const { receipt } of results) {
    const name = receipt.split(".")[0];
    assert.deepEqual(started(name).slice(5), native);
    assert.doesNotMatch(readFileSync(join(dir, "prompt-" + name), "utf8"), /--tools|touch unsafe/);
  }
  assert.ok(!readdirSync(dir).includes("unsafe"));
});

test("native options belong to the selected CLI, not the wrapper", t => {
  const { call, started } = statelessFixture(t);
  for (const [kind, flag] of [["claude", "--agent"], ["codex", "--profile"], ["agy", "--model"]]) {
    const { receipt } = JSON.parse(call("run", "--task", "Inspect", "--async", "--kind", kind, "--", flag, "demo"));
    const [name, actualKind] = receipt.split(".");
    assert.equal(actualKind, kind);
    assert.deepEqual(started(name).slice(5), ["--", flag, "demo"]);
    assert.equal(JSON.parse(call("collect", receipt)).result, "Inspect");
  }
});

test("retired syntax, ambiguous batches and collect overrides fail before launching", t => {
  const { call, dir } = statelessFixture(t);
  const receipt = "name.pi." + "a".repeat(12) + "." + "b".repeat(24);
  for (const args of [
    ["list"], ["run", "--agent", "review", "--task", "A"], ["batch", "--agent", "review", "A"],
    ["batch", "A", "--tools", "read"], ["batch", "A", "--"], ["batch", "--", "--tools", "read"],
    ["batch", "A", "  "], ["batch", "A", "B", "C", "D", "E"], ["collect", receipt, "--", "--tools", "read"],
  ]) {
    assert.throws(() => call(...args), (error: unknown) =>
      JSON.parse((error as { stdout: string }).stdout).status === "unconfirmed");
  }
  assert.equal(readdirSync(dir).some(file => file.startsWith("split-")), false);
});

test("stateless experiment passes an explicit split direction and can collect its own receipt", t => {
  const { dir, call } = statelessFixture(t);
  const { receipt } = JSON.parse(call("run", "--name", "review", "--task", "Inspect", "--async"));
  assert.equal(JSON.parse(call("collect", receipt)).result, "Inspect");
  writeFileSync(join(dir, "session"), "replacement");
  assert.throws(() => call("collect", receipt), (error: unknown) =>
    JSON.parse((error as { stdout: string }).stdout).reason === "identity_changed");
});

test("parallel skill loads and dispatches distinct tasks concurrently in argument order", t => {
  const { skills, diagnostics } = loadSkillsFromDir({ dir: join(experiment, "herdr-delegation"), source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(skill => skill.name), ["herdr-delegation"]);
  const skill = readFileSync(skills[0].filePath, "utf8");
  assert.ok(Buffer.byteLength(skill) <= 512);
  assert.match(skill, /scripts\/herdr-delegate (?:batch|--help)/);
  assert.doesNotMatch(skill, /preset|--agent/);

  const { call } = statelessFixture(t);
  const [first, second] = JSON.parse(call("batch", "first", "second"));
  assert.equal(first.result, "first");
  assert.equal(second.result, "second");
  assert.notEqual(first.receipt.split(".")[0], second.receipt.split(".")[0]);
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
