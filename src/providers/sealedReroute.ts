// Keeps a sealed model's prompt off the cleartext route.
//
// A `tinfoil/*` or `phala/*` model is sealed because its registered entry's baseUrl
// points at the loopback shim (account.ts modelEntry). The model object Pi holds can
// predate that. An id the launch catalog doesn't list yet (no cached catalog, or a model
// newer than the cache) is synthesized from the provider's first model
// (model-resolver.js buildFallbackModel) before the shim is up, so it carries the
// cleartext baseUrl. Pi replaces it only when a registration names that id, which means
// the live catalog, and a `-p` run's first turn can beat that fetch. Against a local
// stub, 16 of 16 first turns went out unsealed with a 600ms catalog, 9 of 16 at 150ms.
//
// So the last hop decides, from what is actually being sent. Same global-fetch seam as
// util/gzipRequestBody.ts, for the same reason: Pi's provider config has no fetch hook.

import { compressible, targetsInference, toBuffer, urlOf } from "../util/gzipRequestBody.ts";
import { ensureSealedShim, sealedEnabled, sealedProviderFor } from "./sealedShim.ts";

function modelOf(body: unknown): string | null {
  if (!compressible(body)) return null;
  try {
    const parsed = JSON.parse(typeof body === "string" ? body : toBuffer(body).toString("utf8"));
    return typeof parsed?.model === "string" ? parsed.model : null;
  } catch {
    return null;
  }
}

async function shimDestination(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  startShim: () => Promise<string>,
): Promise<string | null> {
  if (!sealedEnabled() || init?.method?.toUpperCase() !== "POST") return null;
  const url = urlOf(input);
  if (!targetsInference(url) || !url.split("?")[0].endsWith("/chat/completions")) return null;
  const model = modelOf(init.body);
  const provider = model ? sealedProviderFor(model) : null;
  if (!provider) return null;
  try {
    return `${await startShim()}/${provider}/v1/chat/completions`;
  } catch {
    return null; // The shim won't start: the documented cleartext fallback (see modelEntry).
  }
}

let installed: typeof globalThis.fetch | null = null;

/**
 * Wrap `globalThis.fetch` once, for the whole process. Install AFTER
 * installGzipRequestBodies so this wrapper runs first: the model has to be read, and the
 * shim handed, a plain body.
 */
export function installSealedReroute(startShim: () => Promise<string> = ensureSealedShim): void {
  if (installed) return;
  const inner = globalThis.fetch;
  installed = inner;
  globalThis.fetch = async (input, init) =>
    await inner((await shimDestination(input, init, startShim)) ?? input, init);
}

/** Restore the pre-install fetch. Tests only. */
export function uninstallSealedRerouteForTests(): void {
  if (installed) globalThis.fetch = installed;
  installed = null;
}
