// Real Pi 1.5.0 CLI runtime smoke tests; all model traffic is localhost-only.
import { applyLoadoutToArgs, subagentEnv } from "../pi-extension/subagents/child-launch.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pendingQuestions, pendingInboxMessages, publishInboxMessage } from "../pi-extension/subagents/session-store.ts";

const root = mkdtempSync(join(tmpdir(), "pi-runtime-smoke-"));
const doneExtension = resolve("pi-extension/subagents/subagent-done.ts");
const cli = resolve("node_modules/.bin/pi");
const requests: any[] = [];
let replies: any[] = [];
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const reply = replies.shift() ?? { text: "SIMULATED_OK" };
  if (reply.delay) await delay(reply.delay);
  if (res.destroyed) return;
  res.writeHead(reply.status ?? 200, { "Content-Type": reply.status ? "application/json" : "text/event-stream" });
  if (reply.status) return res.end(JSON.stringify({ error: { message: reply.message ?? "SIMULATED_PROVIDER_ERROR", type: "server_error" } }));
  const delta = reply.tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args ?? {}) } }] } : { role: "assistant", content: reply.text ?? "SIMULATED_OK" };
  const chunk = (d: any, finish_reason: string | null) => ({ id: "sim", object: "chat.completion.chunk", created: 1, model: "sim-model", choices: [{ index: 0, delta: d, finish_reason }] });
  res.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, reply.tool ? "tool_calls" : "stop"))}\n\ndata: [DONE]\n\n`);
});
await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
const port = (server.address() as any).port;
const children = new Set<ReturnType<typeof spawn>>();
let serial = 0;

async function waitFor(check: () => any, detail: () => string, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = check(); if (value) return value; await delay(10); }
  throw new Error(`Timed out: ${detail()}`);
}
function start(opts: { tools?: string; toolArgs?: string[]; extensions?: string[]; beforeExtensions?: string[]; autoRetry?: boolean; retryDelay?: number; terminal?: boolean; initialTask?: string; session?: string; model?: string | null; skillNames?: string; env?: Record<string, string>; configure?: (dir: string, config: string) => void } = {}) {
  requests.length = 0; replies = [];
  const dir = join(root, String(++serial)); mkdirSync(join(dir, "config"), { recursive: true });
  const config = join(dir, "config");
  writeFileSync(join(config, "models.json"), JSON.stringify({ providers: { simulation: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "sim-model", name: "sim-model", reasoning: false, input: ["text"], contextWindow: 32000, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, { id: "sim-model-2", name: "sim-model-2", reasoning: true, input: ["text"], contextWindow: 32000, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  writeFileSync(join(config, "settings.json"), JSON.stringify({ retry: { enabled: opts.autoRetry ?? false, maxRetries: 1, baseDelayMs: opts.retryDelay ?? 30, maxDelayMs: opts.retryDelay ?? 30 }, compaction: { enabled: false } }));
  opts.configure?.(dir, config);
  const session = opts.session ?? join(dir, "session.jsonl");
  const env = { ...process.env, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SUBAGENT_SESSION: session, PI_SUBAGENT_NAME: "smoke", PI_SUBAGENT_AGENT: "scout", PI_SUBAGENT_AUTO_EXIT: "1" };
  // Never inherit the harness's real pane or herdr executable.
  for (const key of Object.keys(env)) {
    if (key.startsWith("HERDR_") || key.startsWith("PI_SESSION_") || key === "PI_DENY_TOOLS" ||
        (key.startsWith("PI_SUBAGENT_") && !["PI_SUBAGENT_SESSION", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT"].includes(key))) delete (env as any)[key];
  }
  if (opts.skillNames) (env as any).PI_SUBAGENT_SKILLS = opts.skillNames;
  Object.assign(env, opts.env);
  const args = [...(opts.terminal ? ["--tui-mode", "regular"] : ["--mode", "rpc"]), "--no-themes", "--session", session];
  // null leaves the model to the loadout args or, on resume, to the session.
  if (opts.model !== null) args.push("--model", opts.model ?? "simulation/sim-model");
  for (const ext of [...(opts.beforeExtensions ?? []), doneExtension, ...(opts.extensions ?? [])]) args.push("-e", ext);
  if (opts.tools) args.push("--tools", opts.tools);
  if (opts.toolArgs) args.push(...opts.toolArgs);
  if (opts.initialTask) publishInboxMessage(session, opts.initialTask);
  const command = "exec " + [cli, ...args].map(arg => "'" + arg.replace(/'/g, "'\\''") + "'").join(" ");
  const child = opts.terminal
    ? spawn("script", ["-qef", "-E", "never", "/dev/null", "-c", command], { cwd: dir, env: { ...env, SHELL: "/bin/sh", TERM: "xterm-256color" }, stdio: "pipe" })
    : spawn(cli, args, { cwd: dir, env, stdio: "pipe" }); children.add(child);
  const records: any[] = []; let buffer = "", stderr = "", terminalOutput = "", closed = false, code: number | null = null; let id = 0;
  child.stdout!.setEncoding("utf8").on("data", data => { if (opts.terminal) { terminalOutput += data; return; } buffer += data; let end; while ((end = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (line.trim()) try { records.push(JSON.parse(line)); } catch { stderr += line; } } });
  child.stderr!.setEncoding("utf8").on("data", d => stderr += d);
  child.stdin!.on("error", () => {}); child.on("close", c => { closed = true; code = c; children.delete(child); });
  const diagnostic = () => stderr + (opts.terminal ? terminalOutput.slice(-1000) : JSON.stringify(records.slice(-5).map(r => ({ type: r.type, error: r.error, message: r.message?.errorMessage }))));
  const send = (type: string, params: any = {}) => { const key = String(++id); child.stdin!.write(JSON.stringify({ id: key, type, ...params }) + "\n"); return key; };
  return { dir, session, records, diagnostic, get closed() { return closed; }, send,
    async command(type: string, params: any = {}) { const key = send(type, params); return waitFor(() => records.find(r => r.type === "response" && r.id === key), diagnostic); },
    // Call only when this test expects autonomous completion, never for a parked question or abort.
    // The helper requests shutdown while Pi forwards agent_settled, so pi exits by itself.
    async exited(expectedSettlements = 1) {
      if (!opts.terminal) await waitFor(() => records.filter(r => r.type === "agent_settled").length >= expectedSettlements, diagnostic);
      await waitFor(() => closed, diagnostic);
      assert.equal(code, 0, diagnostic());
    },
    async stop() { if (!closed) child.stdin!.end(); await waitFor(() => closed, diagnostic); assert.equal(code, 0, diagnostic()); },
    sidecar(suffix: string) { try { return JSON.parse(readFileSync(session + suffix, "utf8")); } catch { return null; } },
    tools() { return requests[0]?.tools?.map((t: any) => t.function.name) ?? []; },
  };
}
const prompt = (h: ReturnType<typeof start>, message = "DO_TASK") => publishInboxMessage(h.session, message);
const sessionEntries = (h: ReturnType<typeof start>) => readFileSync(h.session, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const lastAssistant = (h: ReturnType<typeof start>) => sessionEntries(h).filter(entry => entry.type === "message" && entry.message.role === "assistant").at(-1)?.message;
const userTexts = (messages: any[]) => messages.filter(message => message.role === "user").map(message => typeof message.content === "string" ? message.content : message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n"));
after(async () => { for (const child of children) child.kill("SIGKILL"); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); rmSync(root, { recursive: true, force: true }); });

test("Pi modifier loadout retains defaults, adds codemode and excludes bash; allowlist includes helper", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const allow = testApi.buildSubagentToolAllowlist("+codemode,-bash");
  const childArgs: string[] = [];
  applyLoadoutToArgs(childArgs, { toolAllowlist: allow }, join(root, "modifier.jsonl"));
  const h = start({ toolArgs: childArgs });
  await h.command("get_state"); prompt(h); await h.exited();
  assert.deepEqual(h.tools().sort(), ["ask_question", "codemode", "edit", "read", "write"].sort());
  assert.equal(testApi.buildSubagentToolAllowlist("read"), "read,ask_question");
  assert.deepEqual(allow, "+codemode,-bash,+ask_question");
});

test("resume replays the loadout snapshot; a bare resume would drop the identity", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const identity = "IDENTITY_MARKER: you are a read-only scout.";
  const loadout = { agent: "scout", toolAllowlist: testApi.buildSubagentToolAllowlist("read"),
    systemPromptMode: "append" as const, identity, spawnable: null, cwd: null, agentDir: null };
  const launchArgs: string[] = [];
  applyLoadoutToArgs(launchArgs, loadout, join(root, "append-identity.jsonl"));
  const first = start({ toolArgs: launchArgs });
  await first.command("get_state"); prompt(first); await first.exited();
  const session = first.session;
  const lastRequest = () => JSON.stringify(requests.at(-1)?.messages ?? []);
  const lastTools = () => requests.at(-1)?.tools?.map((t: any) => t.function.name).sort() ?? [];
  assert.match(lastRequest(), /IDENTITY_MARKER/);
  assert.deepEqual(lastTools(), ["ask_question", "read"]);

  const resumeArgs: string[] = [];
  applyLoadoutToArgs(resumeArgs, loadout, join(root, "append-identity.jsonl"));
  const resumed = start({ session, toolArgs: resumeArgs });
  await resumed.command("get_state"); prompt(resumed, "CONTINUE"); await resumed.exited();
  assert.match(lastRequest(), /IDENTITY_MARKER/, "replayed resume keeps the identity");
  assert.deepEqual(lastTools(), ["ask_question", "read"], "replayed resume keeps the tool restriction");

  // Control: Pi rebuilds the system prompt from the current flags, so a bare resume loses the
  // identity. Since Pi 1.3 it restores the session's active tools.
  const bare = start({ session });
  await bare.command("get_state"); prompt(bare, "CONTINUE_BARE"); await bare.exited();
  assert.doesNotMatch(lastRequest(), /IDENTITY_MARKER/);
  assert.deepEqual(lastTools(), ["ask_question", "read"]);
});

test("resume keeps a replace-mode identity and the session's later model/thinking switch", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const loadout = {
    toolAllowlist: testApi.buildSubagentToolAllowlist("read"), systemPromptMode: "replace" as const,
    identity: "REPLACE_MARKER: you are a read-only scout.",
  };
  const launchArgs: string[] = [];
  applyLoadoutToArgs(launchArgs, loadout, join(root, "replace-identity.jsonl"));
  const first = start({ model: "simulation/sim-model", toolArgs: launchArgs });
  await first.command("get_state");
  // The subagent switches model and thinking mid-session; resume must not undo it.
  assert.equal((await first.command("set_model", { provider: "simulation", modelId: "sim-model-2" })).success, true);
  assert.equal((await first.command("set_thinking_level", { level: "high" })).success, true);
  prompt(first); await first.exited();
  const defaultPreamble = /You are an expert coding assistant/;
  const lastRequest = () => JSON.stringify(requests.at(-1)?.messages ?? []);
  assert.match(lastRequest(), /REPLACE_MARKER/);
  assert.doesNotMatch(lastRequest(), defaultPreamble);

  const resumeArgs: string[] = [];
  applyLoadoutToArgs(resumeArgs, loadout, join(root, "replace-identity.jsonl"));
  assert.equal(resumeArgs.includes("--model"), false);
  const resumed = start({ session: first.session, model: null, toolArgs: resumeArgs });
  const state = (await resumed.command("get_state")).data;
  assert.equal(state.model?.id, "sim-model-2", JSON.stringify(state.model));
  assert.equal(state.thinkingLevel, "high");
  prompt(resumed, "CONTINUE"); await resumed.exited();
  assert.equal(requests.at(-1)?.model, "sim-model-2");
  assert.match(lastRequest(), /REPLACE_MARKER/);
  assert.doesNotMatch(lastRequest(), defaultPreamble, "replace mode survives resume");
});

test("an append-mode identity reaches every request, also of a run a subagent's result starts", async () => {
  const identityArgs: string[] = [];
  applyLoadoutToArgs(identityArgs, { systemPromptMode: "append", identity: "IDENTITY_MARKER: you are a worker.\n\nKeep going." }, join(root, "worker-identity.jsonl"));
  // Stands in for a delegated child: keeps the worker open, then its result starts another run.
  const child = join(root, "child-result.ts");
  writeFileSync(child, `export default (pi:any)=>{let pending=true;(globalThis as any)[Symbol.for("pi-subagents/running-children-count")]=()=>pending?1:0;
    pi.on("agent_settled",()=>{if(!pending)return;pending=false;setTimeout(()=>pi.sendMessage({customType:"subagent_result",content:"CHILD_RESULT",display:true},{triggerTurn:true,deliverAs:"steer"}),10);});};`);
  const h = start({ toolArgs: identityArgs, extensions: [child] });
  await h.command("get_state");
  replies = [{ text: "DISPATCHED" }, { tool: "read", args: { path: "missing.txt" } }, { text: "DONE" }];
  prompt(h); await h.exited(2);
  assert.equal(requests.length, 3, h.diagnostic());
  for (const [index, request] of requests.entries()) assert.match(JSON.stringify(request.messages), /IDENTITY_MARKER/, `request ${index}`);
});

test("a prompt survives a child's result starting a run while an earlier input handler prepares it", async () => {
  // Loaded before this package's extension: a slow input handler (like inline-bash running a
  // command), during which a child's result arrives and starts a run.
  const slow = join(root, "slow-input.ts");
  writeFileSync(slow, `export default (pi:any)=>{let once=false;pi.on("input",async(e:any)=>{if(e.text!=="USER_TASK"||once)return;once=true;
    pi.sendMessage({customType:"subagent_result",content:"CHILD_RESULT",display:true},{triggerTurn:true,deliverAs:"steer"});
    await new Promise(r=>setTimeout(r,300));});};`);
  const extension = resolve("pi-extension/subagents/index.ts");
  const h = start({ extensions: [slow, extension] });
  await h.command("get_state");
  replies = [{ delay: 1000, text: "ON_THE_RESULT" }, { text: "BOTH_SEEN" }];
  prompt(h, "USER_TASK");
  await h.exited();
  assert.match(JSON.stringify(requests), /USER_TASK/, "the submitted prompt reached the model");
  assert.match(JSON.stringify(requests), /CHILD_RESULT/);
});

test("child notices arriving during a run reach the next model call together, and the last one gets answered", async () => {
  // Loads this package's extension and sends notices through it at chosen moments of the run.
  const driver = join(root, "notice-driver.ts");
  writeFileSync(driver, `import ext, { __test__ } from ${JSON.stringify(resolve("pi-extension/subagents/index.ts"))};
    export default (pi:any)=>{ext(pi);let tools=0;const say=(text:string)=>__test__.notify({customType:"subagent_status",content:text,display:true});
    pi.on("tool_execution_start",()=>{if(tools++)return;say("NOTICE_ONE");say("NOTICE_TWO");});
    pi.on("tool_execution_end",()=>{setTimeout(()=>say("NOTICE_LAST"),150);});};`);
  const h = start({ extensions: [driver] });
  await h.command("get_state");
  replies = [{ tool: "read", args: { path: "missing.txt" } }, { delay: 600, text: "ANSWER" }, { text: "DONE" }];
  prompt(h, "USER_TASK");
  await h.exited();
  const seen = requests.map(request => JSON.stringify(request.messages));
  assert.equal(seen.length, 3, h.diagnostic());
  assert.match(seen[1], /NOTICE_ONE[\s\S]*NOTICE_TWO/, "both in the call after the tool");
  assert.doesNotMatch(seen[1], /NOTICE_LAST/);
  assert.match(seen[2], /NOTICE_LAST/, "one more call answers the notice that came with the final reply");
});

// A child folder that installs this package itself, as a git worktree whose project settings
// name it does on first start: a second physical copy next to the parent's `-e` one.
const installedCopy = (dir: string) => {
  const pkg = join(dir, ".pi", "git", "github.com", "fyang93", "pi-herdr-subagents");
  mkdirSync(pkg, { recursive: true });
  cpSync(resolve("package.json"), join(pkg, "package.json"));
  cpSync(resolve("pi-extension"), join(pkg, "pi-extension"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ packages: ["git:github.com/fyang93/pi-herdr-subagents"] }));
  mkdirSync(join(dir, ".pi", "agents"));
  writeFileSync(join(dir, ".pi", "agents", "scout.md"), "---\nname: scout\ndescription: LISTED_SCOUT\n---\nScout.\n");
  return join(pkg, "pi-extension", "subagents", "index.ts");
};

async function delegatingChild(launchArgs: string[], env: Record<string, string>, configure?: (dir: string) => void) {
  const h = start({ toolArgs: launchArgs, env, configure: (dir) => { installedCopy(dir); configure?.(dir); } });
  await h.command("get_state");
  replies = [{ tool: "subagents_list" }, { text: "LISTED" }];
  prompt(h); await h.exited();
  assert.doesNotMatch(h.diagnostic(), /conflicts with/);
  assert.deepEqual(h.tools().filter((name: string) => name.startsWith("subagent")).sort(), ["subagent", "subagent_message", "subagents_list"]);
  assert.match(JSON.stringify(requests.at(-1)?.messages), /LISTED_SCOUT/, "delegation tools still work");
}

test("a spawning child whose folder installs its own copy of this package loads one, the parent's", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const loadout = { toolAllowlist: testApi.buildSubagentToolAllowlist("read", { grantSpawning: true }), spawnable: ["scout"] };
  const sessionFile = join(root, "worktree-child.jsonl");
  const launchArgs: string[] = [];
  applyLoadoutToArgs(launchArgs, loadout, sessionFile);
  assert.ok(launchArgs.includes(resolve("pi-extension/subagents/index.ts")), "the parent's copy keeps delegation independent of the child's folder");
  const env = subagentEnv(loadout as any, { name: "worker", sessionFile, autoExit: true });
  await delegatingChild(launchArgs, { PI_SUBAGENT_EXTENSION: env.PI_SUBAGENT_EXTENSION, PI_SUBAGENT_ALLOWED: env.PI_SUBAGENT_ALLOWED });
  // Resume rebuilds the same arguments and environment from the saved loadout.
  const resumeArgs: string[] = [];
  applyLoadoutToArgs(resumeArgs, loadout, sessionFile);
  assert.deepEqual(resumeArgs, launchArgs);
});

test("an active module reload still aborts and replaces the previous controller", async () => {
  const controllerKey = Symbol.for("pi-subagents/poll-abort-controller");
  const countKey = Symbol.for("pi-subagents/running-children-count");
  const globals = globalThis as any;
  const previousController = globals[controllerKey];
  const previousCount = globals[countKey];
  try {
    // Leave the suite's cached module lifecycle untouched.
    delete globals[controllerKey];
    // Re-evaluate the active entry point as /reload does, without a factory or real children.
    const entry = "../pi-extension/subagents/index.ts";
    const first = await import(`${entry}?reload-control=first`);
    let shutdown!: () => Promise<void>;
    first.default({
      on(event: string, handler: () => Promise<void>) { if (event === "session_shutdown") shutdown = handler; },
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {},
    });
    const controller = globals[controllerKey];
    const count = globals[countKey];
    assert.ok(controller instanceof AbortController);
    assert.equal(controller.signal.aborted, false);
    assert.equal(typeof count, "function");
    await import(`${entry}?reload-control=second`);
    assert.equal(controller.signal.aborted, true, "a real reload must still retire the old lifecycle");
    assert.notEqual(globals[controllerKey], controller);
    assert.equal(globals[controllerKey].signal.aborted, false);
    assert.notEqual(globals[countKey], count);
    await shutdown();
    assert.equal(globals[controllerKey].signal.aborted, false, "an old shutdown cannot retire the replacement module");
  } finally {
    globals[controllerKey]?.abort();
    globals[controllerKey] = previousController;
    globals[countKey] = previousCount;
  }
});

test("an inert worktree copy preserves the active controller and keeps a worker open for its child result", async () => {
  const parent = join(root, "worktree-parent");
  mkdirSync(parent);
  cpSync(resolve("pi-extension"), join(parent, "pi-extension"), { recursive: true });
  cpSync(resolve("package.json"), join(parent, "package.json"));
  const extension = join(parent, "pi-extension/subagents/index.ts");
  // Capture at module evaluation, BEFORE Pi imports the installed copy and calls factories.
  // Capturing in the factory would accept a controller the inert import already replaced.
  // Watchers start only at session_start; do not assume one exists during startup imports.
  // Only external child execution is stubbed; tracking and result delivery are real.
  const source = readFileSync(extension, "utf8").replace("export default function subagentsExtension", "function subagentsExtension");
  writeFileSync(extension, source + `
    import { writeFileSync as writeFixture } from "node:fs";
    import { join as fixturePath } from "node:path";
    const key=Symbol.for("pi-subagents/poll-abort-controller");
    const countKey=Symbol.for("pi-subagents/running-children-count");
    const controller=(globalThis as any)[key];
    const count=(globalThis as any)[countKey];
    export default (pi:any)=>{
      subagentsExtension(pi);
      let release!:()=>void;
      const completed=new Promise<void>(resolve=>{release=resolve;});
      __test__.launchDeps.watchSubagent=async(child:any,callerSignal:AbortSignal)=>{
        // Match the real watcher's caller + module lifecycle cancellation.
        const signal=AbortSignal.any([callerSignal,(globalThis as any)[key].signal]);
        const aborted=await new Promise<boolean>(resolve=>{
          const onAbort=()=>{signal.removeEventListener("abort",onAbort);resolve(true);};
          if(signal.aborted)return onAbort();
          signal.addEventListener("abort",onAbort,{once:true});
          void completed.then(()=>{signal.removeEventListener("abort",onAbort);resolve(signal.aborted);});
        });
        __test__.runningSubagents.delete(child.id);
        return {summary:aborted?"WATCH_ABORTED":"WORKTREE_CHILD_RESULT",exitCode:aborted?1:0,elapsed:1};
      };
      pi.registerCommand("release-child",{description:"Release the simulated child",handler:async()=>{setTimeout(release,20);}});
      pi.on("session_start",(_event:any,ctx:any)=>{
        const child={id:"nested",name:"nested",task:"t",surface:"fake:p1",herdrName:"nested",
          startTime:Date.now(),sessionFile:fixturePath(ctx.cwd,"nested.jsonl"),interactive:false};
        __test__.runningSubagents.set(child.id,child);
        __test__.watchAndDeliver(child);
        writeFixture(fixturePath(ctx.cwd,"globals.json"),JSON.stringify({
          sameController:(globalThis as any)[key]===controller,
          previousAborted:controller.signal.aborted,
          sameCount:(globalThis as any)[countKey]===count,
          children:(globalThis as any)[countKey](),
        }));
      });
    };`);
  const h = start({
    extensions: [extension],
    toolArgs: ["--approve"],
    env: { PI_SUBAGENT_EXTENSION: extension, PI_SUBAGENT_ALLOWED: "scout" },
    configure: installedCopy,
  });
  await h.command("get_state");
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "globals.json"), "utf8")), {
    sameController: true, previousAborted: false, sameCount: true, children: 1,
  });
  replies = [{ text: "WAITING_FOR_CHILD" }, { text: "CHILD_RESULT_RECEIVED" }];
  prompt(h);
  await waitFor(() => h.records.some(r => r.type === "agent_settled"), h.diagnostic);
  await h.command("get_state");
  assert.equal(h.closed, false, "the worker stays alive while its child is pending");
  assert.equal(h.sidecar(".exit"), null);
  const released = await h.command("prompt", { message: "/release-child" });
  assert.equal(released.success, true, JSON.stringify(released));
  await h.exited(2);
  assert.equal(requests.length, 2, h.diagnostic());
  assert.match(JSON.stringify(requests[1].messages), /WORKTREE_CHILD_RESULT/);
  assert.match(h.sidecar(".exit")?.summary ?? "", /CHILD_RESULT_RECEIVED$/);
});

test("a spawning child in the parent's own folder loads the one installed copy", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const own = resolve("pi-extension/subagents/index.ts");
  const loadout = { toolAllowlist: testApi.buildSubagentToolAllowlist("read", { grantSpawning: true }), spawnable: ["scout"] };
  const launchArgs: string[] = [];
  applyLoadoutToArgs(launchArgs, loadout, join(root, "same-folder.jsonl"));
  const env: Record<string, string> = { PI_SUBAGENT_ALLOWED: "scout" };
  // The parent loaded the copy installed in this folder, so it passes that same file.
  await delegatingChild(launchArgs, env, (dir) => {
    const copy = join(dir, ".pi", "git", "github.com", "fyang93", "pi-herdr-subagents", "pi-extension", "subagents", "index.ts");
    launchArgs[launchArgs.indexOf(own)] = env.PI_SUBAGENT_EXTENSION = copy;
  });
});

test("a Pi started by hand in a child's folder and environment keeps its folder's copy", async () => {
  // Left over in the pane's shell: the variable names the parent's copy, but this launch has no -e for it.
  await delegatingChild(["--approve", "--tools", "read,ask_question,subagent,subagent_message,subagents_list"],
    { PI_SUBAGENT_EXTENSION: resolve("pi-extension/subagents/index.ts"), PI_SUBAGENT_ALLOWED: "scout" });
});

test("a child without delegation loads its folder's copy alone", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const loadout = { toolAllowlist: testApi.buildSubagentToolAllowlist("read"), spawnable: null };
  const sessionFile = join(root, "no-delegation.jsonl");
  const launchArgs: string[] = [];
  applyLoadoutToArgs(launchArgs, loadout, sessionFile);
  assert.equal(launchArgs.includes("-e"), false);
  const env = subagentEnv(loadout as any, { name: "scout", sessionFile, autoExit: true });
  assert.equal(env.PI_SUBAGENT_EXTENSION, "");
  const h = start({ toolArgs: launchArgs, env: { PI_SUBAGENT_EXTENSION: env.PI_SUBAGENT_EXTENSION }, configure: installedCopy });
  await h.command("get_state"); prompt(h); await h.exited();
  assert.doesNotMatch(h.diagnostic(), /conflicts with/);
  assert.deepEqual(h.tools().sort(), ["ask_question", "read"]);
});

test("YAML quoted/list tools become a real CLI loadout", async () => {
  const config = join(root, "yaml-agent-config"); const cwd = join(root, "yaml-project");
  mkdirSync(join(config, "agents"), { recursive: true }); mkdirSync(cwd, { recursive: true });
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  for (const [yaml, expectedDefinition, expectedTools] of [
    ['tools: "read"', "read", ["ask_question", "read"]],
    ['tools:\n  - "+codemode"\n  - "-bash"', ["+codemode", "-bash"], ["ask_question", "codemode", "edit", "read", "write"]],
  ] as const) {
    writeFileSync(join(config, "agents/scout.md"), `---\nname: scout\n${yaml}\n---\nYAML_ROLE_MARKER\n`);
    const previousCwd = process.cwd(), previousConfig = process.env.PI_CODING_AGENT_DIR;
    let definition: any;
    try {
      process.chdir(cwd); process.env.PI_CODING_AGENT_DIR = config;
      definition = testApi.loadAgentDefaults("scout");
    } finally {
      process.chdir(previousCwd);
      if (previousConfig === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousConfig;
    }
    assert.deepEqual(definition.tools, expectedDefinition);
    const childArgs: string[] = [];
    applyLoadoutToArgs(childArgs, { toolAllowlist: testApi.buildSubagentToolAllowlist(definition.tools) }, join(root, "yaml.jsonl"));
    const h = start({ toolArgs: childArgs }); await h.command("get_state"); prompt(h); await h.exited();
    // Provider declarations prove plain read is a true allowlist, not merely a helper string assertion.
    assert.deepEqual(h.tools().sort(), [...expectedTools].sort());
  }
});

test("RPC asks a question without auto-exit; answer permits settled completion", async () => {
  const h = start(); await h.command("get_state");
  replies = [{ tool: "ask_question", args: { question: "Which option?" } }, { text: "ANSWERED" }]; prompt(h);
  await waitFor(() => pendingQuestions(h.session).questions.length > 0 && h.records.some(r => r.type === "agent_settled"), h.diagnostic);
  const askEntries = readFileSync(h.session, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const persistedAsk = askEntries.filter(entry => entry.type === "message" && entry.message.role === "assistant")
    .flatMap(entry => entry.message.content ?? []).find(part => part.type === "toolCall" && part.name === "ask_question");
  assert.ok(persistedAsk, "the question is already durably represented by Pi's native tool call");
  assert.equal(persistedAsk.arguments.question, "Which option?");
  // Let the settled exit timer run while parked. Do not send get_state (or end stdin) to manufacture an exit.
  await delay(100); assert.equal(h.closed, false, h.diagnostic()); assert.equal(h.sidecar(".exit"), null);
  assert.equal(requests.length, 2); assert.deepEqual(pendingQuestions(h.session).questions, ["Which option?"]);
  prompt(h, "CHOOSE A\nwith a multi-line reply"); await h.exited(2);
  assert.equal(requests.length, 3); assert.match(JSON.stringify(requests[2].messages), /CHOOSE A/); assert.equal(lastAssistant(h).stopReason, "stop"); assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "SIMULATED_OK" });
});

test("manual compaction retains inbox replies and delivers them once, in order, afterward", async () => {
  const keepOpen = join(root, "compaction-keep-open.ts");
  writeFileSync(keepOpen, 'export default () => { process.env.PI_SUBAGENT_AUTO_EXIT = "0"; };');
  const h = start({
    beforeExtensions: [keepOpen],
    configure(_dir, config) {
      writeFileSync(join(config, "settings.json"), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 100, reserveTokens: 1000 } }));
    },
  });
  await h.command("get_state");
  replies.push({ text: "FIRST ANSWER " + "context to compact. ".repeat(100) });
  prompt(h, "FIRST TASK " + "background information. ".repeat(100));
  await waitFor(() => h.records.filter(r => r.type === "agent_settled").length === 1, h.diagnostic);
  replies.push({ text: "SECOND ANSWER " + "more context. ".repeat(100) });
  prompt(h, "SECOND TASK");
  await waitFor(() => h.records.filter(r => r.type === "agent_settled").length === 2, h.diagnostic);
  const before = requests.length;
  replies.push({ text: "COMPACTED SUMMARY", delay: 1500 });
  const compactId = h.send("compact");
  await waitFor(() => requests.length > before, h.diagnostic);
  const texts = ["FIRST_REPLY_DURING_COMPACTION", "SECOND_REPLY_DURING_COMPACTION"];
  const files = texts.map(text => publishInboxMessage(h.session, text));
  await delay(400); // allow the inbox poll to run while the real compaction request is pending
  assert.equal(h.records.some(r => r.type === "response" && r.id === compactId), false);
  assert.deepEqual(pendingInboxMessages(h.session), files, "compaction must not consume either reply");
  const receipt = await waitFor(() => h.records.find(r => r.type === "response" && r.id === compactId), h.diagnostic);
  assert.equal(receipt.success, true, h.diagnostic());
  await waitFor(() => pendingInboxMessages(h.session).length === 0 && texts.every(text => JSON.stringify(requests.at(-1).messages).includes(text)), h.diagnostic);
  assert.deepEqual(pendingInboxMessages(h.session), []);
  const users = userTexts(sessionEntries(h).filter(e => e.type === "message").map(e => e.message));
  assert.deepEqual(users.filter(text => texts.includes(text)), texts, "both replies are persisted exactly once, in order");
  for (const text of texts) assert.ok(JSON.stringify(requests.at(-1).messages).includes(text), "both replies reached the model");
  assert.equal(h.records.some(r => JSON.stringify(r).includes("Cannot submit a prompt while compaction is in progress")), false);
  await h.stop();
});

test("tree navigation after resume excludes old answers and sibling errors but keeps fresh answers", async () => {
  const navigate = join(root, "navigate-tree.ts");
  writeFileSync(navigate, `export default (pi:any) => {
    process.env.PI_SUBAGENT_AUTO_EXIT = "0";
    pi.registerCommand("smoke-tree", {handler: async (id:string, ctx:any) => { await ctx.navigateTree(id.trim(), {summarize:false}); }});
  };`);
  const h = start({ beforeExtensions: [navigate] });
  await h.command("get_state");
  replies.push({ text: "OLD FIRST ANSWER" });
  prompt(h, "OLD FIRST TASK");
  await waitFor(() => h.records.filter(r => r.type === "agent_settled").length === 1, h.diagnostic);
  const assistantId = () => sessionEntries(h).filter(e => e.type === "message" && e.message.role === "assistant").at(-1).id;
  const firstEntry = assistantId();
  replies.push({ status: 400, message: "OLD SIBLING ERROR" });
  prompt(h, "OLD FAILED TASK");
  await waitFor(() => h.records.filter(r => r.type === "agent_settled").length === 2, h.diagnostic);
  const errorEntry = assistantId();
  assert.equal(lastAssistant(h).stopReason, "error");
  assert.equal((await h.command("prompt", { message: `/smoke-tree ${firstEntry}` })).success, true, h.diagnostic());
  replies.push({ text: "OLD SECOND ANSWER" });
  prompt(h, "OLD SECOND TASK");
  await waitFor(() => h.records.filter(r => r.type === "agent_settled").length === 3, h.diagnostic);
  const secondEntry = assistantId();
  await h.stop();

  for (const target of [firstEntry, errorEntry, secondEntry]) {
    rmSync(h.session + ".exit", { force: true });
    const resumed = start({ beforeExtensions: [navigate], session: h.session });
    await resumed.command("get_state");
    assert.equal((await resumed.command("prompt", { message: `/smoke-tree ${target}` })).success, true, resumed.diagnostic());
    await resumed.stop();
    assert.equal(requests.length, 0);
    assert.deepEqual(resumed.sidecar(".exit"), { type: "done", summary: null }, "old entries, including sibling branches, are not this run's result");
  }

  rmSync(h.session + ".exit", { force: true });
  const resumed = start({ beforeExtensions: [navigate], session: h.session });
  await resumed.command("get_state");
  assert.equal((await resumed.command("prompt", { message: `/smoke-tree ${firstEntry}` })).success, true, resumed.diagnostic());
  replies.push({ text: "FRESH SWITCHED-BRANCH ANSWER" });
  prompt(resumed, "NEW TASK ON OLD BRANCH");
  await waitFor(() => resumed.records.some(r => r.type === "agent_settled"), resumed.diagnostic);
  await resumed.stop();
  assert.equal(requests.length, 1);
  assert.deepEqual(resumed.sidecar(".exit"), { type: "done", summary: "FRESH SWITCHED-BRANCH ANSWER" });
});

test("busy Pi takes an inbox message as a steer before settled auto-exit", async () => {
  const h = start(); await h.command("get_state"); replies = [{ delay: 1000 }, { text: "STEER_DONE" }]; prompt(h);
  await waitFor(() => requests.length === 1, h.diagnostic);
  const file = prompt(h, "BUSY_STEER\nsecond line");
  await waitFor(() => !pendingInboxMessages(h.session).includes(file), h.diagnostic);
  await h.exited(); assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /BUSY_STEER\\nsecond line/);
  assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "STEER_DONE" });
});

test("an earlier input extension can prepend and append context without replaying an inbox delivery", async () => {
  const transform = join(root, "append-context.ts");
  writeFileSync(transform, `export default (pi:any)=>pi.on("input",(event:any)=>({action:"transform",text:"PREPENDED_CONTEXT\\n"+event.text+"\\nAPPENDED_CONTEXT"}));`);
  const h = start({ beforeExtensions: [transform] });
  await h.command("get_state");
  const file = prompt(h, "TRANSFORMED_TASK");
  await h.exited();
  assert.equal(existsSync(file), false, "submitted input no longer needs an inbox file");
  assert.deepEqual(pendingInboxMessages(h.session), []);
  assert.equal(requests.length, 1, "no repeated task after settlement");
  const expected = ["PREPENDED_CONTEXT\nTRANSFORMED_TASK\nAPPENDED_CONTEXT"];
  assert.deepEqual(userTexts(requests[0].messages), expected);
  assert.deepEqual(userTexts(sessionEntries(h).filter(entry => entry.type === "message").map(entry => entry.message)), expected);
  assert.doesNotMatch(JSON.stringify(requests), /subagent-delivery:/);
});

test("a busy inbox message steers the current run, including while tools are running", async () => {
  const h = start(); await h.command("get_state");
  replies = [{ delay: 1000, tool: "read", args: { path: "missing.txt" } }, { text: "STEERED_DONE" }];
  prompt(h);
  await waitFor(() => requests.length === 1, h.diagnostic);
  publishInboxMessage(h.session, "AFTER_CURRENT_WORK\nsecond line");
  await h.exited();
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /AFTER_CURRENT_WORK/);
  assert.deepEqual(pendingInboxMessages(h.session), []);
  assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "STEERED_DONE" });
});

test("Escape stops the waiting tool, not supervision or the published inbox message", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const h = start(); await h.command("get_state");
  replies = [{ delay: 1500 }, { text: "AFTER_ESCAPE" }]; prompt(h);
  await waitFor(() => requests.length === 1, h.diagnostic);
  const child: any = { id: "runtime-wait", name: "runtime-wait", sessionFile: h.session,
    watching: waitFor(() => h.closed, h.diagnostic) };
  testApi.runningSubagents.set(child.id, child);
  try {
    const escape = new AbortController();
    const waiting = testApi.steerLive(child, "MESSAGE_AFTER_ESCAPE\nsecond line", escape.signal);
    escape.abort(); // cancel in the same tick, without waiting for submission
    await assert.rejects(waiting, /abort/i);
    assert.equal(testApi.runningSubagents.has(child.id), true);
    await h.exited();
    assert.deepEqual(pendingInboxMessages(h.session), []);
    const users = sessionEntries(h).filter(e => e.type === "message" && e.message.role === "user");
    assert.equal(users.filter(e => JSON.stringify(e).includes("MESSAGE_AFTER_ESCAPE")).length, 1);
    assert.match(JSON.stringify(requests.at(-1).messages), /MESSAGE_AFTER_ESCAPE\\nsecond line/);
    assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "AFTER_ESCAPE" });
  } finally { testApi.runningSubagents.delete(child.id); }
});

test("agent_before_settle continuation runs before final sidecar", async () => {
  const inject = join(root, "continue.ts"); const log = join(root, "continuations.log"); writeFileSync(inject, `import {appendFileSync} from "node:fs"; export default (pi:any)=>{let once=false;pi.on("agent_before_settle",()=>{appendFileSync(${JSON.stringify(log)},"boundary\\n");if(!once){once=true;pi.sendUserMessage("BOUNDARY_CONTINUATION",{deliverAs:"followUp"})}});};`);
  const h = start({ extensions: [inject] }); await h.command("get_state"); prompt(h); await h.exited();
  assert.ok(readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean).length >= 2); assert.ok(requests.length >= 2); assert.match(JSON.stringify(requests), /BOUNDARY_CONTINUATION/); assert.equal(lastAssistant(h).stopReason, "stop"); assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "SIMULATED_OK" });
});

test("abort parks with a .paused sidecar and no .exit", async () => {
  const h = start(); await h.command("get_state"); replies = [{ delay: 500 }]; prompt(h);
  await waitFor(() => requests.length === 1, h.diagnostic); await h.command("abort");
  await waitFor(() => h.records.some(r => r.type === "agent_settled"), h.diagnostic); assert.deepEqual(h.sidecar(".paused"), {}); assert.equal(h.sidecar(".exit"), null); await h.stop();
});

test("retry transient failure does not write exit until successful settled retry", async () => {
  const h = start({ autoRetry: true, retryDelay: 40 }); await h.command("get_state"); replies = [{ status: 429 }, { text: "RECOVERED" }]; prompt(h);
  await waitFor(() => h.records.some(r => r.type === "auto_retry_start"), h.diagnostic);
  await delay(10); assert.equal(h.sidecar(".exit"), null); await h.exited(); assert.equal(requests.length, 2); assert.equal(lastAssistant(h).stopReason, "stop"); assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "RECOVERED" });
});

test("final provider error writes error sidecar after retry exhaustion", async () => {
  const h = start({ autoRetry: true, retryDelay: 10 }); await h.command("get_state"); replies = [{ status: 429, message: "FINAL_SIMULATED_ERROR" }, { status: 429, message: "FINAL_SIMULATED_ERROR" }]; prompt(h);
  await h.exited(); assert.equal(h.sidecar(".exit")?.type, "error"); assert.equal(lastAssistant(h).stopReason, "error"); assert.match(lastAssistant(h).errorMessage, /FINAL_SIMULATED_ERROR/);
});

test("real PTY modifier loadout exits naturally after settled task", async () => {
  const testApi = (await import("../pi-extension/subagents/index.ts")).__test__;
  const args: string[] = [];
  applyLoadoutToArgs(args, { toolAllowlist: testApi.buildSubagentToolAllowlist("+codemode,-bash") }, join(root, "pty.jsonl"));
  const h = start({ terminal: true, initialTask: "PTY_TASK", toolArgs: args }); await h.exited();
  assert.equal(requests.length, 1); assert.equal(lastAssistant(h).stopReason, "stop"); assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "SIMULATED_OK" });
});

test("real PTY drains agent_end follow-up before naturally exiting", async () => {
  const inject = join(root, "pty-followup.ts");
  writeFileSync(inject, `export default (pi:any)=>{let once=false;pi.on("agent_end",()=>{if(!once){once=true;pi.sendUserMessage("PTY_FOLLOWUP",{deliverAs:"followUp"})}})};`);
  const h = start({ terminal: true, initialTask: "PTY_FIRST_TASK", extensions: [inject] }); await h.exited();
  assert.equal(requests.length, 2); assert.match(JSON.stringify(requests[1].messages), /PTY_FOLLOWUP/); assert.equal(lastAssistant(h).stopReason, "stop"); assert.deepEqual(h.sidecar(".exit"), { type: "done", summary: "SIMULATED_OK" });
});
