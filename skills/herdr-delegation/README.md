# Herdr Delegation Skill

A zero-dependency Node CLI for delegating a scoped task to a separate Herdr pane running Pi. It is a small safety wrapper for the parent agent: it does **not** verify model honesty, execute or validate answers, replace review, or act as a sandbox.

## Requirements

- Node 20+ (tested with the repository's Node toolchain; no npm packages).
- A running Herdr with the JSON CLI and protocol commands used by the CLI: `status`, `pane current/layout/split/process-info/close`, `agent start/get/read/prompt/wait`.
- Run inside a Herdr-managed pane with `HERDR_ENV=1`, a valid `HERDR_PANE_ID`, and `HERDR_SOCKET_PATH`. The socket path is required and forwarded so calls cannot silently fall back to a default Herdr service.
- `HERDR_WORKSPACE_ID` and `HERDR_TAB_ID` are validated when present. Only `PATH`, the Herdr routing variables, and no user credentials or unrelated environment variables are passed to child Herdr invocations. That allowlist applies to Herdr CLI subprocesses only; it does not isolate Pi launched in the Herdr server environment.

`doctor` checks `herdr status`, `pane current --current`, and that the current pane, workspace, and tab match the caller context. Every operation (including `run`, `status`, `collect`, `ask`, and `close`) repeats the caller-pane check before acting; a mismatch fails closed without split, prompt, or close. Other commands require the same safe caller environment and key state by that context (including the socket path and working directory).

## Running from the loaded skill

Keep cwd at the user's target project; never change into the skill directory. The script does not need to be placed in the target repository. Resolve the actual script path from the absolute path of the loaded `SKILL.md` (`$SKILL_MD` below), then invoke it through `$HD`:

```sh
HD="$(node -e 'const p=require("node:path"),f=require("node:fs"); process.stdout.write(p.join(p.dirname(f.realpathSync(process.argv[1])),"scripts","herdr-delegate.mjs"))' "$SKILL_MD")"
```

Copying only `SKILL.md` is not sufficient: copy the skill directory with its `scripts/` (and `test/` for the offline tests).

## Commands

```sh
node "$HD" doctor
node "$HD" run --name NAME --kind pi [--write] [--task TEXT | --task -] [--async] [--timeout SECONDS]
node "$HD" status [NAME]
node "$HD" collect NAME [--timeout SECONDS]
node "$HD" ask NAME [--write] [--task TEXT | --task -] [--async] [--timeout SECONDS]
node "$HD" close NAME
```

- `--kind` must be `pi`. Names match `^[a-z][a-z0-9_-]{0,31}$`.
- Default mode is `readonly`. `--write` explicitly requests write mode; `--readonly` and `--write` conflict and fail.
- Task text is read from the argument or stdin (`-`), limited to 256 KiB, and never stored in state or returned in output. Blank tasks fail. For a non-blocking `--async` ask, pass an actual task; do not leave `--task -` waiting for stdin that is not supplied.
- JSON is printed to stdout. Nonzero exit status indicates `ok: false`. The response fields are `ok`, `command`, `name`, `status`, `request_id`, `identity_verified`, `result`, `result_verified` (always false), `reason`, `retry_safe`, `requires_user`, plus optional `mode`, `pane_id`, `live_status`, `delegates`, `context_verified`, `parent_pane`, `cwd`, `waited_ms`.

Typical flows:

- `run --async` creates a new pane and starts Pi, sends the prompt, and returns `status: "submitted"` without waiting. Poll with `collect`.
- `run` without `--async` sends and then collects up to `--timeout` (default 120 seconds, max 3600).
- `collect` returns `result_candidate` only after a stable, verified idle/done state and a complete delimited answer. The answer is untrusted model output (`result_verified: false`).
- `ask` follows up only on a previously settled delegate and defaults to `readonly`; pass `--write` explicitly for a write follow-up. Example non-blocking follow-up: `node "$HD" ask reviewer --task 'Verify the edge case without editing' --async`.
- `close` closes the delegate pane only for a settled, identity-verified, ready delegate. Failed startups, blocked dialogs, unresolved or unconfirmed requests, and pending work are refused and left untouched.

## Protocol and identity checks

The CLI is strict about the observed Herdr response shapes instead of guessing alternatives:

- `agent start/get` responses must contain `result.agent` with string fields `name`, `agent`, `pane_id`, `cwd`, `agent_status`, `interactive_ready`, and an object `agent_session` with string fields `agent`, `kind`, `source`, and `value` (`kind` may be `id`). The session value is never opened or read; only a SHA-256 hash of the session identity fields is stored.
- `agent start` must return the requested name, `kind: "pi"`, the created pane ID, and the expected working directory. If raw returned agent fields match the new name/kind/pane but `agent_session` is absent (Herdr 0.9.5 Pi `Trust project folder?` startup often omits it while `start` succeeds), the CLI does not trust identity, return screen text, or send input: it only checks that new pane for an obvious dialog. If found, it returns `approval_blocked` with `identity_verified: false`, `requires_user: true`, and `pane_id`, and blocks later operations without adopting or auto-closing the pane. If no identity is present otherwise, it fails closed.
- Before sending, the CLI performs fresh `agent get`/`agent read` checks and compares them with the recorded identity: name, kind, pane, cwd, session hash, foreground object, and readiness/status. A mismatch or missing field stops the send.
- `pane current --current` must return `result.pane` with matching `pane_id` (and matching `workspace_id`/`tab_id` when set in the caller environment). It is verified before every operation, not only `doctor`.
- `pane layout --pane PANE` is read only from `result.layout.panes[].rect`; the CLI finds the entry whose `pane_id` is the caller pane and chooses `down` when its rect is taller than wide, otherwise `right`. It does not use `result.layout.area` or another pane's rect, and fails closed if the caller pane is missing.
- `pane process-info --pane PANE` must return `result.process_info` for that pane with `pane_id`, integer `foreground_process_group_id`, `shell_pid` different from it, and a matching entry in `foreground_processes` (matched by `pid`, checking `name` or basename of `argv[0]` against `pi`). Legacy or guessed shapes are rejected. The foreground process group PID is bound on send and must stay the same for later collect/close checks.
- After every read and foreground check, a second `agent get` rechecks identity, status, and readiness so a state transition during inspection fails closed.

## Answer delimiters

Each prompt generates a fresh tag (`hd-` plus 8 hex digits) and asks Pi to put its final answer between two marker lines whose full form is `@@HD-BEGIN-<tag>@@` and `@@HD-END-<tag>@@`. The prompt itself only contains partial instructions and never a complete matchable marker line.

The parser reads terminal text with `agent read --source recent-unwrapped --lines 200`, strips ANSI/CR, and accepts only full-line start/end markers for the current tag. It takes only the trimmed text between the final complete pair and rejects:

- idle echo or older answers with another tag,
- missing or end-only markers,
- unclosed/duplicated markers,
- empty bodies or truncated snapshots,
- any output while the agent is working or not ready.

Markers seen in a truncated snapshot trigger one wider read (up to 800 lines) only when the state is confirmed stable; a wide answer is never adopted while working or unconfirmed. Tail UI after the end marker is excluded.

Approval/trust dialogs and interactive prompts (Pi trust prompts, permission/approval prompts, sign-in/upgrade prompts, `[y/n]`, etc.) are detected in the idle tail and block send, collect, and close. There is no automatic key sending; the CLI never calls `agent send-keys`.

## State, locking, and write serialization

State is stored under `os.tmpdir()/herdr-delegate-v1-<uid>/<context-fingerprint>/state.json` with owner/private-mode checks (`0700` directories, `0600` files), atomic temp-file replacement, and a stale-aware `state.lock` opened with `O_EXCL`. State contains only metadata and hashes (no task text, prompt text, pane output, or session file contents).

Reservations and write-lock checks happen atomically under that lock:

- A name cannot be reserved while an existing record is active; other existing names are reported as `name_in_use`.
- At most one record may hold `mode: "write"`. The check covers all records in the same parent context and happens inside the same lock as name reservation, so concurrent `run --write` invocations with different names cannot both pass.
- Work that was echoed, truncated, still working, timed out, or otherwise unconfirmed does not settle and does not release the write reservation. It cannot be closed or reused by `ask`; later calls fail closed.
- `ask` defaults to `readonly` and only takes write mode with explicit `--write`, rechecking the single-writer rule atomically before sending. Both `ask` and `close` verify that the same-name record still has the expected pane/session/cwd/request identity before mutating or acting, so a stale call cannot target a replacement object. A concurrent `collect` cannot re-settle a record whose phase is `closing`. Stale lock removal requires confirmed dead ownership (or an aged lock with no valid PID) and rechecks the lock file identity rather than deleting old locks blindly.

## Polling bounds

`collect` uses Herdr `agent wait --timeout MS` (default stable states: idle/done/blocked) in bounded chunks (30 seconds, limited by the remaining collect timeout) with a bounded process timeout and capped exponential backoff between non-wait inspections. The whole collect is bounded by `--timeout`; it never resends a prompt after timeout. Working or timed-out requests return `status: "waiting"` with the record retained; no answer is adopted until the agent is stable and ready.

## Limitations

- Mode instructions (`readonly`/`write`) are prompt-level requests to the child model, not a security boundary. The child tool still has whatever filesystem/network permissions Pi and the host give it.
- Parent and child should isolate secrets and unauthorized data: do not pass credentials or unrelated environment data to the child, and do not ask it to dump environment or credentials. This is not a prohibition on reading the target repository files the scoped task requires.
- The environment allowlist and identity/foreground checks reduce accidental cross-pane routing and stale-session confusion; they are not a sandbox or a defense against a compromised same-user process. The allowlist also does not isolate Pi started in the Herdr server environment.
- Safety incident warning: launching Pi in an environment containing credentials lets its shell read them; prompt wording is not credential isolation. Use a credential-free isolated environment for untrusted delegation.
- Offline fake-Herdr tests are the only verification claimed here; no real online acceptance has been completed.
- `result_verified: false` means the answer was safely extracted, not that its content is correct. The caller remains responsible for reviewing and using it.
- State is scoped to one Herdr socket, pane, workspace, tab, and working directory. Running from a different context intentionally sees an empty independent state bucket.

## Tests

The test suite is offline, uses a fake `herdr` executable, and requires no real Herdr service, model, network, or package installation. It does not claim completed real online acceptance:

```sh
node --test "$(node -e 'const p=require("node:path"),f=require("node:fs"); process.stdout.write(p.join(p.dirname(f.realpathSync(process.argv[1])),"test","herdr-delegate.test.mjs"))' "$SKILL_MD")"
```
