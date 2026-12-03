import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { writeAtomicFile } from "../pi-extension/subagents/sidecar-file.ts";

it("keeps a regular sidecar's mode but never copies mode bits from a symlink target", t => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-file-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "target");
  const sidecar = join(dir, "child.exit");
  writeFileSync(target, "other file", { mode: 0o644 });
  symlinkSync(target, sidecar);
  writeAtomicFile(sidecar, "first answer");
  assert.equal(statSync(sidecar).mode & 0o777, 0o600);
  assert.equal(readFileSync(sidecar, "utf8"), "first answer");
  assert.equal(readFileSync(target, "utf8"), "other file");
  writeAtomicFile(target, "second answer");
  assert.equal(statSync(target).mode & 0o777, 0o644);
});
