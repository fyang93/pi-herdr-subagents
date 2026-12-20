# Herdr delegation (archived stateful experiment)

This is a historical comparison, not the active [delegation skill](../../../../skills/herdr-delegation/README.md). Finish pending jobs with the version that issued their receipts.

A standalone Pi skill with a zero-dependency Node CLI. It delegates to live agents through **Herdr's own integrations**. It does not load this repository's extension, install integrations, read private transcripts or implement provider adapters. Keep the extension for automatic delivery, steering a busy child, profiles, usage reporting or resuming exited sessions.

For read-only investigations, a [native Herdr entry point](../../README.md) also worked without a helper in the four-way trial. It used more context and relies on the model for verification. A [batched read-only experiment](../../efficiency.md) also reduced time and token use versus the stateless prototype. The [current batched variant](../../dynamic.md) passes native arguments through without reading agent presets. Load only one of the identically named skills.

## Try it

Use Node 20+ and a local Herdr pane (tested with Herdr 0.9.5, Pi 1.10.0). Configure and authenticate the desired CLI first. Check `herdr integration status`; the Herdr integration names for `pi`, `claude`, `codex` and `agy` are respectively `pi`, `claude`, `codex` and `antigravity-cli`. This is an interface list, **not** a claim that all four passed online acceptance. See the [evaluation](../../../../docs/herdr-delegation-eval.md).

From the target project, point Pi at the complete skill directory, not just the Markdown:

```sh
skill=/absolute/path/to/experiments/delegation/stateful/herdr-delegation
pi --skill "$skill"
# In Pi: /skill:herdr-delegation Ask another Pi to check the failing test. Verify its answer.
```

Omit the flag in the next session to unload it. To use the CLI without a skill:

```sh
hd() { node "$skill/scripts/herdr-delegate.mjs" "$@"; }
hd --help
hd doctor
hd run --name reviewer --kind pi --async --task 'Read test.mjs and identify the failing assertion'
hd collect reviewer --timeout 60
# Only after result_candidate:
hd ask reviewer --task 'Which boundary does that cover?'
hd close reviewer
```

## Boundaries

- The helper checks caller context, Herdr session identity, foreground process and readiness before sending or closing. It only uses the current screen first; history may be truncated or move the viewport. A tagged answer is an untrusted candidate, not proof that work is correct. Review evidence, diffs and tests.
- `--async` does **not** trigger a callback. Poll `collect` after `waiting`. The timeout covers polling, with up to one second of extra subprocess budget for a final check; startup, caller checks and state locking are separate. If approval, identity or delivery is uncertain, stop for user review. Never resend just because a response is missing.
- Private temporary state holds metadata, not task or answer bodies. The single-writer reservation applies only within the same socket, parent pane, workspace, tab and cwd. Collection releases it without closing the agent. A failed startup before dispatch does not hold a write slot; `forget NAME` drops only that local record, never the pane. Ambiguous writes remain reserved. Review abandoned panes manually.
- **Not a sandbox.** Read-only is an instruction. The CLI limits its own subprocess environment, not the agent launched by Herdr. Both parent and child can read accessible credentials. Use an isolated environment with authentication outside the tools' reach. Never include secrets in tasks.

Offline: `node --test "$skill/test/herdr-delegate.test.mjs"`. The repository's `npm test` also checks discovery with Pi's actual skill loader.
