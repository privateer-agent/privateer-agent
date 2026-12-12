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

import { spawn, type ChildProcess } from "node:child_process";

/** What sort of prompt is up. "other" covers a future owner the phone has no words for yet. */
export type HostPromptKind = "consent" | "password" | "accessibility" | "open" | "location" | "other";

/** null = nothing on screen. */
export type HostPromptState = HostPromptKind | null;

export const PROMPT_OWNERS: Readonly<Record<string, HostPromptKind>> = {
  "com.apple.UserNotificationCenter": "consent",
  "com.apple.SecurityAgent": "password",
  "com.apple.accessibility.universalAccessAuthWarn": "accessibility",
  "com.apple.coreservices.uiagent": "open",
  "com.apple.CoreLocationAgent": "location",
};

const KINDS = new Set<HostPromptKind>(["consent", "password", "accessibility", "open", "location", "other"]);

/** One line of watcher output → a state, or undefined for a line that isn't one (blank, noise). */
export function parseWatchLine(line: string): HostPromptState | undefined {
  const s = line.trim();
  if (s === "none") return null;
  return KINDS.has(s as HostPromptKind) ? (s as HostPromptKind) : undefined;
}

// The JXA loop. Owners are looked up per PID (cached, cleared every minute so a
// reused PID can't keep a stale answer), the first prompt owner wins, and the line is
// written only on change. It exits by itself once its parent is gone (re-parented to
// launchd), so a crashed agent can't leave it running.
const WATCH_SCRIPT = `
ObjC.import("CoreGraphics"); ObjC.import("AppKit"); ObjC.import("unistd");
var OWNERS = ${JSON.stringify(PROMPT_OWNERS)};
var parent = $.getppid();
var cache = {}; var last = null; var n = 0;
function emit(s) { $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s + "\\n").dataUsingEncoding($.NSUTF8StringEncoding)); }
function kindOf(pid) {
  if (cache[pid] !== undefined) return cache[pid];
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  var id = app.isNil() ? "" : ObjC.unwrap(app.bundleIdentifier);
  return (cache[pid] = OWNERS[id] || "");
}
function run() {
  while (true) {
    if ($.getppid() !== parent) return "";
    if (++n % 60 === 0) cache = {};
    var cur = "none";
    var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
    for (var i = 0; list && i < list.count; i++) {
      var k = kindOf(ObjC.unwrap(list.objectAtIndex(i).objectForKey("kCGWindowOwnerPID")));
      if (k) { cur = k; break; }
    }
    if (cur !== last) { last = cur; emit(cur); }
    delay(1);
  }
}
`;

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

  constructor(private readonly makeSource: () => PromptSource) {}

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

  private set(s: HostPromptState): void {
    if (s === this.state) return;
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
