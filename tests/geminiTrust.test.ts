import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geminiFolderTrusted, geminiToolsNote } from "../src/external/geminiTrust.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "gemini-trust-")));
const home = join(root, "home");
const projects = join(root, "projects");
const repo = join(projects, "repo");
mkdirSync(join(home, ".gemini"), { recursive: true });
mkdirSync(join(repo, "sub"), { recursive: true });
// No system settings file, so only the user's count.
const base = { GEMINI_CLI_HOME: home, GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "none.json") };
const rules = (r: Record<string, string>) => writeFileSync(join(home, ".gemini", "trustedFolders.json"), JSON.stringify(r));
const settings = (s: unknown) => writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify(s));

test("no rule is untrusted; TRUST_FOLDER covers the folder and below", () => {
  rules({});
  assert.equal(geminiFolderTrusted(repo, base), false);
  rules({ [repo]: "TRUST_FOLDER" });
  assert.equal(geminiFolderTrusted(repo, base), true);
  assert.equal(geminiFolderTrusted(join(repo, "sub"), base), true);
  assert.equal(geminiFolderTrusted(projects, base), false);
});

test("TRUST_PARENT trusts the rule's parent; the longest rule wins", () => {
  rules({ [join(projects, "other")]: "TRUST_PARENT" });
  assert.equal(geminiFolderTrusted(repo, base), true);
  rules({ [projects]: "TRUST_FOLDER", [join(repo, "sub")]: "DO_NOT_TRUST" });
  assert.equal(geminiFolderTrusted(repo, base), true);
  assert.equal(geminiFolderTrusted(join(repo, "sub"), base), false);
});

test("folder trust off, env overrides, unreadable files", () => {
  rules({});
  settings({ security: { folderTrust: { enabled: false } } });
  assert.equal(geminiFolderTrusted(repo, base), true);
  settings({});
  assert.equal(geminiFolderTrusted(repo, { ...base, GEMINI_CLI_TRUST_WORKSPACE: "true" }), true);
  assert.equal(geminiFolderTrusted(repo, { ...base, GEMINI_RESTRICTED_MODE: "true" }), false);
  writeFileSync(join(home, ".gemini", "trustedFolders.json"), "{ not json");
  assert.equal(geminiFolderTrusted(repo, base), undefined);
  writeFileSync(join(home, ".gemini", "trustedFolders.json"), `// mine\n{ "${repo}": "TRUST_FOLDER" }`);
  assert.equal(geminiFolderTrusted(repo, base), true);
});

test("the note: update an old Gemini, trust an untrusted folder, nothing when fine", () => {
  rules({});
  assert.match(geminiToolsNote(repo, undefined, base)!, /Update Gemini CLI to 0\.73 or later/);
  assert.match(geminiToolsNote(repo, "0.60.1", base)!, /\(0\.60\.1\).*Update/);
  const untrusted = geminiToolsNote(repo, "0.73.0", base)!;
  assert.match(untrusted, /doesn't trust this folder/);
  assert.match(untrusted, /\/permissions trust/);
  rules({ [repo]: "TRUST_FOLDER" });
  assert.equal(geminiToolsNote(repo, "0.73.0", base), undefined);
  assert.equal(geminiToolsNote(repo, "0.75.0-nightly.20261212.g2ecf9dce4", base), undefined);
});

test.after(() => rmSync(root, { recursive: true, force: true }));
