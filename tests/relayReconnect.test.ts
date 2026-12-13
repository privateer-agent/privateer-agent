/**
 * Our relay socket dropping and coming back (2026-12-13). The server doesn't re-send
 * `controller_attached` to an agent that reconnected, and every frame sent while the
 * socket was down is lost — a `finish` among them left the phone's working pill on.
 * RelayClient now tells its owner on a reconnect (not the first connect), and the
 * owner resyncs. A loopback ticket endpoint + WebSocket server stand in for the relay.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const HOME = mkdtempSync(join(tmpdir(), "priv-relay-reconnect-"));
process.env.PRIVATEER_HOME = HOME;

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

test("a reconnect (not the first connect) asks the owner to resync; no loop", async () => {
  const sockets: any[] = [];
  const received: any[] = [];
  const http = createServer((req, res) => {
    // A child session for the ticket request (auth/privateer.ts spawnChildSession).
    if (req.url === "/auth/session/spawn" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accessToken: "child-access", refreshToken: "child-refresh" }));
      return;
    }
    if (req.url === "/relay/ticket" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ticket: `t${sockets.length}` }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: http, path: "/relay" });
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (d) => received.push(JSON.parse(String(d))));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const port = (http.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  process.env.PRIVATEER_SERVER_URL = base;
  writeFileSync(join(HOME, "credentials.json"), JSON.stringify({
    accessToken: "test-access", refreshToken: "test-refresh", user: { id: "u-1", email: "t@example.test" }, serverBaseUrl: base,
  }));

  const { RelayClient } = await import("../src/remote/relayClient.ts");
  let reconnects = 0;
  const relay: any = new RelayClient({
    onStatus: (t: string) => { if (process.env.DEBUG_RELAY_TEST) console.log("status:", t); },
    onReconnected: () => {
      reconnects++;
      relay.sendSnapshot([{ kind: "you", text: "hi" }], { full: true, running: false });
    },
  } as any, { termId: "task-reconnect", label: "t" });
  // Fast retry for the test.
  relay.reconnectDelay = 50;
  try {
    await relay.start();
    await until(() => sockets.length === 1 && relay.isConnected());
    await sleep(100);
    assert.equal(reconnects, 0, "the first connect is not a reconnect");

    sockets[0].terminate();
    relay.reconnectDelay = 50;
    await until(() => sockets.length === 2 && relay.isConnected());
    await until(() => reconnects === 1);
    await until(() => received.some((f) => f.type === "snapshot"));
    const snap = received.find((f) => f.type === "snapshot");
    assert.equal(snap.full, true);
    assert.equal(snap.running, false, "a phone left 'working' by a lost finish is told the turn is over");
    assert.equal(relay.hasController(), false, "a reconnect doesn't claim anyone is attached");

    await sleep(300);
    assert.equal(reconnects, 1, "no resync loop");
    assert.equal(received.filter((f) => f.type === "snapshot").length, 1);
  } finally {
    relay.stop();
    for (const s of sockets) { try { s.terminate(); } catch { /* gone */ } }
    wss.close();
    http.close();
    delete process.env.PRIVATEER_SERVER_URL;
  }
});
