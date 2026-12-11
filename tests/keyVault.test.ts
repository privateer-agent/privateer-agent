// Pi's agent dir → a disposable directory BEFORE Pi resolves any default path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pv-keyvault-agent-"));

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AuthStorage } from "@earendil-works/pi-coding-agent";
import {
  SERVICE,
  VAULT_KEY,
  buildReference,
  installKeyVault,
  windowsPowerShellPath,
  isStorableSecret,
  migratePlaintextKeys,
  parseReference,
  selectBackend,
  storeAndVerify,
  type KeyVaultBackend,
} from "../bin/key-vault.mjs";

// `/login keys` API keys in the OS credential store (bin/key-vault.mjs + the
// auth-storage / interactive-mode hunks of the Pi patch). What has to hold:
//  - the right store is picked per platform, and none on a machine without one;
//  - a key moves only after it reads back byte-for-byte; otherwise it stays put;
//  - with no store, login and launch behave exactly as before (0600 auth.json);
//  - auth.json never holds the raw key once it is in the store, and Pi still gets it —
//    through the hook, and through stock Pi's own "!command" resolution without it;
//  - OAuth entries (the `privateer` account) and non-literal keys are never touched;
//  - replacing or removing the entry removes the stored secret too.

const g = globalThis as any;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_TOOL = path.join(REPO, "tests", "fixtures", "fake-secret-tool.mjs");
const KEY = "sk-proj-Test_0123456789abcdefXYZ";
const OAUTH = { type: "oauth" as const, access: "acc-jwt", refresh: "ref-tok", expires: 4_102_444_800_000 };

const tmp = (n: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pv-keyvault-${n}-`)));

/** A stand-in Secret Service: the fake secret-tool over its own JSON file. */
function fakeStore(mode = ""): { backend: KeyVaultBackend; items: () => Record<string, string> } {
  const dir = tmp("store");
  const db = path.join(dir, "db.json");
  fs.chmodSync(FAKE_TOOL, 0o755);
  process.env.FAKE_SECRET_STORE = db;
  process.env.FAKE_SECRET_TOOL_MODE = mode;
  return {
    backend: { kind: "secret-service", bin: FAKE_TOOL },
    items: () => {
      try {
        return JSON.parse(fs.readFileSync(db, "utf8"));
      } catch {
        return {};
      }
    },
  };
}
const itemKey = (provider: string) => ["service", SERVICE, "account", provider].join("\u0000");

function writeAuth(data: unknown): string {
  const file = path.join(tmp("auth"), "auth.json");
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  return file;
}
const readAuth = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
/** A lock that records whether it was taken (the real one is Pi's proper-lockfile). */
function spyLock() {
  const calls: string[] = [];
  return { calls, lock: async (f: string) => (calls.push(f), async () => {}) };
}

function withVault<T>(backend: KeyVaultBackend | null, fn: (vault: any) => Promise<T>): Promise<T> {
  const prev = g[VAULT_KEY];
  const vault = installKeyVault({ backend });
  return fn(vault).finally(() => {
    if (prev) g[VAULT_KEY] = prev;
    else delete g[VAULT_KEY];
  });
}

// ── Backend selection ──────────────────────────────────────────────────────────

test("backend selection: Keychain on macOS, DPAPI on Windows, Secret Service on Linux with a session bus", () => {
  const all = () => true;
  assert.deepEqual(selectBackend({ platform: "darwin", env: {}, exists: all }), { kind: "keychain", bin: "/usr/bin/security" });
  assert.equal(selectBackend({ platform: "darwin", env: {}, exists: () => false }), null);

  const win = selectBackend({ platform: "win32", env: { SystemRoot: "D:\\Win" }, exists: all });
  assert.deepEqual(win, { kind: "dpapi", bin: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" });
  assert.equal(selectBackend({ platform: "win32", env: {}, exists: () => false }), null);

  const tool = () => "/usr/bin/secret-tool";
  assert.deepEqual(
    selectBackend({ platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, findOnPath: tool }),
    { kind: "secret-service", bin: "/usr/bin/secret-tool" },
  );
  assert.deepEqual(
    selectBackend({ platform: "linux", env: { XDG_RUNTIME_DIR: "/run/user/1000" }, exists: (p) => p === "/run/user/1000/bus", findOnPath: tool }),
    { kind: "secret-service", bin: "/usr/bin/secret-tool" },
    "the bus socket alone is enough (DBUS_SESSION_BUS_ADDRESS is often unset)",
  );
});

test("backend selection: no store on headless Linux / CI, and none when opted out", () => {
  const tool = () => "/usr/bin/secret-tool";
  assert.equal(selectBackend({ platform: "linux", env: {}, exists: () => false, findOnPath: tool }), null, "secret-tool but no session bus");
  assert.equal(selectBackend({ platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "x" }, findOnPath: () => null }), null, "no secret-tool");
  for (const platform of ["darwin", "win32", "linux"] as const) {
    assert.equal(
      selectBackend({ platform, env: { PRIVATEER_KEY_VAULT: "off", DBUS_SESSION_BUS_ADDRESS: "x" }, exists: () => true, findOnPath: tool }),
      null,
    );
  }
});

// ── References ─────────────────────────────────────────────────────────────────

test("references parse back, are unique per write, and a user's own !command is not ours", () => {
  const kc = { kind: "keychain", bin: "/usr/bin/security" } as const;
  const a = buildReference(kc, "openai");
  const b = buildReference(kc, "openai");
  assert.notEqual(a, b, "Pi caches a command's output per process: a re-key must change the reference");
  assert.ok(a.startsWith("!'/usr/bin/security' find-generic-password -s 'Privateer CLI' -a 'openai' -w #privateer-vault:"));
  assert.deepEqual(parseReference(a), { kind: "keychain", bin: "/usr/bin/security", providerId: "openai", keychain: undefined });

  const ss = buildReference({ kind: "secret-service", bin: "/usr/bin/secret-tool" }, "google");
  assert.deepEqual(parseReference(ss), { kind: "secret-service", bin: "/usr/bin/secret-tool", providerId: "google" });

  const dp = buildReference({ kind: "dpapi", bin: "C:\\x\\powershell.exe" }, "openai", "AQAAANCMnd8BFdERjHoAwE/Cl+s=");
  assert.match(dp, /^!"C:\/x\/powershell\.exe" -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.deepEqual(parseReference(dp), { kind: "dpapi", bin: "C:\\x\\powershell.exe", blob: "AQAAANCMnd8BFdERjHoAwE/Cl+s=" });

  assert.equal(parseReference("!op read op://vault/openai/key"), null);
  assert.equal(parseReference(KEY), null);
});

test("Windows: PowerShell is named by absolute path in every reference, never by bare name", async () => {
  // From SystemRoot when the reference is written; C:\\Windows when it is unset or holds
  // anything bash or cmd.exe would expand.
  assert.equal(windowsPowerShellPath({ SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(windowsPowerShellPath({}), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  for (const bad of ["%TEMP%\\x", 'C:\\a"b', "C:\\$HOME", "relative\\dir", "C:\\a`b"]) {
    assert.equal(windowsPowerShellPath({ SystemRoot: bad }), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", bad);
  }

  const backend = selectBackend({ platform: "win32", env: { SystemRoot: "C:\\Program Files (x86)\\Win" }, exists: () => true })!;
  const ref = buildReference(backend, "openai", "AQAAANCMnd8BFdERjHoAwE/Cl+s=");
  // Double-quoted, forward slashes: absolute for Git Bash and cmd.exe alike, nothing either expands.
  assert.ok(
    ref.startsWith('!"C:/Program Files (x86)/Win/System32/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -NonInteractive -EncodedCommand '),
    ref.slice(0, 120),
  );
  assert.doesNotMatch(ref, /^!powershell/i);
  assert.equal(parseReference(ref)?.kind, "dpapi");
  assert.equal(parseReference("!powershell.exe -NoProfile -NonInteractive -EncodedCommand QQBBAA=="), null, "a bare name is never ours");

  // A bare or relative PowerShell is refused outright: no reference, no spawn.
  assert.throws(() => buildReference({ kind: "dpapi", bin: "powershell.exe" }, "openai", "AQ=="));
  assert.equal(await storeAndVerify({ kind: "dpapi", bin: "powershell.exe" }, "openai", KEY), null);
});

test("only literal printable keys are moved; templates and commands stay as Pi reads them", () => {
  assert.equal(isStorableSecret(KEY), true);
  assert.equal(isStorableSecret("key with inner space"), true);
  for (const k of ["", "!op read x", "$OPENAI_API_KEY", "pre${X}", " padded ", "tab\tkey", "ключ", undefined, 42]) {
    assert.equal(isStorableSecret(k), false, String(k));
  }
});

// ── Store + read-back ──────────────────────────────────────────────────────────

test("storeAndVerify: a key that reads back is stored; one that doesn't is removed again", async () => {
  const ok = fakeStore();
  const ref = await storeAndVerify(ok.backend, "openai", KEY);
  assert.ok(ref && parseReference(ref)?.kind === "secret-service");
  assert.equal(ok.items()[itemKey("openai")], KEY);

  const bad = fakeStore("wrong");
  assert.equal(await storeAndVerify(bad.backend, "openai", KEY), null);
  assert.deepEqual(bad.items(), {}, "a write that read back wrong must not linger in the store");

  const refused = fakeStore("refuse");
  assert.equal(await storeAndVerify(refused.backend, "openai", KEY), null);
  assert.equal(await storeAndVerify(ok.backend, "bad id'; rm -rf ~", KEY), null, "provider ids are never shell-quoted cleverly");
  assert.equal(await storeAndVerify(null, "openai", KEY), null);
});

// ── Migration ──────────────────────────────────────────────────────────────────

test("migration moves plaintext keys into the store, verified, and auth.json no longer holds them", async () => {
  const { backend, items } = fakeStore();
  const file = writeAuth({
    openai: { type: "api_key", key: KEY },
    cloudflare: { type: "api_key", key: "cf-key-123", env: { CLOUDFLARE_ACCOUNT_ID: "acct" } },
    privateer: OAUTH,
    anthropic: { type: "api_key", key: "$ANTHROPIC_API_KEY" },
    mistral: { type: "api_key", key: "!op read op://v/mistral" },
  });
  const spy = spyLock();
  const result = await migratePlaintextKeys(file, { backend, lock: spy.lock });

  assert.deepEqual(result.migrated.sort(), ["cloudflare", "openai"]);
  assert.equal(spy.calls.length, 1, "the rewrite happens under auth.json's lock");
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes(KEY) && !text.includes("cf-key-123"), "no raw key left in auth.json");
  const after = readAuth(file);
  assert.deepEqual(after.privateer, OAUTH, "OAuth entries are untouched");
  assert.equal(after.anthropic.key, "$ANTHROPIC_API_KEY");
  assert.equal(after.mistral.key, "!op read op://v/mistral");
  assert.deepEqual(after.cloudflare.env, { CLOUDFLARE_ACCOUNT_ID: "acct" }, "other fields of the entry are kept");
  assert.equal(after.openai.type, "api_key");
  assert.equal(items()[itemKey("openai")], KEY);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // Pi gets the key back — stock resolution first (no hook: a subagent, or an install
  // where the patch couldn't be applied), then through the hook.
  delete g[VAULT_KEY];
  assert.equal(((await AuthStorage.create(file).read("openai")) as any)?.key, KEY, "stock Pi resolves the reference itself");
  await withVault(backend, async () => {
    assert.equal(((await AuthStorage.create(file).read("cloudflare")) as any)?.key, "cf-key-123");
  });

  // Second launch: nothing left to move, so the lock isn't even taken.
  const again = spyLock();
  assert.deepEqual(await migratePlaintextKeys(file, { backend, lock: again.lock }), { migrated: [], kept: [] });
  assert.equal(again.calls.length, 0);
});

test("migration keeps the plaintext entry when the store doesn't read the key back", async () => {
  const { backend, items } = fakeStore("wrong");
  const before = { openai: { type: "api_key", key: KEY }, privateer: OAUTH };
  const file = writeAuth(before);
  const result = await migratePlaintextKeys(file, { backend, lock: spyLock().lock });
  assert.deepEqual(result, { migrated: [], kept: ["openai"] });
  assert.deepEqual(readAuth(file), before, "unverified → the key stays exactly where it was");
  assert.deepEqual(items(), {});
});

test("migration with no credential store leaves auth.json alone (the 0600-file fallback)", async () => {
  const before = { openai: { type: "api_key", key: KEY } };
  const file = writeAuth(before);
  const spy = spyLock();
  const result = await migratePlaintextKeys(file, { backend: null, lock: spy.lock });
  assert.equal(result.reason, "no-store");
  assert.deepEqual(readAuth(file), before);
  assert.equal(spy.calls.length, 0);
  // Missing / unreadable auth.json: nothing to do, never a throw.
  assert.deepEqual(await migratePlaintextKeys(path.join(tmp("none"), "auth.json"), { backend: null }), { migrated: [], kept: [] });
});

test("migration takes Pi's own auth.json lock (proper-lockfile, found from the repo)", async () => {
  const { backend } = fakeStore();
  const file = writeAuth({ openai: { type: "api_key", key: KEY } });
  const result = await migratePlaintextKeys(file, { backend, repoRoot: REPO });
  assert.deepEqual(result.migrated, ["openai"]);
  assert.ok(!fs.existsSync(`${file}.lock`), "lock released");
});

// ── Through Pi's AuthStorage (the patch hunks) ─────────────────────────────────

test("/login keys through Pi's store: the key goes to the store, auth.json gets a reference, /login says where", async () => {
  const { backend, items } = fakeStore();
  const file = writeAuth({ privateer: OAUTH });
  await withVault(backend, async (vault) => {
    const store = AuthStorage.create(file);
    const returned = await store.modify("openai", async () => ({ type: "api_key", key: KEY }));
    assert.deepEqual(returned, { type: "api_key", key: KEY }, "callers get back what they stored");

    assert.ok(!fs.readFileSync(file, "utf8").includes(KEY), "the raw key never reaches auth.json");
    assert.ok(parseReference(readAuth(file).openai.key));
    assert.deepEqual(readAuth(file).privateer, OAUTH);
    assert.equal(items()[itemKey("openai")], KEY);
    assert.equal(((await store.read("openai")) as any)?.key, KEY);
    assert.match(vault.consumeNotice("openai"), /system keyring \(Secret Service\); auth\.json keeps only a reference/);
    assert.equal(vault.consumeNotice("openai"), undefined, "said once");

    // Re-key: same stored item, new reference, and the NEW key is what reads back.
    await store.modify("openai", async () => ({ type: "api_key", key: "sk-second-key" }));
    assert.equal(((await AuthStorage.create(file).read("openai")) as any)?.key, "sk-second-key");
    assert.equal(items()[itemKey("openai")], "sk-second-key");

    // OAuth writes (the account channel) pass through untouched.
    const fresh = { ...OAUTH, access: "acc-2" };
    await store.modify("privateer", async () => fresh);
    assert.deepEqual(readAuth(file).privateer, fresh);

    // Removing the key (Pi's logout → AuthStorage.delete) removes the stored secret.
    await store.delete("openai");
    assert.equal(readAuth(file).openai, undefined);
    assert.equal(items()[itemKey("openai")], undefined, "the stored secret goes with the entry");
  });
});

test("replacing a stored key with a non-vault credential drops the stored secret", async () => {
  const { backend, items } = fakeStore();
  const file = writeAuth({});
  await withVault(backend, async () => {
    const store = AuthStorage.create(file);
    await store.modify("openai", async () => ({ type: "api_key", key: KEY }));
    assert.equal(items()[itemKey("openai")], KEY);
    await store.modify("openai", async () => ({ type: "api_key", key: "$OPENAI_API_KEY" }));
    assert.equal(readAuth(file).openai.key, "$OPENAI_API_KEY");
    assert.equal(items()[itemKey("openai")], undefined);
  });
});

test("no credential store: login still succeeds, the key is saved as before, and /login says so", async () => {
  const file = writeAuth({});
  await withVault(null, async (vault) => {
    const store = AuthStorage.create(file);
    await store.modify("openai", async () => ({ type: "api_key", key: KEY }));
    assert.equal(readAuth(file).openai.key, KEY, "falls back to the 0600 file, never fails the login");
    assert.equal(((await store.read("openai")) as any)?.key, KEY);
    assert.match(vault.consumeNotice("openai"), /No system credential store is available here, so the key is saved as plain text in .*auth\.json/);
  });
});

test("a store that fails at login time falls back to the file and says why", async () => {
  const { backend } = fakeStore("refuse");
  const file = writeAuth({});
  await withVault(backend, async (vault) => {
    await AuthStorage.create(file).modify("openai", async () => ({ type: "api_key", key: KEY }));
    assert.equal(readAuth(file).openai.key, KEY);
    assert.match(vault.consumeNotice("openai"), /^Couldn't store the key in your system keyring/);
  });
});

// ── The real macOS Keychain (a throwaway keychain file, never the login keychain) ──

test("macOS: a real Keychain round trip (the key reaches `security -i` on stdin, not argv)", { skip: process.platform !== "darwin" }, async () => {
  const dir = tmp("kc");
  const keychain = path.join(dir, "test.keychain-db");
  assert.equal(spawnSync("/usr/bin/security", ["create-keychain", "-p", "pw", keychain]).status, 0);
  try {
    spawnSync("/usr/bin/security", ["unlock-keychain", "-p", "pw", keychain]);
    spawnSync("/usr/bin/security", ["set-keychain-settings", keychain]); // no auto-lock mid-test
    const backend: KeyVaultBackend = { kind: "keychain", bin: "/usr/bin/security", keychain };
    const awkward = `sk-a\\b"c'd!e#f;g|h&i`;
    const file = writeAuth({ openai: { type: "api_key", key: awkward }, privateer: OAUTH });
    const result = await migratePlaintextKeys(file, { backend, repoRoot: REPO });
    assert.deepEqual(result.migrated, ["openai"]);
    assert.ok(!fs.readFileSync(file, "utf8").includes(awkward));

    const find = () =>
      spawnSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", "openai", "-w", keychain], { encoding: "utf8" });
    assert.equal(find().stdout.trimEnd(), awkward);

    delete g[VAULT_KEY];
    assert.equal(((await AuthStorage.create(file).read("openai")) as any)?.key, awkward, "stock Pi, via its shell");
    await withVault(backend, async () => {
      const store = AuthStorage.create(file);
      assert.equal(((await store.read("openai")) as any)?.key, awkward, "the hook, in-process");
      await store.delete("openai");
    });
    assert.notEqual(find().status, 0, "deleted from the Keychain with the entry");
  } finally {
    spawnSync("/usr/bin/security", ["delete-keychain", keychain]);
  }
});
