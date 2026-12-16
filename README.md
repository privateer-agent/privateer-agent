<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/readme/logo-dark.png" />
    <img src="brand/privateer_logo.png" alt="Privateer logo: an anchor with a padlock" height="120" />
  </picture>
</p>

<h1 align="center">Privateer</h1>

<p align="center">
  <strong>The private AI agent for your terminal.</strong><br />
  Say what you want. It does the work, asks before it acts, and shows you how private each model is.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/privateer-agent"><img src="https://img.shields.io/npm/v/privateer-agent?color=3B6BFF" alt="npm version" /></a>
  <a href="https://github.com/privateer-agent/privateer-agent/releases"><img src="https://img.shields.io/badge/what's%20new-releases-3B6BFF" alt="Releases" /></a>
  <img src="https://img.shields.io/badge/macOS%20·%20Linux%20·%20Windows-0d2a60" alt="macOS, Linux and Windows" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0d2a60" alt="MIT License" /></a>
</p>

<p align="center">
  <img src="brand/demo.gif" alt="A terminal session. Privateer is asked to fix a failing test. It asks before running a command, shows the one-line change to orbit.py, asks again, then runs the tests, which pass." width="820" />
</p>

<p align="center">
  <a href="#start-in-a-minute">Start</a> ·
  <a href="#see-what-it-does">See what it does</a> ·
  <a href="#works-with">Works with</a> ·
  <a href="#guides">Guides</a> ·
  <a href="https://cdn.jsdelivr.net/gh/privateer-agent/privateer-agent@v1.1.2/brand/readme/tour.mp4">Watch the 2-minute tour</a>
</p>

## Start in a minute

**1. Install it.** No Node or other setup needed.

```bash
curl -fsSL https://privateer.pro/install.sh | sh     # macOS, Linux
irm https://privateer.pro/install.ps1 | iex          # Windows (PowerShell)
```

**2. Open it in a project.**

```bash
cd my-project
privateer
```

**3. Connect a model.** Type `/login` and pick one:

| | You need | Good for |
|---|---|---|
| **Privateer account** | a sign-up, approved in your browser. Free to start, no card | 300+ models on one account, no keys to manage |
| **A plan you already pay for** | a Claude, ChatGPT or Copilot subscription | using what you have |
| **An API key** | a key from OpenRouter, Anthropic, OpenAI, Google and others | paying the provider directly |
| **A model on your computer** | [Ollama](https://ollama.com) running, no login at all | nothing leaving your machine ([give it enough context](docs/guide/install.md#configure-a-provider)) |

Then say what you want, in plain words:

```
The tests are failing. Find the bug, fix it, and run them again.
```

That's all there is to learn. `/` lists every command, `@` adds a file, and `Esc` stops it.

<sub>Prefer npm? <code>npx privateer-agent</code> runs it without installing (Node 22.19 or newer). On Windows you also need <a href="docs/guide/install.md">Git for Windows</a>.</sub>

## See what it does

These are real sessions. The waits are shortened, and the machine's user name and folder are replaced.

### Switch models in the middle of a chat

Type `/models`, search, press Enter. The conversation carries on. Every model shows how private it is **before** you pick it, and the shield under the prompt shows it while you work.

<p align="center">
  <img src="brand/readme/models.gif" alt="A chat starts on DeepSeek, marked zero data retention by policy. The user opens the model picker, chooses GLM 5.3, and the shield changes to Verified TEE. The next question is answered in the same chat." width="820" />
</p>

### Drive it from your phone

Your computer does the work. You send the prompt and tap **Allow** from anywhere. Run `/remote-access` in a session to switch it on; it's off until you do.

It isn't only for Privateer. Start **Claude Code, Codex, Cursor, Copilot** and [nine more](docs/external-agents.md) the same way:

```bash
privateer external claude
```

<p align="center">
  <img src="brand/readme/phone.gif" alt="On a phone, the user starts Claude Code on their computer, writes that the tests are failing, approves each command with a tap, and gets the fix." width="820" />
</p>

<sub>Outside agents use their own model and account, so Privateer's privacy protections don't cover what you send them. The app says so wherever one appears. Get the app on <a href="https://privateer.pro">iOS, Android, the web and desktop</a>.</sub>

### Hand it the files your other agents shouldn't read

Customer exports, payroll, anything under NDA. With `--private`, files are only shown to a model that Privateer has verified runs in a secure enclave, or one on your own machine. On any other model it refuses, and nothing is opened.

```bash
privateer -p --private --model privateer/tinfoil/glm-5-3 \
  "Count the customers per country in customers/export.csv. Reply with only the table."
```

<p align="center">
  <img src="brand/readme/private.gif" alt="The command returns a table of customers per country. Run again on a model that can't be verified, Privateer refuses every tool call and says the file was never opened." width="780" />
</p>

Claude Code or Codex can run that command themselves, so they get the answer without opening the file. [How to set that up →](docs/private-handoff.md)

### Stay in charge

Privateer asks before it edits a file or runs a command. Tired of approving? `/mode bypass` lets it get on with things, and a command like `rm -rf` **still** stops and asks.

<p align="center">
  <img src="brand/readme/safety.gif" alt="In bypass mode, ls runs without asking. rm -rf build stops for approval. The user picks Deny, and nothing is deleted." width="820" />
</p>

| `/mode` | What it does without asking |
|---|---|
| `default` | reads files in your project |
| `acceptEdits` | also edits them |
| `bypass` | also runs commands, except destructive ones |
| `plan` | only reads, then shows you a plan to approve |

There's one switch that turns every question off, [no quarter](docs/guide/permissions.md#no-quarter-lower-the-moat-entirely). It's loud about it, and it's for things you can afford to lose.

## What the shield means

Most tools ask you to trust a privacy policy. Privateer tells you which kind of promise you're getting:

| Shield | What it means |
|---|---|
| **On-device** | The model runs on your machine. The prompt never leaves it. |
| **Verified TEE** | The model runs in a locked-down enclave its host can't see into. Privateer checked the hardware's proof itself, and `/verify` shows it to you. |
| **ZDR** | Zero data retention: the provider agrees to keep nothing. A promise, not a proof. |
| **Standard** | The provider handles it under its normal terms. |

**What our own server sees:** with your own key, nothing. With a Privateer account, prompts to `tinfoil/*` and `phala/*` models are encrypted on your machine to the enclave, so our server passes them on without being able to read them. Prompts to every other model go through our server readable, on their way to the provider.

Before a prompt goes to a model that isn't verified or local, Privateer also looks for emails, phone numbers, card numbers and similar, on your machine, and offers to hide them. It's a safety net, not a guarantee. [More on privacy →](docs/guide/privacy.md)

## There's more when you need it

| | |
|---|---|
| **[Work while you're away](docs/guide/harbor.md)** | Schedule tasks, run multi-step workflows, or let a Telegram, Slack, Discord or WhatsApp group ask it for things. |
| **[Connect your tools](docs/guide/connectors.md)** | `/connect` adds GitHub, Notion, Linear, Slack, Figma and 65 more, or any MCP server. Every call still goes through the gate. |
| **[Talk to it](docs/guide/voice-and-windows.md)** | `Alt+T` to speak, `/speak on` to hear the answers. |
| **[Make images, video and sound](docs/media-generation.md)** | Ask for a clip or a narration. The files land in your project. Needs a Privateer account. |
| **[Use it from your editor or scripts](docs/guide/scripting.md)** | Works in Zed over ACP, and `privateer -p "…"` answers once and exits. |
| **[Teach it your project](docs/guide/extending.md#context-files-privateermd)** | `/init` writes a `PRIVATEER.md` it reads every time. `AGENTS.md` and `CLAUDE.md` work too. |
| **[Split up big jobs](docs/guide/extending.md)** | Sub-agents work in parallel, under the same rules. |

## Works with

**Models:** Anthropic, OpenAI, Google, xAI, OpenRouter, Groq, Mistral, DeepSeek, Qwen, Z.ai, Moonshot, MiniMax, Cerebras, Together, Fireworks, Venice, NEAR AI, Tinfoil, Ollama, and any OpenAI-compatible server such as LM Studio, vLLM or llama.cpp.

**Agents you can drive from the app:** Claude Code, Codex, GitHub Copilot, Cursor, Antigravity CLI, OpenCode, OpenClaw, Pi, goose, Qwen Code, Kiro CLI, Cline, Hermes Agent, and [any ACP agent you add](docs/external-agents.md).

**Computers:** macOS (Apple silicon and Intel), Linux (x64), Windows (x64).

## Check it before you trust it

An agent that runs commands on your computer should be easy to check.

```bash
privateer verify                              # is this install the one we published?
npm view privateer-agent dist.attestations    # which commit and build it came from
```

The code is all here, under MIT. Nothing we publish runs at install time. [SECURITY.md](SECURITY.md) has the threat model, the known limits, and how to report a problem.

## Guides

| Guide | What's in it |
|---|---|
| [Install, update, connect a model](docs/guide/install.md) | every install route, provider keys, Ollama, verifying a download |
| [Privacy you can check](docs/guide/privacy.md) | enclaves, attestation, what our server sees, the personal-data check |
| [Permissions](docs/guide/permissions.md) | modes, what always asks, no quarter |
| [The Privateer app](docs/guide/app.md) | linking a terminal, what you can do from your phone, the desktop app |
| [Outside agents](docs/external-agents.md) | Claude Code, Codex, Cursor and the rest, and what each one asks about |
| [Harbor, workflows, chat channels](docs/guide/harbor.md) | scheduled and unattended work, running on a server |
| [Connectors](docs/guide/connectors.md) | adding MCP servers, where credentials are kept |
| [Scripts, editors, other agents](docs/guide/scripting.md) | one-shot runs, spending caps, ACP, private hand-off |
| [Voice and named terminals](docs/guide/voice-and-windows.md) | dictation, spoken answers, windows you can switch between |
| [Extend it](docs/guide/extending.md) | what's built on Pi, context files, your own extensions and skills |
| [Commands](docs/guide/commands.md) | the full list |

## Built on Pi

Privateer is a distribution of the [Pi](https://pi.dev) coding agent. Extensions, skills and commands made for Pi work here, and Privateer's own features are extensions you can read and change.

```bash
git clone https://github.com/privateer-agent/privateer-agent.git
cd privateer-agent && npm install
npm start            # run it from source
npm run typecheck && npm test
```

Found a bug or want something? [Open an issue](https://github.com/privateer-agent/privateer-agent/issues).

[MIT](LICENSE) © Patrick
