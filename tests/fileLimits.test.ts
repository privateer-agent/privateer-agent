// Files to the app: as big as the app says it takes, and no faster than it confirms them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "priv-files-"));
process.env.PRIVATEER_HOME = HOME;
const { RelayClient } = await import("../src/remote/relayClient.ts");
const { FILE_MAX, FILE_MAX_DEFAULT, FILE_STALL_MS, FILE_WINDOW, readFileMax } = await import("../src/remote/fileLimits.ts");
const { sendFileFromDisk } = await import("../src/tools/sendFile.ts");
test.after(() => rmSync(HOME, { recursive: true, force: true }));

const CHUNK = 180_000;
const MB = 1024 * 1024;
const turns = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function rig(fileMax?: number) {
  const frames: any[] = [];
  const relay: any = new RelayClient({ onFileWant() {}, onControllerDetached() {} } as any, { termId: "t", label: "t" });
  const socket = () => ({ readyState: 1, send: (s: string) => frames.push(JSON.parse(s)) });
  relay.ws = socket();
  const say = (f: object) => relay.handle(Buffer.from(JSON.stringify(f)));
  if (fileMax !== undefined) say({ type: "file_want", ids: [], fileMax });
  const chunks = () => frames.filter((f) => f.type === "file_chunk");
  return { relay, frames, say, chunks, socket };
}
const file = (chunks: number, size = 1) => ({ id: "f", name: "a.zip", mediaType: "application/zip", base64: "A".repeat(CHUNK * chunks), size });

test("the app's word, within bounds; silence means an older app", () => {
  assert.equal(readFileMax(50 * MB), 50 * MB);
  assert.equal(readFileMax(900 * MB), FILE_MAX);
  for (const v of [undefined, "50", NaN, -1, 0]) assert.equal(readFileMax(v), undefined);
  assert.equal(rig().relay.maxFileBytes(), FILE_MAX_DEFAULT);
  assert.equal(rig(50 * MB).relay.maxFileBytes(), 50 * MB);
});

test("an older app: 10 MB, sent straight through", async () => {
  const r = rig();
  assert.match((await r.relay.sendFile(file(1, 11 * MB))).reason, /10 MB/);
  assert.equal(r.frames.length, 0);
  assert.equal((await r.relay.sendFile(file(20))).ok, true);
  assert.equal(r.chunks().length, 20);
  assert.equal("ack" in r.frames[0], false);
});

test("a newer app: only a few chunks ahead of what it confirmed", async () => {
  const r = rig(50 * MB);
  const sending = r.relay.sendFile(file(30, 50 * MB));
  await turns();
  assert.equal(r.frames[0].ack, true);
  assert.equal(r.chunks().length, FILE_WINDOW);
  r.say({ type: "file_got", id: "f", seq: 3 });
  await turns();
  assert.equal(r.chunks().length, FILE_WINDOW + 4);
  for (let seq = 7; seq < 30; seq += 4) { r.say({ type: "file_got", id: "f", seq }); await turns(); }
  assert.deepEqual(await sending, { ok: true });
  assert.deepEqual(r.chunks().map((c) => c.seq), [...Array(30).keys()]);
  assert.equal(r.frames.at(-1).type, "file_end");
});

test("the app leaves, or the link is replaced: the send ends", async () => {
  const gone = rig(50 * MB);
  const a = gone.relay.sendFile(file(30));
  await turns();
  gone.say({ type: "controller_detached" });
  assert.match((await a).reason, /went away/);

  const relinked = rig(50 * MB);
  const b = relinked.relay.sendFile(file(30));
  await turns();
  relinked.relay.ws = relinked.socket();
  relinked.relay.wakeOutgoing();
  assert.match((await b).reason, /connection lost/);
});

test("asked for again: the first send stops, the second is whole", async () => {
  const r = rig(50 * MB);
  const first = r.relay.sendFile(file(12));
  await turns();
  const from = r.frames.length;
  const second = r.relay.sendFile(file(12));
  await turns();
  assert.equal((await first).ok, false);
  r.say({ type: "file_got", id: "f", seq: 7 });
  assert.equal((await second).ok, true);
  assert.deepEqual(r.frames.slice(from).filter((f) => f.type === "file_chunk").map((c) => c.seq), [...Array(12).keys()]);
});

test("an app that goes quiet doesn't hold the agent forever", async (t) => {
  const r = rig(50 * MB);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sending = r.relay.sendFile(file(30));
  await turns();
  t.mock.timers.tick(FILE_STALL_MS);
  assert.match((await sending).reason, /stopped taking/);
});

test("the agent is told the limit of the app in use", async () => {
  const path = join(HOME, "big.bin");
  writeFileSync(path, Buffer.alloc(11 * MB));
  const bridge = (max?: number) => ({ isConnected: () => true, ...(max ? { maxFileBytes: () => max } : {}), sendFile: async () => ({ ok: true }) });
  assert.match((await sendFileFromDisk(bridge(), path)).text, /at most 10 MB/);
  assert.equal((await sendFileFromDisk(bridge(50 * MB), path)).ok, true);
});
