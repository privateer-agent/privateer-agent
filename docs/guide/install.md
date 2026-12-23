# Install, update and connect a model

[← Back to the README](../../README.md)

## Install

```bash
# The installer downloads a self-contained bundle. No Node needed.
curl -fsSL https://privateer.pro/install.sh | sh    # macOS / Linux
irm https://privateer.pro/install.ps1 | iex         # Windows (PowerShell)

# Or manage it with npm yourself (needs Node 22.19 or newer):
npm install -g privateer-agent
npx privateer-agent                                 # run without installing
```

**Requirements:** macOS (arm64 or x64), Linux (x64) or Windows (x64). The installers ship
a pinned Node runtime inside the bundle, so Node is only needed for the npm and npx route.

Update with **`privateer update`**, which re-runs the right installer for how you
installed. Check your version with `privateer --version`.

> **Windows:** the agent's command tool needs bash, which Windows doesn't ship. Install Git
> for Windows (or WSL) and Privateer finds it; the launcher checks at startup and tells you
> how to fix it if not. Override the choice with `shellPath` in
> `~/.privateer/agent/settings.json`. There are no Linux arm64 or Windows arm64 bundles yet;
> Windows on arm64 runs the x64 bundle under emulation.

Background-task logs go to `.pi/tasks` in your working directory. If that directory isn't
writable (Git Bash opened in `C:\Program Files\Git`, for example), they go to
`~/.privateer/agent/tasks/<project-id>/<run-id>` instead. That fallback changes only where
logs are written, not the working directory or what the agent may edit.

### Verify what you're about to run

Privateer runs shell commands and edits files, so it's fair to ask whether you can trust
the package. Before installing:

```bash
npm view privateer-agent dist.attestations   # npm provenance: a signed link from this
                                             # tarball to the commit and CI build behind it
npm audit signatures                         # verify registry signatures and provenance
```

After installing:

```bash
privateer verify        # is the install on this disk still the one we published?
```

`privateer verify` reports the install shape, whether this exact version is published with
a provenance attestation, whether any dependency drifted from its pinned version, and which
launch-time patches are applied. Inconclusive checks are reported as inconclusive, not as a
pass; `--offline` skips the ones that need the registry.

The package declares **no install scripts**, so nothing we publish runs at install time. A
few packages deep in the dependency tree do declare install hooks, and none are needed, so
the install we recommend and test is:

```bash
npm install -g privateer-agent --ignore-scripts
```

The `curl | sh` bundle skips the dependency tree entirely and checks a published SHA-256
before it unpacks anything. See [SECURITY.md](../../SECURITY.md) for the threat model and how to
report a vulnerability.

**From source:**

```bash
git clone https://github.com/privateer-agent/privateer-agent.git
cd privateer-agent
npm install
npm start
```

## Configure a provider

Privateer reads keys from environment variables, or you can `/login` to a Privateer account and skip
keys entirely. `/login keys` saves a provider key instead, and `/login subscription` signs in with a
Claude, ChatGPT or Copilot plan. One provider is enough:

```bash
export OPENROUTER_API_KEY=sk-or-...      # gateway to almost everything
export ANTHROPIC_API_KEY=sk-ant-...
export OPENAI_API_KEY=sk-...
export GEMINI_API_KEY=AIza...            # Google
export XAI_API_KEY=xai-...               # xAI (Grok)
export GROQ_API_KEY=gsk_...              # Groq
export DEEPSEEK_API_KEY=sk-...           # DeepSeek
export OLLAMA_BASE_URL=http://localhost:11434/v1   # local, keyless (optional: a running Ollama is found on its own)
export NEAR_AI_API_KEY=...               # verifiable TEE inference (cloud.near.ai)
export TINFOIL_API_KEY=...               # verifiable TEE inference (tinfoil.sh)
export PHALA_API_KEY=...                 # verifiable TEE inference (phala.com, formerly RedPill)
export VENICE_API_KEY=vapi_...           # no-retention inference
export PRIVATEER_API_KEY=sk-priv-...     # Privateer developer API (privateer.pro)
```

A running **Ollama** needs no setup at all: the models you've pulled (`ollama pull qwen3:4b`) appear
under `ollama/` in `/model`, found on loopback at startup (or wherever `OLLAMA_HOST` points).

> **Give Ollama room.** Ollama can load a model with a 4K context window, and the agent's own
> instructions don't fit in that, so the model loses the thread. Start it with at least 32K:
> `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`. `ollama ps` shows what a loaded model got. Very
> small models (4B and under) can chat, but they are unreliable at fixing code.

Pick a model with **`/model`**, which browses each provider's live catalog, or pass one as
`provider/model`: `openrouter/anthropic/claude-opus-5`, `ollama/qwen3-coder`,
`nearai/zai-org/GLM-5.1-FP8`. Any OpenAI-compatible server works as a custom provider with
just a base URL. Move the config home with `PRIVATEER_HOME`.

## Privateer account

Instead of bringing a key, run **`/login`**. Your browser opens an **Authorize this
terminal?** page on privateer.pro; check the code matches the one in your terminal and
click Authorize. Over SSH or on a headless machine, the terminal prints the link and code
to approve from the app instead (`PRIVATEER_NO_BROWSER=1` always does this). No password or
key ever touches the terminal. Inference is billed to your subscription and defaults to a
NEAR TEE model. `/logout` signs out; manage linked terminals from the app.

> **Only approve a code you generated yourself.** The code lets *this* terminal spend on
> your account. Approving a code someone sent you gives *them* a billed session on yours.
