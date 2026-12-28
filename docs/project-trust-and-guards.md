# Folder trust, and guards for second agents

## Folder trust

A folder's `.privateer/` and `.pi/` can hold extensions, and Pi runs that code while the
session is being built. Pi's terminal asks first. Its SDK does not: `SettingsManager.create()`
trusts the folder by default.

So every host that builds a session (desktop, harbor, live tasks, channels, ACP, the REPL)
takes its settings from `folderSettings(cwd)` in `src/config/projectTrust.ts`. Until someone
says yes, the folder's files are left out and the session works without them.

| Host | When nobody has answered |
|---|---|
| Terminal | Pi's own question |
| Desktop | The window asks once per folder. A yes reloads an empty chat, or counts from the next chat |
| Agent started from the phone | Asks in the app. A yes counts from the next agent |
| Harbor, channels, ACP, an agent another agent started | Not loaded, with a line saying so |

The answer is in Pi's `trust.json` in the agent dir, shared by all of them; `/trust` in the
terminal changes it. A folder's own settings can't trust the folder.

## Guards for second agents

The permission gate and the privacy filter are extensions. An extension can start another
`AgentSession` (a side chat, a scheduled job), usually with no extensions, so that agent ran
commands unasked. Our Pi patch adds `pi.guardSessions(name, factory)`: a guard registered this
way is also loaded into every session started by an extension of that session, and by theirs.

- The parent is found by async context (`extensionScope` in Pi's `loader.js`), set on every
  way into extension code, so with several windows open the right one is asked.
- If no parent can be found, the session does not start.
- A session that brings its own guard of the same name keeps it.

It does **not** contain the extension itself. Its code runs with the person's full access and
can start any process. Only what its agents do is asked about.

On a Pi upgrade: `tests/sessionGuards.test.ts` and `tests/projectTrust.test.ts` fail if either
one is lost.
