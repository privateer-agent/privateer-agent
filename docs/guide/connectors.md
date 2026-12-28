# Connectors (MCP)

[← Back to the README](../../README.md)

Privateer is an **MCP client**, built on Pi's own MCP support. Point it at a
[Model Context Protocol](https://modelcontextprotocol.io) server and its tools become agent
tools, gated like the built-ins.

| | |
|---|---|
| **Local (`stdio`)** | Privateer starts the server as a process on this machine. Nothing leaves except what that server sends. |
| **Remote (`http`)** | A streamable-HTTP endpoint someone else hosts, using OAuth (you authorize in a browser on this machine), a bearer token, or no auth. Whatever the agent sends it leaves your machine, which is why the app badges it "sends data to *host*". SSE-only endpoints aren't supported. |

## Add one

```
/connect                 add, enable, disable or remove connectors
/mcp                     Pi's status view: what connected, and sign-in for OAuth servers
privateer mcp list       the same from the shell (also: login, logout, add, remove)
```

`/connect` opens a catalog of 81 connectors (GitHub, GitLab, Slack, Notion, Linear, Atlassian,
Sentry, Stripe, Supabase, Figma, Gmail, Google Drive, PostgreSQL, Playwright,
Filesystem and more) plus a **Custom connector** for any stdio command or `https://` URL.
New tools are live in the session you're already in. The app and desktop app edit the same
config.

**Slack** takes one token. Open <https://api.privateer.pro/setup/slack>: Slack shows an app with
the permissions filled in. Press Create, install it to your workspace, and paste its User OAuth
Token (`xoxp-…`) into `/connect`. It reads and posts as you, and posting always asks first. Some
workspaces need an admin to approve the app.

> **Upgrading from 0.14?** OAuth connectors need signing in once more on the new MCP client.
> Run `/mcp` and sign each one back in.

## Google (Gmail, Calendar, Drive, Docs, Sheets, Slides)

These use Google's own MCP servers. Google doesn't let apps register themselves, so you create
the keys once, for your own account. One set of keys covers all six.

1. Open [Google Cloud's Personal mode](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true).
   Keep the type as **Desktop app** and "Use this client for an AI-powered agent" on.
2. Copy the client ID and client secret.
3. In `/connect`, pick Gmail (or another) and paste both. The other Google connectors reuse them.
4. Sign in: `/mcp login gmail`. Each connector has its own sign-in and asks only for its own access.

Docs, Sheets and Slides open a file by its link. Add Drive as well to find files by name.

Sending, replying to or forwarding an email, sharing a file, asking for access, replying to a
comment and deleting an event **always ask you first**, even in bypass mode, and show what will
be sent. A routine with nobody there to ask can't do them. Only `--no-quarter` (and the app's
no quarter switch) turns that off.

A Google connector added in 1.8 or earlier runs a local program instead (`uvx workspace-mcp`)
and keeps working. To switch, remove it and add it again.

## Config files

```
~/.privateer/agent/mcp-desktop.json   # source of truth: every connector, each with `enabled`
~/.privateer/agent/mcp.json           # generated for Pi from the file above
```

Don't edit `mcp.json` by hand; it's rewritten on every change (a file from an older
release is converted once at launch). Edit `mcp-desktop.json` or use `/connect`. Both live
in `~/.privateer`, so a connector you add in the terminal is also there for Harbor and the
desktop app.

## Tools and the gate

The model reaches MCP tools through **codemode**: it writes a short script that calls them.
Each call inside that script reaches the gate on its own as `mcp__<server>__<tool>`, so
**every MCP tool goes through the same permission gate as the built-ins**. Configuring a
server doesn't make its tools trusted. Codemode scripts can't run models with your keys.

A routine can carry a per-connector allow-list, so an unattended task can hold GitHub's
`create_issue` without holding all of MCP. A routine with no allow-list gets no MCP tools.

## Credentials

Connector secrets (env values, bearer tokens, `Authorization` headers) are stored in
**plaintext** in `mcp-desktop.json` and `mcp.json`, because the server needs the real
token. `/connect` masks the field while you type, but that's screen hygiene, not storage
protection. Guard those files like `~/.aws/credentials`.

From **the app**, secrets are write-only: listings show which names are set, never values,
and a value you type is sealed to the terminal's key before it leaves your phone.

A project's `.mcp.json` or `.pi/mcp.json` is a **protected path**: the agent can be asked to
edit one, but never silently.

> **Hosted harbors are OAuth-only by design**: no stdio processes and no stored tokens. In
> the current preview they carry no connectors at all.
