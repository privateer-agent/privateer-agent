# Harbor, workflows and chat channels

[← Back to the README](../../README.md)

## Harbor: run it unattended

**Harbor** is a background service that runs scheduled routines and workflows and accepts
tasks from the app, with no terminal open.

```bash
privateer harbor install      # install as a login service
privateer harbor status       # installed? answering?
privateer harbor run          # or run it in the foreground
privateer harbor uninstall
```

It installs as a **launchd user agent** on macOS or a **`systemd --user` unit** on Linux, no
root needed. There's no Windows service yet; use `privateer harbor run`. Logs go to
`~/.privateer/harbor.log` on macOS and to `journalctl --user -u privateer-harbor` on Linux.

Everything Harbor does goes through the gate. Approvals surface in the app, and routines you
approved once run on schedule. Unattended runs are confined to their working directory and
can't read credential stores (`~/.ssh`, `~/.aws`, Privateer's own login), whatever tools
they're allowed.

**Chat channels** run beside it as their own service:

```bash
privateer channels install    # re-run after changing channels from the app
privateer channels status
privateer channels run
```

**On a VPS**, run both as a dedicated unprivileged user, never root: a routine allowed
`bash` has that user's full rights. Log in over SSH with `privateer` and `/login`. Nothing
needs an inbound port except WhatsApp's webhook. In a container without systemd, use
`privateer harbor run` under the container's restart policy.

## Workflows

A workflow is a **YAML pipeline**: typed steps (`agent`, `script`, `human_gate`), conditional
routes between them, and `{{ }}` templating to pass values along. A `human_gate` step pauses
the run until you answer, from your phone if you like.

The engine is the [`privateer-workflow`](https://www.npmjs.com/package/privateer-workflow)
package. You save, run and monitor workflows in the app, and Harbor executes them; there's no
`/workflow` command in the terminal yet. To schedule one, point a routine at it. Saving a
workflow with `script` steps needs your **account signature**, so the server can't inject one.

## Chat-app channels

Bridge the agent into **Telegram, Slack, Discord or WhatsApp** and hand it work from a group
chat. Each channel has:

- **Roles:** `admins` can approve actions; `members` are always read-only.
- **A posture:** `readonly`, `approve` (default) or `auto`.
- **A tool ceiling:** a per-channel allowlist the agent can't exceed, even in `auto`.

Configure channels in the app or in the `channels` block of `~/.privateer/config.json`;
changes apply on restart. Tokens set from the app are write-only, but they're stored in
plaintext in `config.json`. Every channel action is logged to `~/.privateer/channels-audit.log`.
