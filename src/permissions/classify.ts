import { resolve, isAbsolute, relative, dirname, join, basename } from "node:path";
import { realpathSync } from "node:fs";
import { describeStart, parseStartItems, PRIVATEER_HARNESS } from "../fleet/fleet.ts";
import { resolveAgent } from "../external/catalog.ts";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { isProtectedPath, isCredentialStorePath } from "./protected.ts";
import { googleApproval } from "../mcp/googleWorkspace.ts";
import { slackApproval } from "../mcp/slack.ts";
import type { PermissionRequest } from "./gate.ts";

// NEW glue for the Pi rewrite. In 0.2 each tool built its own PermissionRequest
// before calling ctx.gate.request(). Pi's `tool_call` hook instead hands us
// { toolName, input }, so the classification — which kind of action is this, does
// it touch a protected/outside path — moves here. Field extraction is defensive
// across Pi's builtin input shapes (command/cmd, path/file_path/file).
//
// Returns null when the call needs no gate (a read-only builtin acting inside
// scope, or a known-safe meta tool): the hook then lets it run untouched, so
// ordinary in-cwd work has zero friction.

export interface ScopeOptions {
  cwd: string;
  confineToCwd?: boolean; // default true
  allowedOutsideRoots?: string[];
  // Gate a READ of a protected file or credential store (isCredentialStorePath) even
  // inside cwd, flagged `protected`. Off by default — an interactive session reading
  // its own project's .env is normal. The harbor's unattended runs turn it on and pair
  // it with GateController.hardConfine, which refuses anything flagged.
  guardSecretReads?: boolean;
}

// Resolve symlinks so an in-cwd symlink can't smuggle a path outside scope past the
// lexical `resolve()` check (P5-1: `resolve` normalizes `..` but does NOT follow
// symlinks, so `cwd/link/secret` where `link -> /etc` looks in-cwd lexically). We
// realpath the DEEPEST EXISTING ancestor — a write target's leaf may not exist yet —
// and re-append the missing tail; the escape lives in the existing prefix, so
// canonicalizing that is what matters. Falls back to the lexical path when nothing
// resolves (e.g. a fully-nonexistent tree, as in unit tests).
function realBase(abs: string): string {
  let dir = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(dir);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return abs; // reached the FS root without resolving → lexical
      tail.unshift(basename(dir));
      dir = parent;
    }
  }
}

// ⚠️ SECURITY-CRITICAL: this MUST resolve a path string to exactly the same place
// Pi's file tools do, or the gate judges one file and the tool touches another.
//
// Pi resolves every tool path through `resolveToCwd` → `resolvePath` →
// `normalizePath` (node_modules/@earendil-works/pi-coding-agent/dist/utils/paths.js
// and dist/core/tools/path-utils.js), which EXPANDS `~`, STRIPS a leading `@`, and
// converts `file://` URLs. `node:path` treats all three as RELATIVE, so a classifier
// using bare resolve() computed `<cwd>/~/.ssh/authorized_keys` — comfortably "inside"
// the working directory — while `write` truly targeted `$HOME/.ssh/authorized_keys`.
// That made `outside` false and `protected` false (isProtectedPath matches basenames,
// and `authorized_keys` isn't one), so:
//   • reads returned null from classifyToolCall — NO gate at all, in every posture
//     including plan/readonly, at the default read-only tool ceiling; and
//   • writes auto-allowed under acceptEdits / bypass / no-quarter.
// The adversary here is the MODEL (prompt injection), not the user, so "the operator
// could read that file anyway" does not apply.
//
// Pi does not export normalizePath (package exports are "." and "./rpc-entry" only),
// so it is mirrored here. KEEP IN SYNC — tests/classifyPathParity.test.ts asserts this
// function agrees with Pi's own resolver, so a Pi upgrade that changes normalization
// fails the suite instead of silently reopening the hole.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeLikePi(input: string, opts: { unicodeSpaces?: boolean; stripAt?: boolean } = {}): string {
  let s = input;
  if (opts.unicodeSpaces) s = s.replace(UNICODE_SPACES, " ");
  if (opts.stripAt && s.startsWith("@")) s = s.slice(1);
  const home = homedir();
  if (s === "~") return home;
  if (s.startsWith("~/") || (process.platform === "win32" && s.startsWith("~\\"))) return join(home, s.slice(2));
  if (/^file:\/\//.test(s)) {
    // Pi lets fileURLToPath throw here, which fails the tool call. We must not throw
    // (that would break the gate), so fall back to the raw string: it then resolves
    // inside cwd, but the tool errors on the same input, so there is no divergence
    // a caller can exploit.
    try {
      return fileURLToPath(s);
    } catch {
      return s;
    }
  }
  return s;
}

function resolveInCwd(cwd: string, p: string): string {
  // Mirrors resolvePath(): the TARGET gets the tools' options
  // ({normalizeUnicodeSpaces, stripAtPrefix}); the BASE gets normalizePath's defaults
  // (tilde/file:// only), because Pi normalizes baseDir with no options.
  const target = normalizeLikePi(p, { unicodeSpaces: true, stripAt: true });
  const base = normalizeLikePi(cwd);
  return realBase(isAbsolute(target) ? resolve(target) : resolve(base, target));
}

function isInsideDir(root: string, abs: string): boolean {
  if (abs === root) return true;
  const rel = relative(root, abs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// Outside the agent's working-directory scope? Only when confinement is on and the
// path is neither inside cwd nor inside a session-approved outside root. Both sides are
// symlink-canonicalized (realBase) so a symlinked cwd — or a symlink inside cwd — can't
// fake containment (P5-1).
export function isOutsideScope(scope: ScopeOptions, abs: string): boolean {
  if (scope.confineToCwd === false) return false;
  const target = realBase(abs);
  if (isInsideDir(realBase(scope.cwd), target)) return false;
  return !(scope.allowedOutsideRoots ?? []).some((root) => isInsideDir(realBase(root), target));
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

// A path from a list entry that may be a bare string or an object carrying one —
// video_compose's `tracks` and `images` take both, and the tools open whichever arrives,
// so the classifier has to resolve whichever arrives. Miss the object form and
// `tracks: [{path: "~/.ssh/id_rsa"}]` reads a key with `outside` left false.
function nestedPath(entry: unknown): string {
  return entry && typeof entry === "object" ? str((entry as Record<string, unknown>).path) : str(entry);
}

function firstPath(input: Record<string, unknown>): string {
  return str(input.path ?? input.file_path ?? input.file ?? input.filename ?? input.dir ?? input.directory);
}

// A write/edit tool call whose target path we can't statically extract — an aliased
// param name, or a patch tool whose target paths live in the DIFF BODY rather than a
// param (P5-4). Fail safe: mark it outside-scope so it prompts (in default/acceptEdits)
// instead of defaulting to a silent in-cwd auto-write. Precise patch-body path parsing
// needs Pi's apply_patch schema — TODO(verify) against the full builtin tool catalog.
function unknownTarget(toolName: string, kind: "write" | "edit"): PermissionRequest {
  return {
    tool: toolName,
    kind,
    title: kind === "write" ? "Write to an unverified path" : "Edit an unverified path",
    detail: "(target path not statically known — approve to allow)",
    outside: true,
  };
}

// Known-safe read-only / meta builtins that never mutate and never leave the
// machine: no gate regardless of arguments. Tunable — the conservative default for
// anything NOT listed here is to ask (see below). TODO(verify) against Pi's full
// builtin tool catalog as it's enumerated in Phase 5.
// `ask_user_question` (rpiv-ask-user-question, shimmed by the launcher) is here on
// purpose: it is a QUESTION PUT TO THE USER — it renders a dialog and returns what the
// human picked. It touches nothing, sends nothing, and the human is already in the loop
// by construction. Gating it would fall through to the unknown-tool branch below, which
// classifies as bash-kind: a pointless "Run ask_user_question" prompt in default mode,
// and an outright DENY in plan/readonly — the very posture where a model most needs to
// ask instead of guess. Headless surfaces need no guard either: the tool self-checks
// ctx.hasUI and returns an error result when there's no one to ask.
const NON_GATED = new Set([
  "todo", "todowrite", "todo_write", "todoread", "think", "plan_note",
  "ask_user_question",
]);

// Read-ish builtins: gated ONLY when the target resolves outside scope.
const READ_TOOLS = new Set(["read", "cat", "grep", "find", "glob", "ls", "tree", "view"]);
const EDIT_TOOLS = new Set(["edit", "edit_file", "str_replace", "str_replace_editor", "apply_patch", "patch"]);
const WRITE_TOOLS = new Set(["write", "write_file", "create_file", "create", "save_attachment"]);
const BASH_TOOLS = new Set(["bash", "shell", "run", "exec", "sh"]);

// Media tools (src/tools/media.ts, src/tools/videoCompose.ts). See the block in
// classifyToolCall — they are writes against a named output file, and the generation
// ones cost real money, which is what the title says out loud.
const MEDIA_TOOLS = new Set([
  "generate_image",
  "generate_video",
  "generate_model",
  "generate_sprite",
  "generate_speech",
  "generate_music",
  "generate_sfx",
  "media_capabilities",
  "video_compose",
]);
// The generation tools egress model-chosen text (and any input file bytes) to
// Privateer's servers and onward to a provider — generate_music to one with no
// zero-retention endpoint — and each spends the account's credit. That egress +
// irreversible spend must never be auto-approved: classified as a plain `write`
// they were swallowed by acceptEdits (mode.ts:45) and by bypass/no-quarter, so a
// single injected call could leak context and bill the account with no dialog.
// `alwaysAsk` sits ABOVE bypass/acceptEdits/allowlist (mode.ts:37) and is never
// remembered, so every generation is a fresh human decision. video_compose is
// excluded on purpose — it is local ffmpeg, no egress and no spend — and
// media_capabilities is a read.
// Exported because it is the definition of "this call bills, so a human decides": the
// harbor reads it to work out which of a routine's granted tools its pre-authorization
// has to cover (harbor/index.ts), and a second hand-written copy of this list there
// would be one that drifts.
export const BILLED_MEDIA_TOOLS: ReadonlySet<string> = new Set([
  "generate_image",
  "generate_video",
  "generate_model",
  "generate_sprite",
  "generate_speech",
  "generate_music",
  "generate_sfx",
]);
const MEDIA_TITLES: Record<string, string> = {
  generate_image: "Generate an image (billed to your Privateer account)",
  generate_video: "Generate a video (billed to your Privateer account)",
  // The dearest of these per call, and the one whose price moves with the
  // options, so the title says so out loud rather than leaving the human to
  // work it out from a JSON blob of flags.
  generate_model: "Generate a 3D model (billed; $0.14-$2.41 a mesh depending on the model)",
  // The one whose price is a MULTIPLE rather than a rate: it renders a video per
  // facing, so approving it can be approving five video generations at once. The
  // title says the multiplier out loud, because "generate a sprite" reads like
  // one cheap call and it is not.
  generate_sprite: "Generate a sprite animation (billed; 1, 3 or 5 video generations depending on facings)",
  generate_speech: "Generate speech (billed to your Privateer account)",
  generate_music: "Generate music (billed; music prompts have no zero-retention option)",
  // Cheap per call and therefore the one most likely to be called twenty times in a
  // row for a single cut, which is the number the title should let a human weigh.
  generate_sfx: "Generate a sound effect (billed ~$0.02; effect models are non-ZDR)",
  video_compose: "Compose video/audio locally",
  media_capabilities: "Read media capabilities",
};
// Not in MEDIA_TITLES: they are the same tools, told apart by their arguments
// rather than their names (see `resuming` below).
const RESUME_VIDEO_TITLE = "Save a video already generated (nothing further is billed)";
const RESUME_SPRITE_TITLE = "Save a sprite animation already generated (nothing further is billed)";
const RESUME_TITLES: Record<string, string> = {
  generate_video: RESUME_VIDEO_TITLE,
  generate_sprite: RESUME_SPRITE_TITLE,
  generate_image: "Save an image already generated (nothing further is billed)",
  generate_speech: "Save speech already generated (nothing further is billed)",
  generate_music: "Save music already generated (nothing further is billed)",
  generate_sfx: "Save a sound effect already generated (nothing further is billed)",
};

// Pi's MCP resource tools (core/mcp-servers.js). They list and read resources from
// every connected server — network reads from connectors the user configured.
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

const FLEET_MCP_SERVER = "privateer_agents";

// A harness id as the person reads it in a start approval. The catalog isn't read here
// (classify stays free of disk reads): ids are plain words, "claude-code" → "Claude Code".
function fleetHarnessName(id: string): string {
  if (id === PRIVATEER_HARNESS) return "Privateer";
  const known = resolveAgent(id) ?? resolveAgent(id.replace(/\s+/g, "-"));
  if (known) return known.name;
  return id.split("-").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

export function classifyToolCall(
  toolName: string,
  input: unknown,
  scope: ScopeOptions,
): PermissionRequest | null {
  const name = toolName.toLowerCase();
  const obj: Record<string, unknown> =
    input && typeof input === "object" ? (input as Record<string, unknown>) : {};

  if (NON_GATED.has(name)) return null;

  // codemode runs a model-written script in a QuickJS sandbox with no file system, no
  // network and no timers: everything it does to the world is a tool call, and Pi
  // sends each one through tool_call like a direct call (parentToolCallId set). Those
  // nested calls ARE the actions, and each is classified on its own merits right here.
  // Gating the script as well would put two prompts in front of every action, the
  // outer one showing only source code. (Its `models` global is turned off where we
  // create it — config/moat.ts and extensions/privateer-codemode.ts.)
  //
  // tool_search only changes which tools are declared to the model; it calls nothing.
  if (name === "codemode" || name === "tool_search") return null;

  if (MCP_RESOURCE_TOOLS.has(name)) {
    return {
      tool: toolName,
      kind: "fetch",
      title: name === "read_mcp_resource" ? `Read a resource from ${str(obj.server) || "a connector"}` : "List connector resources",
      detail: str(obj.uri) || str(obj.server) || "all connectors",
    };
  }

  // The "Privateer agents" tools (fleet/agentsTools.mjs): bare in Privateer's and Pi's
  // sessions, mcp__privateer_agents__* in Claude Code's. Starting agents is put to the
  // person, naming each one; the rest only touch agents this one started, which ask
  // for their own actions, so they pass.
  const fleetTool = name.startsWith(`mcp__${FLEET_MCP_SERVER}__`) ? name.slice(`mcp__${FLEET_MCP_SERVER}__`.length) : name;
  if (fleetTool === "start_agents") {
    const items = Array.isArray(obj.agents) ? (obj.agents as unknown[]) : [];
    const parsed = parseStartItems(obj);
    const ask = parsed.ok ? describeStart(parsed.items, fleetHarnessName) : { title: `Start ${items.length || "some"} agents`, detail: safeJson(obj) };
    return { tool: toolName, kind: "bash", title: ask.title, detail: ask.detail };
  }
  if (fleetTool === "list_agents" || fleetTool === "message_agent" || fleetTool === "stop_agents") return null;
  // An outside agent handing the person a file in the app. Worded like save_cargo, for
  // its reasons: the file leaves this computer, but for the person's own app, so it's a
  // write-kind ask, with `outside` and `protected` forcing it for a file beyond the
  // folder or a credential, the way a read of one would.
  if (fleetTool === "send_file_to_app") {
    const src = str(obj.path);
    if (!src) return unknownTarget(toolName, "write");
    const abs = resolveInCwd(scope.cwd, src);
    const outside = isOutsideScope(scope, abs);
    const protectedSrc = isProtectedPath(abs) || isCredentialStorePath(abs);
    return {
      tool: toolName,
      kind: "write",
      title: protectedSrc ? `Send a protected file (${basename(abs)}) to the Privateer app` : `Send ${basename(abs)} to the Privateer app`,
      detail: outside || protectedSrc ? abs : src,
      protected: protectedSrc,
      outside,
      path: abs,
    };
  }

  // An MCP server tool, "mcp__<server>__<tool>". Matched before the name heuristics
  // below, which would otherwise read a tool called fetch_url or web_search on some
  // server as a plain network fetch. Bash-kind, exactly as every MCP call was before
  // (asks in default, denies in plan, allows under bypass). Not reclassified from the
  // server's own readOnlyHint: that hint is self-reported, and a fetch-kind "always"
  // relaxes the whole session to acceptEdits (ModeGate) rather than remembering the
  // one call.
  if (name.startsWith("mcp__")) {
    const rest = toolName.slice("mcp__".length);
    const sep = rest.indexOf("__");
    const server = sep > 0 ? rest.slice(0, sep) : "a connector";
    const tool = sep > 0 ? rest.slice(sep + 2) : rest;
    // Sending mail or Slack messages, sharing files, deleting events: a person decides each
    // one, in any mode.
    const person = googleApproval(server, tool, obj) ?? slackApproval(server, tool, obj);
    if (person) return { tool: toolName, kind: "bash", ...person, alwaysAsk: true };
    return { tool: toolName, kind: "bash", title: `Run ${tool} on ${server}`, detail: safeJson(obj) };
  }

  // Creating a routine is a persistent mutation; surface the trigger + delivery, and
  // force a human decision (alwaysAsk) when it grants off-machine egress.
  if (name === "create_routine" || name === "routine") {
    const label = str(obj.name) || "routine";
    const trigger = obj.cron ? `cron ${str(obj.cron)}` : obj.at ? `at ${str(obj.at)}` : "(no trigger)";
    const delivery = Array.isArray(obj.delivery) ? (obj.delivery as unknown[]).map(String) : ["file"];
    const egress: string[] = [];
    if (delivery.includes("email")) egress.push("email leaves the machine");
    if (delivery.some((d) => d.startsWith("webhook:"))) egress.push("posts to a webhook off-machine");
    return {
      tool: toolName,
      kind: "write",
      title: "Create routine",
      detail: `${label}: ${trigger} → ${delivery.join(",")}${egress.length ? ` [${egress.join("] [")}]` : ""}`,
      alwaysAsk: egress.length > 0,
    };
  }

  // Reading a routine back (src/tools/routineResult.ts): its stored instruction and
  // its latest result. A READ, and it must be classified as one — the unknown-tool
  // branch at the bottom would call it bash-kind, which prompts with a JSON blob and
  // denies outright in plan/readonly, the very posture where "what did last night's
  // run find?" is the most reasonable question there is.
  //
  // It still asks in default mode rather than returning null: the files live in
  // ~/.privateer (outside any cwd) and can hold whatever the run collected, so
  // pulling one into a session is the user's call, exactly as reading the file by
  // hand would be. It takes a NAME, not a path, so there is no target to resolve —
  // `outside` is therefore left unset (setting it would force a prompt even under
  // acceptEdits for a read the user just asked for).
  if (name === "read_routine_result") {
    const label = str(obj.name);
    return {
      tool: toolName,
      kind: "read",
      title: "Read a routine's saved result",
      detail: label ? `routine "${label}" (instruction + latest result)` : "list saved routines",
    };
  }

  // save_cargo (src/tools/cargo.ts) — hand an artifact to the connected app, which
  // encrypts it and stores it in the user's Cargo.
  //
  // Left to the unknown-tool branch this is bash-kind: a "Run save_cargo" prompt over a
  // JSON blob, and an outright DENY in plan/readonly. Denying it there is the wrong call
  // twice over — it writes nothing on this machine, and "show me this on my phone" is a
  // reasonable thing to ask for while planning.
  //
  // Classified as a WRITE even though no local file changes, because that is what it is
  // from the user's side: a new, persistent thing in their account, against their storage
  // quota. Not alwaysAsk — unlike the generate_* tools it spends no credit, and unlike an
  // ordinary egress the destination is the user's OWN device, encrypted there before it
  // is stored, so there is no third party to leak to and nothing irreversible to stop.
  //
  // `outside` is about the SOURCE. The content is read off disk and shipped off-machine,
  // so `path: "~/Documents/notes.md"` discloses a file from outside the working directory
  // — the same disclosure the media tools flag on their inputs, and the reason `outside`
  // has to be set here: it forces a prompt even under acceptEdits, which would otherwise
  // swallow the call as an ordinary in-scope write.
  // The chart tools (src/tools/charts.ts) — read and write the boards in the user's app.
  //
  // Split by direction, because they are not the same act. list_charts and read_chart are
  // READS, and left to the unknown-tool branch they'd be bash-kind prompts denied outright
  // in plan/readonly — wrong twice over: they touch nothing on this machine, and "look at
  // what's already on my board" is exactly the kind of thing a plan-mode turn wants.
  //
  // read_chart is still worth naming precisely in the prompt rather than folding in with
  // the listing. It returns DECRYPTED content out of the user's account — the only tool
  // here that does — and the detail line says which chart, so an approval is a decision
  // about a specific board rather than a blanket yes to reading their charts.
  //
  // create_chart and edit_chart are WRITES for the same reason save_cargo is: a new,
  // persistent thing in the user's account against their quota. Not alwaysAsk — no credit
  // is spent and the destination is the user's own device, encrypted there before storage,
  // so there is no third party and nothing irreversible. `outside` is deliberately NOT set:
  // unlike save_cargo there is no source file, so there is no out-of-scope disclosure to
  // flag. A delete_node step is the one thing here that destroys something the user made,
  // so it is surfaced in the title rather than buried in the op list.
  // The stored-file reads (src/tools/storedFiles.ts) — READS, for list_charts' reasons:
  // nothing on this machine changes, and plan mode should be able to look. The read
  // names the handle in the detail line, because it is the one that returns a decrypted
  // file out of the user's account, so an approval is about a specific file.
  if (name === "search_privateer_files") {
    const q = str(obj.query);
    return { tool: toolName, kind: "read", title: "Search files in the Privateer app", detail: q ? `names matching "${q}"` : "the newest stored files" };
  }
  if (name === "read_privateer_file") {
    const handle = str(obj.handle);
    return {
      tool: toolName,
      kind: "read",
      title: "Read a file from the Privateer app",
      detail: handle ? `${handle} — the app decrypts it on the device` : "a stored file",
    };
  }
  if (name === "list_charts") {
    return { tool: toolName, kind: "read", title: "List charts in the Privateer app", detail: "titles and card counts" };
  }
  if (name === "read_chart") {
    const chartId = str(obj.chartId);
    return {
      tool: toolName,
      kind: "read",
      title: "Read a chart from the Privateer app",
      detail: chartId ? `chart ${chartId} — the app decrypts its cards on the device` : "a chart's cards",
    };
  }
  if (name === "create_chart") {
    const nodes = Array.isArray(obj.nodes) ? obj.nodes.length : 0;
    const titleNote = str(obj.title) ? ` "${str(obj.title)}"` : "";
    return {
      tool: toolName,
      kind: "write",
      title: "Create a chart in the Privateer app",
      detail: `${nodes} card${nodes === 1 ? "" : "s"}${titleNote} → the app encrypts them and stores them in Charts`,
    };
  }
  if (name === "edit_chart") {
    const ops = Array.isArray(obj.ops) ? (obj.ops as Array<Record<string, unknown>>) : [];
    const deletes = ops.filter((o) => o?.edit === "delete_node").length;
    const chartId = str(obj.chartId);
    const kinds = [...new Set(ops.map((o) => str(o?.edit)).filter(Boolean))].join(", ");
    return {
      tool: toolName,
      kind: "write",
      title: deletes ? "Edit a chart in the Privateer app (deletes cards)" : "Edit a chart in the Privateer app",
      detail:
        `${ops.length} step${ops.length === 1 ? "" : "s"}${kinds ? ` (${kinds})` : ""}` +
        `${chartId ? ` on chart ${chartId}` : ""}` +
        `${deletes ? ` — ${deletes} card${deletes === 1 ? "" : "s"} deleted` : ""}`,
    };
  }

  if (name === "save_cargo") {
    const src = str(obj.path);
    if (!src) return unknownTarget(toolName, "write");
    const abs = resolveInCwd(scope.cwd, src);
    const outside = isOutsideScope(scope, abs);
    const protectedSrc = isProtectedPath(abs);
    const kindNote = str(obj.kind) ? ` as ${str(obj.kind)}` : "";
    const titleNote = str(obj.title) ? ` "${str(obj.title)}"` : "";
    return {
      tool: toolName,
      kind: "write",
      title: protectedSrc ? "Save a protected file to Cargo in the app" : "Save to Cargo in the Privateer app",
      detail: `${outside || protectedSrc ? abs : src}${kindNote}${titleNote} → the app encrypts it and stores it in Cargo (queued, sealed, if no app is attached)`,
      protected: protectedSrc,
      outside,
      path: abs,
    };
  }

  // GUI control (src/tools/computer.ts). Kind "computer", which ./mode.ts never
  // auto-approves in any mode — see the note there on why a coordinate is the one
  // input nothing here can judge.
  //
  // THE PROMPT IS THE ENTIRE SAFETY MECHANISM, so the detail line has to be something a
  // human can decide about. "Run computer_control {\"action\":\"click\",\"x\":812,...}"
  // — which is what the unknown-tool branch at the bottom would produce — is not a
  // decision, it is a dialog people learn to click through. So each action says what it
  // will do in words, and typing says WHAT it will type: approving a keystroke without
  // seeing it is approving nothing. (The desktop draws the target on the last
  // screenshot beside this text; the CLI has only this line, which is why it carries
  // the coordinates too.)
  if (name === "computer_capabilities") {
    return {
      tool: toolName,
      kind: "read",
      title: "Check what screen control is available",
      detail: "display sizes and which OS permissions are granted — reads no pixels and moves nothing",
    };
  }
  // Draws under Copilot's own bar: reads nothing, changes nothing, and only while the
  // person has Copilot on (tools/computer.ts).
  if (name === "copilot_panel") {
    return { tool: toolName, kind: "read", title: "Show a panel under Copilot's bar", detail: str(obj.title) || "touches nothing on this computer" };
  }
  // Privateer's own screens, model and voice, by name. The app holds it to the rules its own
  // pickers follow and asks about a less private or dearer model itself.
  if (name === "copilot_app") {
    return { tool: toolName, kind: "read", title: "Get around Privateer", detail: [str(obj.do), str(obj.name)].filter(Boolean).join(": ") || "touches nothing on this computer" };
  }
  if (name === "screen_capture") {
    const display = str(obj.display);
    return {
      tool: toolName,
      kind: "computer",
      title: "Take a screenshot",
      detail:
        `${display ? `display ${display}` : "the primary display"} — everything visible on it, ` +
        "including any window, message or document in front, is sent to the model",
    };
  }
  if (name === "computer_control") {
    // A batch is approved as one prompt (outside Autopilot), so the prompt lists every
    // step in words — approving "several actions" without seeing them is approving
    // nothing. Each item is described by this same branch.
    if (Array.isArray(obj.actions)) {
      const steps = (obj.actions as unknown[]).map((item, i) => {
        const r = classifyToolCall(toolName, item ?? {}, scope);
        return `${i + 1}. ${r?.title ?? "Screen action"}: ${r?.detail ?? ""}`;
      });
      return {
        tool: toolName,
        kind: "computer",
        title: `${steps.length} screen actions in a row`,
        detail: steps.join("\n"),
      };
    }
    const action = str(obj.action);
    const target = obj.label ? ` on ${JSON.stringify(str(obj.label))}` : obj.element != null ? ` on element ${str(obj.element)}` : "";
    const at = obj.x != null && obj.y != null ? ` at ${str(obj.x)},${str(obj.y)}` : target;
    const where = str(obj.display) ? ` on display ${str(obj.display)}` : "";
    switch (action) {
      case "highlight":
        return { tool: toolName, kind: "computer", title: "Point something out on screen", detail: `draws a circle${at}${str(obj.text) ? ` captioned ${JSON.stringify(str(obj.text))}` : ""} — clicks nothing` };
      case "open":
        return { tool: toolName, kind: "computer", title: "Open something on this computer", detail: str(obj.text) || "(none)" };
      case "menu":
        return { tool: toolName, kind: "computer", title: "Choose a menu command", detail: `${str(obj.text) || "(none)"} — in whichever app is in front` };
      case "window":
        return str(obj.to)
          ? { tool: toolName, kind: "computer", title: "Arrange windows", detail: `${str(obj.to)} — ${str(obj.text) || "the window in front"}` }
          : { tool: toolName, kind: "computer", title: "List the open windows", detail: "app names and window titles are sent to the model" };
      case "fill":
        return { tool: toolName, kind: "computer", title: "Fill in a field", detail: `replaces what is in the field${at || " that has focus"} with: ${JSON.stringify(str(obj.text))}` };
      case "browser": {
        const what = str(obj.text);
        const to = str(obj.to) || "go";
        if (to === "read") return { tool: toolName, kind: "computer", title: "Read the web page in front", detail: `all of its text${what ? ` about ${JSON.stringify(what)}` : ""}, what is scrolled out of view included, is sent to the model` };
        if (to === "tab" && !what) return { tool: toolName, kind: "computer", title: "List the open tabs", detail: "the titles of the browser's tabs are sent to the model" };
        return { tool: toolName, kind: "computer", title: "Use the browser", detail: `${to.replace(/_/g, " ")}${what ? ` — ${what}` : ""}` };
      }
      case "clear":
        return { tool: toolName, kind: "computer", title: "Clear the on-screen highlights", detail: "touches nothing" };
      case "type":
        return {
          tool: toolName,
          kind: "computer",
          title: "Type on the keyboard",
          // Verbatim and unclipped: a truncated string is one whose tail nobody approved.
          detail: `types into whatever has focus: ${JSON.stringify(str(obj.text))}`,
        };
      case "key":
        return {
          tool: toolName,
          kind: "computer",
          title: "Press a key combination",
          detail: `${str(obj.keys) || "(none)"} — sent to whatever has focus`,
        };
      case "wait":
        return {
          tool: toolName,
          kind: "computer",
          title: "Wait",
          detail: `${obj.text ? `until ${JSON.stringify(str(obj.text))} is on screen` : `${str(obj.ms) || "0"}ms`} — touches nothing`,
        };
      case "drag":
        return {
          tool: toolName,
          kind: "computer",
          title: "Drag the mouse",
          detail: `from ${str(obj.x)},${str(obj.y)} to ${str(obj.to_x)},${str(obj.to_y)}${where}`,
        };
      case "scroll":
        return {
          tool: toolName,
          kind: "computer",
          title: "Scroll",
          detail: `${str(obj.scroll_y) || "0"} vertical, ${str(obj.scroll_x) || "0"} horizontal${at}${where}`,
        };
      case "move":
        return { tool: toolName, kind: "computer", title: "Move the mouse", detail: `to${at || " an unspecified point"}${where}` };
      case "right_click":
        return { tool: toolName, kind: "computer", title: "Right-click the mouse", detail: `${at.trim() || "an unspecified point"}${where}` };
      case "double_click":
        return { tool: toolName, kind: "computer", title: "Double-click the mouse", detail: `${at.trim() || "an unspecified point"}${where}` };
      case "click":
        return { tool: toolName, kind: "computer", title: "Click the mouse", detail: `${at.trim() || "an unspecified point"}${where}` };
      default:
        // An unrecognised action still gates — fail safe rather than fall through to a
        // branch that might judge it more leniently.
        return {
          tool: toolName,
          kind: "computer",
          title: "Control the screen",
          detail: `unrecognised action "${action}"${at}${where}`,
        };
    }
  }

  // Media generation (src/tools/media.ts) and local composition (videoCompose.ts).
  //
  // Left to the unknown-tool branch at the bottom these classify as bash-kind, which
  // prompts with a JSON blob nobody can read and — worse — DENIES outright in plan and
  // readonly mode, where a media call is exactly as legitimate as any other write.
  // They are writes: each produces one named file, and the generation ones also spend
  // the account's credit, so the prompt should name the file and the cost.
  //
  // `outside` covers BOTH directions. The output is the obvious one. The inputs matter
  // just as much for the generation tools: `images: ["~/.ssh/id_rsa.png"]` would upload
  // a file from outside scope to our servers, so an out-of-scope INPUT has to prompt
  // even when the output lands neatly in cwd.
  if (MEDIA_TOOLS.has(name)) {
    const compose = name === "video_compose";
    // A generate_video or generate_sprite RESUME submits nothing and bills nothing —
    // it goes back to waiting on a job the account has already paid for and writes the
    // files. So it is an ordinary write, not a billed one: the title must not claim a
    // charge that isn't happening, and `alwaysAsk` must not make re-prompting the
    // cheaper path than re-generating. Getting that backwards is what teaches a model
    // to pay twice — and it costs the most on a sprite, where the alternative to a
    // resume is a whole second fan-out of up to five video generations.
    // Image, speech, music and sfx became deferred jobs too, so the same holds for them.
    const resumable = RESUME_TITLES[name] !== undefined;
    const resuming = resumable && typeof obj.resumeJobId === "string" && !!obj.resumeJobId.trim();
    const mediaTitle = resuming ? RESUME_TITLES[name] : MEDIA_TITLES[name];
    const inputs = [
      ...(Array.isArray(obj.inputs) ? (obj.inputs as unknown[]).map(str) : []),
      str(obj.input),
      str(obj.audio),
      // `images` is a list of paths for generate_video's reference stills and a list of
      // OBJECTS for video_compose overlay_image's layers — both shapes have to resolve, or
      // the nested one is a path the gate never judges.
      ...(Array.isArray(obj.images) ? (obj.images as unknown[]).map(nestedPath) : []),
      str(obj.firstFrame),
      str(obj.lastFrame),
      // video_compose mix_audio carries its paths INSIDE objects — one per placed
      // track — and a nested path is one the gate would never judge: `tracks:
      // [{path: "~/.ssh/id_rsa"}]` would read a key outside scope with `outside`
      // left false. Bare strings are accepted here too because the tool accepts
      // them, and the classifier must see whatever the tool will open.
      ...(Array.isArray(obj.tracks) ? (obj.tracks as unknown[]).map(nestedPath) : []),
      // overlay_text renders a font file into the frame, and burn_subtitles reads a whole
      // subtitle file into it, so an out-of-scope or protected one is a read like any other.
      str(obj.fontFile),
      str(obj.subtitles),
    ].filter(Boolean);
    // Resolve each input once, then flag the two ways an input is sensitive: it leaves
    // the working directory, or it is a guarded file (.env, keys, credentials, …). The
    // generation tools base64 every input up to our servers, so a PROTECTED input is a
    // credential-exfil risk even when the output lands neatly in cwd — and the human
    // approving what looks like a thumbnail has to see which file is being read. Both
    // therefore feed `protected`/`outside` and are named in the prompt detail below.
    const resolvedInputs = inputs.map((p) => resolveInCwd(scope.cwd, p));
    const outsideInputs = resolvedInputs.filter((a) => isOutsideScope(scope, a));
    const protectedInputs = resolvedInputs.filter((a) => isProtectedPath(a));

    // `dir` is generate_sprite's output: it unpacks a whole bundle (sheet, frames
    // and the .tres) into a DIRECTORY rather than writing one named file. Without
    // it here the gate finds no output path and fails safe — which reads to the
    // user as an unexplained denial on a tool that is in fact just writing where
    // they asked. The directory is the right thing to show and to judge for
    // scope: everything the tool writes lands inside it.
    const outPath = str(obj.path ?? obj.output ?? obj.dir);
    // `probe` reads and writes nothing; so does any composition call with no output
    // (which the tool itself rejects). Gate those only when they touch a sensitive input.
    if (!outPath) {
      if (compose || name === "media_capabilities") {
        const flagged = protectedInputs[0] ?? outsideInputs[0];
        if (!flagged) return null;
        return {
          tool: toolName,
          kind: "read",
          title: protectedInputs.length > 0 ? "Read a protected file" : "Read outside working directory",
          detail: flagged,
          protected: protectedInputs.length > 0,
          outside: outsideInputs.length > 0,
          path: flagged,
        };
      }
      return unknownTarget(toolName, "write"); // a generation call with no destination
    }

    const absOut = resolveInCwd(scope.cwd, outPath);
    const outputOutside = isOutsideScope(scope, absOut);
    const outside = outputOutside || outsideInputs.length > 0;
    // Name the sensitive input in the prompt — protected first (the more dangerous
    // disclosure), then outside-scope. Base target is the output, absolute when it
    // itself leaves cwd, else the path the caller wrote.
    const inputNote = protectedInputs.length > 0
      ? ` (reads protected file ${protectedInputs[0]}${protectedInputs.length > 1 ? ` +${protectedInputs.length - 1} more` : ""})`
      : outsideInputs.length > 0
        ? ` (reads ${outsideInputs[0]}, outside the working directory)`
        : "";
    return {
      tool: toolName,
      kind: "write",
      title: outside ? `${mediaTitle} outside working directory` : mediaTitle,
      detail: `${outputOutside ? absOut : outPath}${inputNote}`,
      protected: isProtectedPath(absOut) || protectedInputs.length > 0,
      outside,
      alwaysAsk: BILLED_MEDIA_TOOLS.has(name) && !resuming,
      path: absOut,
    };
  }

  // Shell — the whole command is the detail (danger scanning runs on it).
  if (BASH_TOOLS.has(name)) {
    const command = str(obj.command ?? obj.cmd ?? obj.script);
    return { tool: toolName, kind: "bash", title: "Run command", detail: command };
  }

  // Write — create/overwrite a file.
  if (WRITE_TOOLS.has(name)) {
    const p = firstPath(obj);
    if (!p) return unknownTarget(toolName, "write"); // P5-4: no extractable path → fail safe
    const abs = resolveInCwd(scope.cwd, p);
    const outside = isOutsideScope(scope, abs);
    return {
      tool: toolName,
      kind: "write",
      title: outside ? "Write outside working directory" : "Write file",
      detail: outside ? abs : p,
      protected: isProtectedPath(abs),
      outside,
      path: abs,
    };
  }

  // Edit — modify an existing file.
  if (EDIT_TOOLS.has(name)) {
    const p = firstPath(obj);
    if (!p) return unknownTarget(toolName, "edit"); // P5-4: no extractable path → fail safe
    const abs = resolveInCwd(scope.cwd, p);
    const outside = isOutsideScope(scope, abs);
    return {
      tool: toolName,
      kind: "edit",
      title: outside ? "Edit outside working directory" : "Edit file",
      detail: outside ? abs : p,
      protected: isProtectedPath(abs),
      outside,
      path: abs,
    };
  }

  // Read-ish — no gate in scope; when the target is outside scope, prompt.
  if (READ_TOOLS.has(name)) {
    const p = firstPath(obj);
    if (!p) return null; // e.g. grep with no explicit path → in-cwd, no gate
    const abs = resolveInCwd(scope.cwd, p);
    const outside = isOutsideScope(scope, abs);
    const secret = scope.guardSecretReads === true && (isProtectedPath(abs) || isCredentialStorePath(abs));
    if (!outside && !secret) return null;
    return {
      tool: toolName,
      kind: "read",
      title: secret ? "Read a protected file" : "Read outside working directory",
      detail: abs,
      outside,
      ...(secret ? { protected: true } : {}),
      path: abs,
    };
  }

  // crypto_lookup (src/tools/crypto.ts) — a network read through the account API,
  // like web_search. Named explicitly because nothing in its name matches the
  // heuristic below, and the unknown-tool branch would make it bash-kind: a JSON
  // prompt, and an outright DENY in plan/readonly, where "what's SOL at?" is as
  // reasonable a question as any search.
  if (name === "crypto_lookup") {
    const mode = str(obj.mode) || "tokens";
    const what = mode === "portfolio"
      ? (str(obj.address) ? `wallet ${str(obj.address)}` : "the account's own Solana wallet")
      : mode === "tokens" ? str(obj.query) : `${mode} tokens${obj.chain ? ` on ${str(obj.chain)}` : ""}`;
    return {
      tool: toolName,
      kind: "fetch",
      title: "Look up crypto market data",
      detail: what,
    };
  }

  // terminal (src/tools/terminal.ts) — named windows the user watches. Opening one
  // with a command RUNS that command, so it is bash-kind with the command as the
  // detail: the same danger list, allowlist and plan-mode refusal as typing it into
  // bash. A bare shell is bash-kind too (it puts a new window on the user's screen),
  // and so is close, which ends whatever runs in the window. Focus and list only move
  // a window to the front or read names: no gate, in any mode.
  if (name === "terminal") {
    const action = str(obj.action) || "list";
    if (action === "focus" || action === "list") return null;
    const label = str(obj.name);
    if (action === "close") {
      return { tool: toolName, kind: "bash", title: `Close terminal "${label}"`, detail: `close terminal ${label}` };
    }
    const command = str(obj.command).trim();
    return {
      tool: toolName,
      kind: "bash",
      title: command ? `Open terminal "${label}" running a command` : `Open terminal "${label}"`,
      detail: command || `open a shell${obj.cwd ? ` in ${str(obj.cwd)}` : ""}`,
    };
  }

  // Network reads (web fetch / search / http).
  if (name.includes("fetch") || name.includes("web") || name.includes("http") || name.includes("url")) {
    return {
      tool: toolName,
      kind: "fetch",
      title: "Fetch from the network",
      detail: str(obj.url ?? obj.query ?? obj.q),
    };
  }

  // Unknown / custom tool: we can't prove it's side-effect-free, so safe-by-default
  // is to prompt. Classified as a bash-kind action (asks in default/acceptEdits,
  // denies in plan, allows only under bypass). MCP tools are handled above.
  return {
    tool: toolName,
    kind: "bash",
    title: `Run ${toolName}`,
    detail: safeJson(obj),
  };
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
