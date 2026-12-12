// Folder browsing for the app's harbor chat: the phone picks the folder a spawned
// agent works in, the way the desktop's folder chip does, by walking this machine's
// folders one level at a time (`dirs_list` → `dirs_result`).
//
// What crosses the relay is deliberately small, because the relay is not trusted
// with more than it needs:
//   · folder NAMES only — never files, sizes, dates or contents;
//   · paths in the home-collapsed `~/…` form (the context frame's rule), so the
//     account name in the absolute path never leaves the machine;
//   · nothing outside the home folder: `..` that climbs out, an absolute path
//     elsewhere, and a symlink whose target is outside home are all refused;
//   · no hidden folders (`.ssh`, `.privateer`, `.git`…): a dot-folder is config,
//     not a place to put an agent to work, and its name alone says too much.
// The request itself is account-signed (the harbor's guardControl), so the relay
// can't enumerate a linked machine's folders on its own initiative.
import { realpathSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, parse } from "node:path";

/** Most folders one listing returns; the rest are reported as `truncated`. */
export const MAX_FOLDER_ENTRIES = 300;

export interface FolderListing {
  /** The folder listed, as `~` or `~/a/b`. */
  path: string;
  /** Its parent in the same form, or null at the home folder. */
  parent: string | null;
  /** Child folder names, sorted case-insensitively. */
  folders: string[];
  /** More folders than MAX_FOLDER_ENTRIES: the list is cut. */
  truncated: boolean;
}

/**
 * Why a listing failed, for the app to word in its own language. `mac-denied`: macOS
 * refused the folder (Files & Folders privacy for Documents/Desktop/Downloads, a
 * removable or network volume, iCloud Drive) and only the Mac's user can change that.
 */
export type FolderListCode = "mac-denied";

export type FolderListResult = { ok: true; listing: FolderListing } | { ok: false; error: string; code?: FolderListCode };

/** The English reason a harbor sends with `mac-denied` (older apps show it as is). */
export const MAC_DENIED_MESSAGE =
  "Your Mac didn't let Privateer open this folder. On the Mac, allow Privateer in System Settings > Privacy & Security > Files & Folders.";

function homeDir(home?: string): string {
  const h = home ?? homedir();
  try { return realpathSync(h); } catch { return h; }
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** `~`-form of a path already known to sit under `root`. */
function collapsed(root: string, p: string): string {
  const rel = relative(root, p);
  return rel === "" ? "~" : `~/${rel.split(sep).join("/")}`;
}

/**
 * Resolve a folder the app named (`~`, `~/a/b`, or an absolute path) to a real
 * absolute path under the home folder, or null when it is outside home, is not a
 * directory, or doesn't exist. Symlinks are followed and judged by their TARGET.
 */
export function resolveHomeFolder(input: string, home?: string): string | null {
  const root = homeDir(home);
  const raw = (input ?? "").trim();
  if (!raw || raw.includes("\0")) return null;
  let abs: string;
  if (raw === "~") abs = root;
  else if (raw.startsWith("~/")) abs = resolve(root, raw.slice(2));
  else if (isAbsolute(raw)) abs = resolve(raw);
  else return null;
  // Judge the lexical path first so a `..` climb is refused even when the target
  // happens to exist, then the real one so a symlink can't lead out.
  if (!isInside(root, abs)) return null;
  let real: string;
  try { real = realpathSync(abs); } catch { return null; }
  if (!isInside(root, real)) return null;
  try { if (!statSync(real).isDirectory()) return null; } catch { return null; }
  return real;
}

/**
 * Expand a spawn's working folder. `~` and `~/…` are the app's form (it only ever
 * sees home-collapsed paths), so they are expanded against this machine's home; an
 * absolute path is kept as given. Throws when the folder is not there, so a spawn
 * names the problem instead of starting an agent whose every tool fails.
 */
/**
 * Where a harbor puts work the app sent no folder for: its own working folder, unless
 * that is the filesystem root, which is where a login service (launchd, systemd) and an
 * app opened from Finder start. An agent there has the whole disk as its workspace, so
 * the user's home folder is used instead (2026-12-10).
 */
export function harborDefaultCwd(cwd: string = process.cwd(), home: string = homedir()): string {
  return cwd === parse(cwd).root ? home : cwd;
}

export function expandSpawnCwd(cwd: string | undefined, fallback: string, home?: string): string {
  const raw = (cwd ?? "").trim();
  if (!raw) return fallback;
  let abs = raw;
  if (raw === "~" || raw.startsWith("~/")) {
    const h = home ?? homedir();
    abs = raw === "~" ? h : join(h, raw.slice(2));
  }
  let ok = false;
  try { ok = statSync(abs).isDirectory(); } catch { ok = false; }
  if (!ok) throw new Error(`folder not found: ${raw}`);
  return abs;
}

/**
 * List the folders inside `input` (see the header for what is and isn't shown).
 *
 * Asynchronous on purpose: on macOS the first read of Documents, Desktop, Downloads or
 * a volume raises a consent prompt and the read WAITS on it. A synchronous read froze
 * the whole harbor for as long as the prompt sat there, so it couldn't even tell the
 * phone (hostPrompt.ts) that the Mac was asking. Off the event loop it can.
 */
export async function listFolders(input: string, home?: string): Promise<FolderListResult> {
  const root = homeDir(home);
  const dir = resolveHomeFolder(input || "~", home);
  if (!dir) return { ok: false, error: "That folder isn't available. Pick one inside your home folder." };
  let names: string[] = [];
  try {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        // A linked folder is listed only when it leads somewhere still under home.
        try {
          const real = await realpath(join(dir, ent.name));
          isDir = isInside(root, real) && (await stat(real)).isDirectory();
        } catch { isDir = false; }
      }
      if (isDir) names.push(ent.name);
    }
  } catch (e: any) {
    // EPERM is the macOS privacy refusal (a TCC "Don't Allow", now or earlier); plain
    // file permissions give EACCES, which the Mac's privacy settings can't fix.
    if (e?.code === "EPERM" && process.platform === "darwin") return { ok: false, error: MAC_DENIED_MESSAGE, code: "mac-denied" };
    return { ok: false, error: "Couldn't read that folder." };
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  const truncated = names.length > MAX_FOLDER_ENTRIES;
  if (truncated) names = names.slice(0, MAX_FOLDER_ENTRIES);
  const path = collapsed(root, dir);
  const parent = dir === root ? null : collapsed(root, resolve(dir, ".."));
  return { ok: true, listing: { path, parent, folders: names, truncated } };
}
