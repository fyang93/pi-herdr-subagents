# Architecture and ownership

## Scope and constraints

This is a local Pi extension, not an API service. It orchestrates interactive children in Herdr TUI background tabs and delivers their replies to the parent conversation. It has no separate auth, database, design framework, or network service except the private Codex relay. Backend authorization belongs to Pi/the selected CLI and its provider; tool lists are not a sandbox (see README). Preserve the documented tools, command, profile syntax, package entry point, live-pane recovery, and on-disk layouts. `herdr-app`/`herdr-core` were deliberately removed in `756e6d1`; do not reintroduce them as compatibility layers.

## Module and dependency map

All source paths below are under `pi-extension/subagents/`. The [executable boundary map](../test/architecture.test.ts) is the authority for allowed source dependencies and dependency order; arrows there point from importer to dependency. Cross-process calls are separate from the import graph: Herdr launches the Codex relay, and the launch planner resolves the Claude hook and Pi child extensions by path.

| Module | Owns |
| --- | --- |
| `index.ts` | Pi parent registration, spawn/resume orchestration, live run and lifecycle coordination |
| `notice-delivery.ts` | Parent conversation delivery and result receipts, bound to Pi run events |
| `lifecycle.ts` | Per-module cancellation and the process-wide reload/child-count handoff |
| `agents.ts` | Discover/parse profiles, resolve model environment, tool selectors and delegation policy |
| `child-launch.ts` | One translation of saved configuration into child argv/env for each CLI; Pi integration readiness for launches |
| `herdr.ts` | Herdr subprocess and pane event socket, tab creation, launch/readiness, ownership observations and exit wait |
| `pi-session.ts` | Pi transcript format, branch seeding and last answer, session ID and stats |
| `session-store.ts` | Persistent names/loadouts and inbox/question files |
| `subagent-done.ts` | Pi child settlement, inbox receipts, unanswered questions, nested-child auto-exit |
| `native-cli.ts` | agy/Codex launch flags |
| `native-state.ts` | Native loadout shape, shared session-ID validation, readiness, detach and input receipt sidecars |
| `agy-observer.ts` | Evidence for the active agy conversation and settled answer (log + transcript + pane state) |
| `codex-bridge.ts` | Private relay and app-server thread/turn observation |
| `claude-hook.ts` | Standalone Claude Stop / SessionEnd hook writing the completion receipt |
| `sidecar-file.ts` | Atomic file publication and permission preservation for existing regular files |
| `render.ts` | Widget, tool-call and custom-message rendering, user-facing usage formatting |

Flow: profile → resolve and persist loadout + parent-scoped name → launch or adopt exact child session → watch pane and completion evidence → deliver result/questions/status to parent. Pi replies use the active branch rather than the transcript tail. agy and Codex each have different evidence for session ownership and completion; similar filenames do not make those protocols interchangeable.

## State and contracts

| State | Authority / lifetime |
| --- | --- |
| Name → session base | `artifacts/<parent-id>/subagent-registry.json`; scoped to one parent session, durable across restarts. Atomic replacement; bad data is not silently replaced. Name reservation happens before the first launch await. |
| Child identity/tools/cwd/config | `<session>.loadout.json`; a snapshot, not a pointer to today's profile. Pi restores model/thinking from its own transcript on resume. External CLIs own their transcripts. |
| Live starts, runs and supervision | Parent, per extension load/session; starting reservations plus map of running children. Message queues are keyed by resolved transcript path, not by transient run ID or pane. Herdr agent name follows a move; a pane ID alone is not session identity. |
| Reload and nested auto-exit | `lifecycle.ts` owns the process-global handoff and per-instance cancellation. An inert installed copy must not mutate the process-wide slots during import (`8b5183c`). Count includes results still waiting for the parent conversation. |
| Parent notices | `notice-delivery.ts`: run state (preparing/active/settling), held notices and appended receipts. While active, notices enter the next model call together; idle notices can start a run. This is separate from inbox receipts. |
| Pi messages/questions/exit | `<session>.inbox/`, `.ask/`, `.paused`, `.exiting`, `.exit`; child takes inbox files only after Pi accepts a message, parent takes questions, child/hook/observer publishes completion. Cleanup failure must not redeliver a consumed file. |
| Native identity/completion | `.native-id`, run-scoped readiness and Codex receipt/detach, agy run log and observation checkpoints. Preserve pane when evidence is missing/ambiguous according to backend policy. |
| UI and diagnostics | `render.ts` is presentation; Pi widget registration and notifications are lifecycle effects. Diagnostics use tool errors, notices, UI warnings and bounded pane output. |

Configuration: profiles use project-over-global discovery; model expansion checks the process environment before project `.env`. Environment variables exchanged between parent/child and Herdr are protocol fields, not free configuration; direct CLI input follows each backend's trust/approval contract. `ws` supports the Codex relay; Node built-ins, TypeBox, Pi/TUI types, and Node's test runner are otherwise the primary infrastructure. CI runs strict TypeScript, module boundary checks, isolated POSIX regression tests and runtime smoke. Runtime smoke uses real Pi with a localhost simulated model; session E2E owns a private Herdr instance; Codex E2E is a separate real-provider check.

## Decisions

- **ADR-001 — Replay loadout through one launch planner.** Chosen over a strategy hierarchy or extracting only Pi flags: the same planner dispatches both spawn/resume to backend-specific CLI flags, and scopes initial Pi model, thinking and skills to spawn. Identity materialization is shared by Pi/Claude; their flags and auth semantics are not. Existing snapshots and child argv/env contracts stay intact. `index.ts` still owns reservation, persistence, adoption and supervision.
- **ADR-002 — Own parent notice delivery separately from child supervision.** One state machine owns hold/release, append/consume and retained-result IDs. It attaches to the same Pi events and extends the live child count until the result enters the conversation. Do not collapse this into an inbox: receipts have a different owner and event boundary.
- **ADR-003 — Share the persisted native wire contract, not the observers.** Canonical UUID validation, readiness, detach and input receipts live below Herdr/observer code. The durable ID survives between runs; readiness is valid only for its run token and is published after the ID. Keep agy checkpoint files available to an adopting supervisor; observers do not agree on what proves completion. Atomic replacement is per file, not a transaction across sidecars.
- **ADR-004 — Separate Pi transcripts from extension-owned persistent records.** External CLI adapters use the session store without importing Pi's JSONL parser. The transcript side offers optional/best-effort identity metadata and usage/last-tool views; unreadable telemetry must not turn a completed run into an error. The store preserves separate semantics for critical records: broken registries fail closed, invalid loadouts refuse resume, malformed mailbox content is disposable, and read failures other than absence stay visible.
- **ADR-005 — Check the production import graph in the normal test suite.** The Babel TypeScript parser is dev-only (the installed TypeScript 7 compiler does not expose its AST API). The inventory and allowed edges are explicit; add a module beside its dependencies in the order, without importing a peer entry point. The guard includes re-exports, literal dynamic imports and type-only edges. It does not inspect subprocess command argv or arbitrary runtime code loading. CI also runs the independent Pi lifecycle contracts against a simulated provider.
- **ADR-006 — Capture cancellation from the owning instance before asynchronous work.** Global symbols are handoff slots, not the source for each operation. Replacing a module cancels the previous scope; shutdown or session start on a stale instance cannot mutate the new scope. The active module renews after a session switch; operations captured before it stay cancelled. The child helper reads the same dynamic nested-child count without loading the parent entry.
