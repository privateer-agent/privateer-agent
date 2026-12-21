import { randomUUID } from "node:crypto";
import type { ChildReport } from "../fleet/fleet.ts";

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
// Nothing here can START anything. A phone's request comes from a signed relay frame
// (harbor/index.ts openCopilot), and the app checks the same signature again itself
// (remote/copilotOpen.ts) before it acts. An AGENT's request (`agent-open`: start_agents
// with `copilot`, fleet/fleet.ts) has no signature to check, so the app asks the person
// at this computer, unless they turned that off there.
//
// The agent that comes of an `agent-open` lives in the app. What its parent says to it
// goes down the same line (`agent-message`, `agent-stop`), and how it is getting on comes
// back as `report`s.

/** What the desktop app says about starting Copilot from a phone right now. */
export interface DesktopCopilotState {
  /** "Start Copilot from my phone" is on there. */
  allowed: boolean;
  /** Screen control is on there. */
  screenControl: boolean;
  /** This app can open Copilot for another agent (an older one doesn't say). */
  agents?: boolean;
}

/** What the app (phone) is told: the above, plus whether the desktop app is open. */
export interface CopilotAvailability extends Pick<DesktopCopilotState, "allowed" | "screenControl"> {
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

/** Start Copilot for an agent here, and what that agent says to it afterwards. */
export interface AgentCopilotRequest {
  mode: "act" | "teach" | "full";
  task: string;
  title?: string;
  cwd: string;
  model?: string;
  /** Only this computer sees it (the agent that asked is private). */
  private: boolean;
  /** The agent that asked, by name: the person is told. */
  parentName: string;
}

/** What the app is handed over its held-open line. `kind` absent = a phone's signed request. */
export type DesktopRequest =
  | (CopilotOpenRequest & { kind?: undefined })
  | (AgentCopilotRequest & { kind: "agent-open"; agent: string })
  | { kind: "agent-message"; agent: string; text: string }
  | { kind: "agent-stop"; agent: string };

export type AgentCopilotReason = CopilotOpenReason | "old-app" | "busy" | "declined" | "unanswered";

export type AgentCopilotResult =
  | { ok: true; agent: string; termId: string; label: string }
  | { ok: false; reason: AgentCopilotReason };

const AGENT_REASONS: readonly AgentCopilotReason[] = ["old-app", "busy", "declined", "unanswered"];

/** Why a start for an agent didn't happen, for that agent's model. */
export function agentCopilotRefusal(reason: AgentCopilotReason): string {
  switch (reason) {
    case "app-closed": return "Copilot runs in the Privateer desktop app, which isn't open on this computer. Ask the person to open it.";
    case "old-app": return "The Privateer desktop app on this computer is too old for this. Ask the person to update it.";
    case "screen-control-off": return "Screen control is off on this computer. Privateer shows the person what to switch on there (also in its Settings, Security). Tell them, and try again once they say it is done.";
    case "permissions": return "macOS hasn't given Privateer permission to see the screen or use the mouse. Privateer shows the person how to allow it there (also in its Settings, Security). Tell them, and try again once they say it is done.";
    case "busy": return "Copilot is already on for another chat or agent on this computer, and there can be one at a time. Don't try again until it's off.";
    case "declined": return "The person said no to Copilot. Don't try again unless they ask.";
    case "unanswered": return "The person was asked on this computer's screen and didn't answer in time. They can let agents start Copilot without being asked in Privateer's Settings, Security, on this computer.";
    case "too-many": return "Too many agents are open in the Privateer desktop app. One has to be closed first.";
    default: return "Copilot couldn't start on this computer.";
  }
}

const REASONS: readonly CopilotOpenReason[] = ["app-closed", "not-allowed", "screen-control-off", "permissions", "unsigned", "not-shared", "too-many", "failed"];

/** One wait is answered with nothing after this long and asked again: a line that went
 *  dead without saying so is noticed within it. */
const WAIT_MS = 25_000;
/** Between two waits the app is still open; only past this is it taken to have gone. */
const GAP_MS = 3_000;
/** A window may have to open and an agent start, then reach the relay (20s of its own). */
const ANSWER_MS = 75_000;
/** …and for an agent's request the person is asked first (the app gives them five minutes). */
const ASKED_ANSWER_MS = 5 * 60_000 + ANSWER_MS;
/** An open app asks again within four seconds of losing its harbor (copilotFromPhone.mjs). */
const APP_COMES_MS = 6_000;
/** The app gone this long took its agents with it. Longer than a restart of the line. */
const AGENTS_GONE_MS = 30_000;

export function cleanCopilotResult(v: unknown): CopilotOpenResult {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (r.ok === true && typeof r.termId === "string" && /^desktop-[\w-]{4,64}$/.test(r.termId)) {
    return { ok: true, termId: r.termId, label: typeof r.label === "string" ? r.label.slice(0, 120) : "" };
  }
  const reason = REASONS.find((x) => x === r.reason) ?? "failed";
  return { ok: false, reason };
}

function cleanAgentResult(v: unknown, agent: string): AgentCopilotResult {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (r.ok === true) {
    // No terminal of its own when only this computer sees it.
    const termId = typeof r.termId === "string" && /^desktop-[\w-]{4,64}$/.test(r.termId) ? r.termId : `copilot-${agent}`;
    return { ok: true, agent, termId, label: (typeof r.label === "string" && r.label.trim().slice(0, 120)) || "Copilot" };
  }
  return { ok: false, reason: AGENT_REASONS.find((x) => x === r.reason) ?? cleanCopilotResult(v).reason ?? "failed" };
}

/** A report from the app, clamped: it goes into another agent's tool result. */
function cleanReport(v: unknown): ChildReport {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out: ChildReport = {};
  for (const k of ["running", "failed", "waiting", "ended"] as const) if (typeof r[k] === "boolean") out[k] = r[k] as boolean;
  if (typeof r.answer === "string") out.answer = r.answer.slice(0, MAX_ANSWER_CHARS);
  if (typeof r.endedWhy === "string") out.endedWhy = r.endedWhy.slice(0, 200);
  return out;
}
const MAX_ANSWER_CHARS = 20_000;

export class DesktopLink {
  private waiter?: { settle: (req: { id: string; request: DesktopRequest } | null) => void };
  private state?: DesktopCopilotState;
  private gap?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<string, { resolve: (r: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  // Agents the app runs for agents here, by the id we gave them.
  private readonly agents = new Map<string, (r: ChildReport) => void>();
  private agentsGone?: ReturnType<typeof setTimeout>;
  // The app process on the line, so a restarted one isn't taken to still have them.
  private run = "";
  private last = "";
  private closed = false;

  constructor(
    private readonly onChange: (a: CopilotAvailability) => void = () => {},
    private readonly times: { waitMs?: number; gapMs?: number; answerMs?: number; goneMs?: number; comeMs?: number } = {},
  ) {}

  availability(): CopilotAvailability {
    return { app: !!this.state, allowed: this.state?.allowed === true, screenControl: this.state?.screenControl === true };
  }

  /** The desktop app is waiting for work. Resolves with a request, or null to ask again. */
  wait(raw: unknown, signal?: AbortSignal): Promise<{ id: string; request: DesktopRequest } | null> {
    const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    this.waiter?.settle(null); // one app, one line: the newest wins
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    clearTimeout(this.gap);
    clearTimeout(this.agentsGone);
    const run = typeof s.run === "string" ? s.run : "";
    if (run !== this.run) { this.endAgents(); this.run = run; }
    this.state = { allowed: s.allowed === true, screenControl: s.screenControl === true, agents: s.agents === true };
    this.changed();
    return new Promise((resolve) => {
      const me = {
        settle: (req: { id: string; request: DesktopRequest } | null) => {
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
    p.resolve(result);
    return true;
  }

  /** How an agent it runs for one of ours is getting on. False for one we don't know. */
  report(agent: unknown, raw: unknown): boolean {
    const tell = typeof agent === "string" ? this.agents.get(agent) : undefined;
    if (!tell) return false;
    const r = cleanReport(raw);
    if (r.ended) this.agents.delete(agent as string);
    tell(r);
    return true;
  }

  /** Ask the app to open an agent with Copilot on. Never rejects. */
  async open(request: CopilotOpenRequest): Promise<CopilotOpenResult> {
    return cleanCopilotResult(await this.ask(request, this.times.answerMs ?? ANSWER_MS));
  }

  /**
   * Ask the app for an agent with Copilot on, for an agent here. The app asks the person.
   * `report` hears how it gets on until it ends. Never rejects.
   */
  async openForAgent(request: AgentCopilotRequest, report: (r: ChildReport) => void): Promise<AgentCopilotResult> {
    // Just after a harbor starts, an open app may not be back on the line yet.
    for (const until = Date.now() + (this.times.comeMs ?? APP_COMES_MS); !this.state && !this.closed && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
    if (!this.state) return { ok: false, reason: "app-closed" };
    if (!this.state.agents) return { ok: false, reason: "old-app" };
    const agent = randomUUID();
    // Before it is asked for: its first reports can come ahead of the answer.
    this.agents.set(agent, report);
    const r = cleanAgentResult(await this.ask({ ...request, kind: "agent-open", agent }, this.times.answerMs ?? ASKED_ANSWER_MS), agent);
    if (!r.ok) this.agents.delete(agent);
    return r;
  }

  /** Its parent has something to say to it. False when the app couldn't pass it on. */
  async message(agent: string, text: string): Promise<boolean> {
    return (await this.tell({ kind: "agent-message", agent, text })).ok;
  }

  /** Its parent is done with it: Copilot off, the agent closed. */
  async stop(agent: string): Promise<boolean> {
    this.agents.delete(agent);
    return (await this.tell({ kind: "agent-stop", agent })).ok;
  }

  private async tell(request: DesktopRequest): Promise<{ ok: boolean }> {
    const r = await this.ask(request, this.times.answerMs ?? ANSWER_MS) as { ok?: unknown } | undefined;
    return { ok: r?.ok === true };
  }

  // Requests go one at a time down the line; several asked at once wait their turn.
  private line: Promise<unknown> = Promise.resolve();
  private ask(request: DesktopRequest, answerMs: number): Promise<unknown> {
    const turn = this.line.then(() => this.waiterSoon());
    this.line = turn.then((w) => w, () => undefined);
    return turn.then((w) => {
      if (!w) return { ok: false, reason: this.state ? "failed" : "app-closed" };
      const id = randomUUID();
      return new Promise((resolve) => {
        const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, reason: "failed" }); }, answerMs);
        timer.unref?.();
        this.pending.set(id, { resolve, timer });
        w.settle({ id, request });
      });
    });
  }

  // Between two waits (the app is answering the one before): give it a moment.
  private async waiterSoon() {
    for (let i = 0; i < 20 && !this.waiter && this.state; i++) await new Promise((r) => setTimeout(r, 50));
    return this.waiter;
  }

  private endAgents(): void {
    const gone = [...this.agents.values()];
    this.agents.clear();
    for (const tell of gone) tell({ ended: true, endedWhy: "the Privateer desktop app closed" });
  }

  close(): void {
    this.closed = true;
    this.waiter?.settle(null);
    clearTimeout(this.gap);
    clearTimeout(this.agentsGone);
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ ok: false, reason: "failed" }); this.pending.delete(id); }
  }

  private lost(): void {
    if (this.waiter) return;
    this.state = undefined;
    // A start it was working on died with it.
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ ok: false, reason: "app-closed" }); this.pending.delete(id); }
    this.agentsGone = setTimeout(() => this.endAgents(), this.times.goneMs ?? AGENTS_GONE_MS);
    this.agentsGone.unref?.();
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
