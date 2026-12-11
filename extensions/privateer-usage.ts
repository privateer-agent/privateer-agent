// Session usage: context size, cache share, tokens and an estimated cost.
//
// The footer lost its token counters, cache-hit rate, cost and context gauge on
// purpose (patches/@earendil-works+pi-coding-agent — "session trivia that never
// change what you do next"). Some people do want them: they are watching a long
// session's context fill up, or what it is costing. So they come back OPT-IN:
//
//   /usage          print the figures once, whatever the footer setting
//   /usage on|off   keep a one-line status under the prompt, or stop
//
//   ctx 34.2k/128k 27% · cache 88% · ↑120k ↓8.4k · ~$0.042
//
// OFF by default. /usage on|off persists { usage: { footer } } in
// ~/.privateer/config.json (ours; Pi never reads it), read-modify-write like /hints.
// The arithmetic, and why the cost is an estimate, is src/usage/sessionUsage.ts.
// Headless runs (print, rpc, harbor) have no footer; the app shows its own meter
// for those sessions.

import { readFileSync, mkdirSync } from "node:fs";
import { configPath, globalDir } from "../src/config/paths.ts";
import { writeFileAtomic } from "../src/util/atomicWrite.ts";
import { accountCliMarkup, accountModelRates } from "../src/providers/account.ts";
import { footerLine, sessionTotals, usageReport, type Pricing } from "../src/usage/sessionUsage.ts";

const STATUS_KEY = "usage";

const pricing: Pricing = {
  accountRates: (id) => accountModelRates(id),
  accountMarkup: () => accountCliMarkup(),
};

// Default OFF: absent file, absent block, or unreadable JSON all mean off. Only an
// explicit { usage: { footer: true } } turns the status on. Read once per process
// (the footer refreshes on every reply), then kept in step by /usage on|off.
let footerCache: boolean | undefined;
export function usageFooterEnabled(): boolean {
  if (footerCache !== undefined) return footerCache;
  try {
    footerCache = JSON.parse(readFileSync(configPath(), "utf8"))?.usage?.footer === true;
  } catch {
    footerCache = false;
  }
  return footerCache;
}

function persistFooter(footer: boolean): void {
  footerCache = footer;
  let cfg: any = {};
  try {
    cfg = JSON.parse(readFileSync(configPath(), "utf8"));
  } catch {
    /* no config yet */
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) cfg = {};
  cfg.usage = { ...(cfg.usage ?? {}), footer };
  try {
    mkdirSync(globalDir(), { recursive: true });
    writeFileAtomic(configPath(), JSON.stringify(cfg, null, 2) + "\n");
  } catch {
    /* best effort: the toggle still holds for this session */
  }
}

function totalsOf(ctx: any) {
  let entries: any[] = [];
  try {
    entries = ctx?.sessionManager?.getEntries?.() ?? [];
  } catch {
    entries = [];
  }
  return sessionTotals(entries, pricing);
}

function gaugeOf(ctx: any) {
  try {
    const u = ctx?.getContextUsage?.();
    if (u && typeof u.contextWindow === "number") return { tokens: u.tokens ?? null, contextWindow: u.contextWindow };
  } catch {
    /* no session yet */
  }
  const w = ctx?.model?.contextWindow;
  return typeof w === "number" && w > 0 ? { tokens: null, contextWindow: w } : undefined;
}

export default function privateerUsage(pi: any): void {
  // The footer is refreshed only where a number can have changed: a reply landed,
  // the model (and so the window) changed, the session was compacted or switched.
  const refresh = (_e: any, ctx: any): void => {
    if (!ctx?.hasUI || !ctx.ui?.setStatus) return;
    if (!usageFooterEnabled()) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    ctx.ui.setStatus(STATUS_KEY, footerLine(totalsOf(ctx), gaugeOf(ctx)));
  };
  for (const ev of ["session_start", "message_end", "turn_end", "agent_end", "model_select", "session_compact", "session_tree"]) {
    pi.on?.(ev, refresh);
  }

  pi.registerCommand?.("usage", {
    description: "Session context, cache, tokens and estimated cost: /usage [on | off]",
    handler: (args: string, ctx: any) => {
      const sub = String(args ?? "").trim().toLowerCase().split(/\s+/)[0];
      if (sub === "on" || sub === "off") {
        const on = sub === "on";
        persistFooter(on);
        refresh(undefined, ctx);
        ctx?.ui?.notify?.(on ? "Usage footer on. /usage off hides it." : "Usage footer off.", "info");
        return;
      }
      ctx?.ui?.notify?.(usageReport(totalsOf(ctx), gaugeOf(ctx), usageFooterEnabled()), "info");
    },
  });
}
