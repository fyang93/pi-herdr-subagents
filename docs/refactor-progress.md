# Architecture convergence log

Baseline: `40a960d`, branch `architecture/convergence` in a separate worktree. Reviewed README, source/imports, test and CI entry points, and lifecycle history. Independent storage/native boundary audit confirmed the durable contracts and warned against merging backend evidence. Baseline `npm test`: 211 pass; baseline private Herdr 0.9.5 / Pi 1.5.0 E2E: pass. No real-provider use in these checks.

## Batches

| Batch | Closed migration and validation |
| --- | --- |
| ADR-001: child launch planner | Both spawn and resume migrated; removed parallel CLI/identity/integration assembly in the entry. Tests exercise the real argument builders directly. `npm test` (211), private Herdr E2E, and worktree-copy regression pass. Independent review: no actionable regressions. |
| ADR-002: parent notice delivery | All result, question and status notices use one event-driven owner; obsolete entry flags/sets removed. `npm test` (211), real Pi runtime with simulated model (26). Independent review: no actionable regressions. |

## Optimization pool

| Priority | Issue and disposition | Guard / limit |
| --- | --- | --- |
| High | Replace native CLI → session type back-edge and stop Codex receipts/Herdr readiness from duplicating native protocol validation. | Keep legacy snapshot bytes/keys, UUID semantics and run markers; verify subprocess clients. |
| High | Enforce dependency rules in CI. | Check local imports including type-only edges; prevent infrastructure from importing extension entry points. |
| Medium | Untangle persistence protocols (Pi transcript vs file primitives). | Preserve strict registry vs lenient telemetry/malformed message semantics; do not generalize all JSON readers. |
| Medium | Reduce direct entry-module test state mutation and reassess queued notices on transmit failures. | Need explicit stale-session vs live-delivery failure semantics; add fault injection before behavior change. |
| Investigate | `closeSurface` accepts an expected session but does not pass it to the Herdr close command; current watcher validates identity during observations and cancellation. | No proven atomic compare-and-close primitive in the supported Herdr contract. Do not promise ownership safety across an arbitrary concurrent pane takeover or change shutdown/preservation policy without compatible API or product decision. |
| Defer | Broad Pi/Herdr API upgrades, file format migrations, stricter launch permissions and native UX changes. | Product decisions; outside behavior-preserving convergence. Real Codex/agy/Claude checks need installed/configured clients and may cost tokens. |
