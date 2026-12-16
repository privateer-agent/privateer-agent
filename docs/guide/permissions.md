# Permissions

[← Back to the README](../../README.md)

| Mode | Behavior |
|---|---|
| `default` | ask before edits and shell commands |
| `acceptEdits` | auto-approve file edits; still ask for shell commands |
| `bypass` | no prompts, except that destructive commands and screen control still ask |
| `plan` | read-only; the agent presents a plan for you to approve |

Switch with **`/mode`**. Even in `bypass`, a destructive shell command
(`rm -rf`, a force-push to main, `curl … | sh`) or one that looks like it sends a secret over the
network stops and asks. When nobody is there to answer, as in `privateer -p`, it's refused. In the
other modes, protected files (`.env`, shell rc files) and anything outside the working directory
always ask too.

The check is a list of known-dangerous command shapes, not a sandbox. It catches accidents and
common injected commands; it doesn't make an untrusted repository safe to run in `bypass`.

## No quarter: lower the moat entirely

The one exception. **No quarter** turns the gate off for the **whole session**: every action
auto-approves, including destructive commands, access outside the working directory, and
protected files. Sub-agents started after it's on inherit it. Use it only for a directory
and a task you fully trust.

| | |
|---|---|
| **shift+tab** | toggle it mid-session; the agent then runs to the end instead of stopping at the next approval |
| `/no-quarter [on\|off]` | the typed equivalent |
| `privateer --no-quarter` | start a session with the moat already down |

It's never quiet: the flag prints a red warning, the toggle posts one to the transcript, and
the footer shows `⚑ no quarter, permission gate OFF` while it's on. An approval already on
screen still needs an answer, and a phone driving the terminal can't flip it (the app has
its own toggle for driven turns). A hard plan-mode deny still holds.

> shift+tab is Pi's default "cycle thinking level" key. Thinking level is still under
> `/settings`, or bind `app.thinking.cycle` to another key in
> `~/.privateer/agent/keybindings.json`.
