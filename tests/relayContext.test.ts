/**
 * The `context` frame — what a terminal tells a driving app about itself.
 *
 * The frame is deliberately thin (model / version / terminalPub): the relay hop is
 * the server, so anything machine-identifying that goes into it is something the
 * server learns. `cwd` is the one scoped addition, sent ONLY by a harbor-spawned
 * live session, where the driver either chose the folder or needs to see the one the
 * harbor chose for them — and even then it is home-collapsed so the OS username is
 * not what crosses the wire.
 *
 * These tests pin that shape on a fake socket: no relay, no server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "priv-relay-ctx-"));
process.env.PRIVATEER_HOME = HOME;

const { RelayClient } = await import("../src/remote/relayClient.ts");

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

/** A RelayClient wired to a socket that just records what was sent. */
function relayWithSocket() {
  const sent: any[] = [];
  const relay: any = new RelayClient({} as any, { termId: "task-1", label: "Task" });
  relay.ws = {
    readyState: 1, // WebSocket.OPEN
    send(raw: string) { sent.push(JSON.parse(raw)); },
  };
  return { relay, sent };
}

test("tool progress is redacted BEFORE bounding, and preserves the latest tail", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendEvent({ type: "tool-progress", id: "b", name: "bash", output: `TOKEN=${"secret".repeat(1000)}\n${"x".repeat(4200)}\nlatest` });
  const event = sent[0].event;
  assert.equal(event.type, "tool-progress");
  assert.equal(event.id, "b");
  assert.equal(event.output.length, 4000);
  assert.ok(event.output.endsWith("latest"));
  // Another tool: not held behind b's throttle window.
  relay.sendEvent({ type: "tool-progress", id: "c", name: "bash", output: `TOKEN=${"secret".repeat(1000)}\nlatest` });
  relay.sendEvent({ type: "finish", usage: {}, finishReason: "stop" });
  const c = sent.find((f) => f.event?.id === "c");
  assert.ok(c, "c's progress went out (at the latest, before the finish)");
  assert.ok(!c.event.output.includes("secret"), "a long secret must not lose its identifying prefix before redaction");
  relay.stop();
});

// 2026-12-13: one frame per update, each the WHOLE output so far (Pi, ACP), each run
// through the secret filter in full. Now: the latest per tool, at most every 300 ms,
// and flushed ahead of that tool's result so nothing lands out of order.
test("tool progress is coalesced per tool, and flushed before the result", () => {
  const { relay, sent } = relayWithSocket();
  for (let i = 1; i <= 50; i++) relay.sendEvent({ type: "tool-progress", id: "t", name: "bash", output: `line ${i}` });
  const progress = () => sent.filter((f) => f.event?.type === "tool-progress");
  assert.equal(progress().length, 1, "the first goes out at once, the rest are held");
  assert.equal(progress()[0].event.output, "line 1");
  relay.sendEvent({ type: "tool-result", id: "t", name: "bash", output: "done" });
  const types = sent.map((f) => `${f.event.type}:${f.event.output}`);
  assert.deepEqual(types, ["tool-progress:line 1", "tool-progress:line 50", "tool-result:done"], "only the latest held update, right before the result");
  relay.stop();
});

test("held tool progress goes out on its own after the throttle window", async () => {
  const { relay, sent } = relayWithSocket();
  relay.sendEvent({ type: "tool-progress", id: "t", name: "bash", output: "a" });
  relay.sendEvent({ type: "tool-progress", id: "t", name: "bash", output: "b" });
  assert.equal(sent.length, 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].event.output, "b");
  relay.stop();
});

test("a huge output is cut before filtering, and a secret straddling the cut doesn't leak", async () => {
  const { redactedTail } = await import("../src/remote/relayClient.ts");
  const key = "A".repeat(6000);
  const big = "x\n".repeat(200_000) + `API_KEY=${key}\n` + "y".repeat(3000);
  const out = redactedTail(big, 4000);
  assert.equal(out.length, 4000);
  assert.ok(!out.includes("AAAAAAAA"), "the key's tail must not survive the cut");
  // A PEM block longer than the margin, cut through: no key material survives.
  const pem = "-----BEGIN RSA PRIVATE KEY-----\n" + `${"Q".repeat(64)}\n`.repeat(200) + "-----END RSA PRIVATE KEY-----\n";
  const out2 = redactedTail("x\n".repeat(10_000) + pem + "after", 4000);
  assert.ok(!out2.includes("QQQQ"), "no PEM body lines");
  assert.ok(out2.endsWith("after"));
});

test("tool result: a huge output is clipped at the head, secrets near the clip still filtered", () => {
  const { relay, sent } = relayWithSocket();
  const out = "y".repeat(3990) + ` TOKEN=${"z".repeat(40)}\n` + "x\n".repeat(500_000);
  relay.sendEvent({ type: "tool-result", id: "r", name: "bash", output: out });
  const o = sent[0].event.output as string;
  assert.ok(!o.includes("zzzz"), "a secret straddling the clip is filtered before the cut");
  assert.ok(o.length < 4100);
  relay.stop();
});

// The relay's frame cap is in BYTES; CJK/emoji are 3–4 bytes a char.
test("snapshot: budgeted in UTF-8 bytes, so CJK history fits the frame cap", () => {
  const { relay, sent } = relayWithSocket();
  const entries = Array.from({ length: 300 }, (_, i) => ({ kind: i % 2 ? "assistant" : "you", text: "漢".repeat(3900) }));
  relay.sendSnapshot(entries, { full: true, running: false });
  const bytes = Buffer.byteLength(JSON.stringify(sent[0]), "utf8");
  assert.ok(bytes < 256 * 1024, `frame is ${bytes} bytes`);
  assert.ok(sent[0].entries.length > 0);
  relay.stop();
});

test("snapshot: entries the pick never reaches are never shaped", () => {
  const { relay, sent } = relayWithSocket();
  let touched = 0;
  const old = Array.from({ length: 1000 }, (_, i) => {
    const e: any = { kind: "tool", text: "" };
    Object.defineProperty(e, "tool", { get() { touched++; return { id: `o${i}`, name: "bash", input: "{}", output: "x".repeat(100_000) }; }, enumerable: true });
    return e;
  });
  const recent = Array.from({ length: 100 }, (_, i) => ({ kind: "tool", text: "", tool: { id: `n${i}`, name: "bash", input: "{}", output: "ok" } }));
  relay.sendSnapshot([{ kind: "you", text: "go" }, ...old, ...recent], { full: true, running: true });
  assert.equal(touched, 0, "old detail past the newest 80 is skipped without being filtered");
  assert.equal(sent[0].entries[0].text, "go");
  relay.stop();
});

test("context frame: omits cwd when the caller doesn't pass one", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendContext({ model: "openrouter:z-ai/glm-5.2", version: "0.3.6" });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "context");
  assert.equal(sent[0].model, "openrouter:z-ai/glm-5.2");
  assert.equal("cwd" in sent[0], false, "an interactive terminal must not leak a working directory");
});

test("context frame: a spawned session's cwd is sent home-collapsed", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendContext({ model: "m", cwd: join(homedir(), "Documents", "tree"), version: "0.3.6" });

  assert.equal(sent[0].cwd, "~/Documents/tree");
  assert.equal(sent[0].cwd.includes(homedir()), false, "the absolute home path must not cross the relay");
});

test("context frame: a cwd outside home is sent as-is, and an empty one is dropped", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendContext({ cwd: "/srv/agent/work" });
  relay.sendContext({ cwd: "" });

  assert.equal(sent[0].cwd, "/srv/agent/work");
  assert.equal("cwd" in sent[1], false);
});

test("context frame: a near-home path is not mistaken for home", () => {
  const { relay, sent } = relayWithSocket();
  // `${home}2` shares the prefix but is a different account's directory — collapsing
  // it would rewrite the path into one that doesn't exist.
  relay.sendContext({ cwd: `${homedir()}2/work` });

  assert.equal(sent[0].cwd, `${homedir()}2/work`);
});

test("context frame: the X-Wing key travels only with its binding tag", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendContext({ version: "1", terminalPub: "pub", terminalPqPub: "pq", terminalPqBind: "tag" });
  relay.sendContext({ version: "1", terminalPub: "pub", terminalPqPub: "pq" });
  relay.sendContext({ version: "1", terminalPub: "pub", terminalPqBind: "tag" });
  assert.equal(sent[0].terminalPqPub, "pq");
  assert.equal(sent[0].terminalPqBind, "tag");
  for (const f of [sent[1], sent[2]]) {
    assert.equal("terminalPqPub" in f, false, "a key without its tag is useless to the app — and a tag alone means nothing");
    assert.equal("terminalPqBind" in f, false);
  }
});

test("context frame: an external agent is announced by kind and name, and nothing else rides along", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendContext({ model: "anthropic:claude-x", external: { kind: "pi", name: "Pi", extra: "no" } as any });
  assert.deepEqual(sent[0].external, { kind: "pi", name: "Pi" });
  relay.sendContext({ external: { kind: "Bad Kind!", name: "x" } });
  assert.equal("external" in sent[1], false, "a malformed kind is dropped, not rendered");
  relay.sendContext({ model: "m" });
  assert.equal("external" in sent[2], false, "a Privateer terminal never claims to be external");
});

test("outside_agents frame: ids, names and install state only, bounded; the app can ask for it again", () => {
  const { relay, sent } = relayWithSocket();
  relay.sendOutsideAgents([
    { kind: "codex", name: "Codex", source: "preset", installed: false, install: "npm install -g @agentclientprotocol/codex-acp" },
    { kind: "my-harness", name: "Mine", source: "custom", installed: true },
    ...Array.from({ length: 80 }, (_, i) => ({ kind: `k${i}`, name: "n".repeat(100), source: "custom", installed: true })),
  ]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "outside_agents");
  assert.equal(sent[0].agents.length, 64);
  assert.deepEqual(sent[0].agents[0], { kind: "codex", name: "Codex", source: "preset", installed: false, install: "npm install -g @agentclientprotocol/codex-acp" });
  assert.deepEqual(sent[0].agents[1], { kind: "my-harness", name: "Mine", source: "custom", installed: true });
  assert.ok(sent[0].agents[2].name.length <= 40);

  let asked = 0;
  const r: any = new RelayClient({ onOutsideAgentsList: () => { asked++; } } as any, { termId: "routines-1", label: "Harbor" });
  r.handle(Buffer.from(JSON.stringify({ type: "outside_agents_list" })));
  assert.equal(asked, 1);
});
