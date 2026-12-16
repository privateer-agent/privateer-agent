/**
 * Autopilot's consequence check — which on-screen actions a person must get to see
 * before they happen.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 *
 * Outside Autopilot every screen action asks (permissions/mode.ts). Inside it, starting
 * the session is the consent and the agent works while the person watches — that is the
 * whole point, and a prompt per click would make it the old feature with extra steps.
 * But "watching" is not "approving": a message is sent, a purchase placed, a file
 * deleted in the time it takes to notice. So the few actions that cannot be taken back
 * still stop, in two strengths:
 *
 *   review   — the overlay names the action and counts down a few seconds. Nothing is
 *              needed to let it go; Stop, Escape twice, or touching the mouse cancels
 *              it. Sending a message, submitting a form, posting.
 *   confirm  — nothing happens until the person says yes. Paying, permanent deletion,
 *              typing a password, anything on an operating-system security dialog,
 *              running a command in a terminal (a terminal is a shell, and the shell
 *              has a permission gate of its own that a keyboard walks around).
 *
 * ── What it reads ────────────────────────────────────────────────────────────
 *
 * Three signals, and any one of them can RAISE the level; none can lower it:
 *
 *   1. The TARGET, from the platform's accessibility API (the helper's `inspect`): the
 *      control's role and label, whether it is a password field, the owning app.
 *   2. The ACTION: a Return pressed in a compose box, a delete chord in Finder.
 *   3. The model's own `intent`, declared on the call. It is the only signal that
 *      understands a button labelled in a language the word lists below don't cover —
 *      and the reason it can only raise: a page on screen can tell the model anything,
 *      so a declared "this is harmless" is worth nothing.
 *
 * A heuristic, and documented as one. Labels are written by applications and web pages;
 * an icon-only "send" arrow has no label at all. The countdown is the backstop for what
 * this misses: the person is watching, and Stop is always on screen.
 *
 * Pure — no I/O — so tests/autopilotConsequence.test.ts pins every rule.
 */

import { isBrowserApp } from "./browser.ts";

export type ConsequenceLevel = "none" | "review" | "confirm";

/** What the platform reports about the control under the pointer, or with focus. */
export interface TargetInfo {
  role?: string; // without the AX prefix: "Button", "TextField"
  subrole?: string;
  label?: string;
  secure?: boolean;
  window?: string;
  app?: { bundleId?: string; name?: string; pid?: number };
}

/** What the model declared an action is for. Only ever raises the level. */
export type DeclaredIntent =
  | "navigate"
  | "send"
  | "submit"
  | "post"
  | "delete"
  | "delete_permanent"
  | "purchase"
  | "credentials"
  | "permission"
  | "run_command";

export interface ActionInfo {
  action: string; // click, double_click, right_click, type, key, drag, scroll, move …
  keys?: string;
  text?: string;
  intent?: string;
  /** Under the pointer for a pointer action; the focused element for keys/typing. */
  target?: TargetInfo;
}

/**
 * What kind of thing is being held, so the overlay can say it in the person's language.
 * `reason` is the same thing in English, for the model and the logs.
 */
export type ConsequenceKind =
  | "send"
  | "submit"
  | "post"
  | "delete"
  | "delete_permanent"
  | "purchase"
  | "credentials"
  | "permission"
  | "run_command"
  | "security_prompt"
  | "press"
  | "trash"
  /** The agent asking to change who's in control (AutopilotController.requestMode). */
  | "mode_teach"
  | "mode_act"
  | "mode_full"
  /** Copilot asking to think on another model that is less private, or costs far more. */
  | "model_private"
  | "model_price";

export interface Consequence {
  level: ConsequenceLevel;
  /** A short phrase: "Send a message in Messages". English; the overlay localizes from `kind`. */
  reason: string;
  kind?: ConsequenceKind;
  /** The control's own label (application text — data, shown quoted), the app, a command. */
  label?: string;
  app?: string;
  command?: string;
}

const NONE: Consequence = { level: "none", reason: "" };

// ─── Word lists ─────────────────────────────────────────────────────────────
// Whole words, case-folded, a few major languages beside English. A label is matched
// if ANY word of it is in a list, so "Send now", "Place your order" and "Supprimer
// définitivement" all land.

const CONFIRM_WORDS = [
  // money
  "pay", "purchase", "buy", "checkout", "subscribe", "donate", "transfer", "withdraw",
  "pagar", "comprar", "payer", "acheter", "commander", "bezahlen", "kaufen", "bestellen",
  // irreversible
  "erase", "permanently", "format", "wipe", "uninstall",
  "definitivamente", "définitivement", "endgültig",
  // permission grants
  "allow", "grant", "authorize", "authorise", "trust",
  "permitir", "autoriser", "erlauben", "zulassen",
];

const CONFIRM_PHRASES = [
  "empty trash", "empty bin", "delete forever", "delete permanently", "delete account",
  "close account", "reset all", "factory reset", "sign in with", "log in with",
  "place order", "place your order", "order now", "complete order", "submit order",
  "confirm payment", "confirm purchase", "move to trash",
];

const REVIEW_WORDS = [
  "send", "post", "publish", "tweet", "reply", "submit", "invite", "comment",
  "upload", "merge", "approve", "book", "reserve", "schedule",
  "delete", "remove", "discard", "trash", "archive", "unsubscribe", "decline",
  "confirm", "deploy", "release", "forward",
  "enviar", "publicar", "responder", "eliminar", "borrar",
  "envoyer", "publier", "répondre", "supprimer",
  "senden", "veröffentlichen", "antworten", "löschen", "entfernen",
];

// ─── Apps ───────────────────────────────────────────────────────────────────

/** The operating system's own security surfaces. Anything clicked or typed here confirms. */
const SECURITY_APPS = new Set([
  "com.apple.SecurityAgent",
  "com.apple.UserNotificationCenter", // macOS privacy (TCC) consent dialogs
  "com.apple.systempreferences",
  "com.apple.Settings",
  "com.apple.keychainaccess",
  "com.apple.Passwords",
  "com.apple.LocalAuthentication.UIAgent",
  "com.apple.CoreServicesUIAgent",
  "com.1password.1password",
  "com.bitwarden.desktop",
]);

/** A Return here runs a command. */
const TERMINAL_APPS = new Set([
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "dev.warp.Warp-Stable",
  "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty",
  "org.alacritty",
  "com.github.wez.wezterm",
  "co.zeit.hyper",
]);

/** A Return in a text box here usually sends. */
const MESSAGING_APPS = new Set([
  "com.apple.MobileSMS",
  "com.apple.mail",
  "com.tinyspeck.slackmacgap",
  "com.hnc.Discord",
  "net.whatsapp.WhatsApp",
  "desktop.WhatsApp",
  "ru.keepcoder.Telegram",
  "org.telegram.desktop",
  "org.whispersystems.signal-desktop",
  "com.microsoft.teams2",
  "com.microsoft.teams",
  "com.microsoft.Outlook",
  "com.facebook.archon",
  "com.tencent.xinWeChat",
  "jp.naver.line.mac",
  "us.zoom.xos",
  "com.readdle.smartemail-Mac",
  "com.superhuman.electron",
]);

const BROWSERS = new Set([
  "com.apple.Safari",
  "com.google.Chrome",
  "com.brave.Browser",
  "com.microsoft.edgemac",
  "company.thebrowser.Browser",
  "org.mozilla.firefox",
  "org.chromium.Chromium",
  "com.vivaldi.Vivaldi",
  "com.operasoftware.Opera",
]);
const inBrowser = (t: TargetInfo | undefined) => BROWSERS.has(bundle(t)) || isBrowserApp(bundle(t));

const FINDER = "com.apple.finder";

// Windows/Linux process names the helpers report as bundleId there.
const TERMINAL_PROCESS = /^(windowsterminal|cmd|powershell|pwsh|wt|gnome-terminal(-server)?|konsole|xterm|alacritty|kitty|wezterm(-gui)?|tilix|terminator|xfce4-terminal)$/i;
const SECURITY_PROCESS = /^(consent|credentialuibroker|logonui|polkit-gnome-authentication-agent-1|polkit-kde-authentication-agent-1|gcr-prompter|pinentry.*)$/i;

// ─── Helpers ────────────────────────────────────────────────────────────────

function words(label: string): string[] {
  return label
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function labelLevel(label: string | undefined): ConsequenceLevel {
  if (!label) return "none";
  const lower = label.toLowerCase();
  if (CONFIRM_PHRASES.some((p) => lower.includes(p))) return "confirm";
  const ws = words(label);
  // Keep labels short-ish: a 40-word paragraph that mentions "send" is body text, not a button.
  if (ws.length > 8) return "none";
  // The verb of a button comes first ("Send now", "Delete message", "Supprimer
  // définitivement"); a noun later on is usually something else ("Order history",
  // "Payment methods"). So only the first three words are read as verbs.
  const lead = ws.slice(0, 3);
  if (lead.some((w) => CONFIRM_WORDS.includes(w))) return "confirm";
  if (lead.some((w) => REVIEW_WORDS.includes(w))) return "review";
  return "none";
}

function appName(t: TargetInfo | undefined): string {
  return t?.app?.name || "this app";
}

function bundle(t: TargetInfo | undefined): string {
  return t?.app?.bundleId ?? "";
}

function isTerminal(t: TargetInfo | undefined): boolean {
  const b = bundle(t);
  return TERMINAL_APPS.has(b) || TERMINAL_PROCESS.test(b);
}

function isSecurityApp(t: TargetInfo | undefined): boolean {
  const b = bundle(t);
  return SECURITY_APPS.has(b) || SECURITY_PROCESS.test(b);
}

function isTextEntry(t: TargetInfo | undefined): boolean {
  const r = (t?.role ?? "").toLowerCase();
  return r === "textfield" || r === "textarea" || r === "searchfield" || r === "combobox" || r === "edit" || r === "document" || r === "text";
}

function normalizeChord(keys: string | undefined): string {
  return (keys ?? "")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/command|meta|super/g, "cmd")
    .replace(/control/g, "ctrl")
    .replace(/option|opt/g, "alt")
    .replace(/backspace/g, "delete")
    .replace(/enter/g, "return");
}

const max = (a: Consequence, b: Consequence): Consequence => {
  const rank = { none: 0, review: 1, confirm: 2 } as const;
  return rank[b.level] > rank[a.level] ? b : a;
};

function fromIntent(intent: string | undefined, t: TargetInfo | undefined): Consequence {
  switch (intent) {
    case "send":
      return { level: "review", kind: "send", app: t?.app?.name, reason: `Send a message in ${appName(t)}` };
    case "submit":
      return { level: "review", kind: "submit", app: t?.app?.name, reason: `Submit a form in ${appName(t)}` };
    case "post":
      return { level: "review", kind: "post", app: t?.app?.name, reason: `Post in ${appName(t)}` };
    case "delete":
      return { level: "review", kind: "delete", app: t?.app?.name, reason: `Delete something in ${appName(t)}` };
    case "delete_permanent":
      return { level: "confirm", kind: "delete_permanent", app: t?.app?.name, reason: `Permanently delete something in ${appName(t)}` };
    case "purchase":
      return { level: "confirm", kind: "purchase", app: t?.app?.name, reason: `Make a purchase in ${appName(t)}` };
    case "credentials":
      return { level: "confirm", kind: "credentials", app: t?.app?.name, reason: `Enter a password or sign in, in ${appName(t)}` };
    case "permission":
      return { level: "confirm", kind: "permission", app: t?.app?.name, reason: `Grant a permission in ${appName(t)}` };
    case "run_command":
      return { level: "confirm", kind: "run_command", app: t?.app?.name, reason: `Run a command in ${appName(t)}` };
    default:
      return NONE;
  }
}

// ─── The rule ───────────────────────────────────────────────────────────────

/**
 * How careful to be about one action. `pending` is what has been typed into the focused
 * field since the last Return — shown on a terminal confirm, so a person approving
 * "run a command" sees WHICH command.
 */
export function assessAction(a: ActionInfo, pending?: string): Consequence {
  const t = a.target;
  let out = fromIntent(a.intent, t);

  // Waiting, moving and scrolling change nothing by themselves.
  if (a.action === "wait" || a.action === "move" || a.action === "scroll" || a.action === "highlight" || a.action === "clear") {
    return out;
  }

  // Opening a page is reading, until the address carries something out with it: a page
  // can ask an agent to "open" a link with what it just read packed into the query.
  if (a.action === "open") {
    const q = /^https?:/i.test(a.text ?? "") ? (a.text ?? "").replace(/^[^?#]*/, "") : "";
    if (q.length > 200) {
      const host = (a.text ?? "").replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0].slice(0, 60);
      return max(out, { level: "review", kind: "submit", app: host, reason: `Open ${host} with ${q.length} characters in the address` });
    }
    return out;
  }

  // The OS's own security surfaces: whatever the action, a person decides.
  if (isSecurityApp(t)) {
    out = max(out, { level: "confirm", kind: "security_prompt", app: t?.app?.name, reason: `Act on a system security prompt (${appName(t)})` });
  }

  // Passwords. The OS usually discards synthetic keystrokes into a secure field anyway;
  // clicking into one or typing at one still means the agent is handling credentials.
  if (t?.secure || (t?.subrole ?? "").toLowerCase().includes("secure")) {
    out = max(out, { level: "confirm", kind: "credentials", app: t?.app?.name, reason: `Enter a password in ${appName(t)}` });
  }

  if (a.action === "click" || a.action === "double_click" || a.action === "right_click") {
    if (a.action !== "right_click") {
      const lvl = labelLevel(t?.label);
      // Putting the cursor in a box called "Reply" or "Comment" sends nothing. Anything
      // that would need a yes still does: a page can call a button a text box.
      if (lvl === "confirm" || (lvl === "review" && !isTextEntry(t))) {
        out = max(out, {
          level: lvl,
          kind: "press",
          label: (t?.label ?? "").slice(0, 60),
          app: t?.app?.name,
          reason: `Press “${(t?.label ?? "").slice(0, 60)}” in ${appName(t)}`,
        });
      }
    }
    return out;
  }

  if (a.action === "key") {
    const chord = normalizeChord(a.keys);
    const isReturn = chord === "return" || chord.endsWith("+return");
    if (isReturn && isTerminal(t)) {
      const cmd = (pending ?? "").trim();
      out = max(out, {
        level: "confirm",
        kind: "run_command",
        app: t?.app?.name,
        command: cmd ? cmd.slice(0, 200) : undefined,
        reason: cmd ? `Run in ${appName(t)}: ${cmd.slice(0, 200)}` : `Run a command in ${appName(t)}`,
      });
    } else if (isReturn && MESSAGING_APPS.has(bundle(t)) && isTextEntry(t)) {
      out = max(out, { level: "review", kind: "send", app: t?.app?.name, reason: `Send a message in ${appName(t)}` });
    } else if (isReturn && inBrowser(t) && (t?.role ?? "").toLowerCase() === "textarea") {
      // A multi-line box in a page: web chat composers send on Return. A single-line
      // field is usually a search box, which is not worth a countdown.
      out = max(out, { level: "review", kind: "send", app: t?.app?.name, reason: `Send what was typed in ${appName(t)}` });
    } else if (chord === "cmd+return" || chord === "ctrl+return") {
      out = max(out, { level: "review", kind: "submit", app: t?.app?.name, reason: `Send or submit in ${appName(t)}` });
    } else if (isReturn) {
      // Return on a focused button presses it.
      const lvl = labelLevel(t?.label);
      if (lvl !== "none" && !isTextEntry(t)) {
        out = max(out, { level: lvl, kind: "press", label: t?.label, app: t?.app?.name, reason: `Press “${t?.label}” in ${appName(t)}` });
      }
    }

    if (bundle(t) === FINDER || bundle(t) === "explorer") {
      if (chord === "alt+cmd+delete" || chord === "cmd+alt+delete" || chord === "shift+delete" || chord === "shift+cmd+delete" || chord === "cmd+shift+delete" || chord === "alt+shift+cmd+delete") {
        out = max(out, { level: "confirm", kind: "delete_permanent", app: t?.app?.name, reason: `Permanently delete or empty the trash in ${appName(t)}` });
      } else if (chord === "cmd+delete" || chord === "delete") {
        out = max(out, { level: "review", kind: "trash", app: t?.app?.name, reason: `Move to the trash in ${appName(t)}` });
      }
    }
    return out;
  }

  // Typing is not itself consequential (it lands in a field; the Return or the button
  // that follows is the act) — apart from the password and security cases above.
  return out;
}

/** The intents a call may declare, for the tool schema. */
export const DECLARABLE_INTENTS: readonly DeclaredIntent[] = [
  "navigate",
  "send",
  "submit",
  "post",
  "delete",
  "delete_permanent",
  "purchase",
  "credentials",
  "permission",
  "run_command",
];
