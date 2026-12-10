import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandSpawnCwd, listFolders, resolveHomeFolder, MAX_FOLDER_ENTRIES } from "../src/remote/folderBrowse.ts";
import { controlRequiresFreshTs } from "../src/remote/controlAuth.ts";

// A fake home with a sibling folder outside it, so "outside home" is real.
function withTree(fn: (home: string, outside: string) => void): void {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "priv-browse-")));
  const home = join(base, "home");
  const outside = join(base, "outside");
  mkdirSync(join(home, "Documents", "Projects", "app"), { recursive: true });
  mkdirSync(join(home, "Desktop"));
  mkdirSync(join(home, "music"));
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, "notes.txt"), "x");
  mkdirSync(join(outside, "secret"), { recursive: true });
  try { fn(home, outside); } finally { rmSync(base, { recursive: true, force: true }); }
}

test("lists folders only, sorted, no hidden ones, ~-form paths", () => {
  withTree((home) => {
    const r = listFolders("~", home);
    assert.ok(r.ok);
    assert.deepEqual(r.listing.folders, ["Desktop", "Documents", "music"]);
    assert.equal(r.listing.path, "~");
    assert.equal(r.listing.parent, null);
    assert.equal(r.listing.truncated, false);
    const sub = listFolders("~/Documents/Projects", home);
    assert.ok(sub.ok);
    assert.deepEqual(sub.listing.folders, ["app"]);
    assert.equal(sub.listing.path, "~/Documents/Projects");
    assert.equal(sub.listing.parent, "~/Documents");
  });
});

test("an absolute path under home is accepted and answered in ~-form", () => {
  withTree((home) => {
    const r = listFolders(join(home, "Documents"), home);
    assert.ok(r.ok);
    assert.equal(r.listing.path, "~/Documents");
    assert.equal(r.listing.parent, "~");
  });
});

test("refuses anything outside home: .., absolute elsewhere, relative, a file", () => {
  withTree((home, outside) => {
    for (const p of ["~/..", "~/../outside", outside, "/", "Documents", "~/notes.txt", "~/missing", "~/Documents\0"]) {
      assert.equal(listFolders(p, home).ok, false, p);
    }
  });
});

test("a symlink is judged by its target", () => {
  withTree((home, outside) => {
    symlinkSync(outside, join(home, "escape"));
    symlinkSync(join(home, "Documents"), join(home, "docs-link"));
    const r = listFolders("~", home);
    assert.ok(r.ok);
    assert.ok(!r.listing.folders.includes("escape"), "a link out of home is not listed");
    assert.ok(r.listing.folders.includes("docs-link"), "a link that stays in home is");
    assert.equal(listFolders("~/escape", home).ok, false);
    assert.equal(resolveHomeFolder("~/escape/secret", home), null);
  });
});

test("a huge folder is cut and says so", () => {
  withTree((home) => {
    const big = join(home, "big");
    mkdirSync(big);
    for (let i = 0; i < MAX_FOLDER_ENTRIES + 5; i++) mkdirSync(join(big, `d${i}`));
    const r = listFolders("~/big", home);
    assert.ok(r.ok);
    assert.equal(r.listing.folders.length, MAX_FOLDER_ENTRIES);
    assert.equal(r.listing.truncated, true);
  });
});

test("expandSpawnCwd expands ~, keeps absolute paths, and refuses a missing folder", () => {
  withTree((home) => {
    assert.equal(expandSpawnCwd(undefined, "/fallback", home), "/fallback");
    assert.equal(expandSpawnCwd("  ", "/fallback", home), "/fallback");
    assert.equal(expandSpawnCwd("~", "/x", home), home);
    assert.equal(expandSpawnCwd("~/Documents/Projects", "/x", home), join(home, "Documents", "Projects"));
    assert.equal(expandSpawnCwd(join(home, "Desktop"), "/x", home), join(home, "Desktop"));
    assert.throws(() => expandSpawnCwd("~/nope", "/x", home), /folder not found/);
    assert.throws(() => expandSpawnCwd("~/notes.txt", "/x", home), /folder not found/);
  });
});

test("dirs_list is read-only, so a replay of the latest signed listing is accepted", () => {
  assert.equal(controlRequiresFreshTs("dirs_list"), false);
  assert.equal(controlRequiresFreshTs("task_spawn"), true);
});

test("a harbor with no folder from the app never works in the filesystem root (2026-12-10)", async () => {
  const { harborDefaultCwd } = await import("../src/remote/folderBrowse.ts");
  // launchd and an app opened from Finder start in "/": the agent would get the whole disk.
  assert.equal(harborDefaultCwd("/", "/Users/someone"), "/Users/someone");
  // A harbor started in a terminal keeps the folder it was started in.
  assert.equal(harborDefaultCwd("/Users/someone/project", "/Users/someone"), "/Users/someone/project");
  if (process.platform === "win32") assert.equal(harborDefaultCwd("C:\\", "C:\\Users\\someone"), "C:\\Users\\someone");
});
