// Provider API keys out of plaintext: `/login keys` keys live in the operating system's
// credential store, and auth.json keeps only a reference to them.
//
//   macOS    the login Keychain, through /usr/bin/security
//   Linux    the Secret Service keyring (GNOME Keyring, KWallet…), through secret-tool
//   Windows  DPAPI, CurrentUser scope, through Windows PowerShell; the encrypted blob
//            stays in auth.json and only this Windows account can decrypt it
//   anything else (headless Linux, CI, no session bus): auth.json as before (0600)
//
// THE REFERENCE IS A PI COMMAND VALUE. Stock Pi already resolves an auth.json key that
// starts with "!" by running the rest as a shell command and using its stdout (core/
// resolve-config-value.js). The reference we write is exactly such a command — e.g.
//
//   "!'/usr/bin/security' find-generic-password -s 'Privateer CLI' -a 'openai' -w #privateer-vault:1f2e…"
//
// so a key moved into the store keeps working in EVERY Pi process, patched or not: a
// subagent child, a root-owned global install where our patch could not be applied, a
// harbor or ACP process that never loads this module. The `#…` tail is a shell comment;
// it makes every write's reference unique, because Pi caches a command's output for
// the life of the process and a re-keyed provider must not keep answering with the old
// key.
//
// Where this module IS installed (the launcher preloads bin/key-vault-preload.mjs), our
// pi patch routes auth.json's api_key entries through the hook below instead:
//   - AuthStorage.modify  → protect(): the key goes into the store and is read back
//     before the reference replaces it, so the raw key is never written to disk;
//   - AuthStorage.read    → resolve(): the reference is resolved in-process, async,
//     without a shell (no event-loop stall at startup, no shell differences on Windows);
//   - AuthStorage.delete  → release(): removing the entry removes the stored secret.
// And the preload migrates plaintext entries left by an older version, a run without the
// patch, or a write from a process without the hook.
//
// Plain .mjs with node builtins only: this runs as a `node --import` preload, before Pi
// and before any TypeScript loader. Types live in key-vault.d.mts.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** Keychain service / Secret Service attribute every stored key is filed under. */
export const SERVICE = "Privateer CLI";
/** Where the installed hook lives; the pi patch reads it from here. */
export const VAULT_KEY = Symbol.for("privateer.keyVault");

const TAG = "privateer-vault";

// Windows PowerShell is ALWAYS named by absolute path, in the reference Pi runs through a
// shell and in every direct spawn. A bare `powershell.exe` is resolved by cmd.exe from
// the CURRENT directory first, so a project that ships its own powershell.exe would be
// handed the job of decrypting the user's key. A path character outside this set (a
// quote, %, $, a backtick…) could be expanded by bash or cmd.exe, so such a SystemRoot is
// not trusted and the default location is used instead.
const WIN_PATH_RE = /^[A-Za-z]:[\\/][^"%$`!^&|<>'\r\n]*$/;

/** Absolute path of Windows PowerShell 5.1, from SystemRoot (else C:\Windows). */
export function windowsPowerShellPath(env = process.env) {
  let root = env.SystemRoot || env.windir || "";
  if (!WIN_PATH_RE.test(root)) root = "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const isAbsoluteWinExe = (bin) => typeof bin === "string" && WIN_PATH_RE.test(bin) && /powershell\.exe$/i.test(bin);

// Double quotes and forward slashes: the one spelling of an absolute path that Git Bash
// and cmd.exe both run unchanged (bash would eat backslashes outside quotes; cmd.exe
// needs the quotes once a path has spaces; neither expands anything WIN_PATH_RE allows).
const winQuote = (bin) => `"${bin.replace(/\\/g, "/")}"`;

// Provider ids go into a shell command and a keychain attribute. Pi's own ids are all
// of this shape; anything else stays in auth.json rather than being quoted cleverly.
const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$/;

/**
 * Can this auth.json key value move into the store unchanged?
 *
 * Only literal keys. A value starting with "!" is already a command (ours, or the
 * user's own `!op read …`), and one containing "$" is an env-var template Pi expands —
 * neither is a secret we hold. Printable ASCII with no surrounding whitespace, because
 * Pi trims a command's output and every real provider key is ASCII: anything else keeps
 * its exact bytes by staying where it is.
 */
export function isStorableSecret(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.length <= 8192 &&
    /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(key) &&
    !key.startsWith("!") &&
    !key.includes("$")
  );
}

// ── Backend selection ──────────────────────────────────────────────────────────

function onPath(name, envPath) {
  for (const dir of String(envPath ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * The credential store this machine offers, or null for "keep using auth.json".
 * Cheap: file-existence checks only, never a spawn. Whether the store actually WORKS
 * (a locked keyring, no D-Bus) is found out at write time, by reading the key back.
 *
 * PRIVATEER_KEY_VAULT=off (or "file") keeps keys in auth.json.
 */
const vaultOptedOut = (env = process.env) =>
  ["off", "file", "none", "0"].includes(String(env.PRIVATEER_KEY_VAULT ?? "").trim().toLowerCase());

export function selectBackend({
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
  findOnPath = onPath,
} = {}) {
  if (vaultOptedOut(env)) return null;

  if (platform === "darwin") {
    const bin = "/usr/bin/security";
    return exists(bin) ? { kind: "keychain", bin } : null;
  }
  if (platform === "win32") {
    const bin = windowsPowerShellPath(env);
    return exists(bin) ? { kind: "dpapi", bin } : null;
  }
  // Linux and the other unixes: the Secret Service, which needs a session bus. Without
  // one (SSH into a server, CI, a container) secret-tool can only fail, slowly.
  const bin = findOnPath("secret-tool", env.PATH);
  if (!bin) return null;
  const bus = env.DBUS_SESSION_BUS_ADDRESS || (env.XDG_RUNTIME_DIR && exists(path.join(env.XDG_RUNTIME_DIR, "bus")));
  return bus ? { kind: "secret-service", bin } : null;
}

/** Words for the /login line: where the key went. */
export function describeBackend(backend) {
  switch (backend?.kind) {
    case "keychain": return "the macOS Keychain";
    case "secret-service": return "your system keyring (Secret Service)";
    case "dpapi": return "Windows DPAPI";
    default: return "auth.json";
  }
}

// ── References ─────────────────────────────────────────────────────────────────

const sq = (s) => `'${s}'`;
const shellSafe = (s) => typeof s === "string" && s.length > 0 && !/['\0\r\n]/.test(s);
const nonce = () => crypto.randomBytes(8).toString("hex");
const utf16b64 = (script) => Buffer.from(script, "utf16le").toString("base64");

const PS_PRELUDE = "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;";
const PS_SCOPE = "[Security.Cryptography.DataProtectionScope]::CurrentUser";
const PS_PROTECT =
  PS_PRELUDE +
  "$s=[Console]::In.ReadToEnd();" +
  `$e=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,${PS_SCOPE});` +
  "[Console]::Out.Write([Convert]::ToBase64String($e))";
const psUnprotect = (blob) =>
  `# ${TAG}\n` +
  PS_PRELUDE +
  `$b='${blob}';` +
  `[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b),$null,${PS_SCOPE})))`;

/** The auth.json key value ("!command") that resolves to the stored secret. */
export function buildReference(backend, providerId, blob) {
  if (backend.kind === "keychain") {
    const kc = backend.keychain ? ` ${sq(backend.keychain)}` : "";
    return `!${sq(backend.bin)} find-generic-password -s ${sq(SERVICE)} -a ${sq(providerId)} -w${kc} #${TAG}:${nonce()}`;
  }
  if (backend.kind === "secret-service") {
    return `!${sq(backend.bin)} lookup service ${sq(SERVICE)} account ${sq(providerId)} #${TAG}:${nonce()}`;
  }
  // DPAPI: the blob differs on every encryption, so the reference is unique already.
  // PowerShell by absolute path, never by name (see WIN_PATH_RE).
  if (!isAbsoluteWinExe(backend.bin)) throw new Error("DPAPI reference needs PowerShell's absolute path");
  return `!${winQuote(backend.bin)} -NoProfile -NonInteractive -EncodedCommand ${utf16b64(psUnprotect(blob))}`;
}

const KEYCHAIN_RE = /^!'([^']+)' find-generic-password -s '([^']+)' -a '([^']+)' -w(?: '([^']+)')? #privateer-vault:[0-9a-f]+$/;
const SECRET_TOOL_RE = /^!'([^']+)' lookup service '([^']+)' account '([^']+)' #privateer-vault:[0-9a-f]+$/;
const DPAPI_RE = /^!"([A-Za-z]:\/[^"%$`!^&|<>'\\\r\n]*\/powershell\.exe)" -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/i;

/** Parse a reference this module wrote; null for anything else (incl. a user's own "!cmd"). */
export function parseReference(key) {
  if (typeof key !== "string" || !key.startsWith("!")) return null;
  let m = KEYCHAIN_RE.exec(key);
  if (m && m[2] === SERVICE) return { kind: "keychain", bin: m[1], providerId: m[3], keychain: m[4] };
  m = SECRET_TOOL_RE.exec(key);
  if (m && m[2] === SERVICE) return { kind: "secret-service", bin: m[1], providerId: m[3] };
  m = DPAPI_RE.exec(key);
  if (m) {
    const script = Buffer.from(m[2], "base64").toString("utf16le");
    const blob = script.startsWith(`# ${TAG}\n`) ? /\$b='([A-Za-z0-9+/=]+)';/.exec(script)?.[1] : undefined;
    if (blob) return { kind: "dpapi", bin: m[1].replace(/\//g, "\\"), blob };
  }
  return null;
}

export const isReference = (key) => parseReference(key) !== null;

/** Do two references name the same stored item (so dropping one would drop the other)? */
function sameItem(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "dpapi") return a.blob === b.blob;
  return a.bin === b.bin && a.providerId === b.providerId && (a.keychain ?? "") === (b.keychain ?? "");
}

// ── Running the OS tools ───────────────────────────────────────────────────────

/** Spawn without a shell; the secret only ever travels on stdin or stdout. */
export function run(bin, args, { input, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.on("error", () => { /* the tool exited without reading; its status says why */ });
    child.stdin.end(input ?? "");
  });
}

// `security -i` reads commands from stdin and tokenises them itself: inside double
// quotes a backslash escapes the next character. That is how the secret reaches the
// Keychain without ever being a process argument (`add-generic-password -w <key>` would
// put it in `ps` output for every user on the machine).
const securityQuote = (s) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

/** Put `secret` in the store. Returns the DPAPI blob for dpapi, true otherwise; false on failure. */
async function storeSecret(backend, providerId, secret) {
  if (backend.kind === "keychain") {
    const kc = backend.keychain ? ` ${securityQuote(backend.keychain)}` : "";
    const line =
      `add-generic-password -U -s ${securityQuote(SERVICE)} -a ${securityQuote(providerId)} ` +
      `-l ${securityQuote(`${SERVICE}: ${providerId}`)} -w ${securityQuote(secret)}${kc}\n`;
    return (await run(backend.bin, ["-i"], { input: line })).code === 0;
  }
  if (backend.kind === "secret-service") {
    // Generous timeout: a locked keyring shows an unlock prompt the user has to answer.
    const r = await run(
      backend.bin,
      ["store", `--label=${SERVICE}: ${providerId}`, "service", SERVICE, "account", providerId],
      { input: secret, timeoutMs: 120_000 },
    );
    return r.code === 0;
  }
  if (backend.kind === "dpapi") {
    const r = await run(backend.bin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", utf16b64(PS_PROTECT)], {
      input: secret,
      timeoutMs: 60_000,
    });
    const blob = r.stdout.trim();
    return r.code === 0 && /^[A-Za-z0-9+/=]+$/.test(blob) ? blob : false;
  }
  return false;
}

/** Resolve a parsed reference in-process (no shell). undefined when it can't. */
async function lookupSecret(ref) {
  let r;
  if (ref.kind === "keychain") {
    r = await run(ref.bin, ["find-generic-password", "-s", SERVICE, "-a", ref.providerId, "-w", ...(ref.keychain ? [ref.keychain] : [])]);
  } else if (ref.kind === "secret-service") {
    r = await run(ref.bin, ["lookup", "service", SERVICE, "account", ref.providerId]);
  } else if (ref.kind === "dpapi") {
    if (!isAbsoluteWinExe(ref.bin)) return undefined;
    r = await run(ref.bin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", utf16b64(psUnprotect(ref.blob))], {
      timeoutMs: 60_000,
    });
  } else {
    return undefined;
  }
  // Same normalisation Pi applies to a command's output.
  const value = r.code === 0 ? r.stdout.trim() : "";
  return value || undefined;
}

/** Remove a stored item. DPAPI has none: its blob lives (and dies) in auth.json. */
async function removeSecret(ref) {
  if (ref.kind === "keychain") {
    await run(ref.bin, ["delete-generic-password", "-s", SERVICE, "-a", ref.providerId, ...(ref.keychain ? [ref.keychain] : [])]);
  } else if (ref.kind === "secret-service") {
    await run(ref.bin, ["clear", "service", SERVICE, "account", ref.providerId]);
  }
}

/**
 * Run the reference exactly the way stock Pi would on this platform's default shell —
 * the path every process WITHOUT the hook takes. POSIX only: on Windows Pi picks Git
 * Bash, WSL bash or cmd.exe at runtime, so the in-process read is the check there.
 */
async function lookupViaShell(reference) {
  if (process.platform === "win32") return undefined;
  const r = await run("/bin/sh", ["-c", reference.slice(1)]);
  const value = r.code === 0 ? r.stdout.trim() : "";
  return value || undefined;
}

/**
 * Move one key into the store. Returns the reference to write in its place, or null
 * when the key must stay in auth.json (no store, the store refused, or the key did not
 * read back byte-for-byte — in which case anything half-written is removed again).
 */
export async function storeAndVerify(backend, providerId, secret) {
  if (!backend || !PROVIDER_RE.test(providerId) || !isStorableSecret(secret)) return null;
  if (!shellSafe(backend.bin) || (backend.keychain !== undefined && !shellSafe(backend.keychain))) return null;
  if (backend.kind === "dpapi" && !isAbsoluteWinExe(backend.bin)) return null;
  let stored;
  try {
    stored = await storeSecret(backend, providerId, secret);
  } catch {
    stored = false;
  }
  // A refused write changed nothing, and an item already filed under this provider may
  // still be what auth.json points at: leave it. Only a write that went through but
  // read back wrong is removed below.
  if (!stored) return null;
  const reference = buildReference(backend, providerId, typeof stored === "string" ? stored : undefined);
  const ref = parseReference(reference);
  const inProcess = ref ? await lookupSecret(ref) : undefined;
  const viaShell = process.platform === "win32" ? secret : await lookupViaShell(reference);
  if (inProcess !== secret || viaShell !== secret) {
    if (ref) await removeSecret(ref).catch(() => {});
    return null;
  }
  return reference;
}

// ── The hook the pi patch calls ────────────────────────────────────────────────

/**
 * Install the hook on globalThis (idempotent per process; a second install replaces
 * the first). `backend` defaults to selectBackend(); pass null to force auth.json, or
 * a backend object (tests use a throwaway keychain or a stand-in secret-tool).
 */
export function installKeyVault({ backend } = {}) {
  let chosen = backend;
  const getBackend = () => (chosen === undefined ? (chosen = selectBackend()) : chosen);
  const notices = new Map();
  // Resolved references, keyed by the reference string. Successes only: a keychain that
  // was locked a minute ago may be unlocked now, so a failure is retried after a pause.
  const resolved = new Map();
  const failedAt = new Map();
  const inflight = new Map();

  const vault = {
    isReference,

    async resolve(key) {
      const hit = resolved.get(key);
      if (hit !== undefined) return hit;
      const failed = failedAt.get(key);
      if (failed !== undefined && Date.now() - failed < 30_000) return undefined;
      // Startup reads every provider's credential several times at once (availability,
      // auth check): one lookup per reference, shared.
      let pending = inflight.get(key);
      if (!pending) {
        const ref = parseReference(key);
        pending = (ref ? lookupSecret(ref).catch(() => undefined) : Promise.resolve(undefined)).then((value) => {
          inflight.delete(key);
          if (value === undefined) failedAt.set(key, Date.now());
          else {
            failedAt.delete(key);
            resolved.set(key, value);
          }
          return value;
        });
        inflight.set(key, pending);
      }
      return pending;
    },

    /**
     * Called by AuthStorage.modify, under auth.json's lock, with the credential about
     * to be written. Returns what to write instead. Never throws: any failure writes
     * the credential exactly as Pi would have.
     */
    async protect(providerId, next, _previous, authPath) {
      if (next?.type !== "api_key" || !isStorableSecret(next.key)) return next;
      const b = getBackend();
      let reference = null;
      try {
        reference = await storeAndVerify(b, providerId, next.key);
      } catch {
        reference = null;
      }
      const file = authPath ?? "auth.json";
      if (!reference) {
        notices.set(
          providerId,
          b
            ? `Couldn't store the key in ${describeBackend(b)}, so it is saved as plain text in ${file} (readable only by your user account).`
            : vaultOptedOut()
              ? `PRIVATEER_KEY_VAULT is off, so the key is saved as plain text in ${file} (readable only by your user account).`
              : `No system credential store is available here, so the key is saved as plain text in ${file} (readable only by your user account).`,
        );
        return next;
      }
      // A re-keyed provider: forget what the old reference resolved to.
      const ref = parseReference(reference);
      for (const k of [...resolved.keys()]) if (sameItem(parseReference(k), ref)) resolved.delete(k);
      resolved.set(reference, next.key);
      notices.set(
        providerId,
        b.kind === "dpapi"
          ? `Key encrypted with Windows DPAPI for your Windows account and saved to ${file}.`
          : `Key stored in ${describeBackend(b)}; ${path.basename(file)} keeps only a reference to it.`,
      );
      return { ...next, key: reference };
    },

    /**
     * Called after auth.json was written (modify) or an entry removed (delete): drop the
     * secret the OLD entry pointed at, unless the new entry points at the same item.
     */
    async release(_providerId, previous, stored) {
      const prev = previous?.type === "api_key" ? parseReference(previous.key) : null;
      if (!prev || prev.kind === "dpapi") return;
      const now = stored?.type === "api_key" ? parseReference(stored.key) : null;
      if (sameItem(prev, now)) return;
      await removeSecret(prev).catch(() => {});
    },

    /** One line for the /login output about where the key went; cleared once read. */
    consumeNotice(providerId) {
      const n = notices.get(providerId);
      notices.delete(providerId);
      return n;
    },
  };
  globalThis[VAULT_KEY] = vault;
  return vault;
}

// ── Migration of plaintext entries ─────────────────────────────────────────────

/**
 * proper-lockfile, from wherever Pi's copy is installed — the same lock Pi takes on
 * auth.json, so a migration never interleaves with another terminal's write.
 */
export function loadLocker(repoRoot) {
  try {
    let dir = path.resolve(repoRoot);
    for (;;) {
      const pkg = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
      if (fs.existsSync(pkg)) {
        const lockfile = createRequire(pkg)("proper-lockfile");
        return (file) => lockfile.lock(file, { realpath: false, stale: 10_000, retries: { retries: 50, minTimeout: 20, maxTimeout: 200 } });
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

function readAuth(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const plaintextEntries = (data) =>
  Object.entries(data ?? {}).filter(([, c]) => c && typeof c === "object" && c.type === "api_key" && isStorableSecret(c.key));

/**
 * Move every plaintext api_key entry in `authPath` into the store. Each key is stored
 * and read back first; only a verified key's entry is rewritten, so a failure anywhere
 * leaves that entry exactly as it was. OAuth and every other entry are untouched.
 *
 * Costs one small file read when there is nothing to move — no store is touched, and
 * the lock library (`lock`, or Pi's proper-lockfile found from `repoRoot`) isn't loaded.
 */
export async function migratePlaintextKeys(authPath, { backend, lock, repoRoot } = {}) {
  const first = readAuth(authPath);
  if (!first || plaintextEntries(first).length === 0) return { migrated: [], kept: [] };
  const b = backend === undefined ? selectBackend() : backend;
  if (!b) return { migrated: [], kept: plaintextEntries(first).map(([id]) => id), reason: "no-store" };
  lock ??= repoRoot ? loadLocker(repoRoot) : null;
  if (!lock) return { migrated: [], kept: plaintextEntries(first).map(([id]) => id), reason: "no-lock" };

  const release = await lock(authPath);
  const migrated = [];
  const kept = [];
  try {
    // Re-read under the lock: another terminal may have written since the peek above.
    const data = readAuth(authPath);
    if (!data) return { migrated, kept };
    for (const [id, cred] of plaintextEntries(data)) {
      const reference = await storeAndVerify(b, id, cred.key).catch(() => null);
      if (reference) {
        data[id] = { ...cred, key: reference };
        migrated.push(id);
      } else {
        kept.push(id);
      }
    }
    if (migrated.length > 0) {
      // Pi's own format and write; the file keeps its mode (0600, set at creation).
      fs.writeFileSync(authPath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    }
  } finally {
    await release();
  }
  return { migrated, kept };
}
