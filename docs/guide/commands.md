# Commands

[← Back to the README](../../README.md)

| Command | What it does |
|---|---|
| `/model` · `/models` | switch model; `/models` is a searchable picker with TEE/ZDR shields |
| `/mode` | switch permission mode |
| `/no-quarter` | turn the gate off for this session (**shift+tab**) |
| `/verify` | fetch and check the TEE attestation for the current model |
| `/login` · `/logout` | sign in with a Privateer account, a subscription (Claude, ChatGPT, Copilot…) or a provider API key; `/login keys`, `/login subscription` or `/login <provider>` go straight there / log out |
| `/remote-access` | let the app drive this terminal (off by default) |
| `/connect` · `/mcp` | manage MCP connectors / see what connected and sign in |
| `/speak` · `/talk` | read answers aloud / voice input (**alt+t** is push-to-talk) |
| `/mood` | pick a voice mood, or `/mood save <name>` to keep your current setup |
| `/fresh` | replace this agent with a new process and stop everything it started (`/resume` still reaches the old session) |
| `/usage` | this session's context size, cache share, tokens and estimated cost; `/usage on` keeps them in the footer (off by default) |
| `/extensions` | list loaded Pi extensions |
| `/web-tools` | point web search and fetch at your own provider |
| `/init` | scaffold a starter `PRIVATEER.md` |
| `/desktop` | open the [desktop app](app.md#desktop-app) |
| `/update` · `/privateer` | update to the latest release / account status and posture |

Shell commands:

| Command | What it does |
|---|---|
| `privateer` | start the interactive agent |
| `privateer update` · `privateer --version` | update / show the version |
| `privateer verify` | check this install against what was published |
| `privateer auth status` | is this machine logged in? |
| `privateer harbor …` · `privateer channels …` | manage the background services |
| `privateer mcp list\|login\|logout\|add\|remove` | manage MCP servers from the shell |
| `privateer acp` | serve the agent to an ACP host ([`docs/acp.md`](../acp.md)) |
| `privateer external <agent>` | drive Claude Code, Codex, Cursor, Antigravity CLI, … or your own ACP agent from the app; `list`, `add`, `remove` ([`docs/external-agents.md`](../external-agents.md)) |
| `privateer fresh [n]` | swap a running terminal's agent from another terminal, even a stuck one |
| `privateer -p "…"` | one-shot run ([spending flags](scripting.md#one-shot-runs--p-and-spending)) |
| `privateer --private` | tools only on a verified-private model, never the network ([details](scripting.md#hand-off-sensitive-work)) |
| `privateer --no-quarter` | start with the gate off |
