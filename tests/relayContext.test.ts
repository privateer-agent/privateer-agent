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
  relay.sendEvent({ type: "tool-progress", id: "b", name: "bash", output: `TOKEN=${"secret".repeat(1000)}\nlatest` });
  assert.ok(!sent[1].event.output.includes("secret"), "a long secret must not lose its identifying prefix before redaction");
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
