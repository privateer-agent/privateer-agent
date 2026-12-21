/**
 * The platform helper — one long-lived child process that owns the screen and the
 * input devices, spoken to in newline-delimited JSON over stdin/stdout.
 *
 * WHY A SEPARATE PROCESS AT ALL. Every OS puts GUI control behind a native API that
 * Node cannot reach without a compiled addon: CGEvent/ScreenCaptureKit on macOS,
 * SendInput/BitBlt on Windows, the X11 or Wayland protocols on Linux. The alternative
 * to a helper is an npm native module (nut.js, robotjs), which means a prebuilt binary
 * per platform AND per architecture riding in node_modules — fighting the pinned-Node
 * self-contained bundles, code signing and notarization, and the Intel/ARM mac split
 * that has already cost us one bad release. A helper we compile ourselves is one file
 * per platform, signed with the app, with no install-time build step anywhere.
 *
 * WHY LONG-LIVED, not a process per action. Three reasons, all load-bearing:
 *   • TCC. macOS attributes Screen Recording and Accessibility grants to a process's
 *     signing identity; one persistent helper prompts the user once, where a
 *     process-per-click would make consent state harder to reason about and the
 *     latency of each grant check real.
 *   • Latency. A GUI loop is screenshot → think → click → screenshot, dozens of times.
 *     Paying ~80ms of process spawn on each one is most of a second per interaction.
 *   • The coordinate space. Resolution and downscale live in ONE conversation with ONE
 *     process, so the frame the model saw and the click that follows it cannot be
 *     served by two helpers that disagree (computer/space.ts explains why that matters
 *     more here than anywhere else).
 *
 * DEGRADING IS THE NORMAL CASE, NOT AN ERROR PATH. Phase 1 ships this client and no
 * binaries; a platform with no helper must say so in a sentence the model can relay,
 * the way `sfx.configured: false` and the sprite pipeline's ffmpeg probe already do —
 * never fail at the moment of use with a spawn error, and never after having promised
 * the user it would work.
 *
 * A FAILED PROBE IS RETRIED, NOT LATCHED. Same reasoning as
 * services/sprites/frameExtract.js: a spawn can fail for reasons unrelated to the
 * binary being absent (a grant not yet given, a helper still being installed by an
 * update), and caching that would take screen control down until the process restarts.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CapturePlan, Display } from "./space.ts";

/** Point the client at a specific helper binary. The desktop shell sets this to the copy inside its app bundle. */
export const HELPER_PATH_ENV = "PRIVATEER_COMPUTER_HELPER";

/** The name the helper ships under, on PATH or beside the bundle. */
const HELPER_BIN = process.platform === "win32" ? "privateer-computer.exe" : "privateer-computer";

/** A helper call that hasn't answered in this long is treated as wedged. Generous: a capture on a large display is real work. */
const CALL_TIMEOUT_MS = 20_000;
/**
 * How long a helper that can't run is remembered before we try again. Only for one that
 * never answered, or keeps dying: a helper that was working and then died is simply
 * started again, because refusing for half a minute turned one lost process into
 * "screen control is broken" for the person watching.
 */
const PROBE_COOLDOWN_MS = 30_000;
/** This many deaths inside DEATH_WINDOW_MS is a helper that can't stay up, not bad luck. */
const MAX_DEATHS = 4;
const DEATH_WINDOW_MS = 60_000;

/**
 * Ops that only read, so asking again in a fresh process is always safe. `pointer` and
 * `key` are absent on purpose: the helper may have clicked before it died, and a second
 * click is a second action on someone's computer.
 */
const READ_ONLY_OPS: ReadonlySet<string> = new Set(["displays", "grants", "hello", "capture", "elements", "inspect", "pointer_at", "windows", "tabs", "page"]);

/** The helper process went away with this call unanswered. */
class HelperGone extends Error {}

// ─── Wire protocol ───────────────────────────────────────────────────────────
// Requests carry an `id` the reply echoes; nothing here assumes replies arrive in
// order, because a capture and a grant check legitimately overlap.

export interface CaptureRequest {
  op: "capture";
  display: string;
  /** The helper resizes natively to exactly this — see computer/space.ts on why the helper, not us. */
  targetWidth: number;
  targetHeight: number;
  /**
   * Optionally, a SECOND much smaller copy of the same grab, for the permission dialog.
   *
   * Asked for in the same call rather than taken separately, and that is the whole
   * point: a second capture would be a second moment in time, so the picture a person
   * approves a click against could show a screen the model never saw. One grab, two
   * encodings — every helper already has the resize step.
   */
  previewWidth?: number;
  previewHeight?: number;
  /** "jpeg" for Autopilot's frequent frames; PNG otherwise. Helper feature "jpeg". */
  format?: "png" | "jpeg";
  quality?: number;
  /** Windows to leave out of the frame (the overlay's own). Helper feature "exclude". */
  excludeWindows?: number[];
  /** Leave out every window of these processes too (Privateer itself, to see what is behind it). */
  excludePids?: number[];
}

export type PointerAction = "move" | "click" | "double_click" | "down" | "up" | "drag" | "scroll";
export type MouseButton = "left" | "right" | "middle";

export interface PointerRequest {
  op: "pointer";
  action: PointerAction;
  /**
   * Which display the coordinates belong to. REQUIRED, and not a convenience: x/y are
   * local to one display's own device pixels, because a global device-pixel space does
   * not exist on a mixed-DPI desktop (computer/space.ts, Display.originX). The helper
   * knows that display's bounds and scale and is the only thing that converts into the
   * OS's global point space.
   */
  display: string;
  /** DEVICE pixels, origin at this display's top-left. From computer/space.ts and nowhere else. */
  x: number;
  y: number;
  toX?: number;
  toY?: number;
  button?: MouseButton;
  scrollX?: number;
  scrollY?: number;
  /** Glide the pointer to the target over this long, so a person can follow it. Helper feature "glide". */
  glideMs?: number;
}

export interface KeyRequest {
  op: "key";
  action: "type" | "press";
  /** Literal text to type, for action "type". */
  text?: string;
  /** A chord such as "cmd+shift+4" or a named key such as "return", for action "press". */
  keys?: string;
}

export type HelperRequest =
  | { op: "displays" }
  | { op: "grants" }
  | { op: "hello" }
  | { op: "elements"; display: string; max?: number; budgetMs?: number; texts?: boolean }
  | { op: "open"; app?: string; url?: string; path?: string; browser?: boolean }
  | { op: "tabs" }
  | { op: "tab"; name: string }
  | { op: "page" }
  | { op: "aside"; pids: number[] }
  | { op: "reveal"; name: string }
  | { op: "follow"; on: boolean; skip?: number[] }
  | { op: "menu"; path: string[]; press?: boolean }
  | { op: "windows" }
  | { op: "window"; name?: string; to: string; skip?: number[] }
  | { op: "inspect"; display?: string; x?: number; y?: number; focused?: boolean }
  | { op: "watch"; on: boolean }
  | { op: "pointer_at"; display: string }
  | CaptureRequest
  | PointerRequest
  | KeyRequest;

/** What a helper can do beyond protocol v1. An old helper answers `hello` with "unknown op". */
export type HelperFeature = "jpeg" | "exclude" | "glide" | "elements" | "inspect" | "watch" | "pointer_at" | "texts" | "open" | "menu" | "paths" | "aside" | "reveal" | "follow" | "windows" | "browser" | "exclude_pids" | "small";

/** One open window. x, y, w, h are display-local DEVICE pixels. */
export interface WindowInfo {
  pid: number;
  app: string;
  title: string;
  display?: string;
  x?: number;
  y?: number;
  w: number;
  h: number;
  minimized?: boolean;
  /** Its app is hidden, or it is on another desktop. */
  hidden?: boolean;
  fullscreen?: boolean;
  /** The app stopped short of the place asked for (a smallest size, whole rows of text). */
  limited?: boolean;
}

/** One clickable thing in the frontmost window, in display-local DEVICE pixels. */
export interface ScreenElement {
  role: string;
  label?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  secure?: boolean;
  disabled?: boolean;
  focused?: boolean;
  /** What a field holds or a control is set to. Feature "texts"; never a password's. */
  value?: string;
  /** In the dialog that is open, as against whatever is behind it. Feature "browser". */
  dialog?: boolean;
  /** One of the browser's own controls, not the page's. Feature "browser". */
  bar?: boolean;
  /** Where a link goes, shortened. Feature "browser". */
  url?: string;
}

/** The browser window in front. Titles and addresses are DATA from web pages. */
export interface BrowserState {
  url?: string;
  title?: string;
  /** The page says it is still arriving. Absent when it doesn't say. */
  loading?: boolean;
  tabs: Array<{ title: string; active?: boolean; x?: number; y?: number; w?: number; h?: number }>;
  moreTabs?: number;
}

/** A whole page as lines of text, what is scrolled out of view included. */
export interface PageText {
  lines: string[];
  url?: string;
  title?: string;
  loading?: boolean;
  truncated?: boolean;
  app?: { pid?: number; bundleId?: string; name?: string };
}

/** Words on screen that are not a control, in display-local DEVICE pixels. */
export interface ScreenText {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ElementsResult {
  elements: ScreenElement[];
  /** Present when asked for, from a helper with the "texts" feature. */
  texts?: ScreenText[];
  app?: { pid?: number; bundleId?: string; name?: string };
  window?: string;
  truncated?: boolean;
  /** Other apps that are open, by name. */
  others?: string[];
  /** The display the front window is on. Feature "browser". */
  display?: string;
  /** When a browser is in front. Feature "browser". */
  browser?: BrowserState;
  /** A dialog or sheet is open, by its name ("" when it has none). Feature "browser". */
  dialog?: string;
}

/** What to open: an app by name, an address, a folder or document, or whichever browser is in use. */
export type OpenTarget = { app: string } | { url: string } | { path: string } | { browser: true };

/** Unsolicited lines from a helper that is watching input. */
export type HelperEvent =
  | { event: "input"; kind: string }
  | { event: "escape" }
  | ({ event: "window" } & FollowedWindow)
  | { event: "window"; gone: true };

/** The window being followed, in global POINTS (the space the host places its own windows in). */
export interface FollowedWindow {
  /** Which window. Not `id`: that is what marks a line as the answer to a request. */
  win: number;
  pid?: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** On this Space, and not all but hidden behind something else. */
  shown: boolean;
  /**
   * What lies in front of it (and of the glow round it), as [x, y, w, h] in the same points,
   * never overlapping. The host's overlay is above every app, so it cuts these out of the
   * outline. Absent from an older helper.
   */
  covers?: [number, number, number, number][];
}

/** What the OS currently permits. Every field is a fact about this machine, not a preference. */
export interface Grants {
  /** Screen Recording (macOS TCC) or equivalent. False ⇒ capture returns a black or empty frame. */
  screen: boolean;
  /** Accessibility (macOS) / uiAccess (Windows). False ⇒ synthesized input is silently dropped by the OS. */
  input: boolean;
  /**
   * A password field somewhere has secure input enabled. The OS suppresses synthesized
   * keystrokes entirely while this is on, so a `type` would appear to succeed and put
   * nothing anywhere. Reported so the refusal can name the real cause.
   */
  secureInput: boolean;
  /** pid of the frontmost application, for the self-click interlock in tools/computer.ts. */
  frontmostPid?: number;
  frontmostBundleId?: string;
  frontmostName?: string;
}

export interface CaptureResult {
  mimeType: string;
  /** base64 — handed to the model as an ImageContent block. */
  data: string;
  width: number;
  height: number;
  /** base64 at the requested preview size, when one was asked for and produced: PNG, or JPEG if that was asked for. */
  preview?: string;
}

/** Why screen control isn't available here. Written for a user to read, not a log. */
export interface Unavailable {
  available: false;
  reason: string;
}
export interface Available {
  available: true;
}
export type Availability = Available | Unavailable;

// ─── Locating the helper ─────────────────────────────────────────────────────
//
// THREE SHAPES, not one, and the difference is the platform's own. macOS needs a
// compiled binary (CGEvent has no scriptable equivalent), so it ships as a signed
// artifact inside the desktop app — the ONE helper the CLI does not carry. Windows and
// Linux are served by a PowerShell script and a Node script, which ride in this package
// and therefore work for the CLI as well as the app.

/** How to start the helper: a command, its arguments, and any environment it needs. */
export interface HelperCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** The mode a helper is being started in. `serve` is the long-lived protocol loop. */
export type HelperMode = "serve" | "grants";

function nativeDir(): string {
  // src/computer → the package root, then native/. Present in the npm package (see the
  // `files` list) and inside the desktop's bundled copy of this package.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "native");
}

/**
 * The Node to run a .mjs helper with.
 *
 * Under Electron `process.execPath` is the app, not Node — so it is re-entered as Node
 * through ELECTRON_RUN_AS_NODE, the same accommodation desktop/scripts already make for
 * the CLI shim. Getting this wrong would launch a second copy of the whole application
 * per session, which is a spectacular failure rather than a quiet one, but a failure
 * worth not having.
 */
function nodeCommand(): { command: string; env?: Record<string, string> } {
  const electron = !!(process as any).versions?.electron;
  return electron
    ? { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } }
    : { command: process.execPath };
}

function scriptCommand(script: string, mode: HelperMode): HelperCommand {
  if (script.endsWith(".ps1")) {
    // -NoProfile so a user's PowerShell profile cannot print into our protocol stream;
    // -NonInteractive so nothing can block waiting for input that will never come;
    // -ExecutionPolicy Bypass because the default policy refuses unsigned local scripts
    // and this one ships inside a package rather than being signed on its own.
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy", "Bypass",
        "-File", script,
        mode === "serve" ? "-Serve" : "-Grants",
      ],
    };
  }
  const node = nodeCommand();
  return { command: node.command, args: [script, `--${mode}`], env: node.env };
}

/** Candidate paths for the compiled macOS helper, in the order they should win. */
function bundledCandidates(): string[] {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return [
    join(root, "build-resources", "bin", process.platform, HELPER_BIN),
    join(root, "bin", HELPER_BIN),
  ];
}

/**
 * How to start the helper on this machine, or undefined when there is none.
 *
 * The explicit override wins over everything, and on macOS that is the ordinary case:
 * the desktop points it at the signed copy inside its own app bundle. That matters
 * beyond tidiness — a signed helper inside the bundle inherits the app's TCC identity,
 * where a stray `privateer-computer` on PATH is a different binary whose grants the user
 * would have to give again, discovering the problem only as the feature not working.
 */
export function findHelper(mode: HelperMode = "serve"): HelperCommand | undefined {
  const override = process.env[HELPER_PATH_ENV]?.trim();
  if (override) {
    if (!existsSync(override)) return undefined;
    if (override.endsWith(".ps1") || override.endsWith(".mjs")) return scriptCommand(override, mode);
    return { command: override, args: [`--${mode}`] };
  }

  if (process.platform === "win32") {
    const script = join(nativeDir(), "win", "PrivateerComputer.ps1");
    return existsSync(script) ? scriptCommand(script, mode) : undefined;
  }

  if (process.platform === "linux") {
    const script = join(nativeDir(), "linux", "privateer-computer.mjs");
    return existsSync(script) ? scriptCommand(script, mode) : undefined;
  }

  for (const c of bundledCandidates()) {
    if (existsSync(c)) return { command: c, args: [`--${mode}`] };
  }
  return undefined;
}

/**
 * Platform-specific truth about why there is no helper. Worth saying precisely, because
 * "screen control unavailable" with no reason is what sends someone hunting through
 * settings that are already correct.
 *
 * Note the Linux and Windows cases are about the helper SCRIPT being absent, which
 * should not happen in a working install — the interesting Linux failures (no xdotool,
 * a GNOME Wayland session) are reported by the helper itself, which is the only thing
 * that can see them.
 */
function missingReason(): string {
  switch (process.platform) {
    case "darwin":
      return (
        "The macOS screen-control helper isn't installed with this build. It ships with the " +
        "Privateer desktop app; the command-line agent does not carry it. Once installed it " +
        "also needs Screen Recording and Accessibility permission in System Settings."
      );
    case "win32":
      return "The Windows screen-control helper is missing from this installation.";
    case "linux":
      return "The Linux screen-control helper is missing from this installation.";
    default:
      return `Screen control has no helper for ${process.platform}.`;
  }
}

// ─── The client ──────────────────────────────────────────────────────────────

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * The one helper PROCESS of this agent process, shared by every session in it.
 *
 * WHY SHARED, when everything else here is per session: one process per tab would be
 * one input watcher per tab for the same mouse, and on macOS the helpers would queue
 * for the screen (only one process of the helper may be connected to the capture
 * service at a time; PrivateerComputer.swift holds that line across processes, since
 * the app, the harbor and a terminal each have their own). The PROCESS holds nothing that belongs to a session
 * (displays and the input watcher are facts about the machine); everything that does —
 * the capture plans, the coordinate space, the element numbers — stays in each
 * session's own ComputerHelper and tools closure, as before.
 */
class HelperConnection {
  private child: ChildProcessWithoutNullStreams | undefined;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private lastFailureAt = 0;
  private lastFailure = "";
  /** Whether the current process has answered anything yet. */
  private served = false;
  private deaths: number[] = [];
  private features: Promise<Set<HelperFeature>> | undefined;
  private eventListeners = new Set<(ev: HelperEvent) => void>();
  wantWatch = false;

  /** Hear the helper's unsolicited events (input watching). */
  onEvent(fn: (ev: HelperEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  /** Whether a helper can be reached right now, and if not, why — in a sentence a user can act on. */
  availability(): Availability {
    if (this.child && !this.child.killed) return { available: true };
    if (!findHelper()) return { available: false, reason: missingReason() };
    if (this.lastFailure && Date.now() - this.lastFailureAt < PROBE_COOLDOWN_MS) {
      return { available: false, reason: this.lastFailure };
    }
    return { available: true };
  }

  private start(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed) return this.child;
    const helper = findHelper("serve");
    if (!helper) throw new Error(missingReason());

    const child = spawn(helper.command, helper.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: helper.env ? { ...process.env, ...helper.env } : process.env,
    });
    this.child = child;
    this.buffer = "";
    this.served = false;
    // Writing to a helper that has just died raises EPIPE here, and an unhandled stream
    // error would take the whole agent process down. `exit` is what reports the death.
    child.stdin.on("error", () => {});
    // A helper that died and was restarted while someone was watching input must
    // watch again, or Autopilot's "touch the mouse and it stops" quietly stops working.
    if (this.wantWatch) {
      const id = this.nextId++;
      child.stdin.write(`${JSON.stringify({ id, op: "watch", on: true })}\n`);
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.onData(chunk);
    });
    // The helper's stderr is diagnostics, never a reply. Kept off the model's context
    // on purpose: it carries window titles and application names from whatever is on
    // screen, which is exactly the untrusted text we don't want reaching a planner.
    if (process.env.PRIVATEER_COMPUTER_DEBUG === "1") child.stderr.pipe(process.stderr);
    else child.stderr.resume();

    child.on("error", (err) => this.lost(child, `The screen-control helper could not start: ${err.message}`));
    child.on("exit", (code, signal) => this.lost(child, `The screen-control helper stopped (${signal ?? `exit ${code}`}).`));
    return child;
  }

  /** `child` is gone (or given up on): fail what it owed, and decide whether to wait before the next one. */
  private lost(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) return; // an older process, already replaced or disposed
    const now = Date.now();
    this.deaths = this.deaths.filter((t) => now - t < DEATH_WINDOW_MS);
    this.deaths.push(now);
    if (!this.served || this.deaths.length >= MAX_DEATHS) {
      this.lastFailure = message;
      this.lastFailureAt = now;
    } else {
      this.lastFailure = "";
    }
    this.features = undefined;
    this.child = undefined;
    const owed = [...this.pending.values()];
    this.pending.clear();
    for (const p of owed) {
      clearTimeout(p.timer);
      p.reject(new HelperGone(message));
    }
    // Someone is relying on the input watch (Copilot: touch the mouse to take over,
    // Esc twice to stop). Bring the helper back now rather than at the agent's next
    // action — an idle session would otherwise sit unwatched. Bounded, so a helper
    // that dies on start can't loop.
    if (this.wantWatch) this.reviveWatch();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // a helper that writes noise to stdout must not wedge every caller
      }
      this.served = true;
      if (msg && msg.id == null && typeof msg.event === "string") {
        for (const fn of this.eventListeners) {
          try {
            fn(msg as HelperEvent);
          } catch {
            /* a listener's failure is its own */
          }
        }
        continue;
      }
      const p = this.pending.get(msg?.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok === false) p.reject(new Error(String(msg.error ?? "the helper refused")));
      else p.resolve(msg);
    }
  }

  /** Ask the helper. A read-only request the process died on is asked once more, of a fresh one. */
  async call<T>(req: HelperRequest): Promise<T> {
    try {
      return await this.send<T>(req);
    } catch (err) {
      if (!(err instanceof HelperGone) || !READ_ONLY_OPS.has(req.op) || !this.availability().available) throw err;
      return this.send<T>(req);
    }
  }

  private send<T>(req: HelperRequest): Promise<T> {
    const child = this.start();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const message = `The screen-control helper did not answer ${req.op} in ${CALL_TIMEOUT_MS / 1000}s.`;
        reject(new Error(message));
        // It answers one request at a time, so a stuck one blocks every later call as
        // well. Give up on the process, not just the request: the next call gets a new one.
        this.lost(child, message);
        child.kill("SIGKILL");
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
    });
  }

  async displays(): Promise<Display[]> {
    const r = await this.call<{ displays: Display[] | Display }>({ op: "displays" });
    // Earlier Windows helpers sent a machine's ONE display as an object, not a
    // list of one (PowerShell unrolls a single-item array), and every lookup then failed.
    return Array.isArray(r.displays) ? r.displays : r.displays ? [r.displays] : [];
  }

  async grants(): Promise<Grants> {
    const r = await this.call<{ grants: Grants }>({ op: "grants" });
    return r.grants ?? { screen: false, input: false, secureInput: false };
  }

  /** What this helper supports beyond v1. Asked once per helper process. */
  async supports(feature: HelperFeature): Promise<boolean> {
    if (!this.features) {
      this.features = this.call<{ features?: string[] }>({ op: "hello" })
        .then((r) => new Set((r.features ?? []) as HelperFeature[]))
        .catch(() => new Set<HelperFeature>());
    }
    return (await this.features).has(feature);
  }

  /** Capture `plan`'s display, downscaled by the helper to exactly the plan's agent-space size. */
  async capture(
    plan: CapturePlan,
    preview?: { width: number; height: number },
    extra?: { format?: "png" | "jpeg"; quality?: number; previewFormat?: "jpeg"; excludeWindows?: number[]; excludePids?: number[] },
  ): Promise<CaptureResult> {
    return this.call<CaptureResult>({
      op: "capture",
      display: plan.displayId,
      targetWidth: plan.width,
      targetHeight: plan.height,
      ...(preview ? { previewWidth: preview.width, previewHeight: preview.height } : {}),
      ...(extra?.format ? { format: extra.format } : {}),
      ...(extra?.quality ? { quality: extra.quality } : {}),
      ...(preview && extra?.previewFormat ? { previewFormat: extra.previewFormat } : {}),
      ...(extra?.excludeWindows?.length ? { excludeWindows: extra.excludeWindows } : {}),
      ...(extra?.excludePids?.length ? { excludePids: extra.excludePids } : {}),
    });
  }

  /** The clickable things in the frontmost window, or in `pid`'s. Labels are DATA from other apps. */
  async elements(display: string, max = 150, budgetMs = 400, texts = false, pid?: number): Promise<ElementsResult> {
    const r = await this.call<ElementsResult>({ op: "elements", display, max, budgetMs, ...(texts ? { texts } : {}), ...(pid != null ? { pid } : {}) });
    return { ...r, elements: r.elements ?? [] };
  }

  /** Open an app by name, or an http(s) address, and wait until it is in front. */
  async open(what: OpenTarget): Promise<{ app?: { pid?: number; name?: string; bundleId?: string } }> {
    return this.call({ op: "open", ...what });
  }

  /** If one of these processes is in front, bring back the app the person was in before it. */
  async aside(pids: number[]): Promise<void> {
    await this.call({ op: "aside", pids });
  }

  /** Scroll something of this name into view. False when there is no such thing, or it can't be. */
  async reveal(name: string): Promise<boolean> {
    return (await this.call<{ found?: boolean }>({ op: "reveal", name })).found === true;
  }

  /**
   * Follow the front window wherever it goes, as "window" events; `on: false` lets go.
   * With one of `skip` in front, whatever was being followed stays.
   */
  async follow(on: boolean, skip: number[] = []): Promise<void> {
    await this.call(on ? { op: "follow", on, skip } : { op: "follow", on });
  }

  /** Find a menu command in the front app by its path; `press` runs it. */
  async menu(path: string[], press: boolean): Promise<Record<string, any>> {
    const r = await this.call<{ target?: Record<string, any> }>({ op: "menu", path, press });
    return r.target ?? {};
  }

  /** Every open window, front first. */
  async windows(): Promise<WindowInfo[]> {
    return (await this.call<{ windows?: WindowInfo[] }>({ op: "windows" })).windows ?? [];
  }

  /**
   * Move, size, show or put away a window, by its app's name or words of its title. Without
   * a name it is the window in front, leaving out those of `skip`.
   */
  async placeWindow(name: string | undefined, to: string, skip: number[]): Promise<{ window?: WindowInfo; hid?: number }> {
    return this.call({ op: "window", ...(name ? { name } : {}), to, skip });
  }

  /** Every tab of the browser in use, across its windows. */
  async tabs(): Promise<{ app?: { name?: string }; tabs: Array<{ title: string; window: number; active?: boolean }> }> {
    const r = await this.call<{ app?: { name?: string }; tabs?: Array<{ title: string; window: number; active?: boolean }> }>({ op: "tabs" });
    return { app: r.app, tabs: r.tabs ?? [] };
  }

  /** Go to the tab whose title has these words, in whichever window it is. Resolves its title. */
  async tab(name: string): Promise<string> {
    return (await this.call<{ title?: string }>({ op: "tab", name })).title ?? name;
  }

  /** The page in front, read whole. Nothing on screen moves. */
  async page(): Promise<PageText> {
    const r = await this.call<PageText>({ op: "page" });
    return { ...r, lines: r.lines ?? [] };
  }

  /** What is under a point (display-local device px), or what has keyboard focus. */
  async inspect(where: { display: string; x: number; y: number } | { focused: true }): Promise<Record<string, any>> {
    const r = await this.call<{ target?: Record<string, any> }>({ op: "inspect", ...where });
    return r.target ?? {};
  }

  private revivals: number[] = [];
  private reviveWatch(): void {
    const now = Date.now();
    this.revivals = this.revivals.filter((t) => now - t < 60_000);
    if (this.revivals.length >= 3) return;
    this.revivals.push(now);
    setTimeout(() => {
      if (!this.wantWatch || (this.child && !this.child.killed)) return;
      try {
        this.start(); // re-sends the watch itself
      } catch {
        /* no helper on this machine any more: availability() says why */
      }
    }, 300).unref?.();
  }

  /** Start or stop watching for a person's own input. Resolves the mode ("tap", "poll", "off"). */
  async watch(on: boolean): Promise<string> {
    this.wantWatch = on;
    const r = await this.call<{ watch?: string }>({ op: "watch", on });
    return r.watch ?? (on ? "unknown" : "off");
  }

  async pointer(req: Omit<PointerRequest, "op">): Promise<void> {
    await this.call({ op: "pointer", ...req });
  }

  async key(req: Omit<KeyRequest, "op">): Promise<void> {
    await this.call({ op: "key", ...req });
  }

  /** Stop the helper process. Only when its last user has gone (see ComputerHelper.dispose). */
  dispose(): void {
    const child = this.child;
    this.child = undefined;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("The session ended."));
    }
    this.pending.clear();
    child?.kill();
  }
}


let shared: { conn: HelperConnection; users: number; watchers: number; mode: string } | undefined;

/**
 * One session's handle on the shared helper process (see HelperConnection for why the
 * process is shared). Created per session — tools/computer.ts holds it in a closure —
 * and the API is what it always was; only the process underneath is common.
 */
export class ComputerHelper {
  private readonly conn: HelperConnection;
  private offs: Array<() => void> = [];
  private watching = false;
  private disposed = false;

  constructor() {
    if (!shared) shared = { conn: new HelperConnection(), users: 0, watchers: 0, mode: "off" };
    shared.users++;
    this.conn = shared.conn;
  }

  onEvent(fn: (ev: HelperEvent) => void): () => void {
    const off = this.conn.onEvent(fn);
    this.offs.push(off);
    return off;
  }

  availability(): Availability {
    return this.conn.availability();
  }
  supports(feature: HelperFeature): Promise<boolean> {
    return this.conn.supports(feature);
  }
  displays(): Promise<Display[]> {
    return this.conn.displays();
  }
  grants(): Promise<Grants> {
    return this.conn.grants();
  }
  capture(
    plan: CapturePlan,
    preview?: { width: number; height: number },
    extra?: { format?: "png" | "jpeg"; quality?: number; previewFormat?: "jpeg"; excludeWindows?: number[]; excludePids?: number[] },
  ): Promise<CaptureResult> {
    return this.conn.capture(plan, preview, extra);
  }
  elements(display: string, max?: number, budgetMs?: number, texts?: boolean, pid?: number): Promise<ElementsResult> {
    return this.conn.elements(display, max, budgetMs, texts, pid);
  }
  open(what: OpenTarget) {
    return this.conn.open(what);
  }
  aside(pids: number[]): Promise<void> {
    return this.conn.aside(pids);
  }
  reveal(name: string): Promise<boolean> {
    return this.conn.reveal(name);
  }
  follow(on: boolean, skip?: number[]): Promise<void> {
    return this.conn.follow(on, skip);
  }
  menu(path: string[], press: boolean): Promise<Record<string, any>> {
    return this.conn.menu(path, press);
  }
  windows(): Promise<WindowInfo[]> {
    return this.conn.windows();
  }
  placeWindow(name: string | undefined, to: string, skip: number[]): Promise<{ window?: WindowInfo; hid?: number }> {
    return this.conn.placeWindow(name, to, skip);
  }
  tabs() {
    return this.conn.tabs();
  }
  tab(name: string): Promise<string> {
    return this.conn.tab(name);
  }
  page(): Promise<PageText> {
    return this.conn.page();
  }
  inspect(where: { display: string; x: number; y: number } | { focused: true }): Promise<Record<string, any>> {
    return this.conn.inspect(where);
  }
  pointer(req: Omit<PointerRequest, "op">): Promise<void> {
    return this.conn.pointer(req);
  }
  key(req: Omit<KeyRequest, "op">): Promise<void> {
    return this.conn.key(req);
  }

  /** Watch for a person's input. Counted across sessions: the process watches while anyone asks. */
  async watch(on: boolean): Promise<string> {
    const s = shared;
    if (!s || on === this.watching) return s?.mode ?? "off";
    this.watching = on;
    s.watchers += on ? 1 : -1;
    if (on && s.watchers === 1) s.mode = await this.conn.watch(true);
    else if (!on && s.watchers === 0) s.mode = await this.conn.watch(false);
    return s.mode;
  }

  /** This session is done. The process stops when the last session using it is. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    if (this.watching) void this.watch(false).catch(() => {});
    const s = shared;
    if (!s || s.conn !== this.conn) return;
    s.users--;
    if (s.users <= 0) {
      shared = undefined;
      this.conn.dispose();
    }
  }
}
