import { parse } from "@babel/parser";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

// Allowed local module imports, in dependency order. To add a dependency, justify
// it here (ADR for a new cross-boundary dependency). Paths are relative to subagents/.
// The contract covers module syntax, not subprocess launch paths or arbitrary JS evaluation.
const imports: Record<string, readonly string[]> = {
  "sidecar-file.ts": [],
  "lifecycle.ts": [],
  "notice-delivery.ts": [],
  "pi-session.ts": [],
  "native-state.ts": ["sidecar-file.ts"],
  "session-store.ts": ["native-state.ts", "sidecar-file.ts"],
  "agents.ts": ["native-state.ts"],
  "render.ts": ["agents.ts", "pi-session.ts"],
  "agy-observer.ts": ["native-state.ts", "sidecar-file.ts"],
  "native-cli.ts": ["agy-observer.ts", "native-state.ts"],
  "herdr.ts": ["native-state.ts", "session-store.ts"],
  "child-launch.ts": ["herdr.ts", "native-cli.ts", "session-store.ts"],
  // Entry points: never import one from another module in production.
  "claude-hook.ts": ["sidecar-file.ts"],
  "codex-bridge.ts": ["native-state.ts", "session-store.ts", "sidecar-file.ts"],
  "subagent-done.ts": ["lifecycle.ts", "pi-session.ts", "session-store.ts"],
  "index.ts": ["agents.ts", "agy-observer.ts", "child-launch.ts", "herdr.ts", "lifecycle.ts", "native-state.ts", "notice-delivery.ts", "pi-session.ts", "render.ts", "session-store.ts"],
};
const entryPoints = new Set(["claude-hook.ts", "codex-bridge.ts", "subagent-done.ts", "index.ts"]);

function importSpecifiers(source: string, file: string): string[] {
  const { program } = parse(source, { sourceFilename: file, sourceType: "module", plugins: ["typescript"], createImportExpressions: true });
  const found: string[] = [];
  const stringSpecifier = (node: unknown) => {
    assert.ok(node && typeof node === "object" && "type" in node && node.type === "StringLiteral" &&
      "value" in node && typeof node.value === "string", `${file}: use a literal module specifier`);
    found.push(node.value);
  };
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object" || !("type" in node)) return;
    if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression" || node.type === "TSImportType") && "source" in node && node.source) {
      stringSpecifier(node.source);
    }
    if (node.type === "TSExternalModuleReference" || (node.type === "CallExpression" && "callee" in node &&
        node.callee && typeof node.callee === "object" && "name" in node.callee && node.callee.name === "require")) {
      assert.fail(`${file}: use ESM imports, not direct require()`);
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(program);
  return found;
}

it("extracts re-exports, dynamic imports and type-only dependencies without matching comments", () => {
  assert.deepEqual(importSpecifiers(`
    // import "./ignored.ts";
    import type { T } from "./types.ts";
    export type { X } from "./x.ts";
    export * from "./api.ts";
    type Worker = import("./worker.ts").Worker;
    await import("./dynamic.ts");
  `, "fixture.ts"), ["./types.ts", "./x.ts", "./api.ts", "./worker.ts", "./dynamic.ts"]);
  assert.throws(() => importSpecifiers(`await import(path)`, "fixture.ts"), /literal module specifier/);
  assert.throws(() => importSpecifiers(`require("./worker.ts")`, "fixture.ts"), /not direct require/);
});

it("keeps the extension dependency graph acyclic and behind approved module boundaries", () => {
  const root = fileURLToPath(new URL("../pi-extension/", import.meta.url));
  const modules = Object.keys(imports);
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map(entry => relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/"));
  assert.deepEqual(files.sort(), modules.map(file => `subagents/${file}`).sort(), "classify all shipped modules in the boundary map");
  const dir = resolve(root, "subagents");
  for (const [rank, file] of modules.entries()) {
    for (const target of imports[file]) {
      const targetRank = modules.indexOf(target);
      assert.ok(targetRank >= 0 && targetRank < rank, `${file} → ${target}: boundaries must point down the dependency order`);
      assert.ok(!entryPoints.has(target), `${file} → ${target}: do not import a production entry point`);
    }
    const path = resolve(dir, file);
    for (const specifier of importSpecifiers(readFileSync(path, "utf8"), file)) {
      assert.ok(!/^(?:[\\/#]|file:|[A-Za-z]:[\\/])/.test(specifier), `${file} → ${specifier}: use relative local imports`);
      if (!specifier.startsWith(".")) continue;
      const target = relative(dir, resolve(dirname(path), specifier)).split(sep).join("/");
      // Inventory equality guarantees that every declared target is an existing shipped module.
      assert.ok(imports[file].includes(target), `${file} → ${target}: unapproved dependency (see docs/architecture.md)`);
    }
  }
});
