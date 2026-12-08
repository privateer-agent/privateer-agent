// The models the user's OWN Ollama has, in the `/model` picker.
//
// pi-privacy registers `ollama` with one seed model (`llama3.1`) so the provider is
// selectable at all — but a seed is not what's installed. Someone who pulled
// `qwen3:4b` saw only `ollama/llama3.1` in /model and had to know to type the id.
// So at startup we ask Ollama what it has (GET /api/tags, loopback, sub-second
// timeout) and re-register `ollama` with exactly those chat models. Pi's
// registerProvider replaces the provider's model list, and the picker re-reads
// registered providers, so the real list appears once the probe lands — the same
// late-refinement pattern the account channel uses (providers/account.ts).
//
// Nothing is registered when Ollama isn't running: pi-privacy's seed stays, and the
// "start Ollama" hint in engine/errors.ts still covers a pick that can't connect.
//
// Where Ollama is: OLLAMA_BASE_URL (its OpenAI-compatible root, …/v1 — what the
// README documents), else OLLAMA_HOST the way Ollama itself reads it, else
// 127.0.0.1:11434. A desktop app user downloading models from Settings → Local
// models pulls through this same Ollama, so those show up here too.

import { visionInput } from "./vision.ts";

const PROBE_TIMEOUT_MS = 800;
const EMBED_RE = /(^|[-_/:])(embed|embedding|nomic-embed|bge|e5|mxbai-embed|snowflake-arctic-embed)([-_:.]|$)/i;

/** Ollama's OpenAI-compatible base URL (…/v1) for this environment. */
export function ollamaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.OLLAMA_BASE_URL ?? "").trim();
  if (explicit) {
    try {
      const u = new URL(explicit);
      const path = u.pathname.replace(/\/+$/, "");
      return `${u.origin}${/\/v\d+$/.test(path) ? path : `${path}/v1`}`;
    } catch {
      /* fall through to OLLAMA_HOST */
    }
  }
  const raw = (env.OLLAMA_HOST ?? "").trim();
  if (raw) {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
      let host = u.hostname;
      if (host === "0.0.0.0" || host === "::" || host === "[::]" || host === "") host = "127.0.0.1";
      return `${u.protocol === "https:" ? "https:" : "http:"}//${host}:${u.port || "11434"}/v1`;
    } catch {
      /* default */
    }
  }
  return "http://127.0.0.1:11434/v1";
}

/** The chat models a running Ollama has; [] when it isn't reachable. */
export async function listOllamaModels(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<string[]> {
  const origin = baseUrl.replace(/\/v\d+$/, "");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${origin}/api/tags`, { signal: ctrl.signal });
    if (!res.ok) return [];
    const body = (await res.json()) as { models?: Array<{ name?: unknown }> };
    const names = (body?.models ?? [])
      .map((m) => (typeof m?.name === "string" ? m.name : ""))
      .filter((n) => n && n.length <= 200 && !EMBED_RE.test(n));
    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function ollamaProviderConfig(baseUrl: string, ids: string[]): Record<string, unknown> {
  return {
    name: "Ollama (local)",
    baseUrl,
    api: "openai-completions",
    // Pi requires a key whenever a provider defines models; Ollama ignores it.
    apiKey: "local",
    models: ids.map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: visionInput(`ollama/${id}`),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Small local models: a conservative window, so compaction kicks in before
      // Ollama silently truncates the prompt.
      contextWindow: 32768,
      maxTokens: 4096,
    })),
  };
}

/**
 * Probe Ollama and, if it has chat models, register them. Fire-and-forget from an
 * extension's init; resolves to the ids registered (for tests).
 */
export async function registerLocalOllama(
  pi: { registerProvider?: (name: string, config: unknown) => void },
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<string[]> {
  if (typeof pi.registerProvider !== "function") return [];
  const baseUrl = ollamaBaseUrl(opts.env);
  const ids = await listOllamaModels(baseUrl, opts.fetchImpl, opts.timeoutMs);
  if (ids.length) pi.registerProvider("ollama", ollamaProviderConfig(baseUrl, ids));
  return ids;
}
