// HOST PROMPT WATCH: tell a driving phone that this Mac is showing a system prompt.
//
// The gap (2026-12-12): a phone drives an agent on the user's Mac, the agent touches
// Documents (or Desktop, Downloads, another app, the keychain…) for the first time,
// and macOS puts a consent dialog on the Mac's screen. The file call blocks until
// somebody clicks Allow, so on the phone the agent just stops: a tool that never
// finishes, a folder picker that ends in "That computer didn't answer". Nothing said
// the user had to walk over to the computer.
//
// macOS gives an app no event for "my request is waiting on a TCC prompt", but the
// prompts are drawn by a handful of system processes, and which process owns an
// on-screen window is public: CGWindowListCopyWindowInfo returns owner PIDs without
// Screen Recording (only window TITLES need that grant). So one small watcher polls
// the on-screen window owners once a second and reports when one of these appears:
//
//   com.apple.UserNotificationCenter   TCC consent ("…would like to access files in
//                                      your Documents folder", Automation, Contacts,
//                                      Photos, local network) and other CFUserNotification
//                                      alerts, incl. the firewall's incoming-connection
//                                      question. Verified on macOS 26.5 by tccd's log.
//   com.apple.SecurityAgent            keychain access and admin-password sheets
//   com.apple.accessibility.universalAccessAuthWarn   the Accessibility request
//   com.apple.coreservices.uiagent     Gatekeeper ("…downloaded from the Internet")
//   com.apple.CoreLocationAgent        Location Services
//
// It cannot tell WHOSE prompt it is. That is acceptable: anything those processes
// draw is the Mac waiting on its user, and the phone words it as "your Mac is showing
// a prompt", not "Privateer is waiting".
//
// The watcher is one `osascript -l JavaScript` child that loops by itself and prints
// a line only when the answer changes, so the cost is one idle process, not a spawn
// a second. It runs only while some relay in this process has a phone attached
// (RelayClient subscribes and unsubscribes), only on macOS, and never under
// PRIVATEER_HOST_PROMPT_WATCH=0. JXA bridges to CoreGraphics/AppKit with no Apple
// Events, so the watcher itself raises no Automation prompt.
//
// ANSWERING ONE FROM THE PHONE (2026-12-17). Where this process has Accessibility (the
// desktop app does once Copilot is set up) a consent dialog can be read and its buttons
// pressed, so the phone gets the dialog's own words and buttons (`ask`) and can answer.
//   - Only the person answers: a press needs a `host_prompt_answer` frame signed by the
//     account (relayClient), and nothing here is offered to an agent as a tool.
//   - Only the dialog the person read: `ask.id` is the window's number, and the press
//     re-reads that window and compares its words first. Anything else is "gone".
//   - Only UserNotificationCenter's dialogs, and only plain ones. A dialog with a field
//     to fill in is never offered, and password, keychain, Gatekeeper and Accessibility
//     requests stay at the Mac: those are the ones that hand over the whole machine.

import { execFile, spawn, type ChildProcess } from "node:child_process";

/** What sort of prompt is up. "other" covers a future owner the phone has no words for yet. */
export type HostPromptKind = "consent" | "password" | "accessibility" | "open" | "location" | "other";

/** A dialog the phone can answer: what it says, and its buttons left to right. */
export interface HostPromptAsk {
  /** The dialog's window number: a later dialog with the same words is another ask. */
  id: string;
  text: string;
  detail?: string;
  buttons: { id: string; label: string }[];
}

export interface HostPrompt {
  kind: HostPromptKind;
  ask?: HostPromptAsk;
  /** It could be answered from the phone, had this process been given Accessibility. */
  needsAccess?: true;
}

/** null = nothing on screen. */
export type HostPromptState = HostPrompt | null;

export const PROMPT_OWNERS: Readonly<Record<string, HostPromptKind>> = {
  "com.apple.UserNotificationCenter": "consent",
  "com.apple.SecurityAgent": "password",
  "com.apple.accessibility.universalAccessAuthWarn": "accessibility",
  "com.apple.coreservices.uiagent": "open",
  "com.apple.CoreLocationAgent": "location",
};

const KINDS = new Set<HostPromptKind>(["consent", "password", "accessibility", "open", "location", "other"]);

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** One line of watcher output → a state, or undefined for a line that isn't one (blank, noise). */
export function parseWatchLine(line: string): HostPromptState | undefined {
  const s = line.trim();
  if (s === "none") return null;
  if (!s.startsWith("{")) return undefined;
  let v: any;
  try { v = JSON.parse(s); } catch { return undefined; }
  if (!KINDS.has(v?.kind)) return undefined;
  const id = str(v.ask?.id, 20);
  const text = str(v.ask?.text, 400);
  const detail = str(v.ask?.detail, 600);
  const buttons = (Array.isArray(v.ask?.buttons) ? v.ask.buttons : [])
    .map((b: any) => ({ id: str(b?.id, 40), label: str(b?.label, 60) }))
    .filter((b: { id: string; label: string }) => b.id && b.label)
    .slice(0, 4);
  const ask = v.kind === "consent" && id && text && buttons.length ? { id, text, ...(detail ? { detail } : {}), buttons } : undefined;
  return { kind: v.kind, ...(ask ? { ask } : v.needsAccess === true ? { needsAccess: true as const } : {}) };
}

// Reading the consent dialogs through accessibility, shared by the watcher and the press.
// JXA calls the C API itself: no System Events, so no Automation prompt of its own.
const READ_DIALOGS = `
ObjC.import("AppKit"); ObjC.import("ApplicationServices");
ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
ObjC.bindFunction("_AXUIElementGetWindow", ["int", ["id", "unsigned int *"]]);
function attr(el, name) {
  var r = Ref();
  return $.AXUIElementCopyAttributeValue(el, $(name), r) === 0 ? ObjC.castRefToObject(r[0]) : null;
}
function words(el, name) {
  var v = attr(el, name); if (!v) return "";
  v = ObjC.unwrap(v); return typeof v === "string" ? v.trim() : "";
}
// Any control this doesn't know (a field, a checkbox, a menu) means there is more to
// answer than a button, and the dialog is left to someone at the Mac.
function look(el, depth, d) {
  var kids = attr(el, "AXChildren");
  for (var i = 0; kids && i < kids.count; i++) {
    var k = kids.objectAtIndex(i), role = words(k, "AXRole");
    if (role === "AXStaticText") { var t = words(k, "AXValue"); if (t) d.texts.push(t); }
    else if (role === "AXButton") {
      // The help button has no title and only opens a page on the Mac.
      var label = words(k, "AXTitle");
      if (label) d.buttons.push({ id: words(k, "AXIdentifier") || "button-" + d.buttons.length, label: label, el: k });
    }
    else if (role === "AXGroup" || role === "AXScrollArea") { if (depth < 4) look(k, depth + 1, d); }
    else if (role !== "AXImage" && role !== "AXScrollBar") d.plain = false;
  }
}
function dialogs() {
  var out = [], apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.apple.UserNotificationCenter");
  for (var i = 0; i < apps.count; i++) {
    var app = $.AXUIElementCreateApplication(apps.objectAtIndex(i).processIdentifier);
    $.AXUIElementSetMessagingTimeout(app, 1);
    var wins = attr(app, "AXWindows");
    for (var j = 0; wins && j < wins.count; j++) {
      var w = wins.objectAtIndex(j), n = Ref("unsigned int");
      if ($._AXUIElementGetWindow(w, n) !== 0 || !n[0]) continue;
      var d = { id: String(n[0]), texts: [], buttons: [], plain: true };
      look(w, 0, d);
      out.push(d);
    }
  }
  return out;
}
`;

// The JXA loop. Owners are looked up per PID (cached, cleared every minute so a
// reused PID can't keep a stale answer), the first prompt owner wins, and the line is
// written only on change. It exits by itself once its parent is gone (re-parented to
// launchd), so a crashed agent can't leave it running.
//
// A dialog is read once, when its window is first seen, and again only while there was
// nothing to read yet (it is still being drawn, or Accessibility was just granted).
const WATCH_SCRIPT = `
ObjC.import("CoreGraphics"); ObjC.import("unistd");
${READ_DIALOGS}
var OWNERS = ${JSON.stringify(PROMPT_OWNERS)};
var parent = $.getppid();
var cache = {}; var last = null; var n = 0; var read = null; var tries = 0;
function emit(s) { $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s + "\\n").dataUsingEncoding($.NSUTF8StringEncoding)); }
function kindOf(pid) {
  if (cache[pid] !== undefined) return cache[pid];
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  var id = app.isNil() ? "" : ObjC.unwrap(app.bundleIdentifier);
  return (cache[pid] = OWNERS[id] || "");
}
function consent(win) {
  if (read && read.win === win) return read.line;
  if (!$.AXIsProcessTrusted()) return JSON.stringify({ kind: "consent", needsAccess: true });
  var d = null;
  try { d = dialogs().filter(function (x) { return x.id === win; })[0]; } catch (e) {}
  if (!d || !d.texts.length || !d.buttons.length) {
    // Still being drawn: say nothing for a moment rather than announce it twice.
    return ++tries < 3 ? null : JSON.stringify({ kind: "consent" });
  }
  var line = JSON.stringify(d.plain ? { kind: "consent", ask: {
    id: d.id, text: d.texts[0], detail: d.texts.slice(1).join("\\n"),
    buttons: d.buttons.map(function (b) { return { id: b.id, label: b.label }; }),
  } } : { kind: "consent" });
  read = { win: win, line: line }; tries = 0;
  return line;
}
function run() {
  while (true) {
    if ($.getppid() !== parent) return "";
    if (++n % 60 === 0) cache = {};
    var cur = "none";
    var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
    for (var i = 0; list && i < list.count; i++) {
      var w = list.objectAtIndex(i);
      var k = kindOf(ObjC.unwrap(w.objectForKey("kCGWindowOwnerPID")));
      if (!k) continue;
      cur = k === "consent" ? consent(String(ObjC.unwrap(w.objectForKey("kCGWindowNumber")))) : JSON.stringify({ kind: k });
      break;
    }
    if (cur === "none") { read = null; tries = 0; }
    if (cur !== null && cur !== last) { last = cur; emit(cur); }
    delay(1);
  }
}
`;

// One press, in a process of its own (the watcher's loop never reads input). argv: the
// ask as the phone was shown it, and the button. It prints what became of it.
const PRESS_SCRIPT = `
${READ_DIALOGS}
function run(argv) {
  var ask = JSON.parse(argv[0]), button = argv[1];
  if (!$.AXIsProcessTrusted()) return "no-access";
  function find() { return dialogs().filter(function (x) { return x.id === ask.id; })[0]; }
  var d = find();
  if (!d || !d.plain || d.texts[0].slice(0, 400) !== ask.text) return "gone";
  var b = d.buttons.filter(function (x) { return x.id === button; })[0];
  var shown = ask.buttons.filter(function (x) { return x.id === button; })[0];
  if (!b || !shown || b.label.slice(0, 60) !== shown.label) return "gone";
  if ($.AXUIElementPerformAction(b.el, $("AXPress")) !== 0) return "failed";
  for (var i = 0; i < 15; i++) { delay(0.2); if (!find()) return "done"; }
  return "failed";
}
`;

/**
 * What became of an answer: `done`, the dialog closed on it; `gone`, that dialog is no
 * longer on screen (answered at the Mac, withdrawn, or replaced by another); `no-access`,
 * Accessibility was taken away meanwhile; `failed`, macOS didn't take the press.
 */
export type HostPromptOutcome = "done" | "gone" | "no-access" | "failed";
const OUTCOMES: readonly string[] = ["done", "gone", "no-access", "failed"];

export type PromptPress = (ask: HostPromptAsk, button: string) => Promise<HostPromptOutcome>;

const osascriptPress: PromptPress = (ask, button) => new Promise((resolve) => {
  execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", PRESS_SCRIPT, JSON.stringify(ask), button], { timeout: 8_000 }, (err, stdout) => {
    const out = String(stdout ?? "").trim();
    resolve(!err && OUTCOMES.includes(out) ? (out as HostPromptOutcome) : "failed");
  });
});

/** Something that reports prompt state changes until stopped. Swappable for tests. */
export interface PromptSource {
  start(onState: (s: HostPromptState) => void, onExit: () => void): void;
  stop(): void;
}

class OsascriptSource implements PromptSource {
  private child: ChildProcess | null = null;
  start(onState: (s: HostPromptState) => void, onExit: () => void): void {
    let child: ChildProcess;
    try {
      child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", WATCH_SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      onExit();
      return;
    }
    this.child = child;
    // Never what keeps a process alive: a CLI or a test that is done exits with the
    // watcher still subscribed, and the watcher follows it out (the getppid check).
    child.unref();
    (child.stdout as any)?.unref?.();
    let buf = "";
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const s = parseWatchLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (s !== undefined) onState(s);
      }
    });
    child.on("error", () => { if (this.child === child) { this.child = null; onExit(); } });
    child.on("exit", () => { if (this.child === child) { this.child = null; onExit(); } });
  }
  stop(): void {
    const c = this.child;
    this.child = null;
    try { c?.kill(); } catch { /* already gone */ }
  }
}

/** A watcher that died is restarted after this long, while somebody still listens. */
const RESTART_MS = 30_000;
/** …and given up on after this many deaths in a row (osascript missing or refusing). */
const MAX_RESTARTS = 5;

type Listener = (s: HostPromptState) => void;

/**
 * The process-wide watcher. Several relays can live in one process (the desktop's
 * tabs, a harbor's live tasks); they share one osascript child, started by the first
 * subscriber and stopped with the last.
 */
export class HostPromptWatch {
  private listeners = new Set<Listener>();
  private state: HostPromptState = null;
  private running = false;
  private deaths = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private source: PromptSource | null = null;
  private pressing = false;

  constructor(private readonly makeSource: () => PromptSource, private readonly press: PromptPress = osascriptPress) {}

  /** Listen for changes. Called at once with the current state when a prompt is already up. */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (this.state) fn(this.state);
    if (!this.running) this.launch();
    return () => {
      if (!this.listeners.delete(fn)) return;
      if (this.listeners.size === 0) this.halt();
    };
  }

  current(): HostPromptState { return this.state; }

  /**
   * Press `button` on the dialog the person was shown. Only the one on screen right now
   * can be answered; the press checks the window again itself. One at a time: every open
   * session on this machine shows the same dialog, so two answers can arrive together.
   */
  async answer(id: string, button: string): Promise<HostPromptOutcome> {
    const ask = this.state?.ask;
    if (!ask || ask.id !== id || !ask.buttons.some((b) => b.id === button) || this.pressing) return "gone";
    this.pressing = true;
    try { return await this.press(ask, button); } catch { return "failed"; } finally { this.pressing = false; }
  }

  private set(s: HostPromptState): void {
    if (JSON.stringify(s) === JSON.stringify(this.state)) return;
    this.state = s;
    for (const fn of [...this.listeners]) { try { fn(s); } catch { /* one bad listener can't starve the rest */ } }
  }

  private launch(): void {
    if (this.deaths >= MAX_RESTARTS) return;
    this.running = true;
    const src = this.makeSource();
    this.source = src;
    src.start(
      (s) => { if (this.source === src) { this.deaths = 0; this.set(s); } },
      () => {
        if (this.source !== src) return;
        this.source = null;
        this.running = false;
        this.deaths++;
        this.set(null); // nobody is looking any more; don't leave the phone told "waiting"
        if (this.listeners.size > 0 && this.deaths < MAX_RESTARTS) {
          this.restartTimer = setTimeout(() => { this.restartTimer = undefined; if (this.listeners.size > 0 && !this.running) this.launch(); }, RESTART_MS);
          (this.restartTimer as any).unref?.();
        }
      },
    );
  }

  private halt(): void {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined; }
    const src = this.source;
    this.source = null;
    this.running = false;
    src?.stop();
    this.state = null;
  }
}

let shared: HostPromptWatch | null = null;
let injected: HostPromptWatch | null | undefined;

/**
 * Is the watch available here at all? macOS only. Off under PRIVATEER_HOST_PROMPT_WATCH=0
 * and under `node --test` (NODE_TEST_CONTEXT), where a relay test that feeds frames
 * would otherwise start a real watcher and could see a prompt on the dev's screen.
 */
export function hostPromptWatchEnabled(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && env.PRIVATEER_HOST_PROMPT_WATCH !== "0" && !env.NODE_TEST_CONTEXT;
}

/** The process's watcher, or null where there is nothing to watch. */
export function hostPromptWatch(): HostPromptWatch | null {
  if (injected !== undefined) return injected;
  if (!hostPromptWatchEnabled()) return null;
  return (shared ??= new HostPromptWatch(() => new OsascriptSource()));
}

/** Tests: stand a watcher (over a fake source) in for the real one; undefined restores it. */
export function setHostPromptWatchForTests(w: HostPromptWatch | null | undefined): void {
  injected = w;
}
