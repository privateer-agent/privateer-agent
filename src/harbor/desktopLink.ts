import { randomUUID } from "node:crypto";

// The harbor's line to the Privateer DESKTOP APP on the same computer.
//
// Copilot lives in the desktop app: its bar, its stop controls and the screen helper's
// macOS grants are the app's. So a phone that asks this computer's harbor for Copilot
// ("copilot_open") needs the app to open the agent, and the harbor passes it on here.
//
// The app holds one request open on the harbor's socket (ipc.ts `desktop` / `wait`) and
// asks again at once, also while it works on an answer. An open wait IS the app being
// open, so the phone can be told when it isn't instead of finding out from a timeout.
// `state` on each wait is what the app would say to a start now (its own two switches).
//
// Nothing here can START anything: a request only ever comes from a signed relay frame
// (harbor/index.ts openCopilot), and the app checks the same signature again itself
// (remote/copilotOpen.ts) before it acts.

/** What the desktop app says about starting Copilot from a phone right now. */
export interface DesktopCopilotState {
  /** "Start Copilot from my phone" is on there. */
  allowed: boolean;
  /** Screen control is on there. */
  screenControl: boolean;
}

/** What the app (phone) is told: the above, plus whether the desktop app is open. */
export interface CopilotAvailability extends DesktopCopilotState {
  app: boolean;
}

/** Why a start didn't happen. Codes, so the phone can word them in its own language. */
export type CopilotOpenReason =
  | "app-closed"
  | "not-allowed"
  | "screen-control-off"
  | "permissions"
  | "unsigned"
  | "not-shared"
  | "too-many"
  | "failed";

export interface CopilotOpenResult {
  ok: boolean;
  termId?: string;
  label?: string;
  reason?: CopilotOpenReason;
}

/** The signed frame, whole, as the desktop app receives it. */
export interface CopilotOpenRequest {
  mode: "act" | "teach" | "full";
  cwd?: string;
  model?: string;
  sig?: string;
  ts?: number;
}

const REASONS: readonly CopilotOpenReason[] = ["app-closed", "not-allowed", "screen-control-off", "permissions", "unsigned", "not-shared", "too-many", "failed"];

/** One wait is answered with nothing after this long and asked again: a line that went
 *  dead without saying so is noticed within it. */
const WAIT_MS = 25_000;
/** Between two waits the app is still open; only past this is it taken to have gone. */
const GAP_MS = 3_000;
/** A window may have to open and an agent start, then reach the relay (20s of its own). */
const ANSWER_MS = 75_000;

export function cleanCopilotResult(v: unknown): CopilotOpenResult {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (r.ok === true && typeof r.termId === "string" && /^desktop-[\w-]{4,64}$/.test(r.termId)) {
    return { ok: true, termId: r.termId, label: typeof r.label === "string" ? r.label.slice(0, 120) : "" };
  }
  const reason = REASONS.find((x) => x === r.reason) ?? "failed";
  return { ok: false, reason };
}

export class DesktopLink {
  private waiter?: { settle: (req: { id: string; request: CopilotOpenRequest } | null) => void };
  private state?: DesktopCopilotState;
  private gap?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<string, { resolve: (r: CopilotOpenResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private last = "";
  private closed = false;

  constructor(
    private readonly onChange: (a: CopilotAvailability) => void = () => {},
    private readonly times: { waitMs?: number; gapMs?: number; answerMs?: number } = {},
  ) {}

  availability(): CopilotAvailability {
    return { app: !!this.state, allowed: this.state?.allowed === true, screenControl: this.state?.screenControl === true };
  }

  /** The desktop app is waiting for work. Resolves with a request, or null to ask again. */
  wait(raw: unknown, signal?: AbortSignal): Promise<{ id: string; request: CopilotOpenRequest } | null> {
    const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    this.waiter?.settle(null); // one app, one line: the newest wins
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    clearTimeout(this.gap);
    this.state = { allowed: s.allowed === true, screenControl: s.screenControl === true };
    this.changed();
    return new Promise((resolve) => {
      const me = {
        settle: (req: { id: string; request: CopilotOpenRequest } | null) => {
          if (this.waiter !== me) return;
          this.waiter = undefined;
          clearTimeout(timer);
          signal?.removeEventListener("abort", gone);
          this.gap = setTimeout(() => this.lost(), this.times.gapMs ?? GAP_MS);
          this.gap.unref?.();
          resolve(req);
        },
      };
      // Its line closed: it quit, or it hung up to ask again with a switch changed, which
      // the gap tells apart.
      const gone = () => me.settle(null);
      const timer = setTimeout(() => me.settle(null), this.times.waitMs ?? WAIT_MS);
      timer.unref?.();
      signal?.addEventListener("abort", gone, { once: true });
      this.waiter = me;
    });
  }

  /** The app's answer to a request. False when nobody is waiting for it any more. */
  answer(id: unknown, result: unknown): boolean {
    const p = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!p) return false;
    this.pending.delete(id as string);
    clearTimeout(p.timer);
    p.resolve(cleanCopilotResult(result));
    return true;
  }

  /** Ask the app to open an agent with Copilot on. Never rejects. */
  async open(request: CopilotOpenRequest): Promise<CopilotOpenResult> {
    // Between two waits (the app is answering the one before): give it a moment.
    for (let i = 0; i < 20 && !this.waiter && this.state; i++) await new Promise((r) => setTimeout(r, 50));
    const w = this.waiter;
    if (!w) return { ok: false, reason: this.state ? "failed" : "app-closed" };
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, reason: "failed" }); }, this.times.answerMs ?? ANSWER_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      w.settle({ id, request });
    });
  }

  close(): void {
    this.closed = true;
    this.waiter?.settle(null);
    clearTimeout(this.gap);
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ ok: false, reason: "failed" }); this.pending.delete(id); }
  }

  private lost(): void {
    if (this.waiter) return;
    this.state = undefined;
    // A start it was working on died with it.
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ ok: false, reason: "app-closed" }); this.pending.delete(id); }
    this.changed();
  }

  private changed(): void {
    const now = this.availability();
    const key = `${now.app}${now.allowed}${now.screenControl}`;
    if (key === this.last || this.closed) return;
    this.last = key;
    this.onChange(now);
  }
}
