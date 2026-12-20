// The pieces around an outside agent that aren't a driver: the shell environment a
// harbor spawn inherits, files from the app, the locked-down OpenClaw agent, and the
// presence records the desktop tray reads. No agent, relay or network.
//
//   node --import tsx --test tests/externalHost.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const HOME = mkdtempSync(join(tmpdir(), "privateer-exthost-"));
process.env.PRIVATEER_HOME = HOME;
test.after(() => rmSync(HOME, { recursive: true, force: true }));

const { parseMarkedEnv, fallbackEnv, shellAskEnv, withInstallDirs } = await import("../src/external/userShellEnv.ts");
const { advertisedCommands, attachmentNote, effortsInUse, parseSwitchCommand, safeAttachmentName } = await import("../src/external/host.ts");
const oc = await import("../src/external/openclawAgent.ts");
const presence = await import("../src/external/presence.ts");

test("the shell's environment is read between the markers, whatever the rc files print", () => {
  const m = "__M__";
  const out = `Welcome back!\n${m}PATH=/opt/homebrew/bin:/usr/bin\0GEMINI_API_KEY=abc=def\0EMPTY=\0bad key=x\0${m}\nbye`;
  assert.deepEqual(parseMarkedEnv(out, m), { PATH: "/opt/homebrew/bin:/usr/bin", GEMINI_API_KEY: "abc=def", EMPTY: "" });
  assert.equal(parseMarkedEnv("no markers here", m), null);
  assert.equal(parseMarkedEnv(`${m}${m}`, m), null);
});

test("the fallback adds the usual install folders and drops the harbor's interpreter switch", () => {
  if (process.platform === "win32") return;
  const env = fallbackEnv({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1", KEEP: "y" });
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.KEEP, "y");
  const dirs = (env.PATH ?? "").split(":");
  assert.equal(dirs[0], "/usr/bin");
  assert.ok(dirs.includes("/opt/homebrew/bin"));
  assert.equal(dirs.filter((d) => d === "/usr/bin").length, 1);
});

test("the usual install folders are looked in after the shell's own PATH (2026-12-20)", () => {
  // Claude Code's older local install is an alias in .zshrc, never on PATH.
  const mac = withInstallDirs({ PATH: "/mine/bin:/h/.local/bin", KEEP: "y" }, "darwin", "/h");
  const dirs = mac.PATH!.split(":");
  assert.deepEqual(dirs.slice(0, 2), ["/mine/bin", "/h/.local/bin"], "the person's own order stays first");
  assert.ok(dirs.includes("/h/.claude/local"));
  assert.equal(dirs.filter((d) => d === "/h/.local/bin").length, 1);
  assert.equal(mac.KEEP, "y");
  if (process.platform === "win32") return; // the joins below are this test's, not Windows'
  const win = withInstallDirs({ Path: "C:\\Windows", APPDATA: "C:\\R" }, "win32", "C:\\h");
  assert.equal(win.PATH, undefined, "no second PATH beside Path");
  assert.ok(win.Path!.startsWith("C:\\Windows;"));
  assert.equal(win.Path!.split(";").length, 3);
});

test("a file from the app is named safely and the prompt says where it is", () => {
  assert.equal(safeAttachmentName("../../etc/passwd", 1), "passwd");
  assert.equal(safeAttachmentName("..\\..\\evil.bat", 2), "evil.bat");
  assert.equal(safeAttachmentName(".bashrc", 3), "bashrc");
  assert.equal(safeAttachmentName("", 4), "attachment-4");
  assert.equal(safeAttachmentName("photo (1).png", 5), "photo (1).png");
  assert.equal(attachmentNote([]), "");
  const note = attachmentNote([{ path: "/tmp/x/1-photo.png", name: "photo.png", mediaType: "image/png" }]);
  assert.match(note, /attached a file/);
  assert.match(note, /\/tmp\/x\/1-photo\.png \(image\/png\)/);
  assert.doesNotMatch(note, /sent as/);
  const two = attachmentNote([
    { path: "/tmp/x/1-a.pdf", name: "a.pdf", mediaType: "application/pdf" },
    { path: "/tmp/x/2-b_c.txt", name: "b/c.txt", mediaType: "text/plain" },
  ]);
  assert.match(two, /attached 2 files/);
  assert.match(two, /sent as "b\/c\.txt"/);
});

test("the locked-down agent is added beside the user's, never as the default", () => {
  // No list: OpenClaw's implicit default is `main`, so it's written out first.
  const fresh = oc.withLockedDownAgent(undefined);
  assert.deepEqual(fresh[0], { id: "main", default: true });
  assert.equal(fresh[1].id, oc.PRIVATEER_OPENCLAW_AGENT);
  assert.equal(fresh.filter((a) => a.default === true).length, 1);
  // An existing list keeps its entries and order; ours goes last.
  const mine = [{ id: "home", default: true, workspace: "~/w" }, { id: "work" }];
  const next = oc.withLockedDownAgent(mine);
  assert.deepEqual(next.slice(0, 2), mine);
  assert.equal(next[2].id, oc.PRIVATEER_OPENCLAW_AGENT);
  // Ours already there (perhaps loosened by hand): replaced in place, not duplicated,
  // and never left as the default.
  const loosened = [{ id: "main" }, { id: oc.PRIVATEER_OPENCLAW_AGENT, default: true, tools: { deny: [] } }];
  const repaired = oc.withLockedDownAgent(loosened);
  assert.equal(repaired.length, 2);
  assert.equal(repaired[1].default, undefined);
  assert.equal(oc.isLockedDown(repaired[1]), true);
});

test("the agent only counts as locked down with every risky tool denied and exec always asking", () => {
  const entry = oc.lockedDownAgentEntry();
  assert.equal(oc.isLockedDown(entry), true);
  for (const t of ["message", "write", "cron", "gateway", "sessions_send"]) {
    const loose = structuredClone(entry) as { tools: { deny: string[] } };
    loose.tools.deny = loose.tools.deny.filter((d) => d !== t);
    assert.equal(oc.isLockedDown(loose), false, `${t} allowed`);
  }
  const noAsk = structuredClone(entry) as { tools: { exec: { ask: string } } };
  noAsk.tools.exec.ask = "on-miss";
  assert.equal(oc.isLockedDown(noAsk), false);
  const full = structuredClone(entry) as { tools: { exec: { security: string } } };
  full.tools.exec.security = "full";
  assert.equal(oc.isLockedDown(full), false);
  // Nothing the agent keeps is something it denies.
  for (const t of oc.OPENCLAW_ALLOWED_TOOLS) assert.ok(!oc.OPENCLAW_DENIED_TOOLS.includes(t), t);
});

test("the approvals file gets our agent with a deny fallback, and keeps everything else", () => {
  const file = { version: 1, socket: { path: "/s", token: "t" }, defaults: {}, agents: { main: { allowlist: [{ pattern: "rg" }] } } };
  assert.equal(oc.approvalsLockedDown(file), false);
  const next = oc.withLockedDownApprovals(file) as typeof file & { agents: Record<string, unknown> };
  assert.equal(oc.approvalsLockedDown(next), true);
  assert.deepEqual(next.socket, file.socket);
  assert.deepEqual(next.agents.main, file.agents.main);
  assert.deepEqual(next.agents[oc.PRIVATEER_OPENCLAW_AGENT], { security: "allowlist", ask: "always", askFallback: "deny" });
  // OpenClaw's own fallback when nobody can be asked is "full": that is not locked down.
  assert.equal(oc.approvalsLockedDown({ agents: { [oc.PRIVATEER_OPENCLAW_AGENT]: { security: "allowlist", ask: "always" } } }), false);
});

test("presence: a record is listed while its process lives, and the tray's stop request is consumed", async () => {
  const termId = "ext-antigravity-abc";
  const base = { termId, kind: "antigravity", name: "Antigravity CLI", label: "Antigravity CLI", cwd: "/w", startedAt: new Date().toISOString(), startedBy: "app" as const, driven: true, running: false };
  presence.writePresence({ ...base, pid: process.pid });
  assert.deepEqual(presence.listPresence().map((p) => p.termId), [termId]);
  assert.equal(presence.takeStopRequest(termId), false);
  writeFileSync(presence.stopFileFor(termId), "");
  assert.equal(presence.takeStopRequest(termId), true);
  assert.equal(presence.takeStopRequest(termId), false);
  presence.clearPresence(termId);
  assert.deepEqual(presence.listPresence(), []);

  // A host killed without cleaning up: its record is stale and swept.
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => dead.once("exit", r));
  presence.writePresence({ ...base, termId: "ext-pi-dead", pid: dead.pid! });
  assert.deepEqual(presence.listPresence(), []);
  assert.equal(existsSync(join(presence.presenceDir(), "ext-pi-dead.json")), false);
});

test("an outside agent never inherits Privateer's own Pi agent dir as the user's (2026-12-10)", () => {
  const harbor = { PATH: "/usr/bin", HOME: "/h", PI_CODING_AGENT_DIR: "/h/.privateer/agent", PI_SKIP_VERSION_CHECK: "1", PRIVATEER_HOME: "/h/.privateer", KEEP: "y" };
  // The login shell is started without them, so what it reports is the user's own config.
  const ask = shellAskEnv(harbor);
  assert.equal(ask.PI_CODING_AGENT_DIR, undefined);
  assert.equal(ask.PI_SKIP_VERSION_CHECK, undefined);
  assert.equal(ask.PRIVATEER_HOME, undefined);
  assert.equal(ask.PRIVATEER_RESOLVING_SHELL_ENV, "1");
  assert.equal(ask.KEEP, "y");
  // And when the shell can't be asked, the fallback drops them too.
  const fb = fallbackEnv(harbor);
  assert.equal(fb.PI_CODING_AGENT_DIR, undefined);
  assert.equal(fb.KEEP, "y");
});

test("/model and /effort are read as the host's switches", () => {
  assert.deepEqual(parseSwitchCommand("/model opus"), { what: "model", value: "opus" });
  assert.deepEqual(parseSwitchCommand("  /Effort  high "), { what: "effort", value: "high" });
  assert.deepEqual(parseSwitchCommand("/model"), { what: "model", value: "" });
  assert.equal(parseSwitchCommand("/models"), null);
  assert.equal(parseSwitchCommand("/compact"), null);
  assert.equal(parseSwitchCommand("switch /model opus"), null);
});

test("the app's command list leads with /model and /effort and drops the agent's own", () => {
  const controls = { models: [{ id: "opus", name: "Opus", efforts: ["low", "high"] }, { id: "haiku", name: "Haiku" }], model: "opus", effort: "high" };
  const own = [{ name: "compact" }, { name: "model", description: "the agent's own" }];
  assert.deepEqual(advertisedCommands(own, controls).map((c) => c.name), ["model", "effort", "compact"]);
  assert.deepEqual(advertisedCommands(own, { ...controls, model: "haiku" }).map((c) => c.name), ["model", "compact"], "no /effort for a model without levels");
  assert.deepEqual(advertisedCommands(own, null), own, "an agent without switches keeps its own list");
  assert.deepEqual(effortsInUse({ models: [{ id: "only", name: "Only", efforts: ["a", "b"] }] }), ["a", "b"], "a lone model is the one in use");
});
