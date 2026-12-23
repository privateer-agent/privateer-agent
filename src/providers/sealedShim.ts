// Sealed-mode (EHBP) transport for the account channel.
//
// Background: the `privateer` provider runs inference through the server at
// `${server}/api/agent/v1`, which reads the prompt in cleartext (it assembles/
// forwards the body). For `tinfoil/*` models that means the badge honestly reads
// "Trusted Execution (unconfirmed)": the enclave is real, but a quote fetched
// through the proxy can't be bound to THIS connection (see account.ts and
// docs/tee-privateer-tinfoil-ehbp.md).
//
// Sealed mode closes that. Tinfoil's EHBP (Encrypted HTTP Body Protocol) is HPKE
// applied to the HTTP body only, independent of TLS, and the enclave's attestation
// binds the HPKE key. The Privateer server already exposes a blind relay for it
// (`${server}/api/sealed/:provider`, treeview/server/routes/sealed.js): it forwards
// the ciphertext body + the `Ehbp-*` headers, injects the provider key, and meters
// on a cleartext usage header — it never sees the prompt. The treeview app already
// speaks this (client/services/pipeline/transport/tinfoilProvider.ts).
//
// Pi's `openai-completions` adapter does the HTTP itself and exposes no custom-fetch
// hook, so we can't seal from inside the provider config. Instead we run an
// in-process loopback HTTP server (this module): Pi POSTs a plain OpenAI request to
// it, the shim seals the body to the attested enclave via Tinfoil's `RouterHTTPClient`,
// forwards Pi's account bearer + the cleartext `X-Sealed-Model` billing header, and
// streams the decrypted response back. The provider points the `tinfoil/*` models'
// per-model `baseUrl` at this shim (account.ts).
//
// The one Tinfoil client is shared by the data plane (the shim) and the
// posture check (attestSealed), so the green shield reflects the exact client that
// carries the tokens — the invariant: attest the key we actually seal to.

import http from "node:http";
import { Readable } from "node:stream";
import { RouterHTTPClient, attestationRelay, routerAttestationRelay } from "tinfoil";
import { serverBaseUrl } from "../auth/privateer.ts";
import { attestPhala, phalaSealedFetch, type PhalaEnclaveIdentity } from "./phalaSeal.ts";
import { iterateSSE } from "./phala/sse.ts";

// Providers whose enclave supports application-layer body encryption + client-verified
// attestation, and for which we have a Node client: Tinfoil (EHBP) and Phala (ACI
// E2EE). NEAR does NOT — it's attested TLS only, so it stays the confidential
// (unsealed) path, not sealed. See docs/tee-verified-tinfoil-ehbp.md §12.
export type SealedProvider = "tinfoil" | "phala";

// Sealed mode is ON by default as of 2026-07-31, when the live checklist in
// docs/tee-verified-tinfoil-ehbp.md passed in full against the deployed relay:
// both enclaves attest client-side (Tinfoil HPKE-key match; Phala report binding +
// TDX quote), a sealed turn round-trips and streams incrementally, a bogus enclave is
// refused rather than silently greened, and the server bills the turn.
//
// What it buys: the prompt is sealed to the enclave the client itself attested, so the
// badge is a quote WE checked rather than the account's word — green instead of
// "Trusted Execution (unconfirmed)".
//
// PRIVATEER_SEALED=0 (or =false) drops back to the cleartext `/api/agent/v1` path and
// the honest yellow badge. Note that is a real downgrade for `phala/*`, which is
// sealed-only and simply disappears from the catalog (see isServableAccountModel).
export function sealedEnabled(): boolean {
  const v = process.env.PRIVATEER_SEALED;
  return !(v === "0" || v === "false");
}

// The sealed provider a model id routes through, or null if it isn't a sealed
// model (or its client isn't available here). Mirrors the server's prefix routing.
export function sealedProviderFor(modelId: string): SealedProvider | null {
  if (modelId.startsWith("tinfoil/")) return "tinfoil";
  if (modelId.startsWith("phala/")) return "phala";
  return null;
}

// The blind-relay base for a provider — the SDK asks it for the attestation too,
// and we POST `${base}/v1/chat/completions`.
export function relayBase(provider: SealedProvider): string {
  return `${serverBaseUrl().replace(/\/+$/, "")}/api/sealed/${provider}`;
}

// ── One Tinfoil client (shared: data plane + posture) ─────────────────────────

let tinfoilClient: Promise<RouterHTTPClient> | null = null;

// A client bound to a router whose V3 attestation we have just verified. The SDK picks
// the router and re-checks it when the verification expires, all through our relay.
// transport 'ehbp' = HPKE body sealing, needed because the relay sits in between.
function tinfoil(): Promise<RouterHTTPClient> {
  if (!tinfoilClient) {
    const base = relayBase("tinfoil");
    const attempt = RouterHTTPClient.create({
      transport: { kind: "ehbp", proxyURL: base },
      fetchAttestation: attestationRelay(base),
      fetchRouterAttestation: routerAttestationRelay(base),
    });
    tinfoilClient = attempt;
    // A failure isn't cached: a later call attests again.
    attempt.catch(() => dropTinfoil(attempt));
  }
  return tinfoilClient;
}

// Forget the client, so the next call picks a router afresh. The client is bound to one
// router for its whole life, and an agent can outlive that router.
function dropTinfoil(which: Promise<RouterHTTPClient>): void {
  if (tinfoilClient === which) tinfoilClient = null;
}

export interface SealedAttestation {
  ok: boolean;
  enclave?: string;
  error?: string;
  // Phala only: what the verified quote says about the enclave that answered (see
  // phalaSeal.ts). Distinct from `enclave` above, which is Tinfoil's enclave URL —
  // Tinfoil's SDK verifies its enclave internally and exposes no equivalent
  // identity, so a green Tinfoil result carries none of this. Absence is not a failure.
  enclaveIdentity?: PhalaEnclaveIdentity;
}

// Drive the provider's client-side attestation (the SAME client/keyset the shim
// seals with). A green result is a quote we verified ourselves, bound to the key we
// encrypt to — that earns tee-verified. Tinfoil: the SDK's V3 check (HPKE key
// in the attested key list). Phala: verifyReportBinding + TDX quote (see phalaSeal.ts).
export async function attestSealed(provider: SealedProvider): Promise<SealedAttestation> {
  if (provider === "phala") return attestPhala();
  try {
    const c = await tinfoil();
    await c.ensureVerified();
    return { ok: true, enclave: `https://${c.enclave}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Pure request shaping (unit-tested without an enclave) ─────────────────────

export interface ForwardPlan {
  url: string;
  headers: Record<string, string>;
  body: string;
  sealedModel: string;
}

// Ids Tinfoil has retired, and what replaced them. Keep in step with
// RETIRED_MODEL_ALIASES in the server's inferenceService: that table heals the
// cleartext routes, but the relay can't read a sealed body, so the swap has to happen
// here, before sealing. Pi resolves a saved default itself, so without this a user
// whose default names one of these gets a 404 on every turn.
const RETIRED_SEALED_MODELS = new Map([
  ["tinfoil/kimi-k2-6", "tinfoil/kimi-k3"],
  ["tinfoil/glm-5-2", "tinfoil/glm-5-3"],
]);

// Turn Pi's plain OpenAI request into what we seal to the relay:
//   - swap a retired model id for its replacement,
//   - strip the `${provider}/` prefix from the body model (the enclave wants the
//     bare id; the body is encrypted so the relay can't strip it — we must),
//   - keep the full prefixed id on the cleartext X-Sealed-Model header (the relay
//     prices billing off it — it never reads the body),
//   - forward Pi's account bearer verbatim (the relay authenticates the JWT; on a
//     401 the relay's response propagates so Pi refreshes and retries).
export function buildForward(
  provider: SealedProvider,
  rawBody: string,
  authHeader: string | undefined,
): ForwardPlan {
  let body = rawBody;
  let sealedModel = "unknown";
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && typeof parsed.model === "string") {
      parsed.model = RETIRED_SEALED_MODELS.get(parsed.model) ?? parsed.model;
      sealedModel = parsed.model;
      const prefix = `${provider}/`;
      if (parsed.model.startsWith(prefix)) parsed.model = parsed.model.slice(prefix.length);
      body = JSON.stringify(parsed);
    }
  } catch {
    // Not JSON — forward unchanged (X-Sealed-Model stays "unknown"; relay logs it).
  }
  const headers: Record<string, string> = {
    // MUST carry the charset. EHBP seals the body but headers travel in cleartext
    // (tinfoil/dist/encrypted-body-fetch.js: "EHBP only seals the body"), so this
    // Content-Type is what the enclave's router actually validates — and it rejects a
    // bare `application/json` with "Unsupported Media Type: Only 'application/json' is
    // allowed" (verified live 2026-07-31: bare → 400, any `charset=` variant → 200).
    "Content-Type": "application/json; charset=utf-8",
    "X-Sealed-Model": sealedModel,
  };
  if (authHeader) headers.Authorization = authHeader;
  return { url: `${relayBase(provider)}/v1/chat/completions`, headers, body, sealedModel };
}

// ── Loopback HTTP shim ────────────────────────────────────────────────────────

const PATH_RE = /^\/(tinfoil|phala)\/v1\/chat\/completions$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

let shimBase: string | null = null;
let shimStarting: Promise<string> | null = null;
let shimServer: http.Server | null = null;

// The shim's base URL once listening, else null. account.ts reads this to decide
// whether a sealed model can point its baseUrl at the shim yet.
export function sealedShimBase(): string | null {
  return shimBase;
}

// Start the loopback shim once and return its base URL. Idempotent.
export function ensureSealedShim(): Promise<string> {
  if (shimBase) return Promise.resolve(shimBase);
  if (!shimStarting) shimStarting = startShim();
  return shimStarting;
}

// Close the shim and forget it, so a later ensureSealedShim() starts a fresh one.
// The listener is `unref`'d and never blocks exit, so this is not needed for
// shutdown — it exists so a caller that stops sealing (or a test) can drop the
// socket deterministically rather than leaving a port open for the process lifetime.
export function stopSealedShim(): Promise<void> {
  const server = shimServer;
  shimServer = null;
  shimBase = null;
  shimStarting = null;
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function startShim(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handle(req, res).catch((e) => {
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `sealed shim: ${(e as Error).message}` } }));
      });
    });
    server.on("error", reject);
    // Loopback only, ephemeral port. unref so the shim never keeps the process alive.
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        shimServer = server;
        shimBase = `http://127.0.0.1:${addr.port}`;
        resolve(shimBase);
      } else {
        reject(new Error("sealed shim: could not determine listen port"));
      }
    });
    server.unref();
  });
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Defense in depth: only serve loopback peers (the port is ephemeral + bound to
  // 127.0.0.1 already, but reject anything else outright).
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) {
    res.writeHead(403).end();
    return;
  }
  const path = (req.url ?? "").split("?")[0];
  const m = PATH_RE.exec(path);
  if (req.method !== "POST" || !m) {
    res.writeHead(404).end();
    return;
  }
  const provider = m[1] as SealedProvider;
  const raw = await readBody(req);
  const authHeader = typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined;

  if (provider === "phala") {
    await handlePhala(raw.toString("utf8"), authHeader, res);
    return;
  }

  // Tinfoil (EHBP): the SDK's fetch seals/opens transparently, so we just pass the body
  // through and pipe the decrypted response. A refusal from our own relay (out of credits,
  // a cap) comes back as it is, with its status and reason.
  const plan = buildForward(provider, raw.toString("utf8"), authHeader);
  const using = tinfoil();
  const upstream = await (await using)
    .fetch(plan.url, { method: "POST", headers: plan.headers, body: plan.body })
    .catch((e: unknown) => {
      dropTinfoil(using);
      throw e;
    });

  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") ?? "application/json",
  });
  if (upstream.body) {
    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    // If Pi hangs up mid-stream, stop pulling from the enclave.
    res.on("close", () => nodeStream.destroy());
    nodeStream.pipe(res);
    nodeStream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
  } else {
    res.end(await upstream.text());
  }
}

// Phala (ACI E2EE): fields are encrypted individually, so unlike Tinfoil we must
// decrypt the response with the per-call channel — chunk by chunk for SSE, or the
// whole JSON when non-streaming — and re-emit cleartext OpenAI to Pi.
async function handlePhala(
  rawBody: string,
  authHeader: string | undefined,
  res: http.ServerResponse,
): Promise<void> {
  const ac = new AbortController();
  res.on("close", () => ac.abort());
  const { res: up, channel, streaming } = await phalaSealedFetch(rawBody, authHeader, ac.signal);

  if (!up.ok) {
    res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") ?? "application/json" });
    res.end(await up.text());
    return;
  }

  if (streaming && up.body) {
    res.writeHead(up.status, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" });
    for await (const obj of iterateSSE(up.body as ReadableStream<Uint8Array>)) {
      const opened = await channel.openChunk(obj as Record<string, unknown>);
      res.write(`data: ${JSON.stringify(opened)}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  // Non-streaming: decrypt the single JSON body.
  const opened = await channel.open((await up.json()) as Record<string, unknown>);
  res.writeHead(up.status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(opened));
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
