# pi-herdr-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono) inside [herdr](https://herdr.dev). Spawn a sub-agent, keep working, and get its result delivered back automatically. Each child gets its own background tab in the current workspace without changing your keyboard focus.

**Without the subagent extension:** use the [Herdr delegation skill](skills/herdr-delegation/README.md). It defaults to Pi, opens a separate background tab per agent, supports opt-in harnesses and verifies replies against native sessions. The installation and agent profiles below apply to the extension, not the skill.

## Install and requirements

```sh
pi install git:github.com/fyang93/pi-herdr-subagents
```

Requires **pi 1.5.0+**, **Node.js 22.19+**, and **herdr TUI 0.9+**. Start pi inside a herdr TUI pane (`herdr`, then `pi`).

The extension installs herdr's Pi integration on first use; restart the parent if prompted. Children load it explicitly, even when settings exclude it, using their config directory's copy or the default copy installed by herdr. Launch fails if the integration is unavailable because restart recovery needs its session reports. To install it manually, run `herdr integration install pi`.

## Tools

| Tool | Parameters | Behaviour |
| --- | --- | --- |
| `subagent` | See below | Spawn asynchronously; return when launched, deliver the result later |
| `subagent_message` | `name`, `message` (strings, required) | Steer a running child or resume a finished session |
| `subagents_list` | None | List available agent profiles |
| `ask_question` | `question` (non-empty string, required) | Child sessions only: ask the orchestrator and wait for its reply |

The `/subagent <agent> <task>` shortcut asks the parent model to make a `subagent` call.

### Spawning

Define your own profiles first, or explicitly install the [example agents](#example-agents). The following calls assume those profiles are installed.

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `agent` | string | required | Known, permitted agent profile |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name: one line, 1–64 characters, no control characters. Whitespace is trimmed; blank uses the agent name. Quotes and backslashes are allowed. Duplicates get suffixes (`scout-2`, …), shortening the base if needed; existing names remain addressable |
| `model` | string | profile's model, else Pi's parent model or the external CLI's default | Launch override. Pi inherits thinking if the profile omits it and restores model/thinking from its session on resume |
| `cwd` | string | profile's `cwd`, else caller's directory | Working directory; see [Role folders](#role-folders) |

### Messaging and resume

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

Address children **by their exact returned name**, not session id. Names persist after completion and across parent restarts. Child sessions appear as `subagent <name>` in Pi's `/resume` list.

- **Running:** multi-line messages reach the child regardless of pane moves, as a steer when busy or a new prompt when idle. The tool waits until Pi takes the message. If the child is exiting or leaves it unread, the tool waits for its result, then resumes with that message. Concurrent messages to the same child are processed in order; different children remain independent. Escape cancels a queued message before publication, or stops waiting for an already-published one; it never cancels supervision.
- **Finished:** resume is fire-and-forget, always autonomous, with the original name and a later result. Conversation, model and thinking come from Pi's saved session. The saved loadout restores identity, tool selection, spawn whitelist, cwd and config directory; the original profile file is not needed. A plain tool allowlist stays fixed; relative selectors or defaults use Pi's current defaults. Extensions come from current configuration.
- **Refused:** unknown name (the error lists known names), missing session, missing loadout snapshot, or a child still starting. A live child lost during a parent restart is adopted and steered, never started twice on the same transcript.

Name mappings live in `artifacts/<sessionId>/subagent-registry.json`; each nested spawner has its own registry. Unreadable or malformed registries are reported, never replaced with an empty one. Loadouts live in `<session>.loadout.json`; atomic replacement keeps the previous snapshot intact if a write fails.

### Questions

`ask_question` asks one freeform question per call when requirements are ambiguous or a decision matters. The parent is notified with the child's name and replies using `subagent_message`. The child stays open until answered; a mid-turn reply is absorbed into that turn. Parallel questions are independent, and multiple pending questions from one child arrive together in order. Input typed in its pane also answers them. Without a reply, the pane stays open until a human closes it.

## Agent profiles

Place `.md` files in project `.pi/agents/` or global `~/.pi/agent/agents/`. Discovery priority is **project > global**; matching names override global profiles. The extension ships examples, not automatically loaded roles.

```markdown
---
name: my-agent
description: Does something specific
model: ${SCOUT_MODEL}
thinking: medium
tools: "+codemode"
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| --- | --- | --- |
| `name` | string | Profile name used by `agent` |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Launch default; omitted inherits the parent's model for Pi, or uses the external CLI's default. `${NAME}` expands an environment variable, else one from the project's `.env`; `${NAME:-default}` uses `default` when it is missing or empty; otherwise missing or empty variables fail the launch. All missing names are reported together (deduplicated); `subagents_list` shows errors beside affected profiles without hiding the others |
| `thinking` | string | Shared effort profile: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; unsupported values are ignored. `${NAME}` and `${NAME:-default}` expand as for `model`, and the expanded value must be one of these levels or the launch fails. For Pi, applies with or without `model`; omitted inherits the parent's level on launch. For Claude Code, passes supported effort levels as `--effort` (not inherited). For Codex and agy, see their CLI-specific notes below |
| `tools` | string or string[] | Plain names (`read,bash,codemode`) are a strict allowlist; `+name`/`-name` selectors (`"+codemode -bash"` or `[+codemode, -bash]`) modify defaults in order and retain extension tools. Mixing forms (`read,-bash`) is rejected at spawn. Empty/omitted uses defaults. `ask_question` and permitted spawning tools are added automatically |
| `subagent_agents` | string | Comma-separated profiles the child may spawn. A non-empty list grants `subagent`, `subagent_message`, `subagents_list` and restricts targets; empty/omitted denies spawning. An agent cannot spawn its own profile, even if listed |
| `skills` | string | Comma-separated skill names (also `skill:`); all load with the first task, in one run |
| `session-mode` | string | `standalone` (default): fresh, unlinked session. `lineage-only`: fresh with `parentSession` linkage for discovery/fork UX, no copied turns. `fork`: copy the caller's active branch up to the assistant message making the spawn call, not an abandoned `/tree` branch |
| `system-prompt` | string | `append` or `replace`: body becomes the child's system identity. Append also includes the `APPEND_SYSTEM.md` Pi would discover: the role folder's when present, otherwise the global file. Omitted: prepend the body to the task instead. Pi and Claude only; agy and Codex always prepend the body to the first task |
| `auto-exit` | boolean | Shut down automatically after settled work; recommended for autonomous profiles. See below |
| `interactive` | boolean | Suppress blocked-dialog notifications when true; default is the inverse of `auto-exit`. Set explicitly to override |
| `cwd` | string | Default working directory; see [Role folders](#role-folders) |
| `disable-model-invocation` | boolean | Hide from `subagents_list`, but allow explicit spawning |
| `cli` | string | Omit for Pi; `claude` for [Claude Code](#claude-code-agents), `agy` or `codex` for [Antigravity or Codex](#antigravity-and-codex-agents) |
| `args` | string or string[] | Extra command-line arguments appended last to the child's launch and resume, for any `cli`. Each list item is one argument; a single string is one argument |

### Auto-exit

With `auto-exit: true`, write a final answer and stop; there is no done tool. Exit waits for automatic retries, compaction (including manual `/compact`) and queued continuations. The summary is the last assistant answer on the active branch, including earlier replies since the last user input when an extension started another run.

Submitted human or orchestrator input is more work and can finish normally. Escape/abort, an unsent editor draft, an unanswered `ask_question`, or unfinished child sub-agents keep the session open. A later submitted task can complete normally. Terminal provider errors exit only after settlement, not during transient retries.

### Claude Code agents

With `cli: claude`, the child runs `claude --dangerously-skip-permissions` in its pane as a herdr agent, with the task submitted as its first prompt. `model` takes Claude Code's names (`sonnet`, `opus`, `claude-sonnet-4-5`; an `anthropic/` prefix is dropped) and is never inherited from the parent; omitted uses Claude Code's default. `thinking` sets Claude Code's per-session effort using `--effort` and is not inherited; unsupported values are ignored during profile parsing. `system-prompt` passes the body with `--append-system-prompt-file` or `--system-prompt-file`. Claude Code loads its own settings, `CLAUDE.md`, skills and MCP servers from `cwd`; `tools`, `skills`, `subagent_agents` and `session-mode` do not apply, and the child has no `ask_question`.

Hooks from the extension's own Claude plugin (`--plugin-dir`, told the session through `PI_CLAUDE_HOOK_*` environment variables) hand Claude's final answer to the parent, leaving `--settings` free for the profile's `args`: with `auto-exit: true` at its first Stop, otherwise when the user leaves Claude. Escape leaves the turn unfinished and the pane open. `subagent_message` submits to a running child, which Claude queues during a turn, and resumes a finished one with `claude --resume`, keeping its session id. Usage stats are not reported.

Claude Code asks once to trust a folder and once to accept bypass-permissions mode. herdr TUI preflights readiness: a launch waiting at either dialog fails with a hint to run `claude --dangerously-skip-permissions` there once. Install its Claude integration (`herdr integration install claude`) so it reports the child's state and session. Claude Code and its hook runtime/shell must still be available on the host; the real-process smoke tests cover Pi, not Claude Code.

### Antigravity and Codex agents

Use `cli: agy` or `cli: codex` for a standalone, interactive TUI in its own Herdr tab. Each CLI uses its own model IDs, config, sandbox, and tool approvals; this extension does not bypass them. The profile body is prepended to the first task. Pi's `system-prompt`, `tools`, `skills`, `subagent_agents`, `session-mode`, `ask_question`, and usage statistics do not apply. `thinking` is a shared effort profile: Codex forwards `low`, `medium`, `high`, and `xhigh` as `model_reasoning_effort`; other levels are not forwarded. agy maps `low`, `medium`, `high`, `xhigh`, and `max` to its `--effort` flag. The model ID can also encode a tier (for example, `gemini-4-hydrogen-high`); when both are set, the profile passes the corresponding explicit effort to agy.

Setup on macOS/Linux:

- **Codex:** Install a recent `codex` with `--remote unix://PATH` support (tested on 0.163.0) and log in normally. No Herdr Codex integration, hook installation, or `/hooks` review is needed. The native TUI connects to a per-pane [Codex app-server](https://developers.openai.com/codex/app-server) over a private Unix socket. Pi observes that thread's completion events and reports its ID to Herdr. Existing trust and tool-approval settings are not changed: trusted hooks still work, and project config from untrusted folders is not loaded. If Codex shows its startup notice for untrusted hooks, the extension dismisses it without trusting any hooks. Tool approvals still happen in the TUI.
- **Antigravity:** Install and log into `agy` and complete its normal workspace trust prompts if needed (tested on 1.5.22). Herdr launches it with `--dangerously-skip-permissions`, which auto-approves tool permission requests; use only in trusted workspaces. No hook or Herdr integration setup is required. Pi uses a private per-launch `--log-file` to identify the exact native conversation and reports it to Herdr. Existing settings and hooks are not changed. If you previously installed this extension's result hooks, you can remove just the `pi-herdr-subagents` group from `~/.gemini/config/hooks.json`; new launches do not use it.

Copy the corresponding profile into `.pi/agents/` or your Pi config's `agents/`, then use `/subagent antigravity <task>` or `/subagent codex <task>` inside Pi.

With `auto-exit: true`, the final answer is returned and the pane closes at completion. For agy, Pi reads the identified conversation's transcript and waits for a settled Herdr status. agy's log and transcript formats are not stable APIs: if Pi cannot verify the session or final answer, it leaves the pane open rather than guessing. Codex reports completion over its app-server connection. Otherwise, Pi returns the latest completed answer when you quit the CLI, and the shell pane can remain open. `subagent_message` submits through Herdr while the child is live and reopens finished sessions by their exact native ID (`agy --conversation <id>` or `codex resume <id>`). Resumed work auto-exits. If Codex has not acknowledged a follow-up yet, Pi keeps the pane open and reports the submission as pending instead of sending it again.

To smoke-test the real Codex TUI, run `npm run test:codex` from a Herdr pane with Codex logged in. It makes real model calls; set `CODEX_E2E_MODEL` to override your default model.

## Example agents

Optional profiles live in [`examples/agents/`](examples/agents/). They are not discovered automatically. Review their models, tools and instructions before copying the profiles you want into project `.pi/agents/` or global `~/.pi/agent/agents/` (or `$PI_CODING_AGENT_DIR/agents/`). The worker example delegates to scout and researcher, so install those too if you retain its delegation policy.

From a checkout of this repository, to install them all into a project without overwriting existing profiles:

```sh
mkdir -p /path/to/project/.pi/agents
cp -n examples/agents/*.md /path/to/project/.pi/agents/
```

**Migration:** previously bundled roles are no longer automatically available for new tasks. Copy the desired examples into one of the directories above. Existing child sessions resume using their saved loadouts and do not require the original profile files.

| Agent | Model | Tools | Role |
| --- | --- | --- | --- |
| **scout** | `openai/gpt-5.6-luna` | `read,grep,find,ls,codemode` | Fast read-only codebase recon |
| **researcher** | `openai/gpt-5.6-luna` | Defaults − `edit`, `write` + `codemode` | Web research, synthesized into a sourced brief |
| **worker** | parent's current model | Defaults + `codemode` + spawning | General implementer; may spawn `scout` and `researcher` |
| **claude** | `opus` (Claude Code) | Claude Code's own | Self-driving investigation, experimentation and code exploration |
| **antigravity** | Antigravity's default | Antigravity's own | Focused workspace tasks |
| **codex** | Codex's default | Codex's own | Focused implementation, testing, or review |

All examples use `auto-exit: true`. Pi and Claude examples also use `system-prompt: append`.

## Role folders

`cwd` sets only the start directory. Pi loads its `AGENTS.md` and project `.pi/` resources (skills, extensions, settings, `APPEND_SYSTEM.md`). Children start with `--approve`, so they trust their folder without a dialog: point `cwd` only at folders whose project extensions you are willing to run. The config directory (`PI_CODING_AGENT_DIR`) stays the parent's, so global extensions and herdr's integration still load.

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

The tool's `cwd` is relative to the caller; frontmatter `cwd` is relative to the Pi config directory (`~/.pi/agent` by default). Use an absolute frontmatter path for a project folder.

To run several workers that edit the same repository in parallel, give each its own `git worktree` and pass it as `cwd`, so their changes do not collide.

A child that may spawn loads its parent's copy of this extension with `-e`. Another copy its folder installs, such as a worktree's project package, stays inert in that launch or resume, so the tools are registered once. A Pi started by hand in the child's folder loads its own copy as usual. Every copy that may load, the parent's and those the child's folders install, must include this behaviour: an older installed or cached copy still registers its tools and conflicts. Update the package with `pi update git:github.com/fyang93/pi-herdr-subagents` from each affected project directory; plain `pi update` updates Pi itself.

## Tool access and extensions

Tool restrictions are optional and **not a security sandbox**. `tools` becomes one `--tools` selection; required child tools use the same form. Without it, Pi's configured defaults apply even when spawning is allowed. Unknown allowlist names are ignored. `-name` removes a default tool, but extensions that register active tools (such as web or chat-push tools) remain available; use plain names to exclude them.

Every spawn, at every depth, must name a known profile. Top-level sessions may spawn any discoverable profile; children are limited to `subagent_agents` (enforced through `PI_SUBAGENT_ALLOWED`). Omitting `agent` cannot bypass this. Saved tool selection survives resume, but controls declarations, not extension initialization, hooks, background tasks or all indirect MCP access. Enable only extensions suitable for child processes.

Install tool packages normally, e.g. `pi install npm:pi-web-access`. Prefer modifiers for roles that should retain extension tools: `tools: -edit,-write,+codemode` keeps web tools available without listing each one; pi-web-access may expose `web_enable` first to activate them on demand. Use a plain allowlist when intentionally restricting tool declarations, as Scout does with `tools: read,grep,find,ls,codemode`. Do not list `ask_question`; this extension adds it automatically. Replace older sessions whose saved allowlist uses `web_fetch` with new sessions using `fetch_content`. The removed `registerToolExtension(name, path)` hook is replaced by enabling extensions in Pi settings.

Scout can discover native MCP tools with `tool_search` or codemode's `searchTools()` / `describeNamespace()`, then call directly or via codemode (including batches). Configure servers in `~/.pi/agent/mcp.json` or trusted project `.pi/mcp.json`; children connect according to that configuration and tool exposure (`direct`, `deferred`, `codemode`). No `mcp`/`mcpScript` adapter is needed. Read-only profile instructions do not enforce MCP permissions; restrict server operations separately.

New sidecars (loadout, identity, registry, questions, inbox and markers) use `0600`, new directories `0700`; existing paths are not chmodded. This protects local files, not tool access or the provider's copy of a prompt.

## How it works

- **Presentation:** each child gets its own background tab in the parent's current workspace. Existing panes are never split or rearranged, and focus stays put. The former `PI_SUBAGENT_MIN_COLUMNS` / `PI_SUBAGENT_MIN_ROWS` settings are no longer used.
- **Status:** a widget shows each child's elapsed time, profile, state and last tool; herdr's sidebar shows working, idle, blocked or done. Tracking follows pane moves.
- **Attention:** an autonomous child blocked at a dialog or interrupted with Escape notifies the parent once and stays open; `subagent_message` continues it.
- **Completion:** the result is the child's final answer on its active branch, with usage stats. A provider error or an answer cut off at the output limit is reported as a failure with any partial answer. The pane closes, then the result goes to the parent: it starts a run when the parent is idle; during a run, results, questions and notices that arrive meanwhile enter the next model call together, and the parent answers them before its run ends (your own queued messages are unaffected). A child that vanishes without reporting is marked interrupted; herdr TUI panes stay open.
- **Failures:** startup errors include the pane's recent output. An autonomous task that starts no run within 30 seconds (e.g. missing model credentials) fails instead of hanging.
- **Shutdown:** parent exit, `/reload`, `/new`, `/resume` and `/fork` close the owned panes of running children. Finished children can still be resumed by name.

Child tools widgets toggle with `Ctrl+Alt+O`; completion messages expand with `Ctrl+O`.

## Development

```sh
npm ci --ignore-scripts
npm test              # type-check, module boundaries and isolated regression tests
npm run test:runtime  # local Pi 1.5.0, localhost simulated model
npm run test:e2e      # separate private herdr TUI server; POSIX fixture
```

Linux CI runs `npm test` and the simulated-model runtime suite. Runtime TUI tests require util-linux `script`; RPC and TUI cases verify natural auto-exit. See the [architecture guide](docs/architecture.md) for module ownership and dependency rules, and the [convergence log](docs/refactor-progress.md) for decisions still open.

## Acknowledgements

Based on [Amos Blomqvist's tmux fork](https://github.com/amosblomqvist/pi-interactive-subagents) of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). The original introduced the subagent architecture; supervision was inspired by [RepoPrompt](https://repoprompt.com/). This fork supports herdr TUI.

## License

MIT
