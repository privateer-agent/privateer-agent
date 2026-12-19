// When an agent the app started on this computer may be stopped without being asked to.
//
// People close the app while an agent works and come back to it later. Until 2026-12-17 an
// outside agent was stopped three minutes after it started if the app happened to be away
// at that moment, opened or not, working or not; and a Privateer agent was stopped thirty
// minutes after it started, mid-turn included. Now only two things end one:
//
//   never opened   nobody attached, and it was given nothing to do, for OPEN_GRACE_MS
//   left idle      nobody attached and no turn running for the idle limit
//
// A turn that is running is never cut off by this, with one exception for agents that
// spend the account's balance (maxUnwatchedTurnMs). Time is counted in ticks rather than
// read off the clock: a Mac that sleeps for the night has not been idle for the night, and
// must not stop the agent in the first second after it wakes.

export const OPEN_GRACE_MS = 3 * 60_000;
/** Nobody there and nothing running for this long. Long enough to cover an afternoon away. */
export const IDLE_STOP_MS = 6 * 60 * 60_000;
/** A hosted Harbor can't sleep (and stop costing) while it holds an agent. */
export const HOSTED_IDLE_STOP_MS = 30 * 60_000;
/** One turn nobody has looked at, on the account's balance. */
export const MAX_UNWATCHED_TURN_MS = 12 * 60 * 60_000;
/** How long a question or an approval waits for the person to come back. */
export const HOLD_FOR_PERSON_MS = IDLE_STOP_MS;

const TICK_MS = 15_000;

const envMs = (name: string): number | undefined => Number(process.env[name]) || undefined;

export type StopReason = "never-opened" | "idle" | "unwatched-turn";

export interface SpawnLifetimeOptions {
  /** A turn is running (waiting on an approval counts). */
  running(): boolean;
  stop(reason: StopReason): void;
  /** Absent: it isn't stopped for never being opened (another agent started it). */
  openGraceMs?: number;
  idleMs: number;
  maxUnwatchedTurnMs?: number;
  /** Tests only. */
  now?(): number;
  tickMs?: number;
}

export class SpawnLifetime {
  private used = false;
  private here = false;
  private unopenedMs = 0;
  private idleMs = 0;
  private unwatchedTurnMs = 0;
  private last: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly tickMs: number;

  constructor(private readonly o: SpawnLifetimeOptions) {
    this.now = o.now ?? Date.now;
    this.tickMs = o.tickMs ?? Math.max(50, Math.min(TICK_MS, o.idleMs / 4, (o.openGraceMs ?? Infinity) / 4));
    this.last = this.now();
  }

  start(): void {
    this.last = this.now();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The app opened it. From here on it is somebody's, whether or not they stay. */
  attached(): void { this.used = true; this.here = true; this.active(); }
  detached(): void { this.here = false; this.active(); }
  /** Our own connection dropped: whoever was there is re-announced if they still are. */
  presenceUnknown(): void { this.here = false; this.active(); }
  /** It was given something to do. */
  worked(): void { this.used = true; this.active(); }

  private active(): void { this.idleMs = 0; this.unwatchedTurnMs = 0; }

  tick(): void {
    const at = this.now();
    // A long gap is the computer asleep, not time anybody could have used.
    const passed = Math.min(Math.max(0, at - this.last), this.tickMs * 2);
    this.last = at;
    if (this.here) { this.active(); return; }
    if (this.o.running()) {
      this.used = true;
      this.idleMs = 0;
      this.unwatchedTurnMs += passed;
      if (this.o.maxUnwatchedTurnMs && this.unwatchedTurnMs >= this.o.maxUnwatchedTurnMs) this.end("unwatched-turn");
      return;
    }
    this.unwatchedTurnMs = 0;
    if (!this.used && this.o.openGraceMs) {
      this.unopenedMs += passed;
      if (this.unopenedMs >= this.o.openGraceMs) { this.end("never-opened"); return; }
    }
    this.idleMs += passed;
    if (this.idleMs >= this.o.idleMs) this.end("idle");
  }

  private end(reason: StopReason): void { this.dispose(); this.o.stop(reason); }
}

/** The limits for a spawn, with the overrides the tests use. */
export function spawnLimits(hosted: boolean): { openGraceMs: number; idleMs: number; holdMs: number } {
  return {
    openGraceMs: envMs("PRIVATEER_SPAWN_OPEN_GRACE_MS") ?? OPEN_GRACE_MS,
    idleMs: envMs("PRIVATEER_SPAWN_IDLE_MS") ?? (hosted ? HOSTED_IDLE_STOP_MS : IDLE_STOP_MS),
    holdMs: envMs("PRIVATEER_APPROVAL_HOLD_MS") ?? (hosted ? HOSTED_IDLE_STOP_MS : HOLD_FOR_PERSON_MS),
  };
}
