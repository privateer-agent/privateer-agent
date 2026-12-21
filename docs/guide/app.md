# The Privateer app

[← Back to the README](../../README.md)

The same account drives Privateer from **iOS, Android, [the web](https://privateer.pro) and
desktop**. The terminal is where the work happens; the app is its remote control and
settings screen.

## Link a terminal

1. Run **`privateer`**, then **`/login`**, and approve the code in your browser or in the app
   under **Link a terminal**. The app pins the terminal's public key on first link.
2. Turn on **`/remote-access`** (off by default). The terminal shows as **Online** in the app.

## What you can do from the app

| | |
|---|---|
| **Drive a session** | Send prompts, watch output stream, and **Allow or Deny** each action, including ones from sub-agents |
| **Spawn an agent** | Start a one-shot task on Harbor: *background* (headless, read-only, result sealed to your outbox) or *live* (a fresh session you drive) |
| **Routines** | Create, edit, pause, run and delete scheduled tasks |
| **Workflows** | List, run and monitor workflows; answer `human_gate` steps |
| **MCP connectors** | Add, edit and enable servers; credentials are sealed to the terminal and write-only |
| **Channels** | Configure Telegram, Slack, Discord and WhatsApp: admins, members, posture, tool ceiling, model |
| **Extensions and skills** | Install Pi extensions from the catalog; create, edit and run `SKILL.md` skills |

Changes that carry secrets or executable content (MCP credentials, bot tokens, workflows
with `script` steps) are **sealed to the terminal's key and signed by your account**, so the
relay forwards them blind and can't read or forge them. The relay keeps nothing, carries no
API keys, and output is truncated and run through a secret redactor before it leaves.

## Drive your other agents too

**`privateer external <agent>`** puts another coding agent on the relay, so you can drive
it from the app like a Privateer terminal: **Claude Code, Antigravity CLI, OpenClaw and Pi**, the
presets **Codex, GitHub Copilot, Cursor, OpenCode, goose, Qwen Code, Kiro CLI, Cline and Hermes Agent**,
or **your own**: any agent that speaks the Agent Client Protocol.

```sh
privateer external claude     # or: codex, cursor, copilot, opencode, antigravity, …
privateer external list       # which are installed on this computer
privateer external login antigravity   # sign an agent in to its own vendor, here
privateer external add amp --name Amp -- amp-acp   # add your own harness
privateer external openclaw --setup   # once: an OpenClaw agent that asks before every shell command
```

You can also start one from the app on a machine running the Local Harbor, attach files
to it, and see and stop it from the desktop app's tray. With the desktop app open, it can
also start Copilot on that computer and direct it, once you agree on its screen
([how](../external-agents.md#giving-an-agent-copilot)).

The app marks it everywhere with the vendor's logo and *Outside agent · not covered by
Privateer privacy*: the agent uses its own model and settings, so none of Privateer's
privacy protections reach what it sends. Its approvals come to you in the app; how much
each agent asks about differs (Claude Code and Pi: every tool call). Details: [`docs/external-agents.md`](../external-agents.md).

## Desktop app

The desktop app hosts the agent **in-process** over loopback IPC: no relay, no network hop,
works offline. It reads the same `~/.privateer` home, so it shares your login, model config
and MCP catalog. It supports multiple windows, each with its own subset of connectors.

Download for [macOS (Apple silicon)](https://privateer.pro/download/mac),
[macOS (Intel)](https://privateer.pro/download/mac-intel),
[Windows](https://privateer.pro/download/windows) or
[Linux](https://privateer.pro/download/linux). Once installed, **`/desktop`** opens it.
It hosts its own session, so pick your folder from **File ▸ Spawn Privateer at…** and it
starts with this terminal's model and connectors.

The macOS app is signed and notarized. Routines and channels belong to Harbor, not the desktop app.
