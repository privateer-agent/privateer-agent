import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { AttachmentStore } from "../src/util/attachmentStore.ts";
import { attachmentsForPrompt, MAX_STEER_IMAGE_BYTES } from "../src/util/attachmentPrompt.ts";
import { makeSaveAttachmentTool } from "../src/tools/saveAttachment.ts";
import { RemoteBridge } from "../src/remote/remoteBridge.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("AttachmentStore assigns ascending refs and persists bytes", () => {
  const store = new AttachmentStore();
  const a = store.register({ name: "photo.png", mediaType: "image/png", base64: b64("PNGDATA") });
  const bb = store.register({ name: "doc.pdf", mediaType: "application/pdf", base64: b64("PDFDATA") });
  assert.equal(a.n, 1);
  assert.equal(bb.n, 2);
  assert.deepEqual(store.refs(), [1, 2]);
  assert.equal(readFileSync(a.path, "utf8"), "PNGDATA");
  assert.equal(store.get(2)?.name, "doc.pdf");
  assert.equal(store.get(9), undefined);
  store.cleanup();
});

// The desktop hand-off: app and agent share a disk, so an attachment arrives as a PATH
// and the store must adopt it where it lies rather than staging a copy. That is what
// removes the size cap from the desktop composer, so the two things worth pinning are
// that no copy is made, and that cleanup() — which wipes our whole scratch dir — cannot
// take the user's own file with it.
test("AttachmentStore adopts a path attachment without copying, and never deletes it", async () => {
  const dir = "/private/tmp/claude-501/pv-att-path";
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const src = `${dir}/movie.mp4`;
  writeFileSync(src, "REALBYTES");

  const store = new AttachmentStore();
  const a = store.register({ name: "movie.mp4", mediaType: "video/mp4", path: src });
  assert.equal(a.n, 1);
  assert.equal(a.owned, false);
  assert.equal(a.path, src, "adopted in place — no scratch copy");

  // A byte-carrying attachment alongside it still stages normally and IS ours.
  const b = store.register({ name: "note.txt", mediaType: "text/plain", base64: b64("hi") });
  assert.equal(b.owned, true);
  assert.notEqual(b.path, src);

  // save_attachment copies the adopted file out like any other ref.
  const out = `${dir}/copied.mp4`;
  const res: any = await makeSaveAttachmentTool(store).execute("t", { ref: 1, path: out }, undefined, undefined, {});
  assert.match(res.content[0].text, /Saved attachment #1/);
  assert.equal(readFileSync(out, "utf8"), "REALBYTES");

  store.cleanup();
  assert.ok(existsSync(src), "cleanup must not delete a file the user already had");
  assert.ok(!existsSync(b.path), "…but it does take the bytes we staged");
  rmSync(dir, { recursive: true, force: true });
});

test("save_attachment writes a stored attachment to disk", async () => {
  const store = new AttachmentStore();
  store.register({ name: "note.txt", mediaType: "text/plain", base64: b64("hello attach") });
  const tool = makeSaveAttachmentTool(store);
  const out = "/private/tmp/claude-501/pv-att-test/saved.txt";
  rmSync("/private/tmp/claude-501/pv-att-test", { recursive: true, force: true });
  const res: any = await tool.execute("t1", { ref: 1, path: out }, undefined, undefined, { cwd: "/tmp" });
  assert.match(res.content[0].text, /Saved attachment #1/);
  assert.ok(existsSync(out));
  assert.equal(readFileSync(out, "utf8"), "hello attach");
  store.cleanup();
  rmSync("/private/tmp/claude-501/pv-att-test", { recursive: true, force: true });
});

test("save_attachment on a missing ref reports what's available", async () => {
  const store = new AttachmentStore();
  store.register({ name: "a", mediaType: "text/plain", base64: b64("x") });
  const res: any = await makeSaveAttachmentTool(store).execute("t", { ref: 5, path: "/tmp/x" }, undefined, undefined, {});
  assert.match(res.content[0].text, /No attachment #5.*#1/s);
  store.cleanup();
});

test("bridge onAttachment fires the owner's hook (→ store)", () => {
  const store = new AttachmentStore();
  const bridge = new RemoteBridge({
    onPrompt: () => {},
    onAttachment: (file) => store.register(file),
  });
  bridge.callbacks.onAttachment({ name: "app.png", mediaType: "image/png", base64: b64("Z") });
  assert.deepEqual(store.refs(), [1]);
  assert.equal(store.get(1)?.name, "app.png");
  store.cleanup();
});

// A session that owns its own relay (the harbor's live task spawns) registers the pair
// itself, since the gate extension stands down inside the daemon. If this factory ever
// stopped registering one of them, that session would silently lose file transfer in
// that direction — the tool simply wouldn't exist for the model.
test("relay file tools factory registers both directions against the given bridge", async () => {
  const { makeRelayFileTools } = await import("../src/tools/relayFileTools.ts");
  const store = new AttachmentStore();
  let sent: unknown = null;
  let saved: unknown = null;
  let charted: unknown = null;
  let filed: unknown = null;
  let storedReq: unknown = null;
  const bridge = {
    isConnected: () => true,
    sendFile: async (file: unknown) => { sent = file; return { ok: true }; },
    saveCargoRemote: async (req: unknown) => { saved = req; return { ok: true as const, cargoId: "c1", title: "Notes", storageType: "cloud" }; },
    chartOpRemote: async (req: unknown) => { charted = req; return { ok: true as const, op: "list" as const, charts: [] }; },
    saveToLibraryRemote: async (req: unknown) => { filed = req; return { ok: true as const, shelf: "document" as const, storageType: "cloud" as const, name: "Notes.md", bytes: 13 }; },
    storedFilesRemote: async (req: unknown) => { storedReq = req; return { ok: true as const, text: "No stored files found.", isError: false }; },
  };
  const registered = new Map<string, any>();
  makeRelayFileTools(bridge, store)({ registerTool: (t: any) => registered.set(t.name, t) });

  assert.deepEqual([...registered.keys()].sort(), [
    "create_chart", "edit_chart", "list_charts", "read_chart", "read_privateer_file",
    "save_attachment", "save_cargo", "save_to_library", "search_privateer_files", "send_file_to_client",
  ]);

  // The stored-file reads ride the same bridge, for the chart reads' reasons.
  const searchRes: any = await registered.get("search_privateer_files").execute("t", { query: "notes" });
  assert.match(searchRes.content[0].text, /No stored files found/);
  assert.deepEqual(storedReq, { op: "search", query: "notes" });

  // save_cargo rides with the pair and must be bound to the SAME bridge — the whole
  // point of this factory is that a live task spawn's tools talk to its own relay.
  const cargoPath = "/private/tmp/claude-501/pv-relayfile-test.md";
  writeFileSync(cargoPath, "# Notes\n\nbody");
  const cargoRes: any = await registered.get("save_cargo").execute("t", { path: cargoPath }, undefined, undefined, {});
  assert.match(cargoRes.content[0].text, /Saved "Notes" to Cargo/);
  assert.equal((saved as any)?.kind, "md");
  rmSync(cargoPath, { force: true });

  // The chart tools ride here for the same reason and must be bound to the same bridge:
  // they need a connected app, not merely a signed-in account, so a spawn's charts have
  // to reach the app driving THAT session.
  const listRes: any = await registered.get("list_charts").execute("t", {});
  assert.match(listRes.content[0].text, /No charts yet/);
  assert.deepEqual(charted, { op: "list" });

  // save_to_library rides here for save_cargo's exact reason (a connected app, not
  // merely a signed-in account) and must be bound to the same bridge. Two things
  // worth pinning beyond the binding: the tool sends a `name` the model chose rather
  // than the path's basename, and it repeats back the storage the APP reported —
  // it never picks cloud or local itself.
  const docPath = "/private/tmp/claude-501/pv-relayfile-lib.md";
  writeFileSync(docPath, "# Notes\n\nbody");
  const libRes: any = await registered
    .get("save_to_library")
    .execute("t", { path: docPath, name: "Notes" }, undefined, undefined, {});
  assert.match(libRes.content[0].text, /Saved "Notes\.md" to the Library under Documents/);
  assert.match(libRes.content[0].text, /cloud storage/);
  // A name with no extension borrows the source file's, so the app can still tell
  // what kind of file it is — the shelf is chosen from the NAME, not the path.
  assert.equal((filed as any)?.name, "Notes.md");
  assert.equal((filed as any)?.mediaType, "text/markdown");
  rmSync(docPath, { force: true });

  // …and the send tool talks to THAT bridge, not some other session's.
  const path = "/private/tmp/claude-501/pv-relayfile-test.txt";
  writeFileSync(path, "payload");
  const res: any = await registered.get("send_file_to_client").execute("t", { path }, undefined, undefined, {});
  assert.match(res.content[0].text, /Sent pv-relayfile-test\.txt/);
  assert.equal((sent as any)?.name, "pv-relayfile-test.txt");
  rmSync(path, { force: true });
  store.cleanup();
});

// The app's files used to reach the model as a note and nothing else, so a dropped
// screenshot was only ever a filename.
test("attachmentsForPrompt sends pictures as images and names every file", async () => {
  const store = new AttachmentStore();
  const files = [
    store.register({ name: "shot.png", mediaType: "image/png", base64: b64("PNG") }),
    store.register({ name: "notes.txt", mediaType: "text/plain", base64: b64("hi") }),
    store.register({ name: "photo.heic", mediaType: "image/heic", base64: b64("HEIC") }),
    store.register({ name: "gone.png", mediaType: "image/png", path: "/nonexistent/gone.png" }),
    store.register({ name: "pic.jpg", mediaType: "image/jpg", base64: b64("JPG") }),
  ];
  const { note, images } = await attachmentsForPrompt(files);
  assert.deepEqual(images, [
    { type: "image", data: b64("PNG"), mimeType: "image/png" },
    { type: "image", data: b64("JPG"), mimeType: "image/jpeg" },
  ]);
  // The app recognises its own prompt in a snapshot by this prefix.
  assert.ok(note.startsWith("\n\n[Files attached from the app: #1 shot.png (image/png), #2 notes.txt"));
  assert.match(note, /Included in this message as images, in order: #1, #5\./);
  store.cleanup();
});

test("attachmentsForPrompt: nothing attached adds nothing; a steer takes smaller images", async () => {
  assert.deepEqual(await attachmentsForPrompt([]), { note: "", images: [] });
  const store = new AttachmentStore();
  const big = store.register({ name: "big.png", mediaType: "image/png", base64: Buffer.alloc(MAX_STEER_IMAGE_BYTES + 1).toString("base64") });
  assert.equal((await attachmentsForPrompt([big])).images.length, 1);
  const steer = await attachmentsForPrompt([big], { steer: true });
  assert.equal(steer.images.length, 0);
  assert.doesNotMatch(steer.note, /Included in this message/);
  store.cleanup();
});
