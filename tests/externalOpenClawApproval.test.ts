/**
 * OpenClaw's gateway holding this computer's connection for approval
 * (src/external/signIn.ts openclawPendingApproval and friends).
 *
 * What these pin:
 *   • only a request from THIS computer's OpenClaw identity counts (another device
 *     waiting on the gateway is never ours to approve), newest first;
 *   • then the agent is "needed" with the approve preview as its hint and action
 *     "approve", in the app's list too; without one it is "ok" with `openclaw onboard`;
 *   • the gateway's wording is recognised, and the start message is short and plain;
 *   • the approver shows this computer's newest request, asks, and approves it with
 *     OpenClaw's own function only on a yes; another device's request never; a later
 *     OpenClaw without that function gets the dashboard (run for real, fake install).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAgentsForAppWithSignIn, resolveAgent } from "../src/external/catalog.ts";
import {
  OPENCLAW_APPROVE_HINT, looksLikeOpenClawApprovalError, openclawApprovalMessage, openclawApproveArgv,
  openclawPendingApproval, signInAction, signInCommand, signInHint, signInState,
} from "../src/external/signIn.ts";

const OWN = "4f802057269dc7703cd7a95735c6ae05d9bd98900f2f377558fad35fdf61b79e";
const OTHER = "6e95af71a151ae92dc8ad19b32abb51e85227476714adfbe0a0b44e1812633ad";
const def = () => resolveAgent("openclaw", join(tmpdir(), "pv-no-custom.json"))!;

function stateHome(pending: Record<string, unknown> | null): string {
  const h = mkdtempSync(join(tmpdir(), "pv-oc-"));
  const dir = join(h, ".openclaw");
  mkdirSync(join(dir, "identity"), { recursive: true });
  mkdirSync(join(dir, "devices"), { recursive: true });
  writeFileSync(join(dir, "openclaw.json"), "{}");
  writeFileSync(join(dir, "identity", "device.json"), JSON.stringify({ version: 1, deviceId: OWN }));
  if (pending) writeFileSync(join(dir, "devices", "pending.json"), JSON.stringify(pending));
  return h;
}

const req = (requestId: string, deviceId: string, ts: number, scopes = ["operator.admin", "operator.write"]) =>
  ({ requestId, deviceId, ts, scopes, role: "operator" });

test("only this computer's identity counts, newest request first", () => {
  const h = stateHome({
    a: req("aaaa", OWN, 1),
    b: req("bbbb", OTHER, 9),
    c: req("cccc", OWN, 5),
  });
  const p = openclawPendingApproval({ HOME: h });
  assert.deepEqual(p, { requestId: "cccc", deviceId: OWN, scopes: ["operator.admin", "operator.write"] });
  assert.equal(openclawPendingApproval({ HOME: stateHome({ b: req("bbbb", OTHER, 9) }) }), null, "another device's request is not ours");
  assert.equal(openclawPendingApproval({ HOME: stateHome(null) }), null);
  // OPENCLAW_STATE_DIR wins over the home folder.
  assert.equal(openclawPendingApproval({ HOME: stateHome(null), OPENCLAW_STATE_DIR: join(h, ".openclaw") })?.requestId, "cccc");
});

test("pending: needed, approve preview as the hint, action approve; app list too", async () => {
  const h = stateHome({ c: req("cccc", OWN, 5) });
  const bin = join(h, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "openclaw"), "#!/bin/sh\n");
  chmodSync(join(bin, "openclaw"), 0o755);
  const env = { HOME: h, PATH: bin };
  assert.equal(await signInState(def(), env), "needed");
  assert.equal(signInHint(def(), env), OPENCLAW_APPROVE_HINT);
  assert.equal(signInHint(def()), "openclaw onboard", "no env: the plain recipe");
  assert.equal(signInAction(def(), env), "approve");
  const cmd = await signInCommand(def(), env);
  assert.equal(cmd?.shown, OPENCLAW_APPROVE_HINT);
  assert.equal(cmd?.argv[0], process.execPath);
  assert.match(cmd?.argv[1] ?? "", /openclawApprove\.mjs$/);
  assert.deepEqual(cmd?.argv.slice(2), [join(bin, "openclaw"), OWN], "the approver knows whose request it may approve");
  const list = await listAgentsForAppWithSignIn(env, join(h, "none.json"));
  const oc = list.find((a) => a.kind === "openclaw")!;
  assert.equal(oc.signIn, "needed");
  assert.equal(oc.signInAction, "approve");
  assert.equal(oc.signInHint, OPENCLAW_APPROVE_HINT);
  assert.ok(!JSON.stringify(oc).includes(OWN), "the device id never reaches the app");

  // Approved (nothing pending): ok, the onboarding recipe, no action.
  writeFileSync(join(h, ".openclaw", "devices", "pending.json"), "{}");
  assert.equal(await signInState(def(), env), "ok");
  assert.equal(signInHint(def(), env), "openclaw onboard");
  assert.equal(signInAction(def(), env), undefined);
  assert.deepEqual((await signInCommand(def(), env))?.argv, [join(bin, "openclaw"), "onboard"]);
});

test("the gateway's wording, and a short plain start message", () => {
  for (const s of [
    "gateway connect failed: GatewayClientRequestError: scope upgrade pending approval (requestId: c657bef9-22ca-496e-bbd7-a0844a745032)",
    "role upgrade pending approval",
    "PAIRING_REQUIRED: device needs approval",
    "gateway connect failed: pairing required",
  ]) assert.ok(looksLikeOpenClawApprovalError(s), s);
  for (const s of ["exec approval pending", "Not logged in", "connect ECONNREFUSED 127.0.0.1:18789", ""]) {
    assert.ok(!looksLikeOpenClawApprovalError(s), s);
  }
  const m = openclawApprovalMessage();
  assert.ok(m.length <= 300, `fits the phone's 300 chars (${m.length})`);
  assert.ok(m.includes(OPENCLAW_APPROVE_HINT));
  assert.ok(!/requestId/.test(m));
});

test("the approver: shows this computer's request, approves it with OpenClaw's own function only on a yes", () => {
  // A fake OpenClaw install: bin → package "openclaw" → dist/<hash>.js exporting
  // approveDevicePairing under a short alias, the way its bundle does. It records the
  // call and edits nothing else; it never connects anywhere.
  const root = mkdtempSync(join(tmpdir(), "pv-oc-approver-"));
  const pkg = join(root, "lib", "openclaw");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "openclaw" }));
  writeFileSync(join(pkg, "openclaw.mjs"), "");
  const calls = join(root, "calls.json");
  const writeDist = (withFn: boolean) => writeFileSync(join(pkg, "dist", "device-pairing-AbC123.js"), withFn ? [
    'import { writeFileSync } from "node:fs";',
    "async function approveDevicePairing(requestId, opts) {",
    `  writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ requestId, opts }));`,
    '  return { status: "approved", device: { scopes: ["operator.read", "operator.admin"] } };',
    "}",
    "function other() {}",
    "export { other as a, approveDevicePairing as n };",
  ].join("\n") : "export const nothing = 1;\n");
  const bin = join(root, "openclaw");
  symlinkSync(join(pkg, "openclaw.mjs"), bin);

  const run = (pending: Record<string, unknown>, answer: string, withFn = true) => {
    const h = stateHome(pending);
    writeDist(withFn);
    rmSync(calls, { force: true });
    const argv = openclawApproveArgv(bin, OWN);
    const r = spawnSync(argv[0], argv.slice(1), { input: answer, encoding: "utf8", env: { ...process.env, HOME: h, OPENCLAW_STATE_DIR: "" } });
    return { code: r.status, out: r.stdout + r.stderr, call: existsSync(calls) ? JSON.parse(readFileSync(calls, "utf8")) : null };
  };

  const yes = run({ a: req("aaaa", OWN, 1), b: req("bbbb", OWN, 7), c: req("cccc", OTHER, 9) }, "y\n");
  assert.equal(yes.code, 0, yes.out);
  assert.deepEqual(yes.call, { requestId: "bbbb", opts: { callerScopes: ["operator.admin"] } }, "this computer's newest request");
  assert.match(yes.out, /Asks for:\s+operator\.admin, operator\.write/);
  assert.match(yes.out, /Approved/);

  const no = run({ b: req("bbbb", OWN, 7) }, "\n");
  assert.equal(no.code, 1);
  assert.equal(no.call, null, "nothing approved without a yes");
  assert.match(no.out, /Not approved/);

  const foreign = run({ c: req("cccc", OTHER, 9) }, "y\n");
  assert.equal(foreign.code, 0);
  assert.equal(foreign.call, null, "another device's request is never approved");
  assert.match(foreign.out, /nothing waiting from this computer/);

  const moved = run({ b: req("bbbb", OWN, 7) }, "y\n", false);
  assert.equal(moved.code, 1);
  assert.equal(moved.call, null);
  assert.match(moved.out, /openclaw dashboard/, "a later OpenClaw without the function: the dashboard instead");
});
