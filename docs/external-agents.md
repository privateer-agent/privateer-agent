# Outside agents: drive Claude Code, Codex, Cursor, Antigravity CLI and others from the app

`privateer external <agent>` starts another vendor's coding agent on this computer and puts
it on the relay as one terminal, so you can drive it from the Privateer app on your phone,
the web or the desktop app: send prompts, watch it work, and answer its approvals.

```sh
privateer external claude            # Claude Code, in the current folder
privateer external antigravity --cwd ~/src/app
privateer external codex --label "Codex on the laptop"
privateer external claude -- --model sonnet   # args after -- go to the agent
privateer external list              # every agent, and which are installed here
privateer external add amp --name Amp -- amp-acp   # your own (any ACP agent)
```

## Which agents

`src/external/catalog.ts` holds the list. Three kinds:

| | Agents | How they run |
|---|---|---|
| **Built in** | Claude Code, Antigravity CLI, OpenClaw, Pi | each with its own driver or setup (below) |
| **Preset** | Codex, GitHub Copilot, Cursor, OpenCode, goose, Qwen Code, Kiro CLI, Cline, Hermes Agent | the generic ACP driver, with the command line the vendor documents (taken from the ACP registry, `cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, December 2026) |
| **Yours** | anything that speaks the Agent Client Protocol over stdio | the generic ACP driver, with the command line you gave |

Presets are listed whether or not they are installed; `privateer external list` and the app
say which are, and a missing one's error says how to install it.

| Preset | Id (aliases) | Runs |
|---|---|---|
| Codex | `codex` (`codex-acp`) | `codex-acp` (OpenAI's ACP adapter: `npm i -g @agentclientprotocol/codex-acp`) |
| GitHub Copilot | `copilot` (`github-copilot`) | `copilot --acp` |
| Cursor | `cursor` (`cursor-agent`) | `cursor-agent acp` |
| OpenCode | `opencode` | `opencode acp` |
| goose | `goose` | `goose acp` |
| Qwen Code | `qwen-code` (`qwen`) | `qwen --acp` |
| Kiro CLI | `kiro` (`kiro-cli`) | `kiro-cli acp` |
| Cline | `cline` | `cline --acp` |
| Hermes Agent | `hermes` (`hermes-agent`, `nous-hermes`) | `hermes acp`, always in its `default` mode (below) |

## Adding your own (a custom harness)

```sh
privateer external add <id> [--name <name>] [--env KEY=VALUE]... -- <command> [args...]
privateer external remove <id>
```

The command line is whatever puts the agent in ACP mode over stdio (`amp-acp`, `vibe-acp`,
`my-agent --acp`, `npx -y some-acp-adapter`). It is kept in
`~/.privateer/external-agents.json` (mode 0600, written atomically):

```json
{ "agents": [ { "id": "amp", "name": "Amp", "command": "amp-acp", "args": [], "env": { "AMP_X": "1" } } ] }
```

- **Ids** are lowercase letters, digits and dashes, at most 24, and can't be a built-in's,
  a preset's, one of their aliases, or a subcommand (`list`, `add`, …). The id is part of
  the termId (`ext-<id>-<uuid>`).
- **env** is set on top of your own environment. `PRIVATEER_*` is refused: Privateer's own
  variables never reach an outside agent, and a custom one can't be the way round that.
- A file that doesn't parse reads as no custom agents (`list` says why), and `add` refuses
  to write over it.
- **Only this computer can define one.** The app can start a custom agent by its id (the
  same signed `task_spawn`), but nothing arriving over the relay can add one or change its
  command line, or a phone could run any program on the machine. The app is told ids,
  names and whether each is installed, never a command line or an environment.
- In the app a custom agent is marked as an outside agent like any other, with a generic
  glyph instead of a vendor's logo.

| Option | |
|---|---|
| `--cwd <dir>` | the folder the agent works in (default: the current folder) |
| `--bin <path>` | the agent's executable (default: found on `PATH`) |
| `--label <name>` | the name shown in the app (default: the agent's name) |
| `--setup` | OpenClaw only: add the locked-down `privateer` agent (see below) and exit |
| `-- <args>` | passed to the agent as-is |

It needs this computer signed in to Privateer (`/login`) and Remote access on
(`/remote-access`, or the desktop app's switch). Ctrl+C, or ending the session from the app,
stops the agent. Stopping ends everything the agent started too: each agent runs in its own process
group, and stop closes stdin, then sends SIGTERM and finally SIGKILL to the whole group
(`src/external/processTree.ts`; `taskkill /T /F` on Windows).

The app is shown the session's history whenever it attaches: the host records what passed
through it (prompts, text, tool calls) and sends it as a full transcript snapshot
(`src/external/transcript.ts`, in memory, last 200 entries), so opening the agent again shows
the conversation rather than an empty session.

### Picking it up on another device

An agent started on one device (phone, web, desktop) can be driven from any other device
signed in to the same account. Its row is in that device's side nav (the desktop lists the
agents on its own computer). The relay lets one device drive at a time. Opening the agent on
a second device, or sending to it there, takes it over (treeview `services/harborBrain.ts`
`takeOverOnce`). The device it was taken from is told in its chat ("Pi · on another device")
and stops showing the agent's approvals. Sending from there takes it back. A chat this device
already drives the agent from catches up first: turns the agent had on the other device are
added to the chat before the new message (`utils/agentTranscript.ts` `turnsMissedByChat`).
Approvals go to whichever device holds it. A turn running when another device takes over
keeps running on the agent, and the device it was taken from ends its turn with a note
saying so (not an error). Not yet handled: the device that took over doesn't follow a turn
already in flight. Its chat shows that prompt as unanswered (with a Retry that would send it
again) until the turn ends and the chat is opened again, which then adds the answer.
Checked end to end for every built-in, preset and a custom agent by treeview
`client/e2e/cross-surface/web-cross-device.mjs`.

## Starting one from the app

A machine running the Local Harbor can start one without a terminal: in the chat's harbor
menu (*Or start an outside agent*) or on the spawn sheet (Agents → a machine → spawn). The
app asks first, naming the agent and the machine and saying it is outside Privateer's
privacy, then sends an ordinary account-signed `task_spawn` carrying `agent: <kind>`. The
`agent` key is part of what is signed, only when present, so an old frame still verifies and
nobody can drop or swap it in transit (`tests/taskSpawn.test.ts`). The harbor starts it with
`startExternalAgent` in-process (`src/harbor/index.ts` `spawnExternal`) and answers
`task_spawned` like any live spawn.

- **Environment.** A harbor runs under launchd/systemd with a bare environment, so the agent
  gets your login shell's instead (`userShellEnv.ts`: `$SHELL -ilc`, read between markers with
  `env -0`, 10s timeout, cached a minute; a fallback PATH with the usual install folders if
  the shell fails). That is how `claude` or `agy` in `~/.local/bin` is found.
  A missing agent's error says to install it on that computer, not to pass `--bin`.
- **Which agents.** On attach the harbor sends an `outside_agents` frame: every agent from
  the catalog with `installed` (found on the login-shell PATH a spawn would use), its source
  and install hint (`catalog.ts listAgentsForApp`; the app can re-ask with
  `outside_agents_list`). The chat's harbor menu lists the installed ones; the spawn sheet
  lists all, the missing ones dimmed with their install hint. A harbor older than the frame
  says nothing, and the app offers the four built-ins as before. Not sent by hosted Harbor.
- **A message into a running turn** joins it (Claude Code folds it in between two steps).
  The transcript marks it `midTurn`, because the app otherwise reads a prompt as the end of
  the turn before it and reports "finished without writing a reply" while the agent works.
  A person's message to a busy Claude Code also carries `MID_TURN_NOTE` (host.ts), which asks
  for a short answer first: left alone it often carries on without one.
- **Lifetime** (`src/remote/spawnLifetime.ts`, Privateer agents too). People close the app
  while an agent works and come back later, so one that was opened or given work is never
  stopped while a turn runs or someone is attached. It is stopped after 6 hours unused with
  nobody attached (30 minutes on a hosted Harbor), or after 3 minutes if nobody ever opened
  it and it was given nothing. Time the computer spent asleep doesn't count. An approval or
  a question asked while the app is closed waits just as long, with a push, instead of being
  answered "no". `context.keepsRunning` tells the app not to replace a Privateer agent for
  its age (before 1.3.0 they were stopped 30 minutes after they started). Its closing answer is sealed to the account's
  outbox, like any spawn's result.
- **First prompt.** A task given at spawn is sent when the app first attaches. A chat that
  switches to an outside agent does not send it the chat so far: that would hand the
  conversation to another vendor's model unasked.

## Not signed in to its own vendor

An agent can be installed and still unable to work: Antigravity never signed in with Google,
Codex with no ChatGPT login, OpenClaw never onboarded. Signing in opens a browser or asks
questions in a terminal, so it is never done from a phone. `src/external/signIn.ts` does
three things about it:

- **Checks.** When the harbor lists its agents (`listAgentsForAppWithSignIn`), each installed
  one is checked against what its CLI leaves when signed in: an API-key variable in the login
  shell, a credentials file that exists (never read), a config setting, or for Claude Code its
  own `claude auth status --json`. The answer is `ok`, `needed` or `unknown`, and only
  `needed` reaches the app (`signIn: "needed"`, with `signInHint`, the vendor's sign-in command
  as typed). Hermes is `needed` only with no provider key, no `auth.json`, no `.env` and no
  provider in its `config.yaml` (under `HERMES_HOME`, else `~/.hermes`). Anything a check can't see (keychain storage, OpenCode's free models, Copilot,
  Cursor, Kiro, Cline, a custom harness) is `unknown` and shows as ready: a wrong "needs
  sign-in" is the worse mistake.
- **Marks failures.** A start that fails on the login (an ACP agent refusing `session/new`)
  sends `task_spawn_error` with `signIn: <kind>`; a turn that fails on it ("Not logged in ·
  Please run /login", an expired token: `looksLikeSignInError`) carries `signIn` on its
  `error` event, with a hint. The app turns either into its sign-in dialog instead of only
  Retry.
- **Signs in.** `privateer external login <agent>` runs the vendor's own sign-in in the
  terminal (`claude auth login`, `agy acp --login`, `codex login`, `opencode auth login`, `goose
  configure`, `hermes model`, `openclaw onboard`, …), then checks it took. The desktop app's **Sign in**
  button opens a terminal running the same command (`treeview/desktop/src/main/harnessSignIn.mjs`,
  which decides the command from the agent's id; the page only sends the id).

From a phone, the dialog offers **Remind me on <machine>**: the app sends
`harness_sign_in_request {kind}` (unsigned: it runs nothing), the harbor files
`~/.privateer/external/sign-in/<kind>.json` (once a minute per agent) and answers
`harness_sign_in_ack {filed, desktop}`, `desktop` meaning the Privateer desktop app there is
polling (it touches `sign-in/.desktop` every 3s). That app asks "Sign in to <agent>?" with
Sign in and Not now, also for requests filed while it was closed.

## Attachments

Files sent from the app are written to a private folder (`mkdtemp`, mode 0700) made for the
session and removed when it ends. The folder is added to the gate's allowed roots, so a read
there doesn't ask, and the prompt gets a line naming each file's path. Antigravity's file tools
only read inside its workspace without asking, so it is started with `--add-dir <folder>`.

Files go the other way too. An agent started from the app (or by another agent) gets
`send_file_to_app` beside the "Privateer agents" tools (`src/fleet/`: the MCP server for
Claude Code and ACP agents, the extension for outside Pi). A call goes over harbor.sock to the
fleet, which hands the path to that agent's own bridge (`sendFileFromDisk`, the same code as
Privateer's `send_file_to_client`), so the file lands in the chat of whoever has that agent
open: images inline, anything else as a chip, 50 MB at most on desktop and web, 10 MB on phones and older apps. With nobody attached it refuses
instead of sending into nothing. The gate words it as a write ("Send notes.pdf to the
Privateer app"), flagged when the file is outside the folder or is a credential. The MCP
server's instructions also tell the agent it is talking to the person through the app. Without
that line, Claude Code told the person it was "in a plain terminal" and couldn't reach the app.
Not covered: agents started with `privateer external …` in a terminal (no harbor, so no fleet
socket). Antigravity loads MCP tools lazily: its system prompt names each server's tools,
and the model calls them through one `call_mcp_tool {ServerName, ToolName, Arguments}`. Agy
marks that call `execute`, so the gate view (`acpGateView`) names it `<server>/<tool>` rather
than showing it as a shell command.

## Giving an agent Copilot

An outside agent can't use your screen through Privateer itself. It can start a Privateer
agent that can, and direct it: ask Claude Code to "use Copilot to fill in that form", and it
calls `start_agents` with `copilot` (`together`, `hands_off` or `guide`), then
`message_agent` for each next step, `list_agents` with `wait` to read what happened, and
`stop_agents` to turn Copilot off.

- **You are asked first**, by the desktop app, on that computer's own screen, with the agent
  and its first instruction named. Nobody answering within five minutes is a no. "Don't ask
  again" there, or *Let agents start Copilot without asking* in Settings, Security, turns the
  question off. An agent that asks about its own tool calls (Claude Code, Pi) asks about the
  start as well.
- **It needs** the Privateer desktop app open on that computer, Screen control on, and the
  system's permissions for it. One Copilot runs at a time.
- **Copilot's own rules hold**: you come first on the mouse and keyboard, paying, deleting
  for good and passwords wait for you, and Esc twice stops it. Once you close it, the agent
  that started it can't direct it any more. Its other tools ask in the app as usual, and
  nothing the directing agent says counts as an answer. *Bypass permissions* for Copilot
  applies here too if you turned it on.
- **What leaves**: the outside agent never gets the screen, but it reads Copilot's written
  answers, which can describe what is on it, and passes them to its own vendor's model.
- **Not covered**: agents started with `privateer external …` in a terminal, and OpenClaw,
  which don't get the "Privateer agents" tools.

How it runs: the harbor hands the request to the desktop app over the line the app holds open
(`src/harbor/desktopLink.ts`, `agent-open` / `agent-message` / `agent-stop`, with `report`s
coming back). The app asks, opens the agent and runs Copilot (treeview
`desktop/src/main/copilotFromAgent.mjs`). An older desktop app is never handed one.

## The desktop tray

Each running host writes `~/.privateer/external/<termId>.json` (`presence.ts`: pid, kind,
label, folder, who started it, whether someone is driving it, whether a turn is running) and
removes it on exit. The desktop app polls that folder every 3s (`desktop/src/main/
outsideAgents.mjs`): while one is running the tray icon carries a dot, the tooltip counts
them, and the menu lists each under *Outside agents · not covered by Privateer privacy* with
a submenu saying where it was started and a **Stop**. Stop writes `<termId>.stop`, which the
host polls for every 2s. A record whose process is gone (killed with SIGKILL) is skipped.

## What the app shows

An outside agent is marked as one everywhere it appears, before the first prompt:

- **Agents**: its own tile with the vendor's logo, and *Outside agent · not covered by
  Privateer privacy*.
- **Chat** (where Drive opens on the phone and the web): the agent's logo and name in the
  composer, in the warning colour; tapping it gives the full sentence. The chat's harbor
  pill carries the logo too when the agent's machine has no harbor of its own.
- **Session screen**: a strip under the header with the logo, on every screenful.

The app knows from the terminal id (`ext-<kind>-<uuid>`) alone, so the mark is there before
the session's first context frame arrives. The frame then carries `external: {kind, name}`.

## Switching the agent's model and effort

In a chat driving an outside agent, the model chip lists **the agent's own models**, not
Privateer's, plus the effort levels of the model in use and the agent's commands. The host
sends them as an `agent_controls` frame (and a `commands` frame) on attach and whenever
they change. A pick comes back as `/model <id>` or `/effort <level>`, which the host
answers through the agent's own switch instead of passing it on as text:

| Agent | Models | Effort |
|---|---|---|
| Claude Code | initialize's `models` → `set_model` control request | `apply_flag_settings {effortLevel}`; `get_settings` reports what applied |
| Pi | `get_available_models` → `set_model {provider, modelId}` | `set_thinking_level` (levels from the model's `reasoning` / `thinkingLevelMap`) |
| ACP agents | a `model` config option → `session/set_config_option`, else `models` → `session/set_model` | a `thought_level` config option |

An ACP agent's `mode` option is never offered: which mode a session runs in is
`chooseSafeMode`'s decision alone. `/model` or `/effort` typed with no argument opens the
choices as a sheet. An agent that offers no choice keeps its own `/model`, if it has one.

## What Privateer does and doesn't cover

The agent calls **its own model provider, under its own settings and account**. None of
Privateer's privacy protections reach what it sends: no PII gate, no ZDR routing, no TEE.
The app says so on every surface above, and the terminal says so when it starts. Prompts
travel to it over the relay like any terminal's do.

The agent is started with your own environment, captured before Privateer reads its `.env`
and with every `PRIVATEER_*` variable removed, so it never inherits Privateer's keys.

## Approvals, per agent

Approvals go to whoever is driving from the app. With nobody attached they are denied, and
there is no local prompt, because this process has no keyboard user to ask.

| Agent | Runs | What asks you |
|---|---|---|
| **Pi** | `pi --mode rpc` with a small gate extension loaded into it (`piGateExtension.ts`); Privateer's bundled Pi if none is on `PATH` | **Every tool call**, through Privateer's own rules: reads and searches inside the folder run, anything else asks |
| **Claude Code** | your `claude`, over its stream-json control protocol (the one the Agent SDK speaks) | **Every tool call**, through Privateer's rules, via a `PreToolUse` hook set to block if the hook fails. A `claude` too old to promise that is refused (*update it with `claude update`*) |
| **OpenClaw** | `openclaw acp --session agent:privateer:…` against your running gateway, once `--setup` has run; otherwise your default agent | **After `--setup`: every shell command**, and the tools that write, message, browse or spawn are off (see below). **Without it: whatever your OpenClaw settings ask, which out of the box is nothing** |
| **Antigravity CLI** | `agy acp --disable-telemetry --add-dir <attachments>`, then `session/set_mode default` | **Shell commands, file writes and edits, web fetches and MCP tools**, as its Default mode asks; reading in the folder runs without asking, and so (agy 1.5.30) does writing in the OS temp folder (`$TMPDIR`). Default mode is forced (`startMode`; the start fails if agy won't take it), so an `auto` or `accept-edits` setting for your own terminal use doesn't carry over. Allow rules in your own `~/.gemini/antigravity-cli/settings.json` still apply. Antigravity replaced Gemini CLI, which stopped serving personal accounts on 2026-06-18; `gemini` and `gemini-cli` start it |
| **Hermes Agent** | `hermes acp`, then `session/set_mode default`; `HERMES_YOLO_MODE` and its unattended-session variables (`HERMES_SESSION_*`, `HERMES_CRON*`, `HERMES_INTERACTIVE`, `HERMES_RPC_*`) are removed from its environment (`hermes.ts`) | **File edits** (its Default mode, forced like Antigravity's; its `accept_edits` and `dont_ask` modes allow them unasked), and **only the shell commands and code it judges dangerous** (`rm -rf`, system files, `curl … \| sh`), as its `approvals.mode` in `~/.hermes/config.yaml` says: `manual` (its default) asks those, `smart` lets its own model approve the low-risk ones, `off` asks none. Ordinary commands, web search, browsing and its sub-agents run without asking: ACP gives Hermes no mode that asks for every command. The note shown when you attach says which of these applies (`hermesGateNote`). It writes nothing under `/private/var` (macOS's temp folder) with its file tools, and keeps its own memory (`state.db`) and the skills it writes in `~/.hermes` |
| **Presets and your own** | the catalog's command line | **Whatever the agent's own settings ask about.** What it asks comes to you; what it doesn't ask about runs. A session that opens in a mode that asks nothing (yolo, bypass, full access…) is switched to the agent's asking mode first (see below) |

### No-ask modes

An ACP agent reports its session modes in `session/new`. If the current one acts without
asking (`yolo`, `bypassPermissions`, `full-access`, `auto-approve`, `never-ask`, …, by id or
name), the driver sends `session/set_mode` to the first of `default`, `ask`, `normal`,
`manual`, `suggest`, `read-only` the agent offers, and the person driving is told it was
changed (`acpClient.ts chooseSafeMode`). An agent that refuses the switch isn't started.
One that offers no asking mode starts, and the notice says plainly that nothing it does
will come to you. A mode that asks (Codex's `auto`, Claude's `acceptEdits`) is left alone.
This only catches what the agent reports as its mode: a custom command line that turns
approvals off with a flag of its own is the person's choice, made at this computer.

### OpenClaw's locked-down agent

OpenClaw's stock settings run shell commands without asking (`tools.exec` security `full`,
ask `off`, and an `askFallback` of `full`), so driving the default agent from a phone would
mean an agent that acts with no approvals at all. `privateer external openclaw --setup`
(`openclawAgent.ts`) adds a second agent, `privateer`, beside yours:

- `agents.list` gains `{id: "privateer", tools: {profile: "coding", allow: [...], deny:
  [...], exec: {security: "allowlist", ask: "always", strictInlineEval: true}}}` with its own
  workspace. Allowed: read, exec, process, web search/fetch, memory reads, image, status,
  plan. Denied: write, edit, apply_patch, message, cron, gateway, sessions and subagents,
  browser, canvas, media generation, tts, code_execution.
- `exec-approvals.json` gains `agents.privateer: {security: "allowlist", ask: "always",
  askFallback: "deny"}`, so a question nobody can answer is a no.
- If `agents.list` was empty, `{id: "main", default: true}` is written first, so your
  default agent stays the default.

Both files are backed up first (a timestamped copy beside each), the config change is
dry-run, and the result is read back and checked. Your own agents, the global exec policy
and your channels are untouched. Each start checks the agent is still locked down and falls
back to your default agent, with a notice saying so, if it isn't.

### OpenClaw's gateway waiting on an approval

The ACP bridge connects to your gateway as this computer's OpenClaw identity
(`~/.openclaw/identity/device.json`). If that identity was paired with less than a session
needs (only `operator.read`, say), the gateway files a scope-upgrade request and refuses the
bridge ("scope upgrade pending approval"). A start that fails this way says so in plain words
and is marked like a missing sign-in (`signInAction: "approve"`): the list shows **Needs
approval**, and Sign in (desktop button, Remind me from the phone, `privateer external login
openclaw`) opens a terminal running `openclawApprove.mjs`: it shows this computer's newest
waiting request from OpenClaw's state files, asks, and on a yes approves it with OpenClaw's own
`approveDevicePairing` (what its CLI's local fallback calls), never another device's request.
It does not use `openclaw devices approve <id>`: every OpenClaw CLI command connects as this
same identity and replaces the waiting request first, so that command answers "unknown
requestId" here (OpenClaw 2026.5.28). If a later OpenClaw moves the function, the approver says
so and points to `openclaw dashboard`, which approves as a different device. Nothing is
approved without the person at this computer answering.

For OpenClaw and Antigravity CLI the terminal prints the limit at start and the app shows it as a
notice when you attach. An approval is always answered *once*: Privateer never picks an
agent's "always allow" option, so one yes from a phone can't turn into a standing rule.

Hermes Agent needs a model provider set up first: run `hermes model` (or `privateer external
login hermes`) once in a terminal. A start without one fails with "No LLM provider configured",
which the app treats as a missing sign-in. Hermes's ACP and MCP parts are optional pieces of its
install: without ACP, `hermes acp` won't start (`hermes acp --check` says so); without MCP, it
runs but doesn't get the "Privateer agents" tools or `send_file_to_app`.

Antigravity CLI has to be signed in first: run `agy acp --login` (or `privateer external
login antigravity`) once in a terminal on this computer. Signing in opens a browser, which
can't happen from a phone, so a start without it fails with "Authentication required" and
the app offers Sign in instead of starting the sign-in.

## How it works

```
app (phone / web / desktop) ⇄ relay ⇄ RelayClient ⇄ RemoteBridge ⇄ host ⇄ driver ⇄ the agent
```

Everything from `RemoteBridge` outward is the path a Privateer terminal already uses, so the
app drives an outside agent with the screens it already has. A phone closing mid-turn fails
open approvals closed, as it does for Privateer's own agent.

| File | |
|---|---|
| `src/cli/externalCli.ts` | the command: arguments, `list`, `add`, `remove` |
| `src/external/catalog.ts` | which agents exist: built-ins, presets, custom ones (read, checked, saved), aliases, PATH lookup, the list the app is sent |
| `src/external/host.ts` | one agent on the relay: registers `ext-<kind>-<uuid>`, sends the context frame and commands, runs the gate, settles turns |
| `src/external/types.ts` | `ExternalDriver` (start, prompt, abort, stop) |
| `src/external/gate.ts` | `makeExternalApprover`: the same `decideToolCall` Privateer's own tools go through; fails closed on any error |
| `src/external/piRpc.ts`, `piGateExtension.ts` | Pi over its RPC mode |
| `src/external/claudeCode.ts` | Claude Code over stream-json: `initialize` with the hook, `hook_callback` / `can_use_tool` answers, interrupt, queued messages |
| `src/external/acpClient.ts` | a generic ACP client (OpenClaw, Antigravity CLI, presets, custom agents) and the no-ask mode switch. Hand-rolled because the bundled ACP library rejects newer update types |

Every driven turn ends in exactly one terminal event (`finish`, `aborted` or `error`), which
is what lets the app's turn state settle whatever the agent does.

### Adding another agent

A person adds an ACP agent for themselves with `privateer external add`. To ship one as a
preset, add it to `PRESETS` in `catalog.ts` (id, name, command, ACP arguments, aliases,
install hint); nothing else on this side. Anything that doesn't speak ACP needs a driver
beside `piRpc.ts`/`claudeCode.ts` and a `driver` kind. For the app, add its logo to
`treeview/client/assets/agents/` (an 84×84 white rounded chip, like
`config/providerLogos.ts`; marks come from `@lobehub/icons-static-png`, MIT) and to
`config/agentLogos.ts`. An unknown kind still works and gets the generic glyph.

## Tests

None of these call a paid model. Each agent is a fake that speaks its protocol:

| | |
|---|---|
| `tests/externalPiRpc.test.ts` | Pi's RPC mode and the gate extension |
| `tests/externalClaudeCode.test.ts` + `fixtures/fake-claude-stream.mjs` | the control protocol, including the gate for each tool kind |
| `tests/externalAcp.test.ts` + `fixtures/fake-acp-agent.mjs` | ACP: permissions, never-always, a call announced only by its approval, an approval asked under a new id for an announced call (OpenClaw), cancel, sign-in refusal, the child's environment, a custom agent's env, the no-ask mode switch (switched, refused, stuck) |
| `tests/externalCatalog.test.ts` | the catalog: presets, aliases, custom-agent checks, the 0600 file, a broken file, and that the app's list carries no command line or env |
| `tests/relayContext.test.ts` | the `outside_agents` frame's shape and bounds, and `outside_agents_list` |
| `tests/externalHost.test.ts` | the login-shell environment, attachments, the OpenClaw config merge and lock-down check, presence records and the stop file |
| `tests/externalHermes.test.ts` | Hermes: the preset and its forced mode, the environment it gets, `approvals.mode` read from its config, the note per setting |
| `tests/externalSignIn.test.ts` | the sign-in checks per agent (needed only when sure), Claude Code's status answer, the app's list, sign-in commands, the error matcher, sign-in requests |
| `treeview/desktop/scripts/check-harness-sign-in.mjs` | the terminal script: quoting, exit status, self-removal, per platform; malformed ids refused |
| `treeview/client/e2e/cross-surface/web-harness-sign-in.mjs` | end to end, web client and an isolated desktop app: the row, the dialog, Remind me, the desktop's question, Start anyway failing into the dialog |
| `tests/taskSpawn.test.ts` | a spawn carrying `agent` is signed, and the agent can't be dropped or swapped |
| `treeview/desktop/scripts/check-tray-menu.mjs` | the tray's outside-agent block, the dot, Stop, and reading presence records |
| `treeview/client/e2e/specs/external-agents.spec.ts` | the app: logos (a preset's, and a custom agent's glyph) and the outside-agent line in the hub, the chat and the session screen |
| `treeview/client/config/outsideAgents.test.ts` | the app's reading of the `outside_agents` frame (standalone, command in its header) |

To try a real agent end to end without spending anything, point it at a local fake model
server: `ANTHROPIC_BASE_URL` with an isolated `CLAUDE_CONFIG_DIR` for Claude Code,
`GOOGLE_GEMINI_BASE_URL` + `GEMINI_API_KEY` with an isolated `GEMINI_CLI_HOME` for Gemini
CLI, an isolated gateway (`OPENCLAW_STATE_DIR`, its own port, a fake OpenAI-compatible
provider) for OpenClaw, never your everyday one, and an isolated `HERMES_HOME` whose
`config.yaml` names a `custom` provider at the fake server for Hermes. `scripts/check-external-real.ts`
does this for each agent; `--only hermes --hermes-bin <path>` runs Hermes from a copy that isn't
on `PATH` (9/9 against hermes-agent 0.19.0 with its `acp` and `mcp` parts, 2026-12-13, including a
plain command that runs unasked and an `rm -rf` that asks).
