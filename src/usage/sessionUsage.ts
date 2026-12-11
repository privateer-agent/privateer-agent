// The opt-in usage footer's arithmetic (extensions/privateer-usage.ts): what this
// session has spent, how full the context is, how much of the last prompt came out
// of the provider's cache, and an estimated cost.
//
// Pure: entries and prices are passed in, so tests/sessionUsage.test.ts can pin it.
//
// Counts are Pi's, which are DISJOINT: a call's prompt = input + cacheRead +
// cacheWrite (pi-ai normalizes OpenAI-style prompt_tokens, where cached is a subset,
// into that shape). So "tokens in" sums all three, and the cache share of a prompt is
// cacheRead over that sum, never cacheRead over `input`.
//
// Cost is an ESTIMATE and says so:
//   - an account model ("privateer" provider) is registered at cost 0, so Pi prices
//     it at $0. We price it from the catalog's list rates × the terminal markup the
//     server publishes (GET /api/models → billing.agentCliMarkup). No markup or no
//     rates = the call is counted as unpriced, never as free and never at list price.
//   - any other provider: Pi's own figure from that model's cost table (a key the
//     user brings is billed by their provider, at their price), $0 for local models.
// Billing itself is the server's, from the provider's own report; nothing here feeds it.

export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

export interface EntryLike {
  type?: string;
  message?: { role?: string; provider?: string; model?: string; usage?: PiUsage };
  usage?: PiUsage;
}

/** Per-TOKEN list rates (the catalog's unit) for an account model. */
export interface Rates {
  input: number;
  output: number;
  cacheRead?: number;
}

export interface Pricing {
  /** List rates for an account model, or undefined when the catalog didn't say. */
  accountRates(modelId: string): Rates | undefined;
  /** The terminal markup over list, or null when it isn't published. */
  accountMarkup(): number | null;
}

export const ACCOUNT_PROVIDER = "privateer";

export interface SessionTotals {
  /** Model calls that reported usage. */
  calls: number;
  /** Prompt tokens over every call: input + cacheRead + cacheWrite. */
  input: number;
  output: number;
  cacheRead: number;
  /** Summed known cost, USD. */
  costUsd: number;
  /** Calls whose cost could not be stated; the total leaves them out. */
  unpricedCalls: number;
  /** The last assistant call's whole prompt, and how much of it was cached. */
  lastPrompt: number;
  lastCacheRead: number;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** One account call at the charged rate, or null when that can't be said. */
export function accountCallCost(u: PiUsage, rates: Rates | undefined, markup: number | null): number | null {
  if (!rates || markup === null) return null;
  const read = rates.cacheRead ?? rates.input;
  return (n(u.input) * rates.input + n(u.cacheWrite) * rates.input + n(u.cacheRead) * read + n(u.output) * rates.output) * markup;
}

export function sessionTotals(entries: Iterable<EntryLike>, pricing: Pricing): SessionTotals {
  const t: SessionTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, costUsd: 0, unpricedCalls: 0, lastPrompt: 0, lastCacheRead: 0 };
  const add = (u: PiUsage | undefined, provider: string | undefined, model: string | undefined, isAssistant: boolean) => {
    if (!u) return;
    const prompt = n(u.input) + n(u.cacheRead) + n(u.cacheWrite);
    if (prompt + n(u.output) <= 0) return;
    t.calls++;
    t.input += prompt;
    t.output += n(u.output);
    t.cacheRead += n(u.cacheRead);
    if (isAssistant) {
      t.lastPrompt = prompt;
      t.lastCacheRead = n(u.cacheRead);
    }
    if (provider === ACCOUNT_PROVIDER) {
      const c = model ? accountCallCost(u, pricing.accountRates(model), pricing.accountMarkup()) : null;
      if (c === null) t.unpricedCalls++;
      else t.costUsd += c;
    } else {
      t.costUsd += n(u.cost?.total);
    }
  };
  for (const e of entries) {
    if (e?.type === "message" && e.message?.role === "assistant") {
      add(e.message.usage, e.message.provider, e.message.model, true);
    } else if ((e?.type === "compaction" || e?.type === "branch_summary" || e?.type === "usage") && e.usage) {
      // Summaries cost tokens too; they carry no model, so only Pi's own price applies.
      add(e.usage, undefined, undefined, false);
    }
  }
  return t;
}

/** `938`, `34.2k`, `1.4M`: same rules as the app's meter (client/utils/tokenMeter). */
export function formatTokens(v: number): string {
  const x = Math.max(0, Math.round(v || 0));
  if (x < 1000) return String(x);
  if (x < 1_000_000) {
    const k = x / 1000;
    return `${k < 100 ? k.toFixed(1) : Math.round(k)}k`;
  }
  const m = x / 1_000_000;
  return `${m < 10 ? m.toFixed(1) : Math.round(m)}M`;
}

/** `$0.042`, `$1.20`, `$0.0031`: enough precision that a cheap call isn't "$0.00". */
export function formatUsd(v: number): string {
  if (!(v > 0)) return "$0";
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  const digits = Math.min(8, 1 - Math.floor(Math.log10(v)));
  return `$${v.toFixed(digits)}`;
}

const pct = (share: number): string => (share > 0 ? `${Math.max(1, Math.round(share * 100))}%` : "0%");

export interface ContextGauge {
  tokens: number | null;
  contextWindow: number;
}

/** The cost cell: `~$0.042`, `~$0.042+` (some calls unpriced), or `~$?` (none priced). */
export function costCell(t: SessionTotals): string {
  const priced = t.calls - t.unpricedCalls;
  if (priced <= 0) return "~$?";
  return `~${formatUsd(t.costUsd)}${t.unpricedCalls > 0 ? "+" : ""}`;
}

/** The one-line footer status: `ctx 34.2k/128k 27% · cache 88% · ↑120k ↓8.4k · ~$0.042`. */
export function footerLine(t: SessionTotals, ctx: ContextGauge | undefined): string {
  const parts: string[] = [];
  if (ctx && ctx.contextWindow > 0) {
    parts.push(
      ctx.tokens === null
        ? `ctx ?/${formatTokens(ctx.contextWindow)}`
        : `ctx ${formatTokens(ctx.tokens)}/${formatTokens(ctx.contextWindow)} ${pct(ctx.tokens / ctx.contextWindow)}`,
    );
  } else if (t.lastPrompt > 0) {
    parts.push(`ctx ${formatTokens(t.lastPrompt)}`);
  }
  if (t.calls === 0) {
    parts.push("no calls yet");
    return parts.join(" · ");
  }
  parts.push(`cache ${t.lastPrompt > 0 ? pct(t.lastCacheRead / t.lastPrompt) : "0%"}`);
  parts.push(`↑${formatTokens(t.input)} ↓${formatTokens(t.output)}`);
  parts.push(costCell(t));
  return parts.join(" · ");
}

/** The /usage report: the same figures, spelled out. */
export function usageReport(t: SessionTotals, ctx: ContextGauge | undefined, footerOn: boolean): string {
  const lines = ["Session usage"];
  if (ctx && ctx.contextWindow > 0) {
    lines.push(
      ctx.tokens === null
        ? `  Context  unknown until the next reply (just compacted), window ${formatTokens(ctx.contextWindow)}`
        : `  Context  ${formatTokens(ctx.tokens)} of ${formatTokens(ctx.contextWindow)} (${pct(ctx.tokens / ctx.contextWindow)})`,
    );
  }
  if (t.calls === 0) {
    lines.push("  No model calls in this session yet.");
  } else {
    const share = t.lastPrompt > 0 ? t.lastCacheRead / t.lastPrompt : 0;
    lines.push(`  Cache    ${formatTokens(t.lastCacheRead)} of the last ${formatTokens(t.lastPrompt)}-token prompt read from cache (${pct(share)}); ${formatTokens(t.cacheRead)} cached this session`);
    lines.push(`  Tokens   ${formatTokens(t.input)} in · ${formatTokens(t.output)} out over ${t.calls} model call${t.calls === 1 ? "" : "s"}`);
    const priced = t.calls - t.unpricedCalls;
    if (priced <= 0) {
      lines.push("  Cost     not available: no price for this model yet");
    } else {
      const note = t.unpricedCalls > 0 ? `, ${t.unpricedCalls} call${t.unpricedCalls === 1 ? "" : "s"} not priced` : "";
      lines.push(`  Cost     ~${formatUsd(t.costUsd)} estimated${note}. Your balance is charged on the server.`);
    }
  }
  lines.push(footerOn ? "Footer: on. /usage off hides it." : "Footer: off. /usage on keeps this under the prompt.");
  return lines.join("\n");
}
