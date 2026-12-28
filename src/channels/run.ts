// Headless entry for the messaging channels — `npm run channels` (or
// `node --env-file=.env --import tsx src/channels/run.ts`). Boots the Pi stack the
// same way the routines harbor does, then bridges any configured chat platform
// (Telegram, Slack) to per-conversation agent sessions.
//
// AUTHORIZATION MODEL (per channel):
//   - admins  — governed by the channel `posture`; the ONLY users whose yes/no
//               resolves an approval prompt.
//   - members — may chat, but every turn runs read-only (writes/bash denied) and
//               they cannot answer approvals.
//   (Legacy `allowFrom` is treated as `admins` for back-compat.)
//
// POSTURE (config + restart only — deliberately no in-chat toggle; a restart is the
// fail-safe reset). Applies to ADMIN turns; members are always read-only:
//   - readonly — deny every write/edit/bash/fetch
//   - approve  — each risky action prompts an admin in-chat for yes/no  (default)
//   - auto     — non-dangerous actions run unattended; dangerous shell + destructive
//                actions still prompt
//   `tools` is the hard tool CEILING an admin can reach (default: read-only).
//
// MAINTENANCE: sessions are in-memory, per conversation, and evicted after 30 min
// idle or at a 500-session cap. A restart resets all live state to config (roles,
// posture). Who prompted or approved what, and when (never the content), is appended
// to ~/.privateer/channels-audit.log.
// Tokens live in config.json in plaintext — protect that file's permissions.
//
// Config lives in ~/.privateer/config.json (the same file the harbor reads):
//   {
//     "defaultModel": "openrouter/openai/gpt-4o-mini",
//     "channels": {
//       "model":   "openrouter/openai/gpt-4o-mini", // optional shared override
//       "tools":   ["read","grep","find","ls"],      // optional shared ceiling
//       "posture": "approve",                         // optional shared default
//       "cwd":     "/path/to/project",                // optional (else process.cwd())
//       "telegram": { "botToken": "…", "admins": ["<tg-id>"], "members": ["<tg-id>"],
//                     "posture": "approve", "tools": ["read","grep","find","ls","edit","write","bash"] },
//       "slack":    { "appToken": "xapp-…", "botToken": "xoxb-…", "admins": ["<slack-id>"] },
//       "discord":  { "botToken": "…", "admins": ["<discord-id>"], "intents": 37376 },
//       "whatsapp": { "phoneNumberId": "…", "accessToken": "…", "verifyToken": "…",
//                     "appSecret": "…?", "port": 8787, "admins": ["<phone-number>"] }
//     }
//   }
// Each platform block is optional — only the configured ones start. Approvals are
// text-reply based (universal across all five platforms); mapping them to native
// buttons (Slack blocks / Discord components / Telegram inline keyboards) is a
// per-adapter enhancement.

import "../boot.ts"; // env + attestation dispatcher, before any Pi import
import { AsyncLocalStorage } from "node:async_hooks";
// Names only — the factory itself is imported lazily in main() like every other
// module here. Safe statically: this evaluates after boot.ts and pulls in no Pi.
// Pi-free static graph by design — see the header of piAuthStore.ts.
import { modelRegistryOf } from "../providers/piAuthStore.ts";
import { WEB_TOOL_NAMES } from "../tools/web.ts";
import { CRYPTO_TOOL_NAMES } from "../tools/crypto.ts";
import { MEDIA_TOOL_NAMES } from "../tools/media.ts";
import { rotateLogIfLarge } from "../harbor/logRotate.ts";
import { AUDIT_MAX_BYTES, scrubLegacyAuditLog } from "./auditLog.ts";
import { logFilePath } from "../harbor/service.ts";

// Read-only default toolset — same rationale as the routines harbor's SAFE_TOOLS:
// a turn nobody is watching can't mutate the filesystem or shell out. Now that the
// gate routes approvals into the chat (see below), a user can safely widen this per
// channel via `channels.tools` — e.g. add "edit","write","bash" and each risky call
// prompts in-chat for a yes/no.
const SAFE_TOOLS = ["read", "grep", "find", "ls"];

// Web tools join the default set when the agent has web access — see
// config/hosted.ts. Kept out of SAFE_TOOLS proper because they're the one "read-only"
// capability that still sends a query off the machine.
// crypto_lookup rides the web switch: its tickers/address leave the run as a query does.
const WEB_TOOLS: string[] = [...WEB_TOOL_NAMES, ...CRYPTO_TOOL_NAMES];

// Media GENERATION never joins the default set, even with the switch on: a chat
// message is an untrusted prompt, and these spend the account's credit. A channel that
// should be able to make pictures says so in `channels.tools`. Listed here only so
// they can be stripped back out when generation is switched off, the same way web
// tools are — a config naming a tool that no longer registers is a confusing failure.
// (video_compose is local ffmpeg work and needs no such stripping.)
const MEDIA_GEN_TOOLS: string[] = [...MEDIA_TOOL_NAMES];

// A channel's posture governs how an ADMIN's risky actions are handled (members are
// always capped to read-only — see effectivePosture). Config + restart only; there
// is deliberately no in-chat toggle.
//   readonly — deny every write/edit/bash/fetch (reads still run)
//   approve  — each risky action prompts in-chat for a yes/no (default)
//   auto     — non-dangerous actions run unattended; dangerous shell + destructive
//              actions still prompt
type Posture = "readonly" | "approve" | "auto";
const POSTURES: Posture[] = ["readonly", "approve", "auto"];

// Bound the live session map so a long-running harbor can't grow without limit or
// hold stale context forever.
const MAX_SESSIONS = 500;
const SESSION_IDLE_MS = 30 * 60 * 1000; // evict a conversation unused for 30 min
const SESSION_SWEEP_MS = 5 * 60 * 1000;

// Per-turn context. AsyncLocalStorage carries it across the async tool-call hooks so
// the SHARED gate knows which conversation to prompt and the EFFECTIVE posture for
// this turn (which already folds in the triggering user's role), even with several
// chats running concurrently.
interface ApprovalContext {
  bridge: { requestApproval(chatId: string, req: any, signal?: AbortSignal): Promise<"allow" | "deny"> };
  chatId: string;
  posture: Posture;
}
const approvalCtx = new AsyncLocalStorage<ApprovalContext>();

function parseSpec(spec: string): { provider: string; modelId: string } {
  const i = spec.indexOf(":");
  const j = spec.indexOf("/");
  const sep = i === -1 ? j : j === -1 ? i : Math.min(i, j);
  if (sep <= 0) return { provider: spec, modelId: "" };
  return { provider: spec.slice(0, sep), modelId: spec.slice(sep + 1) };
}

function log(msg: string): void {
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

function normalizePosture(v: unknown): Posture | undefined {
  return typeof v === "string" && (POSTURES as string[]).includes(v) ? (v as Posture) : undefined;
}

async function main() {
  const { readFileSync, appendFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const {
    createAgentSessionServices,
    createAgentSessionFromServices,
    SessionManager,
  } = await import("@earendil-works/pi-coding-agent");
  const { createEngineEventAdapter } = await import("../bridge/engineAdapter.ts");
  type GateController = import("../ext/permissionGate.ts").GateController;
  const { moatResourceOptions } = await import("../config/moat.ts");
  const { webEnabled, mediaEnabled } = await import("../config/hosted.ts");
  const { resolveDefaultModel } = await import("../providers/defaultModel.ts");
  const { ensureAccountArmed } = await import("../providers/account.ts");
  const { agentDir, configPath, globalDir } = await import("../config/paths.ts");
  const { redactText, collectSecrets } = await import("../util/redact.ts");
  const { MessagingBridge } = await import("./bridge.ts");
  type TurnRunner = import("./bridge.ts").TurnRunner;
  const { TelegramAdapter } = await import("./telegram.ts");
  const { SlackAdapter } = await import("./slack.ts");
  const { DiscordAdapter } = await import("./discord.ts");
  const { WhatsAppAdapter } = await import("./whatsapp.ts");
  const { writeChannelsStatus, HEARTBEAT_MS } = await import("./status.ts");
  const { startableFrom } = await import("./platforms.ts");
  const { buzzRedactionSecrets } = await import("../nostr/keys.ts");
  type ChannelAdapter = import("./types.ts").ChannelAdapter;

  // ── config ──────────────────────────────────────────────────────────────────
  let cfg: any = {};
  let raw: string;
  try {
    raw = readFileSync(configPath(), "utf8");
  } catch {
    // Nothing configured yet is a clean exit (see the no-bridges case below for why).
    log(`no config at ${configPath()} — add a channels block (see run.ts header), or set channels up from the app.`);
    process.exit(0);
  }
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    // A config that exists but won't parse IS a failure: say so, and exit non-zero.
    log(`can't parse ${configPath()}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const ch = cfg.channels ?? {};
  const defaultModel: string = resolveDefaultModel({ explicit: ch.model ?? cfg.defaultModel });
  const web = webEnabled();
  const media = mediaEnabled();
  const defaultTools: string[] = Array.isArray(ch.tools) && ch.tools.length
    ? ch.tools.filter((t: string) => (web || !WEB_TOOLS.includes(t)) && (media || !MEDIA_GEN_TOOLS.includes(t)))
    : (web ? [...SAFE_TOOLS, ...WEB_TOOLS] : [...SAFE_TOOLS]);
  const defaultPosture: Posture = normalizePosture(ch.posture) ?? "approve";
  const cwd: string = ch.cwd ?? process.cwd();
  // Provider API keys, plus this machine's Nostr secret if one has been minted.
  // The agent can READ its own key file, so without this it could quote its own
  // permanent identity into a public channel. Non-minting: absent → nothing added.
  const secrets = [...collectSecrets(cfg.providers), ...buzzRedactionSecrets()];
  const redact = (t: string) => redactText(t, secrets);

  // Security audit log — who sent a prompt, asked for or decided an approval, or was
  // refused, one JSON object per line. Never what was said (see AuditEvent in
  // bridge.ts). Owner-only, and bounded: rotated to .1 past AUDIT_MAX_BYTES, so at
  // most two files' worth is ever kept.
  const auditPath = join(globalDir(), "channels-audit.log");
  scrubLegacyAuditLog(auditPath);
  let auditWrites = 0;
  const onAudit = (e: any) => {
    try {
      if (auditWrites++ % 50 === 0) rotateLogIfLarge(auditPath, AUDIT_MAX_BYTES);
      appendFileSync(auditPath, JSON.stringify(e) + "\n", { mode: 0o600 });
    } catch {
      /* best effort — never let auditing break a turn */
    }
  };

  // ── shared Pi session services (one registry/auth; sessions created per chat) ─
  //
  // The gate reads the EFFECTIVE posture for the current turn from the ALS store
  // (which already folded in the triggering user's role): a member always resolves
  // to "readonly". Mode "default" makes every write/edit/bash/fetch classify as
  // "ask"; "plan" (readonly) hard-denies them. getRemote() is always true so asks
  // route to the in-chat approver rather than a (non-existent) terminal. localAsk
  // stays deny as a fail-closed backstop.
  const posture = () => approvalCtx.getStore()?.posture;
  const gate: GateController = {
    getMode: () => (posture() === "readonly" ? "plan" : "default"),
    setMode: () => {},
    allowlist: [],
    allowedOutsideRoots: [],
    cwd,
    confineToCwd: true,
    getRemote: () => true,
    getAutoApprove: () => posture() === "auto",
    async localAsk() {
      return "deny";
    },
    async remoteAsk(req, signal) {
      const store = approvalCtx.getStore();
      if (!store) return "deny"; // no chat context → fail closed
      if (store.posture === "readonly") return "deny"; // read-only: deny, don't prompt
      return store.bridge.requestApproval(store.chatId, req, signal);
    },
  };
  // Web and media are shaped by config/moat.ts: generation only when the agent is allowed
  // it, composition always (local ffmpeg work). Neither joins the default tool list — a
  // channel has to name them in its `tools`, because a message from a chat app is exactly
  // the kind of untrusted prompt that shouldn't be able to bill for video.
  const { folderSettings, notLoadedNotice } = await import("../config/projectTrust.ts");
  const { settingsManager, trust } = await folderSettings(cwd);
  if (trust === "undecided") log(notLoadedNotice(cwd));
  const services = await createAgentSessionServices({
    cwd,
    agentDir: agentDir(),
    settingsManager,
    resourceLoaderOptions: {
      ...((await moatResourceOptions({ kind: "channels", gate })) as any),
    },
  });

  const modelCache = new Map<string, any>();
  function resolveModel(spec: string): any {
    let m = modelCache.get(spec);
    if (m === undefined) {
      const { provider, modelId } = parseSpec(spec);
      m = (modelRegistryOf(services) as any).find(provider, modelId) ?? null;
      modelCache.set(spec, m);
    }
    return m;
  }

  // One persistent session per conversation, keyed "<platform>:<chatId>" so chat
  // ids can't collide across platforms. A single subscription per session routes
  // streamed text to whichever turn is running (safe: the bridge serializes turns
  // per chat).
  interface SessionEntry {
    session: any;
    holder: { onText: (t: string) => void; error?: string };
    lastUsed: number;
  }
  const sessions = new Map<string, SessionEntry>();

  async function sessionFor(key: string, model: any, tools: string[]): Promise<SessionEntry> {
    let entry = sessions.get(key);
    if (!entry) {
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager: SessionManager.inMemory(cwd),
        model,
        tools,
      } as any);
      const adapter = createEngineEventAdapter();
      const holder: SessionEntry["holder"] = { onText: () => {}, error: undefined };
      session.subscribe((ev: any) => {
        for (const ee of adapter.toEngineEvents(ev)) {
          if (ee.type === "text") holder.onText(ee.text);
          else if (ee.type === "error") holder.error = ee.error;
        }
      });
      entry = { session, holder, lastUsed: Date.now() };
      sessions.set(key, entry);
      // Hard cap: evict the least-recently-used conversation if we're over budget.
      if (sessions.size > MAX_SESSIONS) {
        let oldestKey: string | undefined;
        let oldest = Infinity;
        for (const [k, e] of sessions) {
          if (e.lastUsed < oldest) {
            oldest = e.lastUsed;
            oldestKey = k;
          }
        }
        if (oldestKey && oldestKey !== key) sessions.delete(oldestKey);
      }
    }
    entry.lastUsed = Date.now();
    return entry;
  }

  // Idle sweep: drop conversations untouched for SESSION_IDLE_MS. A dropped chat's
  // next message just starts a fresh session (memory reset), so this is safe — turns
  // are serialized, so an in-flight turn keeps its session recently-used.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [k, e] of sessions) if (e.lastUsed < cutoff) sessions.delete(k);
  }, SESSION_SWEEP_MS);
  sweep.unref?.();

  // ── build a bridge per configured platform ───────────────────────────────────
  const bridges: { stop(): Promise<void> }[] = [];
  // Platforms with a live bridge — written to the heartbeat file so the app's
  // channels manager (running on the harbor's relay, a separate process) can show
  // a live/offline badge without talking to this process.
  const startedPlatforms: string[] = [];

  async function startChannel(platform: string, adapter: ChannelAdapter, block: any) {
    // Roles. Legacy `allowFrom` is treated as admins (its prior meaning: the sole
    // fully-capable users). Members are chat-only + read-only and can't approve.
    const admins = new Set<string>((block.admins ?? block.allowFrom ?? []).map(String));
    const members = new Set<string>((block.members ?? []).map(String));
    if (admins.size === 0 && members.size === 0) {
      log(`${platform}: no admins/members configured — skipping (fail-closed).`);
      return;
    }

    const modelSpec: string = block.model ?? defaultModel;
    const model = resolveModel(modelSpec);
    if (!model) {
      log(`${platform}: model "${modelSpec}" not found — skipping. Check the spec / provider keys.`);
      return;
    }
    // Per-channel tool ceiling + posture. The ceiling is what admins CAN reach; the
    // gate caps members to read-only regardless.
    const chTools: string[] = Array.isArray(block.tools) && block.tools.length ? block.tools : defaultTools;
    const chPosture: Posture = normalizePosture(block.posture) ?? defaultPosture;

    // The runner references its own bridge (for approval routing via ALS), so the
    // bridge is declared first and assigned just below.
    let bridge: InstanceType<typeof MessagingBridge>;
    const runTurn: TurnRunner = async (chatId, text, onText, _signal, meta) => {
      const { session, holder } = await sessionFor(`${platform}:${chatId}`, model, chTools);
      holder.onText = onText;
      holder.error = undefined;
      // A member's turn is always read-only, whatever the channel posture.
      const effectivePosture: Posture = meta.isAdmin ? chPosture : "readonly";
      try {
        // Re-arm the account channel ahead of the turn. This daemon runs for weeks, and
        // Pi's auth.json holds ONE machine-global `privateer` entry: any other terminal
        // on the box that arms over ours and then exits takes the entry with it, and
        // from that moment every channel message answers "This terminal isn't signed in
        // to Privateer" on a session that is still perfectly valid. The equivalent net
        // in providers/account.ts hangs off `before_agent_start`, which pi's prompt()
        // never reaches — it throws on its own `hasConfiguredAuth` precheck first.
        if (model?.provider === "privateer") await ensureAccountArmed(undefined);
        // A chat message is never a command: with expansion on, Pi runs a leading
        // `/name` as an extension command, so any chat member could send `/privacy off`
        // or `/privacy allow *` (persisted to config.json). Same rule as ACP.
        await approvalCtx.run({ bridge, chatId, posture: effectivePosture }, () =>
          session.prompt(text, { expandPromptTemplates: false }),
        );
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        holder.onText = () => {};
      }
      return holder.error ? { ok: false, error: holder.error } : { ok: true };
    };

    bridge = new MessagingBridge({
      adapter,
      runTurn,
      isAllowed: (m) => admins.has(m.userId) || members.has(m.userId),
      isAdmin: (m) => admins.has(m.userId),
      redact,
      onLog: log,
      onAudit: (e) => onAudit({ ...e, platform }),
    });
    await bridge.start();
    bridges.push(bridge);
    startedPlatforms.push(platform);
    log(
      `${platform} up — model ${modelSpec}, ceiling [${chTools.join(", ")}], posture ${chPosture}, ` +
        `${admins.size} admin(s)/${members.size} member(s), cwd ${cwd}.`,
    );
  }

  // Which credentials each platform needs to start is declared once, in
  // channels/platforms.ts, so this list and the app's config validator can't drift.
  if (startableFrom("telegram", ch.telegram)) {
    await startChannel(
      "telegram",
      new TelegramAdapter({ botToken: ch.telegram.botToken, onLog: log }),
      ch.telegram,
    );
  }
  if (startableFrom("slack", ch.slack)) {
    await startChannel(
      "slack",
      new SlackAdapter({ appToken: ch.slack.appToken, botToken: ch.slack.botToken, onLog: log }),
      ch.slack,
    );
  }
  if (startableFrom("discord", ch.discord)) {
    await startChannel(
      "discord",
      new DiscordAdapter({ botToken: ch.discord.botToken, intents: ch.discord.intents, onLog: log }),
      ch.discord,
    );
  }
  if (startableFrom("whatsapp", ch.whatsapp)) {
    await startChannel(
      "whatsapp",
      new WhatsAppAdapter({
        phoneNumberId: ch.whatsapp.phoneNumberId,
        accessToken: ch.whatsapp.accessToken,
        verifyToken: ch.whatsapp.verifyToken,
        appSecret: ch.whatsapp.appSecret,
        port: ch.whatsapp.port,
        path: ch.whatsapp.path,
        onLog: log,
      }),
      ch.whatsapp,
    );
  }

  if (bridges.length === 0) {
    // Exit 0, not 1: under the login service (`privateer channels install`) a failure
    // exit is restarted, and "nothing configured yet" doesn't get better by retrying —
    // it got restarted until systemd's start limit, filling the log with this line.
    // Configure a channel (from the app or config.json), then start it again.
    log("no channels started — configure a channels.<platform> block in config.json (or from the app), then run `privateer channels install` again.");
    process.exit(0);
  }

  // Heartbeat: announce the live platforms now and refresh on a cadence so the app's
  // channels manager can tell running from merely-configured. A stale/absent file
  // reads as offline (see channels/status.ts).
  writeChannelsStatus(startedPlatforms);
  const heartbeat = setInterval(() => {
    writeChannelsStatus(startedPlatforms);
    // Bound the log launchd appends to (macOS service; a no-op elsewhere). See logRotate.ts.
    if (rotateLogIfLarge(logFilePath("channels"))) log("rotated channels.log (previous kept as channels.log.1)");
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  const shutdown = () => {
    log("shutting down");
    clearInterval(sweep);
    clearInterval(heartbeat);
    writeChannelsStatus([]); // clear presence immediately, don't wait for staleness
    // Fire-and-forget: process exit releases every socket and port anyway, so there's
    // nothing to wait for here. Awaiting matters for a TARGETED restart (one platform
    // rebinding its port while the process lives on), not for shutdown.
    for (const b of bridges) void b.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack ?? err}\n`);
  process.exit(1);
});
