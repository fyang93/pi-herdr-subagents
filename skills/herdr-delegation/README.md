# Delegation in Herdr

The validated path is local Linux with Herdr 0.9.5, its official Pi integration and Pi 1.10.0. Other platforms and non-Pi readers are experimental. No subagent extension, build, daemon of our own or agent profiles. The launcher prefers Bun; only if absent does it use Node.js 22.19+. Start with a configured Pi and persistent local sessions. Check `herdr integration status`.

```sh
skill=/absolute/path/to/skills/herdr-delegation
pi --skill "$skill"
# Or call from any local parent in Herdr, from the target project:
hd() { "$skill/scripts/herdr-delegate" "$@"; }
hd --help
hd batch --label 'Parser review' 'Check the parser' --label Coverage 'Review test coverage' -- --tools read --no-mcp
hd run --label 'Fix regression' --task 'Fix the failing case and run the tests' --keep
hd ask "$receipt" --task 'Check the diff'   # use the last live receipt
```

The complete skill directory is portable. To enable discovery by compatible hosts, place it under `.agents/skills/` or a supported skill directory. Do not load two copies. No automatic installation. Delegation is optional; tasks can include writes. Review changes and isolate credentials. The helper is **not a sandbox** and cannot police standalone shell commands or native tools' own settings.

Use a short public `--label` per task, in input order (up to 48 characters, no secrets). Labels can repeat. They never replace agent IDs or enter prompts. Without labels, tabs use the explicit Pi name or harness name, numbered in batches. The helper never derives titles from task text.

## Pi jobs

Each new agent gets a separate background tab in the parent's workspace. Existing tabs keep their layout and focus. Follow-ups reuse the same agent. Cleanup targets only the agent's pane, not other panes you add to its tab. Batch tasks share launch options and results follow input order. After `--`, Pi accepts tools, thinking, prompt and selected discovery options; use the wrapper's `--model` for model selection. Keep Herdr integration and persistence enabled. Ordinary Pi tasks go through unchanged. If the first non-whitespace character is `!`, `/` or `-`, the helper adds `Task: ` to keep the input literal.

- For long jobs use `run --async`, `batch --async` or `ask RECEIPT --task TEXT --async`, then `collect RECEIPT ...` in the same parent pane and project directory. No callback. `pending` lists live Pi receipt hints (including kept jobs) and recoverable interrupted results. Pane metadata never authorizes an operation. `receipt_damaged` identifies a pane with an incomplete hint; valid siblings are still listed. An empty list does not prove nothing was sent: closing a pane or overwriting its metadata can lose the hint.
- On Linux, default synchronous Pi submissions also start a detached observer per task. It never submits work. If the dispatcher dies or its prompt times out, the observer waits up to one hour, revalidates the original Pi process and single completed turn, and closes only the unfocused child pane. A busy, blocked, changed or uncertain pane may remain. No observer for `--async` or `--keep`; collecting async jobs remains the caller’s responsibility.
- After interruption use `pending`, then `collect RECEIPT` from the same parent pane, parent session (when reported), socket and project directory. A `recovered: true` entry is a read-only result, not a live agent for follow-ups. Recovery stores private pointers under `~/.herdr-delegation/`, not prompts or replies. Collection rechecks the native JSONL and removes the pointer after output. A lost close acknowledgement can yield a valid answer with `cleanup: unconfirmed`. If the original parent is gone, the local owner can inspect the native sessions via the pointers; a new pane cannot claim them.
- Confirmed, unfocused Pi panes close after collection unless you specify `--keep`. Follow up using `ask RECEIPT --task TEXT [--keep]` or `close RECEIPT`. A follow-up supersedes the previous receipt. Finish old jobs with the version that issued their receipts.
- Overlapping helper operations on one Pi pane return `pane_busy`. On Linux the kernel releases the guard when the caller dies. Other platforms are experimental: a crashed process can leave a filesystem socket. Never force-close to clear a busy or unknown state.
- Herdr 0.9.5 cannot close conditionally on focus. A focus change between the last check and close can race; use `--keep` if someone may take over.
- `result_candidate` confirms transport, not correctness. Verify the work. On `unconfirmed` inspect identity, receipt and pane; do not automatically resend, approve dialogs or close uncertain work. A failing batch still returns successful siblings. If cleanup is unconfirmed, the answer and the cleanup status are separate.

## Permissions by conversation

Ask: “Configure allowed delegation models for this project. Show the diff before saving.” The [setup guide](references/configure.md) is loaded only for configuration. `hd config` previews effective settings without calling a model.

- Global: `~/.agents/herdr-delegation.json`
- Project: `<git-root>/.agents/herdr-delegation.json` (current directory outside Git)

```json
{"harnesses":{"pi":{"models":["provider/a","provider/b"]},"codex":{}}}
```

Replace example IDs. No configuration means only Pi on its native default. A project harness list replaces the global list. An omitted model list inherits the global one or permits only the native default. A single allowed ID is selected automatically; multiple IDs require `--model ID`. Old alias maps are not accepted. Project additions require explicit approval tied to the root and file hash. Models, tools and costs outside the helper remain subject to the harness and operating system.

## Experimental targets (opt-in)

Use `hd run --kind codex --label 'Test review' --task 'Inspect tests'` only if enabled. All non-Pi readers are experimental; pin and check the CLI version before relying on them. Non-Pi built-ins support synchronous run/batch, not Pi options or follow-ups. A fixed bootstrap runs the native CLI in the new tab’s root pane, which exits with the job. Machine output identifies the fresh session; text is read from its persistent records, never from the screen. Missing confirmation is not success.

| Target | Reply source |
|---|---|
| Pi | Herdr-reported JSONL, only the new turn |
| Claude Code | Fresh session UUID and project JSONL |
| Codex | Thread ID and corresponding local rollout |
| OpenCode | Session ID and native export from its database |
| Antigravity CLI (`agy`) | `conversation_id` and matching `transcript_full.jsonl` |

For Google use `hd run --kind agy --task 'Inspect tests'` after authorizing `agy`, not `gemini`. The helper checks `agy login --status` without starting login. The helper checks the workspace and newly created conversation ID against a private per-launch log. Only the transcript supplies the answer. An explicit model must match the ID persisted by Antigravity. OpenCode batches initialize the native database once before dispatch to avoid a first-run SQLite lock.

Checks used real Herdr and CLIs. With mock providers, Claude Code, Codex, OpenCode and Antigravity each ran two simultaneous tasks in three fresh environments (24/24 matched, only the parent pane remained). Separate live single-turn checks returned the expected native-session answers for Codex 0.178.0, OpenCode 1.19.6 and Antigravity CLI 1.6.1. Claude Code correctly reported an authentication failure on 2.1.351 and a weekly limit on 2.1.353 after reauthentication. A completed 2.1.334 session passed offline replay; a successful live Claude answer is still unverified. The helper distinguishes a recorded Claude 401 (`claude_auth_failed`) from a 429 (`claude_rate_limited`) without exposing provider messages.

A later live Antigravity check hit HTTP 429. The additional launch-log check passed with the real CLI and a local provider; the updated path is not yet confirmed with a successful live turn.

Non-Pi jobs share a two-minute limit across the native commands for each task. Unlike Pi, they have no recovery receipt after the caller is killed. An interruption before the child claims the request can leave a private temporary directory or an idle pane. Do not automatically resend.

These checks do not validate long-running agent work or every provider. Session layouts vary by version. The 8 MiB read limit can reject large turns or transcripts. Other authorized harnesses have [native guidance](references/native.md), not a generic command runner.

[Evaluation](../../experiments/delegation/README.md) · [Archived stateful helper](../../experiments/delegation/stateful/herdr-delegation/README.md)
