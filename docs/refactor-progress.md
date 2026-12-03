# Architecture convergence log

Baseline: `40a960d`, branch `architecture/convergence` in a separate worktree. Reviewed README, source/imports, test and CI entry points, and lifecycle history. Independent storage/native boundary audit confirmed the durable contracts and warned against merging backend evidence. Baseline `npm test`: 211 pass; baseline private Herdr 0.9.5 / Pi 1.5.0 E2E: pass. No real-provider use in these checks.

## Batches

| Batch | Closed migration and validation |
| --- | --- |
| ADR-001: child launch planner | Both spawn and resume migrated; removed parallel CLI/identity/integration assembly in the entry. Tests exercise the real argument builders directly. `npm test` (211), private Herdr E2E, and worktree-copy regression pass. Independent review: no actionable regressions. |
| ADR-002: parent notice delivery | All result, question and status notices use one event-driven owner; obsolete entry flags/sets removed. `npm test` (211), real Pi runtime with simulated model (26). Independent review: no actionable regressions. |
| ADR-003: native sidecar protocol | Native writers and readers share IDs, run tokens and receipt format; removed the type-only session/launch cycle and the Herdr import of the relay executable. Private Herdr E2E passes. Review raised symlink mode inheritance in the shared writer; regular-file-only mode preservation now has a regression test. Readiness and agy checkpoints intentionally survive cleanup. `npm test`: 213 pass. |
| ADR-004: persistence boundary | Moved Pi JSONL and display reads out of the durable store; migrated all callers and shared mailbox text/file parsing while keeping error policy. `npm test` (213), Pi runtime (26). Independent review highlighted the historical best-effort transcript I/O behavior; intentionally retained and documented. |
| ADR-005: enforced module boundaries | CI checks source dependency order/inventory and runs Pi runtime contracts. Node 24 clean install: `npm test` (215) and Pi runtime (26); injected type-only edge to `index.ts` was rejected. Independent review checked AST coverage; documentation now links to the executable graph and states scope. |
| Notice fault closure | A rejected immediate or held result no longer keeps an already-finished child pending forever. Both fault-injection tests failed before the fix; `npm test`: 217 pass after the fix. Independently reviewed; no automatic replay. |
| ADR-006: lifecycle instance ownership | Reproduced stale shutdown cancelling a replacement module before the fix. Centralized reload handoff and child count; spawn/resume signals are captured before any wait. Independent review: no actionable regressions. Unit suite, Node 24 Pi runtime (26), and private Herdr E2E pass. |

## Optimization pool

| Priority | Issue and disposition | Guard / limit |
| --- | --- | --- |
| Medium | Reduce direct entry-module test state mutation and reassess question cleanup if Pi rejects a held notice. | A question file is currently consumed when queued, not when the held notice is later transmitted. Changing retry/durability across parent failures requires a separate delivery contract and fault tests. |
| Decision needed | `closeSurface` accepts an expected session but does not pass it to the Herdr close command; current watcher validates identity during observations and cancellation. | Herdr 0.9.5 `pane close --help` only takes `<pane_id>`. A separate status probe cannot make compare-and-close atomic. A stronger guarantee requires a backend API or an agreed shutdown/preservation policy. |
| Defer | Broad Pi/Herdr API upgrades, file format migrations, stricter launch permissions and native UX changes. | Product decisions; outside behavior-preserving convergence. Real Codex/agy/Claude checks may use credentials and billable model calls; not run in this pass. |
| Monitor | Dev dependency advisories in the pinned Pi test toolchain. | Present before this pass. `npm audit --omit=dev` found no production advisory in the locally resolved production dependencies; CI dependencies were not force-upgraded. |
