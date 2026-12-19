# Herdr Delegation

Use this skill to hand a scoped coding or investigation task to a separate Herdr pane running Pi, then collect and review the answer. It is a safety wrapper around Herdr CLI calls, not a sandbox, verifier, or callback service.

## Running the helper

Keep the working directory at the user's target project; never change cwd to the skill directory. The script does not need to live in the target repository. Resolve its absolute path from the loaded `SKILL.md` (`$SKILL_MD`) without changing cwd, then call it through `$HD`:

```sh
HD="$(node -e 'const p=require("node:path"),f=require("node:fs"); process.stdout.write(p.join(p.dirname(f.realpathSync(process.argv[1])),"scripts","herdr-delegate.mjs"))' "$SKILL_MD")"
```

Copying only `SKILL.md` is not sufficient: the skill must include its `scripts/` directory (and `test/` for the offline tests). All commands below use `node "$HD" ...`.

## Preconditions

Run inside a Herdr pane with `HERDR_ENV=1`, `HERDR_PANE_ID`, and `HERDR_SOCKET_PATH`. Workspace/tab variables are checked when present. Run `doctor` first if context is uncertain; every other command repeats the caller-pane check before acting:

```sh
node "$HD" doctor
```

## Workflow

1. Start a read-only delegate (default mode): `node "$HD" run --name reviewer --kind pi --readonly --async --task 'Inspect rule.mjs and explain the failing line read-only'`. For a write task pass `--write` explicitly and keep it serialized; only one write record can be active in the parent context.
2. Poll with bounded `collect` (`node "$HD" collect reviewer --timeout 60`; uses `agent wait` and never resends on timeout). `status: "result_candidate"` means a complete answer between fresh start/end delimiter lines from a stable, verified idle/done state. `waiting` means poll later; on `unconfirmed`, `approval_blocked`, or `identity_lost`, stop and tell the user.
3. Check status or follow up only when the record is settled: `node "$HD" status reviewer` and `node "$HD" ask reviewer --task 'Explain the finding without editing' --async`. `ask` defaults to read-only; use `--write` only when explicitly authorized, and for non-blocking `--async` pass a real `--task` (never leave `--task -` waiting for absent stdin).
4. Close only a settled delegate after collecting its result: `node "$HD" close reviewer`. Never close failed startups, blocked/pending requests, or unconfirmed/working delegates.

## Safety

- Identity comes from real `agent start/get` (`result.agent` plus `agent_session`) and `pane process-info` (`result.process_info`); missing/mismatched identity or pane/cwd/session/foreground/PID changes fail closed. Pi trust/approval dialogs are detected even when idle: never send keys or answer prompts; stop immediately and tell the user what needs attention. If `agent start` succeeds without `agent_session` but matches the new pane, only probe for an obvious dialog (`approval_blocked`, `identity_verified: false`, `pane_id`) without adopting or auto-closing.
- Delimiters use a unique per-request tag in strict full-line start/end markers; prompt echo, old answers, missing/end-only/unclosed markers, truncated output, and working states are rejected. State is private metadata only (no task/prompt/output/session contents); locking is atomic and serializes write reservations.
- `readonly`/`write` are prompt-level hints only; the Herdr CLI environment allowlist is hygiene for subprocesses, not a sandbox, and does not isolate Pi launched in the Herdr server environment. Host/Pi permissions still govern what the child can do.
- Credential-leak incident warning: launching Pi in an environment containing credentials lets its shell read them, and prompt wording is not credential isolation. Use a credential-free isolated environment for untrusted delegation; do not pass secrets or unrelated environment data to the child or ask it to dump environment/credentials.
- `result_verified: false` means the answer was safely extracted, not that it is correct: manually review the candidate answer before relying on it. Parse JSON stdout and check `ok`, `status`, `reason`, `identity_verified`, and `requires_user`; exit status is nonzero when `ok` is false. If a run fails, times out without a stable answer, or is unconfirmed, leave it for user intervention rather than retrying a prompt blindly.

## Tests

```sh
node --test "$(node -e 'const p=require("node:path"),f=require("node:fs"); process.stdout.write(p.join(p.dirname(f.realpathSync(process.argv[1])),"test","herdr-delegate.test.mjs"))' "$SKILL_MD")"
```
