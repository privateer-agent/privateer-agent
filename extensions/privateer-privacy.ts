// pi-privacy for privateer-agent: the standard pi-privacy extension (providers +
// attestation + posture badge feed + PII gate) configured the way every Privateer session
// configures it — src/config/privacyPolicy.ts, which src/config/moat.ts hands to the
// factory-built sessions verbatim. Chiefly that means a tier resolver teaching pi-privacy
// about the private ACCOUNT channel it doesn't ship, so a privateer/near… model (actually
// confidential-compute TEE) is treated as verified-private (no PII over-warning) and a zdr
// account model as zdr-policy. Replaces loading pi-privacy's default entry directly.
//
// It also REPAIRS two provider registrations pi-privacy makes from its own catalog, each
// of which replaces (not merges) whatever model list that provider already had:
//
//   - `tinfoil` gets a single seed model, so any other Tinfoil model — notably our
//     default (TINFOIL_DEFAULT_SPEC) — resolves as a "custom model id" with a startup warning
//     and never shows in the picker. We re-register it with the current chat catalog.
//     `phala` is widened the same way.
//   - `privateer` gets pi-privacy's PUBLIC developer-key channel (api.privateer.pro/v1 +
//     `${PRIVATEER_API_KEY}`, one seed model), which clobbers the ACCOUNT channel our own
//     privateer-account extension registers. That is our default model's provider, so the
//     same "not found for provider privateer" warning followed — and worse, the model Pi
//     synthesized pointed at the public endpoint instead of `/api/agent/v1`. We re-assert
//     the account registration (see registerAccountModels).
//
// Both repairs run AFTER pi-privacy inside this same extension, so ours land second and
// win regardless of the order pi discovers extensions in. This is purely a
// display/resolution + routing list — posture and attestation are dispatcher-bound and
// unaffected by the model set.
import { registerAccountModels } from "../src/providers/account.ts";
import { visionInput } from "../src/providers/vision.ts";
import { privacyExtension } from "../src/config/privacyPolicy.ts";
import { registerLocalOllama } from "../src/providers/ollamaLocal.ts";

// Tinfoil's live chat models (inference.tinfoil.sh/v1/models), gemma4-31b first — the
// launcher's default, and the only one here that can see an image. Non-chat endpoints (embeddings, tts, whisper, websearch,
// doc-upload) are intentionally omitted. Refresh from the live catalog if Tinfoil adds
// models; this static list just needs to cover what we default to and commonly pick.
const TINFOIL_MODELS = [
  "gemma4-31b",
  "kimi-k3",
  "kimi-k3-1-pro",
  "glm-5-3",
  "deepseek-v4-1-flash",
  "gpt-oss-120b",
  "gpt-oss-safeguard-120b",
  "llama3-3-70b",
];

// Phala's chat models that can use tools (inference.phala.com/v1/models, 2026-12-23), with
// the context window and whether each reads images, as Phala lists them. Two small models
// that can't write a 32K reply are left out.
const PHALA_MODELS: [id: string, contextWindow: number, images: boolean][] = [
  ["phala/kimi-k3.1-pro-uncensored", 1048576, true],
  ["phala/deepseek-flash-uncensored-latest", 1048576, true],
  ["phala/deepseek-v4.1-flash-1214-uncensored", 1048576, true],
  ["deepseek/deepseek-flash-latest", 1048576, true],
  ["deepseek/deepseek-v4.1-flash-1214", 1048576, true],
  ["phala/qwen4-35b-a3b-uncensored", 1048576, true],
  ["qwen/qwen4-35b-a3b", 1048576, true],
  ["phala/glm-5.3-uncensored", 1048576, false],
  ["phala/glm-uncensored-latest", 1048576, false],
  ["phala/deepseek-v4.1-flash-1017-uncensored", 1048576, true],
  ["moonshotai/kimi-k3.1-pro", 1048576, true],
  ["moonshotai/kimi-pro-latest", 1048576, true],
  ["deepseek/deepseek-v4.1-flash-1017", 1048576, true],
  ["phala/qwen3.8-27b-uncensored", 1048576, true],
  ["z-ai/glm-5.3", 1048576, false],
  ["z-ai/glm-5.3-flash", 1048576, true],
  ["z-ai/glm-flash-latest", 1048576, true],
  ["qwen/qwen3.8-27b", 1048576, true],
  ["moonshotai/kimi-k3", 1048576, true],
  ["z-ai/glm-5.2", 1048576, false],
  ["qwen/qwen3.6-27b", 262144, true],
  ["google/gemma-4-31b-it", 262144, true],
  ["qwen/qwen3.6-35b-a3b", 262144, true],
  ["phala/gemma-4-26b-a4b-uncensored", 262144, true],
  ["z-ai/glm-5.1", 202752, false],
  ["qwen/qwen3.5-27b", 262144, true],
  ["openai/gpt-oss-120b", 131072, false],
];

function phalaModel([id, contextWindow, images]: (typeof PHALA_MODELS)[number]) {
  return { ...tinfoilModel(id), input: images ? ["text", "image"] : ["text"], contextWindow, maxTokens: 32000 };
}

function tinfoilModel(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    // Tinfoil ids are bare here (`gemma4-31b`), so scope it before asking — the
    // allowlist is written against full `provider/model` ids. Getting this wrong is
    // not cosmetic: `input` is what Pi checks before it will send an image at all.
    input: visionInput(`tinfoil/${id}`),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

// One configuration, shared with the factory-built copy in src/config/moat.ts — the tier
// resolver for the private ACCOUNT channel, the unattended/no-quarter handling, the ingest
// policy, the operator's PII allowlist and the `/privacy` command that maintains it.
// Adding an option HERE rather than there is how this file and the moat drifted twice;
// src/config/privacyPolicy.ts records what that cost.
const privacy = privacyExtension();

export default async function privateerPrivacy(pi: any): Promise<void> {
  privacy(pi);
  // Re-register tinfoil with the fuller catalog. Mirrors pi-privacy's provider config
  // (baseUrl/api + ${TINFOIL_API_KEY} template with authHeader); only the model list is
  // widened so `tinfoil/glm-5-3` and friends resolve without the "custom model id" warning.
  pi.registerProvider?.("tinfoil", {
    name: "Tinfoil (private TEE inference)",
    baseUrl: "https://inference.tinfoil.sh/v1",
    api: "openai-completions",
    apiKey: "${TINFOIL_API_KEY}",
    authHeader: true,
    models: TINFOIL_MODELS.map(tinfoilModel),
  });
  pi.registerProvider?.("phala", {
    name: "Phala (private TEE inference)",
    baseUrl: "https://inference.phala.com/v1",
    api: "openai-completions",
    apiKey: "${PHALA_API_KEY}",
    authHeader: true,
    models: PHALA_MODELS.map(phalaModel),
  });
  // Put the ACCOUNT channel back over pi-privacy's public developer-key `privateer`.
  registerAccountModels(pi);
  // And `ollama`: pi-privacy's single seed model → the models the user's Ollama really
  // has (src/providers/ollamaLocal.ts). AWAITED: Pi awaits an extension's factory before
  // it resolves the session's model, and a probe left running lost that race — a CLI
  // started with `--model ollama/<tag>` for a model Ollama had but pi-privacy didn't seed
  // found no such model (2026-12-10). Bounded by the probe's 800ms timeout; a closed
  // port refuses at once.
  await registerLocalOllama(pi).catch(() => {});
}
