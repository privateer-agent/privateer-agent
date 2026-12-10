// Google's "AI Ultra plan in other apps" pilot (aistudio.google.com/docs/google-ai-plan-in-other-apps,
// through 2027-01-09) lets Pi, OpenCode, OpenClaw and other coding agents sign in with a
// Google AI Ultra plan instead of an API key. Those requests fall under the Gemini API's
// terms for UNPAID services: Google says prompts, code context, tool calls and responses
// "may be logged and used to improve and develop Google products and models". A paid API
// key isn't used that way, so the subscriber gets less privacy than an API customer.
//
// Privateer already says an outside agent isn't covered by its privacy protections. This
// is worse — the provider may train on it — so the app is told in so many words, in the
// context frame (`external.dataUse`), before the first prompt is typed.
//
// How each agent shows it (checked 2026-12-10 against the published packages):
//   Pi (pi-ai 1.9.0+)       provider "google-ai-ultra" → model label "google-ai-ultra:<id>"
//   OpenCode                model ids are "<provider>/<id>"; assumed the same provider id
//   OpenClaw (2026.12.7+)   provider "google" for BOTH an API key and the plan; the plan is an
//                           auth profile { provider: "google", type: "oauth",
//                           subscriptionType: "google-ai-ultra" } in
//                           <state>/agents/<agent>/agent/auth-profiles.json

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Why the app shows the training warning. One value so far. */
export type ExternalDataUse = "google-ai-ultra";

export const GOOGLE_PLAN_PROVIDER = "google-ai-ultra";

/** The model label names the Ultra plan provider (Pi's "provider:id", OpenCode's "provider/id"). */
export function modelUsesGooglePlan(model: string | undefined): boolean {
  return typeof model === "string" && /(^|[\s:/])google-ai-ultra[:/]/i.test(model);
}

/**
 * Whether OpenClaw on this computer holds a Google AI Ultra sign-in. Reads only the
 * non-secret `provider` / `subscriptionType` fields of each agent's auth profiles; the
 * tokens beside them are never touched or logged.
 */
export function openclawHasGooglePlan(env: NodeJS.ProcessEnv = process.env): boolean {
  const root = env.OPENCLAW_STATE_DIR || join(env.HOME || homedir(), ".openclaw");
  let agents: string[];
  try { agents = readdirSync(join(root, "agents")); } catch { return false; }
  for (const agent of agents) {
    let store: any;
    try { store = JSON.parse(readFileSync(join(root, "agents", agent, "agent", "auth-profiles.json"), "utf8")); } catch { continue; }
    const profiles = store && typeof store.profiles === "object" && store.profiles ? Object.values(store.profiles) : [];
    for (const p of profiles as any[]) {
      if (p && p.provider === "google" && String(p.subscriptionType ?? "").toLowerCase() === GOOGLE_PLAN_PROVIDER) return true;
    }
  }
  return false;
}

/**
 * The session's data-use warning, if any. `model` is what the driver reports now (it can
 * change mid-session, so this is asked again after each turn).
 */
export function externalDataUse(kind: string, model: string | undefined, env: NodeJS.ProcessEnv = process.env): ExternalDataUse | undefined {
  if (modelUsesGooglePlan(model)) return "google-ai-ultra";
  if (kind === "openclaw") {
    // OpenClaw names a Gemini model "google/<id>" whichever way it is signed in, and over
    // ACP it often reports no model at all. A named non-Google model rules the plan out;
    // otherwise the sign-in being there is enough to warn.
    if (model && /^[a-z0-9-]+\//i.test(model) && !/^google\//i.test(model)) return undefined;
    if (openclawHasGooglePlan(env)) return "google-ai-ultra";
  }
  return undefined;
}

/** The sentence for the terminal (the app has its own, translated). */
export function dataUseLine(use: ExternalDataUse, name: string): string {
  switch (use) {
    case "google-ai-ultra":
      return `${name} is using a Google AI Ultra plan sign-in. Google's terms for that sign-in let it log prompts, code, tool calls and replies and use them to train its models. For private work, switch ${name} to a paid API key or another provider.`;
  }
}
