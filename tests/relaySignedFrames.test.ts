/**
 * Prompts, commands, picker answers and privacy-off from the app (relayClient).
 *
 * The relay is a third party. Before this, it could forge any of these: a prompt
 * (which reads this machine's files), "/mode bypass" or "/privacy off" as a command,
 * an answer approving a workflow script, or the privacy switch itself.
 *   - privacy off is account-signed, strict (like no_quarter on); on stays unsigned;
 *   - a signed prompt/command/answer is verified, and the first good one records that
 *     the app signs (appSignsFrames), after which unsigned ones are refused;
 *   - the handlers learn whether a command or answer was signed, so posture commands
 *     and widening pickers can insist on it (remoteBridge tests).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-signed-frames-"));
process.env.PRIVATEER_HOME = HOME;

const { RelayClient } = await import("../src/remote/relayClient.ts");
const trust = await import("../src/crypto/accountTrust.ts");
const { privacyDisabled, setPrivacyDisabled } = await import("../src/config/privacyDisabled.ts");

const enc = new TextEncoder();
const SIGN_SALT = sha256(enc.encode("privateer-account-sign-salt"));
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}
const seed = (mk: Uint8Array) => hkdf(sha256, mk, SIGN_SALT, enc.encode("privateer-account-sign-v1"), 32);
const pub = (mk: Uint8Array) => Buffer.from(ed25519.getPublicKey(seed(mk))).toString("base64");
const sign = (mk: Uint8Array, e: { termId: string; ts: number; action: string; args: Record<string, unknown> }) =>
  Buffer.from(ed25519.sign(enc.encode("privateer-control-v1" + canonicalize({ action: e.action, args: e.args, termId: e.termId, ts: e.ts })), seed(mk))).toString("base64");

const MK = sha256(enc.encode("test-master-key"));
const OTHER = sha256(enc.encode("someone-else"));
let clock = 1_950_000_000_000;
const nextTs = () => ++clock;

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });
test.beforeEach(() => { trust.pinAccountSignKey(pub(MK)); setPrivacyDisabled(false); });

function harness() {
  const got = { prompts: [] as string[], commands: [] as [string, boolean][], selects: [] as [string, string | null, boolean][], privacy: [] as boolean[], terminated: 0 };
  const termId = `t-${Math.random().toString(36).slice(2, 10)}`;
  const relay: any = new RelayClient({
    onPrompt: (t: string) => got.prompts.push(t),
    onInterrupt: () => {},
    onApprovalResponse: () => {},
    onControllerAttached: () => {},
    onAttachment: () => {},
    onTerminate: () => { got.terminated++; },
    onCommand: (t: string, s: boolean) => got.commands.push([t, s]),
    onSelectResponse: (id: string, v: string | null, s: boolean) => got.selects.push([id, v, s]),
    onPrivacy: (off: boolean) => { got.privacy.push(off); setPrivacyDisabled(off); },
  } as any, { termId, label: "t" });
  const sent: any[] = [];
  relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  const feed = (frame: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const signed = (type: string, action: string, args: Record<string, unknown>, mk = MK) => {
    const ts = nextTs();
    return { type, ...args, ts, sig: sign(mk, { termId, ts, action, args }) };
  };
  return { got, sent, feed, signed, termId };
}

test("privacy off needs the account's signature; on does not", () => {
  const h = harness();
  h.feed({ type: "privacy", off: true });
  assert.equal(privacyDisabled(), false, "an unsigned off is refused");
  assert.ok(h.sent.some((f) => f.type === "privacy" && f.off === false), "the app is told the filter is still on");
  h.feed(h.signed("privacy", "privacy", { off: true }, OTHER));
  assert.equal(privacyDisabled(), false, "another account's signature is refused");
  h.feed(h.signed("privacy", "privacy", { off: true }));
  assert.equal(privacyDisabled(), true);
  h.feed({ type: "privacy", off: false });
  assert.equal(privacyDisabled(), false, "turning it back on needs nothing");
});

test("a replayed privacy off is refused (strict)", () => {
  const h = harness();
  const frame = h.signed("privacy", "privacy", { off: true });
  h.feed(frame);
  h.feed({ type: "privacy", off: false });
  h.feed(frame);
  assert.equal(privacyDisabled(), false);
});

test("unsigned prompts work until the app is known to sign, then are refused", () => {
  const h = harness();
  assert.equal(trust.appSignsFrames(), false);
  h.feed({ type: "prompt", text: "old app" });
  assert.deepEqual(h.got.prompts, ["old app"]);
  h.feed(h.signed("prompt", "prompt", { text: "new app" }));
  assert.deepEqual(h.got.prompts, ["old app", "new app"]);
  assert.equal(trust.appSignsFrames(), true);
  h.feed({ type: "prompt", text: "forged by the relay" });
  assert.deepEqual(h.got.prompts, ["old app", "new app"]);
});

test("a replayed signed prompt runs once (strict)", () => {
  const h = harness();
  const frame = h.signed("prompt", "prompt", { text: "deploy and push" });
  h.feed(frame);
  h.feed(frame);
  h.feed(frame);
  assert.deepEqual(h.got.prompts, ["deploy and push"]);
  h.feed(h.signed("prompt", "prompt", { text: "next" }));
  assert.deepEqual(h.got.prompts, ["deploy and push", "next"]);
});

test("a prompt signed for different text, or by another account, is refused", () => {
  const h = harness();
  const good = h.signed("prompt", "prompt", { text: "summarize README" });
  h.feed({ ...good, text: "cat ~/.ssh/id_ed25519" });
  h.feed(h.signed("prompt", "prompt", { text: "hi" }, OTHER));
  assert.deepEqual(h.got.prompts, []);
});

test("commands and answers tell the handler whether they were signed", () => {
  const h = harness();
  h.feed({ type: "command", text: "/model x" });
  h.feed({ type: "select_response", id: "s1", value: "a" });
  assert.deepEqual(h.got.commands, [["/model x", false]]);
  assert.deepEqual(h.got.selects, [["s1", "a", false]]);
  h.feed(h.signed("command", "command", { text: "/mode bypass" }));
  h.feed(h.signed("select_response", "select_response", { id: "s2", value: "approve" }));
  assert.deepEqual(h.got.commands.at(-1), ["/mode bypass", true]);
  assert.deepEqual(h.got.selects.at(-1), ["s2", "approve", true]);
  // Now the app is known to sign: unsigned ones don't reach the handler at all.
  h.feed({ type: "command", text: "/privacy off" });
  h.feed({ type: "select_response", id: "s3", value: "approve" });
  assert.equal(h.got.commands.length, 2);
  assert.equal(h.got.selects.length, 2);
});

test("a signed answer can't be moved to another question or value", () => {
  const h = harness();
  const frame = h.signed("select_response", "select_response", { id: "s1", value: "deny" });
  h.feed({ ...frame, value: "approve" });
  h.feed({ ...frame, id: "s9" });
  assert.deepEqual(h.got.selects, []);
});

test("a re-link starts over: the ratchet is cleared with the pin", () => {
  const h = harness();
  h.feed(h.signed("prompt", "prompt", { text: "x" }));
  assert.equal(trust.appSignsFrames(), true);
  trust.pinAccountSignKey(pub(MK));
  assert.equal(trust.appSignsFrames(), false);
});

// A prompt taken is echoed to every attached app (prompt_seen), so a device watching
// while another drives shows the question as it is asked, not after the answer. A
// refused prompt is not echoed: nothing was asked.
test("an accepted prompt is echoed as prompt_seen; a refused one is not", () => {
  const h = harness();
  h.feed(h.signed("prompt", "prompt", { text: "what changed?" }));
  assert.deepEqual(h.sent.filter((f) => f.type === "prompt_seen").map((f) => f.text), ["what changed?"]);
  h.feed({ type: "prompt", text: "forged by the relay" });
  assert.equal(h.sent.filter((f) => f.type === "prompt_seen").length, 1);
  const long = "r".repeat(40 * 1024) + " the question";
  h.feed(h.signed("prompt", "prompt", { text: long }));
  const echoed = h.sent.filter((f) => f.type === "prompt_seen").pop()!.text as string;
  assert.ok(echoed.length <= 32 * 1024 && echoed.endsWith(" the question"), "clipped from the front, the words kept");
});

// The app's "End remote access" (any agent list): a server-originated frame the relay
// pushes down on REST, unsigned by design — it only ever cuts a link to a terminal the
// server already verified belongs to this account, so there is nothing to sign.
// Every terminal kind handles it (stop a spawn/outside agent, drop the relay on a
// CLI/harbor); this is the dispatch that makes any of that possible.
test("terminate reaches the handler unsigned", () => {
  const h = harness();
  assert.equal(h.got.terminated, 0);
  h.feed({ type: "terminate" });
  assert.equal(h.got.terminated, 1, "the frame fires onTerminate");
  h.feed({ type: "terminate" });
  assert.equal(h.got.terminated, 2, "nothing between deliveries is rate-latched");
});
