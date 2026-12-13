// Approves this computer's own waiting request on OpenClaw's gateway, after asking.
// Run in a terminal by the Sign in path when OpenClaw needs approval (signIn.ts
// signInCommand → openclawApproveArgv): the desktop's Approve button, "Remind me" from
// the phone, `privateer external login openclaw`.
//
// Why not `openclaw devices approve <id>`: every OpenClaw CLI command connects to the
// gateway as this computer's OpenClaw identity, the same identity whose request is
// waiting. Each connect files a fresh request that replaces the waiting one, and the
// approve command connects (to list) before it approves, so the id it was given is
// gone by then ("unknown requestId", OpenClaw 2026.5.28, seen 2026-12-13). Its preview
// (`--latest`) has the same effect, and swaps the bridge's request for a narrower one.
//
// So nothing here connects to the gateway. The request is read from OpenClaw's state
// files and approved with OpenClaw's own approveDevicePairing, under OpenClaw's own lock,
// with the caller scopes its CLI's local fallback uses: what `openclaw devices approve`
// does when the gateway won't talk to it. If that function can't be found (a later
// OpenClaw moved it), this says so and points to OpenClaw's dashboard, which approves
// as a different device and so isn't caught in the loop.
//
// Only a request from `ownDeviceId` (this computer's OpenClaw identity) is shown or
// approved, and only after a yes.
//
// argv: [node, this file, <openclaw bin>, <ownDeviceId>]

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

// Electron runs this as Node only with the flag; nothing after needs it.
delete process.env.ELECTRON_RUN_AS_NODE;

const [bin, own] = process.argv.slice(2);
const stateDir = process.env.OPENCLAW_STATE_DIR && process.env.OPENCLAW_STATE_DIR.trim()
  ? process.env.OPENCLAW_STATE_DIR
  : join(process.env.HOME && process.env.HOME.trim() ? process.env.HOME : homedir(), ".openclaw");

const say = (s = "") => process.stdout.write(s + "\n");
const DASHBOARD = "Approve it in OpenClaw's dashboard instead: run `openclaw dashboard` and approve the waiting request from this computer.";

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function values(raw) {
  return Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
}

/** This computer's newest waiting request, or null. */
export function newestOwnRequest(dir, deviceId) {
  let best = null;
  for (const r of values(readJson(join(dir, "devices", "pending.json")))) {
    if (!r || r.deviceId !== deviceId || typeof r.requestId !== "string") continue;
    if (!best || (Number(r.ts) || 0) > (Number(best.ts) || 0)) best = r;
  }
  return best;
}

function pairedScopes(dir, deviceId) {
  const p = values(readJson(join(dir, "devices", "paired.json"))).find((d) => d && d.deviceId === deviceId);
  return Array.isArray(p?.scopes) ? p.scopes : [];
}

/**
 * OpenClaw's approveDevicePairing, found in its own install from the `openclaw` on PATH.
 * Its bundle names the export by a short alias (`approveDevicePairing as n`), read from
 * the export list. Null when it isn't there.
 */
export async function findApproveFn(openclawBin) {
  let dir;
  try { dir = dirname(realpathSync(openclawBin)); } catch { return null; }
  for (let i = 0; i < 4 && dir; i++, dir = dirname(dir)) {
    const pkg = readJson(join(dir, "package.json"));
    if (pkg?.name === "openclaw") break;
  }
  const dist = join(dir, "dist");
  if (!existsSync(dist)) return null;
  for (const f of readdirSync(dist)) {
    if (!f.endsWith(".js")) continue;
    let src;
    try { src = readFileSync(join(dist, f), "utf8"); } catch { continue; }
    if (!src.includes("async function approveDevicePairing(")) continue;
    const m = /export\s*\{[^}]*?\bapproveDevicePairing(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*[,}]/.exec(src);
    if (!m) continue;
    try {
      const mod = await import(pathToFileURL(join(dist, f)).href);
      const fn = mod[m[1] ?? "approveDevicePairing"];
      if (typeof fn === "function") return fn;
    } catch { /* not loadable here */ }
  }
  return null;
}

async function main() {
  if (!bin || !own) {
    say("openclawApprove: missing arguments.");
    return 2;
  }
  const req = newestOwnRequest(stateDir, own);
  if (!req) {
    say("OpenClaw has nothing waiting from this computer. Start OpenClaw again from Privateer.");
    return 0;
  }
  const scopes = (s) => (s.length ? s.join(", ") : "nothing");
  say("OpenClaw's gateway is waiting on this request:");
  say(`  From:      this computer's OpenClaw (${[req.clientId, req.platform].filter(Boolean).join(", ") || "cli"})`);
  say(`  Asks for:  ${scopes(Array.isArray(req.scopes) ? req.scopes : [])}`);
  say(`  Has now:   ${scopes(pairedScopes(stateDir, own))}`);
  say(`  Request:   ${req.requestId}`);
  say();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Approve it? [y/N] ").catch(() => "")).trim();
  rl.close();
  if (!/^y/i.test(answer)) {
    say("Not approved.");
    return 1;
  }
  const approve = await findApproveFn(bin);
  if (!approve) {
    say("This OpenClaw version doesn't let Privateer approve it from here.");
    say(DASHBOARD);
    return 1;
  }
  // The same request, still there: nothing connected since it was read.
  const now = newestOwnRequest(stateDir, own);
  if (!now || now.requestId !== req.requestId) {
    say("The request changed while you were deciding. Start OpenClaw again from Privateer and approve the new one.");
    return 1;
  }
  let res;
  try {
    res = await approve(req.requestId, { callerScopes: ["operator.admin"] });
  } catch (e) {
    say(`OpenClaw couldn't approve it: ${e?.message ?? e}`);
    say(DASHBOARD);
    return 1;
  }
  if (!res) {
    say("That request is gone. Start OpenClaw again from Privateer and approve the new one.");
    return 1;
  }
  if (res.status === "forbidden") {
    say(`OpenClaw refused: ${res.reason ?? res.message ?? "forbidden"}`);
    say(DASHBOARD);
    return 1;
  }
  say(`Approved. This computer's OpenClaw now has: ${scopes(Array.isArray(res.device?.scopes) ? res.device.scopes : pairedScopes(stateDir, own))}`);
  return 0;
}

// Imported by the tests for its helpers; run as a script otherwise.
const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (entry && import.meta.url === entry) {
  process.exitCode = await main();
}
