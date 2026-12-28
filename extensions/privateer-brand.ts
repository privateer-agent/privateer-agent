// Privateer branding for Pi's TUI + the account (sign-in) surface. Three concerns
// live together here because they share one piece of state — whether this terminal
// is signed in to a Privateer account:
//
//   1. A branded startup header — a small anchor beside PRIVATEER in block letters, the
//      tagline, then labelled rows (account, folder, project, updates, news).
//   2. A live status-bar badge (⚓ account) showing the sign-in state at a glance.
//   3. Auth UX — /login, /logout, and a /privateer hub — which drive the
//      device-code flow the account channel needs.
//
// ONE vocabulary, deliberately: log in / log out. This file used to avoid shadowing
// Pi's built-in /login and /logout and shipped /signin and /signout alongside them,
// which left the user with two auth vocabularies and — worse — a /logout that did
// not log you out. Pi's /logout only clears Pi's own authStorage; the Privateer
// machine login lives in ~/.privateer/credentials.json and survived it, so /logout
// on a signed-in machine reported "No stored credentials to remove" and changed
// nothing. We now own both verbs: /logout here is canonical and Pi's built-in is
// redirected to it (patches/, same mechanism as the /model → /models redirect).
// /signin and /signout stay as undocumented aliases for muscle memory.
//
// The account provider also registers unconditionally (see makeAccountProvider), so
// Privateer appears under Pi's "Use a subscription" list and a first-time user can
// log in that way too. On a successful login we hot-register the account provider so
// privateer/* models appear immediately (the account catalog refreshes to the live
// listing without a restart).

import { readFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as priv from "../src/auth/privateer.ts";
import {
  armAccountCredential,
  dropPersistedAccountCredential,
  dropPersistedAccountCredentialBeforeExit,
  makeAccountProvider,
  verificationLink,
} from "../src/providers/account.ts";
import { resolveSignedInModel, savedPiDefaultSpec } from "../src/providers/defaultModel.ts";
import { canOpenBrowser, openInBrowser } from "../src/util/openBrowser.ts";
import {
  contextStats,
  estimateTokens,
  fmtBytes,
  onContextChanged,
} from "../src/context.ts";
import { onPackUpdatesChanged, pendingCliUpdate, pendingPackUpdates } from "../src/updates.ts";
import { type Palette, paletteFor } from "../src/ui/palette.ts";

const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.3.0";
  }
})();

// The header never paints with a theme colour. Those are only readable when the theme matches
// the terminal, and a saved "light" theme on a dark window (or a background Pi couldn't detect)
// made it dark-on-dark. So every cell is one of two things:
//   - the terminal's OWN default ink on its own background, bold for emphasis; or
//   - a fixed 256-colour ink on a fixed plate (the gold label on a row that needs attention).
// No dim text, and nothing is told apart by hue alone.
const RESET = "\x1b[0m";
const bold = (s: string): string => `\x1b[1m${s}${RESET}`;
const attention = (s: string): string => `\x1b[1;38;5;16;48;5;220m${s}${RESET}`;

// Pixel art, drawn with half-blocks so a text row packs two pixel rows. Only █ ▀ ▄ are used:
// they are in every console font, legacy Windows included. Keep the row counts even.
function halfBlocks(rows: string[]): string[] {
  const out: string[] = [];
  for (let r = 0; r < rows.length; r += 2) {
    let line = "";
    for (let x = 0; x < rows[r].length; x++) {
      const top = rows[r][x] === "#";
      const bottom = rows[r + 1][x] === "#";
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    out.push(line);
  }
  return out;
}

// Our mark, small: the padlock as the ring of an anchor (no room for the keyhole).
const ANCHOR = halfBlocks([
  "...###...",
  "...#.#...",
  "..#####..",
  "..#####..",
  "....#....",
  "#...#...#",
  "##..#..##",
  ".#######.",
]);

const GLYPHS: Record<string, string[]> = {
  P: ["####.", "#...#", "####.", "#....", "#....", "#...."],
  R: ["####.", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  I: ["###", ".#.", ".#.", ".#.", ".#.", "###"],
  V: ["#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#"],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#.."],
  E: ["#####", "#....", "####.", "#....", "#....", "#####"],
};
const NAME = "PRIVATEER";
const WORDMARK = halfBlocks([0, 1, 2, 3, 4, 5].map((r) => [...NAME].map((c) => GLYPHS[c][r]).join(".")));

// Code points that terminals render two cells wide. Two groups matter to us: the CJK /
// fullwidth ranges, and the symbols Unicode gives *emoji presentation by default* — the
// second group is the trap, because they look like ordinary BMP dingbats. ⚓ (U+2693) is
// one, and counting it as one cell pushed the banner's right border a column past the
// frame on the PRIVATEER.md row. The list is the complete BMP Emoji_Presentation set plus
// the astral emoji planes, so swapping in another glyph can't quietly reintroduce that.
const WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0],
  [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
  [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5],
  [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5],
  [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728],
  [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
];

function isWide(cp: number): boolean {
  return WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

// Visible width in terminal cells: SGR escapes are free, combining marks are free, and
// wide glyphs cost two. A variation selector re-negotiates the *previous* glyph's
// presentation (FE0F → emoji/wide, FE0E → text/narrow), so it adjusts the running total
// rather than contributing width of its own.
function vlen(s: string): number {
  const plain = s.replace(/\x1b\[[0-9;]*m/g, "");
  let w = 0;
  let prevWide = false;
  for (const ch of plain) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0xfe0f) {
      if (!prevWide) { w += 1; prevWide = true; }
      continue;
    }
    if (cp === 0xfe0e) {
      if (prevWide) { w -= 1; prevWide = false; }
      continue;
    }
    // Combining marks and zero-width joiners/spaces stack onto the previous cell.
    if ((cp >= 0x0300 && cp <= 0x036f) || cp === 0x200b || cp === 0x200d || cp === 0xfeff) continue;
    prevWide = isWide(cp);
    w += prevWide ? 2 : 1;
  }
  return w;
}

// Word-wrap PLAIN text to `max` cells, breaking a word only when it is longer than a whole
// line (a deep path). The header wraps rather than clips: a line that is cut off is unreadable.
function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    if (line && vlen(`${line} ${word}`) <= max) {
      line += ` ${word}`;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const ch of word) {
      if (line && vlen(line + ch) > max) {
        lines.push(line);
        line = "";
      }
      line += ch;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Strip ESC/C0/C1 control bytes from any value we did NOT author before it lands in a
// render line. Account email/id/pubkey come from the server (via credentials.json),
// the device user_code + verification_uri come off the device-code response, and cwd
// comes from the filesystem — none is guaranteed free of raw escape sequences, which
// would otherwise reach the terminal unsanitized. Our own SGR color codes are added
// AFTER cleaning the untrusted substring, so they're preserved; normal printable text
// (including Unicode) is untouched.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f]", "g");
function clean(s: unknown): string {
  return String(s ?? "").replace(CONTROL_RE, "");
}

// Collapse $HOME to ~ in an absolute path, and strip control bytes (paths come off the
// filesystem). Shared by the cwd line and the PRIVATEER.md line.
function shortPath(p: string): string {
  const home = homedir();
  const short = p === home || p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
  return clean(short);
}

function shortCwd(): string {
  return shortPath(process.cwd());
}

// One labelled row under the name. `alert` puts the label on a gold plate.
type Row = { label: string; text: string; alert?: boolean };

// Signed in → who. Signed out → how to sign in, and an alert when the current model bills to
// a Privateer account and so can't run until they do.
function accountRow(modelProvider?: string): Row {
  const u = priv.currentUser();
  if (u) {
    const text = clean(u.email ?? (u.solanaPublicKey ? u.solanaPublicKey.slice(0, 6) + "…" : u.id));
    return { label: "Account", text };
  }
  return modelProvider === "privateer"
    ? { label: "Account", text: "Not signed in. Type /login to use this model", alert: true }
    : { label: "Account", text: "Not signed in. Type /login to connect" };
}

// The project-context file: which one applies, and what it costs on every single turn. That
// price is charged per request and shown nowhere else, so show it here, and say so loudly when
// a file was too big to load whole. Read at render time, so it follows /init.
function contextRow(): Row {
  const { files, loadedBytes, truncated } = contextStats();
  if (files.length === 0) return { label: "Project", text: "No PRIVATEER.md. Type /init to add one" };
  // The nearest (deepest, wins-last) file; "+N" counts the ancestors that also apply.
  // Just its name when it sits in the current folder, which the row above already shows.
  const path = files[files.length - 1].path;
  const nearest = dirname(path) === process.cwd() ? clean(basename(path)) : shortPath(path);
  const more = files.length > 1 ? ` +${files.length - 1}` : "";
  if (truncated) {
    return { label: "Project", text: `${nearest}${more} is too big, ${fmtBytes(loadedBytes)} loaded. See /context`, alert: true };
  }
  return { label: "Project", text: `${nearest}${more}, ~${(estimateTokens(loadedBytes) / 1000).toFixed(1)}k tokens a turn` };
}

// Updates. Both read caches filled by background checks (bin/privateer-tui for the CLI,
// extensions/privateer-update.ts for tool packs), so the header never waits on the network,
// and neither row exists when there is nothing to fetch.
function updateRows(): Row[] {
  const rows: Row[] = [];
  const latest = pendingCliUpdate(VERSION);
  if (latest) rows.push({ label: "Update", text: `v${clean(latest)} is ready. Run privateer update`, alert: true });
  const packs = pendingPackUpdates();
  if (packs.length > 0) {
    const what =
      packs.length === 1
        ? `Update ready for ${clean(packs[0].displayName)}`
        : `${packs.length} tool pack updates ready`;
    rows.push({ label: "Packs", text: `${what}. Type /update`, alert: true });
  }
  return rows;
}

// The newest entry of the hand-curated What's New list, kept in src/config/whatsNew.json so
// the release guard (scripts/check-whats-new.mjs) can read it without loading the TUI. `short`
// is the header's wording; without one the full text wraps.
const NEWS: Row[] = (() => {
  try {
    const list = JSON.parse(readFileSync(new URL("../src/config/whatsNew.json", import.meta.url), "utf8"));
    const item = Array.isArray(list?.items) ? list.items[0] : undefined;
    const text = item?.short ?? item?.text;
    if (!text) return [];
    return [{ label: "New", text: item.cmd ? `${text} ${item.cmd}` : text }];
  } catch {
    return []; // a header without the news beats no header
  }
})();

const TAGLINE = "Chart your own course privately.";
const MARGIN = " "; // lines the header up with the transcript's one-cell padding
const LABEL_W = 10;
const GAP = "  ";

function renderBanner(width: number, modelProvider?: string): string[] {
  const inner = Math.max(LABEL_W + 8, width - 2);
  const out: string[] = [""];

  // The anchor stands one row taller than the letters, so they share a baseline.
  const large = ANCHOR[0].length + GAP.length + WORDMARK[0].length <= inner;
  const beside = large ? ["", ...WORDMARK] : ["", bold(NAME), `v${VERSION}`, ""];
  ANCHOR.forEach((row, i) => out.push(`${row}${GAP}${beside[i]}`));
  out.push("", ...wrap(large ? `${TAGLINE} v${VERSION}` : TAGLINE, inner), "");

  const rows = [
    accountRow(modelProvider),
    { label: "Folder", text: shortCwd() } as Row,
    contextRow(),
    ...updateRows(),
    ...NEWS,
  ];
  for (const { label, text, alert } of rows) {
    wrap(text, inner - LABEL_W).forEach((line, i) => {
      const left = i > 0 ? " ".repeat(LABEL_W) : (alert ? attention(label) : label) + " ".repeat(LABEL_W - label.length);
      out.push(`${left}${bold(line)}`);
    });
  }
  out.push(""); // Pi puts nothing between the header and the first message
  return out.map((line) => (line ? `${MARGIN}${line}`.trimEnd() : ""));
}

// A Pi header Component (setHeader factory return). Captures the model provider so the account
// row reflects the picked model. Exported for tests/banner.test.ts.
export function headerComponent(modelProvider?: string) {
  return {
    render: (width: number): string[] => renderBanner(width, modelProvider),
    invalidate() {},
  };
}

// Short account label for the footer badge.
function accountBadge(): string {
  const u = priv.currentUser();
  if (!u) return "⚓ guest";
  const label = clean(u.email ? u.email.split("@")[0] : u.solanaPublicKey ? u.solanaPublicKey.slice(0, 6) + "…" : u.id);
  return `⚓ ${label}`;
}

export default function privateerBrand(pi: any): void {
  let currentModelProvider: string | undefined;
  let ctxRef: any = null;

  // TEMP debug trace (PRIVATEER_DEBUG=1): append a line to ~/.privateer/brand-debug.log
  // so we can see, from a real sign-in, whether the refresh path fires and with what state.
  const dbg = (msg: string): void => {
    if (!process.env.PRIVATEER_DEBUG) return;
    try {
      const home = process.env.PRIVATEER_HOME || join(homedir(), ".privateer");
      appendFileSync(join(home, "brand-debug.log"), `${new Date().toISOString()} ${msg}\n`);
    } catch {
      /* best effort */
    }
  };

  const setHeader = (ctx: any) => ctx?.ui?.setHeader?.(() => headerComponent(currentModelProvider));

  const refresh = (ctx: any) => {
    dbg(`refresh: hasUI=${!!ctx?.hasUI} hasSetHeader=${typeof ctx?.ui?.setHeader} user=${priv.currentUser()?.email ?? null}`);
    if (!ctx?.hasUI) return;
    setHeader(ctx);
    ctx?.ui?.setStatus?.("account", accountBadge());
  };

  // Drop Pi's PERSISTED account credential (the "privateer" entry in auth.json).
  // Pi reuses this credential on the next launch and refreshes it only when it
  // EXPIRES — never reactively on a 401 (see the LIFECYCLE HAZARD note in
  // src/auth/privateer.ts). So whenever the machine login goes away — an explicit
  // /signout, or a revocation/expiry we detect server-side — we MUST also drop this
  // persisted copy, or the next run reuses a token that's already dead server-side
  // and dead-ends on the first inference. Removing it makes the next /signin spawn a
  // fresh session. Reached via the model registry (constructed with the auth
  // storage; see session.ts). Best-effort: nothing persisted → nothing to do.
  //
  // Two flavours, because auth.json is machine-global and shared by every Privateer
  // terminal (see providers/account.ts dropPersistedAccountCredential):
  //   - `force` for sign-out / expiry, where the whole token family is revoked and the
  //     entry is dead for every terminal;
  //   - the default ownership-checked drop for THIS process's exit, which must not
  //     delete the credential another running terminal is using.
  // `ctx` is no longer passed through: pi 0.84 removed ctx.modelRegistry.authStorage, so
  // the store is resolved from piAuthStore() inside. Kept in the signature because every
  // caller here is a Pi command handler that has one, and dropping the parameter would
  // churn call sites for no gain. Fire-and-forget as before — the drop is best-effort and
  // the server-side TTL is the fallback — but the promise is now caught explicitly rather
  // than left to become an unhandled rejection.
  const dropPersistedAccount = (_ctx: any, opts: { force?: boolean } = {}): void => {
    void dropPersistedAccountCredential(opts).catch(() => { /* best effort — server TTL covers it */ });
  };

  // /update — run the global npm install in a child process and report the outcome via
  // notify (the TUI keeps running the OLD code; npm swaps the global bin's inode in
  // place, so replacing it under us is safe and the new version loads on next launch).
  async function doUpdate(ctx: any): Promise<void> {
    ctx?.ui?.notify?.("Updating Privateer — running npm install -g privateer-agent@latest…", "info");
    try {
      const { execFile } = await import("node:child_process");
      const stderr: string = await new Promise((resolve, reject) => {
        execFile(
          "npm",
          ["install", "-g", "privateer-agent@latest"],
          { timeout: 180_000 },
          (err, _out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(String(errOut || ""))),
        );
      });
      void stderr;
      ctx?.ui?.notify?.("Updated. Restart `privateer` to run the new version.", "info");
    } catch (e) {
      ctx?.ui?.notify?.(
        `Update failed: ${(e as Error).message || e}. Try manually: npm install -g privateer-agent@latest`,
        "error",
      );
    }
  }

  // /login. Signing in must leave the terminal ABLE TO PROMPT, not merely "connected" —
  // so this runs the device flow, hot-registers the account provider, then hands off to
  // activateSignedInModel to arm the channel and select the model. Every step reports.
  async function doSignIn(ctx: any): Promise<void> {
    if (priv.hasCredentials()) {
      const u = priv.currentUser();
      // Already linked: still make sure THIS session can use the account (a terminal
      // launched before the login, or one whose channel never armed, otherwise sits
      // "signed in" and unusable), then point at the two things they might have meant.
      await activateSignedInModel(ctx, { switchModel: false });
      return ctx?.ui?.notify?.(
        `Signed in as ${u?.email ?? u?.id}. Run /logout to switch accounts, or /login keys to add a provider API key.`,
        "info",
      );
    }
    ctx?.ui?.notify?.("Connecting to Privateer — requesting a device code…", "info");
    try {
      const p = paletteFor(ctx?.ui?.theme);
      const user = await priv.runDeviceLogin({
        onCode: (code: any) => {
          // Absolute url: the server sends it scheme-less, and this line is what the
          // user copies into a browser. See providers/account.ts verificationLink.
          const uri = clean(verificationLink(code.verification_uri_complete ?? code.verification_uri));
          const userCode = clean(code.user_code);
          // Browser-first sign-in: the URL carries the code, so the page opens straight
          // onto the Authorize screen — the user clicks, never types. Best-effort and
          // fire-and-forget: the copy below decides its wording SYNCHRONOUSLY off
          // canOpenBrowser (SSH/headless → the old app-approve copy), and the printed
          // link stays either way, so a launcher that silently fails costs nothing.
          const opening = Boolean(uri) && canOpenBrowser();
          if (opening) void openInBrowser(uri);
          ctx?.ui?.setWidget?.(
            "privateer-signin",
            [
              `${p.INK}⚓ Sign in to Privateer${p.RESET}`,
              opening
                ? `${p.DIM}Authorize this terminal in the browser window that just opened.${p.RESET}`
                : `${p.DIM}Approve this terminal in the Privateer app:${p.RESET}`,
              `   code   ${p.BOLD}${p.ACCENT}${userCode}${p.RESET}${opening ? `${p.DIM} — check it matches the one in your browser${p.RESET}` : ""}`,
              uri ? `${p.DIM}   ${opening ? "no browser? open" : "or open"} ${p.RESET}${p.INK}${uri}${p.RESET}` : "",
              `${p.DIM}   waiting for approval… ${p.RESET}${p.DIM}(esc to cancel · ${p.RESET}${p.INK}/login keys${p.DIM} to use your own API key instead)${p.RESET}`,
            ].filter(Boolean),
            { placement: "aboveEditor" },
          );
        },
      });
      ctx?.ui?.setWidget?.("privateer-signin", undefined);
      // Hot-register the account provider so privateer/* models appear without a restart.
      try {
        await makeAccountProvider()(pi);
      } catch {
        /* provider list fetch failed — models appear on next launch */
      }
      refresh(ctx);
      ctx?.ui?.notify?.(`Signed in as ${user.email ?? user.id}.`, "info");
      // Arm the account channel and select the model, IN THIS SESSION. runDeviceLogin
      // fires onSignedIn too, which does the same work — this await is what makes the
      // outcome (and any failure) land before we hand the prompt back to the user.
      await activateSignedInModel(ctx);
    } catch (e) {
      ctx?.ui?.setWidget?.("privateer-signin", undefined);
      ctx?.ui?.notify?.((e as Error).message || "Sign-in failed.", "error");
    }
  }

  // Log out of this MACHINE — the login and every terminal spawned from it (see
  // priv.logout). Unlike the old terminal-scoped sign-out this makes a blocking
  // network call, so say what's happening before the round trip rather than after.
  async function doSignOut(ctx: any): Promise<void> {
    if (!priv.hasCredentials()) return ctx?.ui?.notify?.("Not signed in.", "info");
    const u = priv.currentUser();
    ctx?.ui?.notify?.("Signing out of Privateer…", "info");
    await priv.logout(); // never throws: local state is wiped whatever the network did
    dropPersistedAccount(ctx, { force: true }); // the whole family is revoked, not just ours
    refresh(ctx);
    ctx?.ui?.notify?.(
      `Signed out${u?.email ? ` (${u.email})` : ""} — this machine and its terminals. Drop anchor for now.`,
      "info",
    );
  }

  function showStatus(ctx: any): void {
    const u = priv.currentUser();
    ctx?.ui?.notify?.(
      u
        ? `Signed in to Privateer as ${u.email ?? u.id}.`
        : "Not logged in. Run /login to connect your Privateer account.",
      "info",
    );
  }

  // Make the terminal USABLE the instant the user signs in — the whole point of
  // logging in, and the step that used to be missing. Two halves, in this order:
  //
  //   1. ARM the account channel. Pi stores an OAuth credential only for a login it
  //      drove itself, so after our own device-code /login the `privateer` provider has
  //      no key at all. Arming first also matters for the now-common case where the
  //      launch model ALREADY is the account model (a signed-out terminal boots on it,
  //      see providers/defaultModel.ts): there's no switch to make, only a key to fetch,
  //      and the old early-return skipped it and left the next prompt to fail.
  //   2. SWITCH the live model, if we aren't already on it. A terminal that launched on
  //      a BYO key stays on that key otherwise, so signing in appears to do nothing.
  //
  // resolveSignedInModel picks Tinfoil GLM 5.2 — direct (client-attested) when a Tinfoil
  // key is present, over the subscription otherwise. A deliberate PRIVATEER_MODEL is
  // never overridden. Idempotent: sign-in fires this twice by design (once when
  // credentials land, once when the channel is ready), and a second run is a no-op.
  // Best-effort — but a failure is now REPORTED, because silently leaving the user on an
  // unusable model is exactly the bug this replaces.
  let activating = false;
  async function activateSignedInModel(ctx: any, opts: { switchModel?: boolean } = {}): Promise<void> {
    if (activating || process.env.PRIVATEER_MODEL?.trim()) return; // in-flight, or a deliberate override
    activating = true;
    try {
      const spec = resolveSignedInModel();
      const slash = spec.indexOf("/");
      if (slash <= 0) return;
      const provider = spec.slice(0, slash), id = spec.slice(slash + 1);

      // The account channel needs a live session token before any privateer/* model can
      // run. Retry briefly: this can be racing the credential the login itself minted.
      if (provider === "privateer") {
        let armed = false;
        for (let attempt = 0; attempt < 3 && !armed; attempt++) {
          armed = await armAccountCredential(ctx, { notify: false });
          if (!armed) await new Promise((r) => setTimeout(r, 500));
        }
        if (!armed) {
          dbg("activateSignedInModel: account channel not armed");
          ctx?.ui?.notify?.(
            "Signed in, but this terminal couldn't open an account session. Check your connection and run /login again, or sign a terminal out in the app if you're at the device limit.",
            "error",
          );
          return;
        }
      }

      // Re-running /login while already signed in arms the channel but must NOT move the
      // user off a model they picked with /models. Only a genuine sign-in switches.
      if (opts.switchModel === false) return;

      // Already on the target — the common case now that a signed-out terminal launches
      // on the account model. Nothing to switch, but SAY so: the channel just went live
      // under them, and silence after a login is what made the old flow feel broken.
      const currentSpec = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      if (currentSpec === spec) {
        dbg(`activateSignedInModel: already on ${spec}`);
        refresh(ctx);
        ctx?.ui?.notify?.(`${spec} is ready — private inference on your Privateer account.`, "info");
        return;
      }

      // A saved default the user picked themselves (Pi persists every interactive
      // switch, and the launcher now boots on it) is a standing instruction. When it
      // points anywhere other than the sign-in target, arming the channel — done
      // above — is all sign-in may do: auto-switching would stomp the pick the
      // launcher just honored, one login at a time.
      const saved = savedPiDefaultSpec();
      if (saved && saved !== spec) {
        dbg(`activateSignedInModel: saved default ${saved} is a deliberate pick — not switching`);
        refresh(ctx);
        ctx?.ui?.notify?.("Signed in — account channel armed. Staying on your saved model.", "info");
        return;
      }

      const reg = ctx?.modelRegistry;
      if (!reg?.find || typeof pi.setModel !== "function") return;
      const model = reg.find(provider, id);
      if (!model) {
        // The provider's live catalog may still be loading (or this is the first sign-in
        // of the run, before the account provider was registered). Say something useful
        // rather than stranding them on a model their account can't bill.
        dbg(`activateSignedInModel: ${spec} not in registry`);
        ctx?.ui?.notify?.(`Signed in. Run /models to pick a model — ${spec} isn't loaded yet.`, "warning");
        return;
      }
      // Not persisted, on purpose. Every DELIBERATE switch now writes itself into Pi's
      // settings.json (see writePiDefaultModel in providers/defaultModel.ts), but this
      // one is ours, not the user's — we move them onto the confidential model because
      // they signed in. Writing it would pin a BYO-keyed user to `privateer/…` for
      // good, and hand them a model with no credential the day they log out. The check
      // above already stays off a saved pick; this leaves the unsaved case resolving
      // fresh every launch, which is what it did before signing in.
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const ok = await pi.setModel(model);
          if (ok !== false) {
            currentModelProvider = provider;
            refresh(ctx);
            ctx?.ui?.notify?.(`Now using ${spec} — private inference on your Privateer account.`, "info");
            dbg(`activateSignedInModel: switched to ${spec}`);
            return;
          }
        } catch (e) {
          dbg(`activateSignedInModel: setModel threw ${(e as Error).message}`);
        }
        await new Promise((r) => setTimeout(r, 400)); // registry still settling — retry
      }
      dbg(`activateSignedInModel: gave up switching to ${spec}`);
      ctx?.ui?.notify?.(`Signed in, but couldn't switch to ${spec}. Run /models to pick one.`, "warning");
    } finally {
      activating = false;
    }
  }

  dbg("extension loaded, onSignedIn listener registering");

  pi.on("session_start", (_e: any, ctx: any) => {
    dbg("session_start");
    ctxRef = ctx;
    currentModelProvider = ctx?.model?.provider ?? currentModelProvider;

    // Validate the machine login against the server at launch. The banner/badge
    // otherwise reflect ONLY local credentials.json, so a terminal that was signed
    // out from the app (or whose login expired) keeps showing "connected as …"
    // indefinitely — nothing else spawns a session at startup (Pi reuses its
    // persisted account credential and refreshes it only on expiry, not on a 401).
    // warmSession spawns this terminal's child session from the parent refresh
    // token; if that token was revoked/expired the server 401s, which clears the
    // local credentials and fires onSessionExpired — flipping the banner to "not
    // signed in" right here at launch instead of dead-ending on the first prompt.
    // Fire-and-forget: warmSession swallows transient errors, and the
    // onSessionExpired handler below owns the UI update.
    void priv.warmSession();

    if (!ctx?.hasUI) return; // headless (print/json): no banner or prompts
    ctx?.ui?.setTitle?.("Privateer");
    refresh(ctx);
    // No startup notify here: the banner's account line already surfaces the
    // "not signed in · /login" prompt, so a second line would just be noise.
  });

  // Keep the header's account line in sync with the picked model (the "this model
  // needs sign-in" state depends on the current provider).
  pi.on("model_select", (e: any, ctx: any) => {
    ctxRef = ctx;
    const next = e?.model?.provider;
    if (next && next !== currentModelProvider) {
      currentModelProvider = next;
      setHeader(ctx);
    }
  });

  // A machine login was newly established. This fires for BOTH sign-in paths — our
  // /signin command AND Pi's /login → "Use a subscription" OAuth flow. doSignIn
  // already refreshes itself, but a /login sign-in has no other hook back to us, so
  // without this the header/badge would keep showing "not signed in" until relaunch.
  priv.onSignedIn(() => {
    dbg(`onSignedIn fired; ctxRef=${ctxRef ? "set" : "null"}`);
    refresh(ctxRef);
    // Activate a confidential model in the live session so the user can prompt right
    // away instead of dead-ending on the keyless launch model. See activateSignedInModel.
    void activateSignedInModel(ctxRef);
  });

  // /init (in privateer-context) just created or changed a PRIVATEER.md — re-render the
  // banner so its context line flips from the "/init" hint to "PRIVATEER.md loaded".
  onContextChanged(() => refresh(ctxRef));

  // privateer-update's background check came back (or an /update cleared the list) —
  // re-render so the ⚑ line appears or disappears without waiting for the next event.
  onPackUpdatesChanged(() => refresh(ctxRef));

  // The terminal is quitting (Ctrl+C, Ctrl+D, /quit, SIGTERM …). Pi awaits this
  // handler inside runtimeHost.dispose() BEFORE process.exit, so it's our one
  // reliable window to revoke the server-side sessions this run created — the
  // account channel Pi drives AND any child session — so the terminal drops off the
  // app's Linked Devices list immediately instead of lingering until the rows expire.
  // Only on "quit": the other reasons (new/resume/fork/reload) keep this process
  // alive and reuse the same account credential, so revoking would kill a live session.
  // Best-effort and time-bounded (see revokeLocalSessions); exit must never hang.
  pi.on("session_shutdown", async (e: any) => {
    if (e?.reason && e.reason !== "quit") return;
    await priv.revokeLocalSessions();
    // Pair the revoke with dropping Pi's persisted account credential (the contract
    // in src/auth/privateer.ts): revokeLocalSessions kills the account session
    // server-side, so leaving the persisted copy behind would make the NEXT launch
    // reuse a token that's already dead and dead-end on its first prompt (Pi doesn't
    // refresh on a 401). Mirrors the harbor's shutdown (harbor/index.ts).
    // Ownership-checked (no force): revokeLocalSessions killed OUR sessions only, so a
    // persisted entry belonging to another running terminal must survive our exit.
    // Awaited, unlike the drops below: this process is about to exit.
    await dropPersistedAccountCredentialBeforeExit();
  });

  // The machine login was invalidated server-side (TTL lapsed or revoked in the app):
  // announce it and reflect it in the badge/header immediately.
  priv.onSessionExpired(() => {
    // clearCredentials() has already wiped the local machine login; also drop Pi's
    // persisted account credential so the next prompt/launch doesn't reuse a token
    // that's now dead server-side (see dropPersistedAccount). Forced: the machine login
    // is gone, so the entry can't be useful to any terminal on this machine.
    dropPersistedAccount(ctxRef, { force: true });
    refresh(ctxRef);
    ctxRef?.ui?.notify?.("Your Privateer session expired. Run /login to sign back in.", "warning");
  });

  pi.registerCommand?.("update", {
    description: "Update Privateer to the latest release (npm i -g privateer-agent@latest)",
    handler: (_args: string, ctx: any) => doUpdate(ctx),
  });
  // ONE vocabulary: log in / log out. Pi's own built-ins are /login and /logout, so
  // matching them is what makes the pair feel like a single concept instead of two
  // half-overlapping ones (Pi's /logout used to clear only Pi's authStorage while the
  // machine login lived on, which read as "logout doesn't work"). doSignIn/doSignOut
  // are canonical; patches/ redirects Pi's built-ins to `/privateer login|logout`
  // rather than to these registrations, so the redirect can't re-enter the branch it
  // was dispatched from — the same mechanism as the /model → /models redirect.
  //
  // In interactive mode that redirect means the built-in wins and these two never
  // dispatch (patches/ also silences the resulting conflict warning). They stay
  // registered for rpc/print mode, which has no such redirect and reaches them by name.
  //
  // signin/signout stay registered as undocumented aliases — they were the shipped
  // names, they're in muscle memory and in older docs, and an alias costs nothing.
  pi.registerCommand?.("login", {
    description: "Sign in: your Privateer account, a subscription (/login subscription) or a provider API key (/login keys)",
    handler: (_args: string, ctx: any) => doSignIn(ctx),
  });
  pi.registerCommand?.("logout", {
    description: "Log out of Privateer on this machine (revokes all its terminals)",
    handler: (_args: string, ctx: any) => doSignOut(ctx),
  });
  pi.registerCommand?.("signin", { description: "", handler: (_a: string, ctx: any) => doSignIn(ctx) });
  pi.registerCommand?.("signout", { description: "", handler: (_a: string, ctx: any) => doSignOut(ctx) });
  pi.registerCommand?.("privateer", {
    description: "Privateer account: /privateer [status | login | logout]",
    handler: (args: string, ctx: any) => {
      const sub = String(args ?? "").trim().toLowerCase().split(/\s+/)[0];
      if (sub === "login" || sub === "signin") return doSignIn(ctx);
      if (sub === "logout" || sub === "signout") return doSignOut(ctx);
      return showStatus(ctx);
    },
  });
}
