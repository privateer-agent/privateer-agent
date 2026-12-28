# Extend it

[← Back to the README](../../README.md)

## Built on Pi

Privateer is a distribution of the [Pi](https://pi.dev) coding agent
(`@earendil-works/pi-coding-agent`). Pi provides the runtime, model routing, the TUI, MCP
and the extension, skill and prompt discovery, so **everything that works in Pi works
here**. Privateer adds a *moat* of extensions on top:

| Extension | What it adds |
|---|---|
| `privateer-gate` | the permission gate and the destructive-command filter |
| `privateer-context` | `PRIVATEER.md` project context and the `/init` command |
| `privateer-privacy` | `pi-privacy`: TEE attestation, ZDR routing and the on-device PII gate |
| `privateer-account` | billed inference on a Privateer account (`/login`, device flow) |
| `privateer-posture`, `privateer-tools` | the live attestation shield and Privateer's tool pack |
| `privateer-web` | `web_search` and `web_fetch`, on your account or your own provider |
| `rpiv-ask-user-question` | a structured questionnaire the agent puts to you instead of guessing |
| `privateer-codemode`, `pi-subagents` | how the model calls MCP tools, and bounded parallel sub-agents |

To add your own, drop an extension into `~/.privateer/agent/extensions/`, put a skill or
prompt beside it, or list an npm or git package under `packages` in
`~/.privateer/agent/settings.json`. Pi loads it on the next launch, next to Privateer's own.

**The safety floor can't be lowered from inside.** While the gate is loaded, its check on
destructive shell commands, secret exfiltration and plan-mode escapes sits above `bypass` mode
and the approval allowlist: those actions always come back to you. The one switch above it is
[no quarter](permissions.md#no-quarter-lower-the-moat-entirely), which only you can turn on.

## Context files: `PRIVATEER.md`

Give the agent standing knowledge about a project (conventions, common commands, domain
notes) with a **`PRIVATEER.md`** in the directory. It's loaded at the start of every turn and
added to the system prompt, the same way Pi loads `AGENTS.md` and `CLAUDE.md`. All three
names are recognized and every matching file is included.

**`/init`** scaffolds a starter file. The startup header's **Project** line shows the loaded
file, the extra files that also apply, and roughly what the context costs per turn.

Discovery starts at `~/.privateer/agent/PRIVATEER.md`, then walks every directory from the
filesystem root down to the current one, so a repo-root file covers every subdirectory and a
deeper file can refine it. `--no-context-files` (`-nc`) turns it off.

## Extend it

Everything here is a Pi extension loaded by discovery (see [Built on Pi](extending.md)), and
yours load the same way, gated like the rest.

- **MCP servers** through Pi's built-in support and codemode. See [Connectors (MCP)](connectors.md).
- **Sub-agents** (`pi-subagents`): delegate to bounded parallel agents. Children run as
  headless processes that **inherit the moat** and keep MCP, so their actions hit the same
  gate and their approvals reach your phone.
- **Routines:** tasks Harbor runs unattended. Ask the agent to schedule work and approve it once.
- **Workflows:** multi-step pipelines Harbor executes. See [Workflows](harbor.md#workflows).
- **Web tools** (`privateer-web`): `web_search` and `web_fetch`. Signed in, they run on your
  account with no key to manage; the search query is visible to Privateer, the pages and
  conversation aren't. Set your own provider with `/web-tools` (`rpiv-web-tools`, including
  self-hosted SearXNG) and it takes over. Unattended runs always use the account route, so a
  routine never holds a provider key it could be tricked into leaking.
- **Ask user question** (`rpiv-ask-user-question`): when a request is unclear, the agent asks
  a structured question with options, multi-select or free text, instead of guessing.
