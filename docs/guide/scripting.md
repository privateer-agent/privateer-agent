# Scripts, editors and other agents

[← Back to the README](../../README.md)

## Hand off sensitive work

Your coding agent's context goes to its provider. When a task touches files that shouldn't
(patient records, a customer export, payroll), the agent can hand that part to Privateer:

```bash
privateer -p --private --model privateer/tinfoil/gemma4-31b \
  "Read customers/export.csv. Reply with the number of customers per country. No row-level data."
```

The calling agent passes file *names*. Privateer reads the files locally, reasons over them
on a verified-private model, and prints only the answer. `--private` makes that a guarantee:

- **No file reaches an unverified model.** Before every tool call the model must be
  `tee-verified` (an enclave quote Privateer checked itself) or `local`.
- **Nothing leaves through a tool.** Web, MCP, media, uploads and network shell commands
  (`curl`, `ssh`, `git push`) are refused.
- **Nothing lifts it.** It sits above permission modes and approvals, `--no-quarter`
  included, and sub-agents inherit it.
- **The caller sees only the answer.** `--private --mode json`, which would stream file
  contents, is refused.

The reply is the one channel left, so ask for aggregates, yes/no answers or summaries, and
have Privateer write details to a file. Setup for Claude Code and other agents, prompt
patterns and the limits are in [`docs/private-handoff.md`](../private-handoff.md).

## ACP: drive it from Buzz, Zed or your own program

Privateer speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP v1 over
stdio). An ACP host such as [Buzz](https://buzz.xyz) or [Zed](https://zed.dev) can run
`privateer acp` and drive it: prompts stream back, tool activity shows live, and the model
picker labels TEE-backed models **confidential (TEE)**.

**The host draws the UI; authority stays on your machine.**

- Privateer's own gate classifies every action. ACP only delivers the prompt.
- The **tool ceiling** comes from your local config and defaults to **read-only** (`read`,
  `grep`, `find`, `ls`). The host can't widen it.
- File access is **confined to one root**; anything outside is refused.
- Anything ambiguous (unreachable host, cancelled dialog, aborted turn) resolves to **deny**.
- "Allow for this session" dies with the session, and dangerous shell never becomes
  standing permission.

Zed `settings.json`:

```json
{ "agent_servers": { "Privateer": { "command": "privateer", "args": ["acp"] } } }
```

**Buzz currently auto-approves permission prompts**, so under Buzz the tool ceiling is the
control, which is why it defaults to read-only. Driving Privateer from your own program
works the same way: every approval arrives as a `session/request_permission` call. Setup,
wire format and a minimal client are in [`docs/acp.md`](../acp.md). Set `"private": true`
in the `acp` block to hand it data your program shouldn't see.

## One-shot runs (`-p`) and spending

`privateer -p "…"` has no screen, so anything that needs approval is **denied**, including
every billed media tool. Two flags change that for one invocation only; nothing is saved and
no environment variable can turn them on.

```bash
# pre-approve named billed tools, capped by calls and/or estimated dollars
privateer -p --allow-spend generate_video --max-calls 1 --max-spend 1.00 "make a 6s intro clip"

# or approve on your phone; unanswered approvals are denied after the timeout
privateer -p --approve-in-app --approval-timeout 300 "make a 6s intro clip"
```

`--max-spend` is checked before each call against the server's estimate for that call
(`media_capabilities` shows the same prices). A call that can't be priced is refused.

Piped input is waited for, however long the pipe stays silent
(`pytest | privateer -p "why did this fail?"`). If a program starts Privateer with stdin
open and never writes to it, a run that already has a prompt continues after 3 seconds.
Scripts with nothing to send can skip the wait with `< /dev/null`.

Before a one-shot run that used tools ends, Privateer asks the model to check its result
against what actually happened and to open its final message with anything it invented,
could not verify or lost. That is one extra model call; `PRIVATEER_FINAL_AUDIT=0` turns it
off. If the provider goes silent mid-run, the request is resent up to twice before the run
stops with an error.

## Commands that never end

A shell command the model starts without a `timeout` is stopped after 10 minutes, and the
model is told so and carries on. `PRIVATEER_COMMAND_TIMEOUT` sets another limit in seconds;
`0` turns it off.
