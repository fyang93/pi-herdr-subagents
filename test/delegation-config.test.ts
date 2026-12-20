import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const config = new URL("../skills/herdr-delegation/scripts/config.mts", import.meta.url);
const file = "herdr-delegation.json";

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hd-policy-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "repo");
  const cwd = join(root, "src");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(root, ".git"), "gitdir: ../worktrees/repo");
  const authorize = (kind: string, model?: string) => JSON.parse(execFileSync(process.execPath, [
    "--input-type=module", "-e", `
      import { authorize } from ${JSON.stringify(config.href)};
      try { console.log(JSON.stringify(authorize(${JSON.stringify(kind)}, ${JSON.stringify(model)}) ?? null)); }
      catch (error) { console.log(JSON.stringify(error.message)); }
    `,
  ], { cwd, env: { HOME: home }, encoding: "utf8" }));
  return { global: join(home, ".agents"), project: join(root, ".agents"), root, authorize };
}

test("a repository cannot supply the global allowlist through a linked .agents directory", t => {
  const { global, project, authorize } = fixture(t);
  mkdirSync(project);
  writeFileSync(join(project, file), '{"harnesses":{"codex":{}}}');
  symlinkSync(project, global, "dir");
  assert.equal(authorize("codex"), "invalid_global_config");
});

test("project policy cannot be redirected through a linked .agents directory", t => {
  const { global, project, authorize } = fixture(t);
  mkdirSync(global);
  symlinkSync(global, project, "dir");
  assert.equal(authorize("pi"), "invalid_project_config");
});

test("a subset needs no approval but an added model does, even for an enabled harness", t => {
  const { global, project, authorize } = fixture(t);
  mkdirSync(global);
  mkdirSync(project);
  writeFileSync(join(global, file), '{"harnesses":{"pi":{"models":["p/a","p/b"]},"codex":{}}}');
  writeFileSync(join(project, file), '{"harnesses":{"pi":{"models":["p/b"]}}}');
  assert.equal(authorize("pi"), "p/b");
  assert.equal(authorize("pi", "p/a"), "model_not_allowed");
  writeFileSync(join(project, file), '{"harnesses":{"pi":{"models":["p/b","p/c"]}}}');
  assert.equal(authorize("pi", "p/c"), "project_approval_required");
  writeFileSync(join(project, file), '{"harnesses":{"codex":{"models":["extra"]}}}');
  assert.equal(authorize("codex"), "project_approval_required");
});

test("subdirectory dispatch inherits limits and checks the worktree root and exact policy bytes", t => {
  const { global, project, root, authorize } = fixture(t);
  mkdirSync(global);
  mkdirSync(project);
  const harnesses = { pi: { models: ["provider/a", "provider/b"] }, codex: {} };
  const policy = '{"harnesses":{"pi":{},"claude":{}}}';
  const hash = createHash("sha256").update(policy).digest("hex");
  const approve = (dir: string) => writeFileSync(join(global, file),
    JSON.stringify({ harnesses, trustedProjects: { [dir]: hash } }));
  writeFileSync(join(project, file), policy);
  approve(join(root, "src"));
  assert.equal(authorize("claude"), "project_approval_required");
  approve(root);
  assert.equal(authorize("claude"), null);
  assert.equal(authorize("codex"), "target_disabled");
  assert.equal(authorize("pi"), "model_required");
  assert.equal(authorize("pi", "provider/a"), "provider/a");
  assert.equal(authorize("pi", "provider/c"), "model_not_allowed");
  writeFileSync(join(project, file), policy + "\n");
  assert.equal(authorize("claude"), "project_approval_required");
});
