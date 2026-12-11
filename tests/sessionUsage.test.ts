import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The opt-in usage footer: src/usage/sessionUsage.ts (the arithmetic) and
// extensions/privateer-usage.ts (/usage and its persisted switch).
//
// What would make the footer lie: reading Pi's DISJOINT counts as if cached were
// inside `input` (a 100%+ cache share), pricing an account call at $0 or at list
// price when the terminal markup is unknown, and a cost total that silently drops
// calls it couldn't price. And the switch must default OFF and keep unrelated
// config.json keys.

const home = mkdtempSync(join(tmpdir(), "privateer-usage-"));
process.env.PRIVATEER_HOME = home;

const { sessionTotals, footerLine, usageReport, accountCallCost, costCell, formatTokens, formatUsd } = await import(
  "../src/usage/sessionUsage.ts"
);
const { default: privateerUsage } = await import("../extensions/privateer-usage.ts");

const priced = {
  accountRates: (id: string) => (id === "acme/model" ? { input: 1e-6, output: 4e-6, cacheRead: 1e-7 } : undefined),
  accountMarkup: () => 1.2,
};
const msg = (usage: any, provider = "privateer", model = "acme/model") => ({
  type: "message",
  message: { role: "assistant", provider, model, usage },
});

test("totals: disjoint counts, last prompt and its cache share", () => {
  const t = sessionTotals(
    [
      { type: "message", message: { role: "user" } },
      msg({ input: 3000, output: 200, cacheRead: 0, cacheWrite: 0 }),
      msg({ input: 500, output: 100, cacheRead: 3200, cacheWrite: 0 }),
    ],
    priced,
  );
  assert.equal(t.calls, 2);
  assert.equal(t.input, 3000 + 3700, "tokens in = input + cacheRead + cacheWrite, every call");
  assert.equal(t.output, 300);
  assert.equal(t.lastPrompt, 3700);
  assert.equal(t.lastCacheRead, 3200);
  const want = ((3000 * 1e-6 + 200 * 4e-6) + (500 * 1e-6 + 3200 * 1e-7 + 100 * 4e-6)) * 1.2;
  assert.ok(Math.abs(t.costUsd - want) < 1e-12, `${t.costUsd} vs ${want}`);
  assert.equal(t.unpricedCalls, 0);
});

test("an account call with no markup or no rates is unpriced, never $0 or list", () => {
  assert.equal(accountCallCost({ input: 10 }, { input: 1, output: 1 }, null), null);
  assert.equal(accountCallCost({ input: 10 }, undefined, 1.2), null);
  const t = sessionTotals([msg({ input: 10, output: 1 }, "privateer", "unknown/model")], priced);
  assert.equal(t.unpricedCalls, 1);
  assert.equal(costCell(t), "~$?");
  const mixed = sessionTotals([msg({ input: 1000, output: 10 }), msg({ input: 10, output: 1 }, "privateer", "unknown/model")], priced);
  assert.match(costCell(mixed), /^~\$[\d.]+\+$/, "a partial total is marked");
});

test("other providers use Pi's own price; summaries count their tokens", () => {
  const t = sessionTotals(
    [
      msg({ input: 100, output: 10, cost: { total: 0.5 } }, "anthropic", "claude"),
      msg({ input: 100, output: 10 }, "ollama", "llama"),
      { type: "compaction", usage: { input: 50, output: 5, cost: { total: 0.01 } } },
    ],
    priced,
  );
  assert.equal(t.calls, 3);
  assert.ok(Math.abs(t.costUsd - 0.51) < 1e-12);
  assert.equal(t.lastPrompt, 100, "a summary is not the conversation's prompt");
});

test("footer line and report", () => {
  const t = sessionTotals([msg({ input: 500, output: 100, cacheRead: 3200 })], priced);
  const line = footerLine(t, { tokens: 34_200, contextWindow: 128_000 });
  assert.match(line, /^ctx 34\.2k\/128k 27% · cache 86% · ↑3\.7k ↓100 · ~\$0\.00\d+$/);
  assert.equal(footerLine(sessionTotals([], priced), { tokens: 0, contextWindow: 128_000 }), "ctx 0/128k 0% · no calls yet");
  assert.match(footerLine(t, { tokens: null, contextWindow: 200_000 }), /^ctx \?\/200k · /, "unknown after compaction");
  const report = usageReport(t, { tokens: 34_200, contextWindow: 128_000 }, false);
  assert.match(report, /Context  34\.2k of 128k \(27%\)/);
  assert.match(report, /estimated/);
  assert.match(report, /\/usage on/);
  assert.equal(formatTokens(1_400_000), "1.4M");
  assert.equal(formatUsd(0.0031), "$0.0031");
  assert.equal(formatUsd(0), "$0");
});

function load() {
  let handler: any;
  const events: string[] = [];
  privateerUsage({
    on: (ev: string) => events.push(ev),
    registerCommand: (name: string, def: any) => {
      if (name === "usage") handler = def.handler;
    },
  });
  assert.ok(handler, "/usage is not registered");
  return { handler, events };
}

function ctxCollector() {
  const messages: string[] = [];
  const statuses: Array<[string, string | undefined]> = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (m: string) => messages.push(m), setStatus: (k: string, v: string | undefined) => statuses.push([k, v]) },
    sessionManager: { getEntries: () => [msg({ input: 1000, output: 50 })] },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 128_000, percent: 0.8 }),
  };
  return { ctx, messages, statuses };
}

test("/usage is off by default, persists on/off, and keeps other config keys", () => {
  const cfgPath = join(home, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ hints: { enabled: false }, remote: { x: 1 } }));
  const { handler, events } = load();
  assert.ok(events.includes("message_end") && events.includes("session_start"));

  const a = ctxCollector();
  handler("", a.ctx);
  assert.match(a.messages[0], /Footer: off/);

  const b = ctxCollector();
  handler("on", b.ctx);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  assert.deepEqual(cfg, { hints: { enabled: false }, remote: { x: 1 }, usage: { footer: true } });
  assert.equal(b.statuses.at(-1)?.[0], "usage");
  assert.match(String(b.statuses.at(-1)?.[1]), /^ctx 1\.0k\/128k 1% · cache 0% · ↑1\.0k ↓50 · /);

  const c = ctxCollector();
  handler("off", c.ctx);
  assert.deepEqual(c.statuses.at(-1), ["usage", undefined], "off clears the status");
  assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).usage.footer, false);
});

test.after(() => rmSync(home, { recursive: true, force: true }));
