/**
 * Which tools ride along while Copilot is on.
 *
 * Every tool's definition is sent with every model call, and a Copilot task is many short
 * calls where the person is watching. Measured 2026-12-20 on a signed-out desktop session:
 * 43,600 characters of definitions a call, over half of them for cutting video, drawing
 * charts and starting other agents. None of that helps press a button.
 *
 * So those sleep while Copilot is on and come back when it stops. Asleep is not gone: the
 * instructions name them and `copilot_app` wakes one for the next step, one already used in
 * the conversation is never put to sleep, and one woken stays awake for the session.
 * Connectors, files, the shell and the web are left alone: they are often the quicker way.
 */

import { AGENTS_TOOL_NAMES, SEND_FILE_TOOL } from "../fleet/agentsTools.mjs";
import { CARGO_TOOL_NAMES } from "../tools/cargo.ts";
import { CHART_TOOL_NAMES } from "../tools/charts.ts";
import { CRYPTO_TOOL_NAMES } from "../tools/crypto.ts";
import { MEDIA_TOOL_NAMES } from "../tools/media.ts";
import { LIBRARY_TOOL_NAMES } from "../tools/saveToLibrary.ts";
import { COMPOSE_TOOL_NAMES } from "../tools/videoCompose.ts";

/** Copilot's own, which are no use while it is off. */
export const COPILOT_ONLY: readonly string[] = ["copilot_panel", "copilot_app"];

export const SLEEPS: ReadonlySet<string> = new Set<string>([
  ...COMPOSE_TOOL_NAMES,
  ...CHART_TOOL_NAMES,
  ...MEDIA_TOOL_NAMES,
  ...CRYPTO_TOOL_NAMES,
  ...CARGO_TOOL_NAMES,
  ...LIBRARY_TOOL_NAMES,
  ...(AGENTS_TOOL_NAMES as string[]).filter((n) => n !== SEND_FILE_TOOL),
  // Its advice is to be called first, which is a step spent learning what the screen already shows.
  "computer_capabilities",
  "create_routine",
  "read_routine_result",
]);

interface Loadout {
  getActiveTools?: () => string[];
  setActiveTools?: (names: string[]) => void;
}

/** One session's. Only ever gives back what it took away itself. */
export class ToolFocus {
  private asleep = new Set<string>();
  private awake = new Set<string>();

  constructor(private pi: Loadout) {}

  /** What the model could wake. */
  get sleeping(): string[] {
    return [...this.asleep].filter((n) => SLEEPS.has(n));
  }

  /** Everything back, nothing taken: for Copilot coming on in the middle of a turn. */
  all(): void {
    this.apply(() => true);
  }

  /** `used`: tools this conversation has already called. */
  set(copilotOn: boolean, used: Iterable<string> = []): void {
    for (const n of used) this.awake.add(n);
    this.apply((n) => (copilotOn ? !SLEEPS.has(n) || this.awake.has(n) : !COPILOT_ONLY.includes(n)));
  }

  /** Wake by name, or by part of one ("chart"). Returns what woke. */
  wake(names: string): string[] {
    const words = names.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
    const up = this.sleeping.filter((n) => words.includes(n) || words.some((w) => w.length > 3 && n.includes(w.replace(/s$/, ""))));
    for (const n of up) this.awake.add(n);
    if (up.length) this.apply((n) => !SLEEPS.has(n) || this.awake.has(n));
    return up;
  }

  private apply(wanted: (name: string) => boolean): void {
    try {
      const active = this.pi.getActiveTools?.();
      if (!active || !this.pi.setActiveTools) return;
      const keep = active.filter(wanted);
      const back = [...this.asleep].filter((n) => wanted(n) && !active.includes(n));
      const gone = active.filter((n) => !wanted(n));
      if (!back.length && !gone.length) return;
      this.pi.setActiveTools([...keep, ...back]);
      for (const n of gone) this.asleep.add(n);
      for (const n of back) this.asleep.delete(n);
    } catch {
      /* a session that isn't bound yet, or is on its way out: it keeps every tool */
    }
  }
}

/** The tools called so far, from the session's own record. */
export function toolsUsed(ctx: any): Set<string> {
  const used = new Set<string>();
  try {
    for (const e of ctx?.sessionManager?.getBranch?.() ?? []) {
      if (e?.type !== "message" || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
      for (const b of e.message.content) if (b?.type === "toolCall" && typeof b.name === "string") used.add(b.name);
    }
  } catch {
    /* none known */
  }
  return used;
}
