/**
 * The Privateer `/connect` panel — add, toggle, and remove MCP connectors without
 * leaving the terminal.
 *
 * WHY THIS EXISTS: Pi's `/mcp` is a *status and connection* surface — inspect,
 * sign in, reconnect, toggle. It has no catalog and no form for typing in a server, so
 * without this the terminal was the one surface where adding a connector meant
 * hand-editing JSON, while the phone and the desktop both had a real editor.
 *
 * ONE CONFIG, THREE SURFACES: this is deliberately a thin UI over the SAME
 * makeMcpControl() the relay uses (src/remote/mcpControl.ts) — which is why that
 * module was written framework-agnostic. A connector added here lands in
 * `agent/mcp-desktop.json` and is projected into `agent/mcp.json`, so it shows up in
 * the app's MCP screen, survives a toggle from the phone, and is read by the harbor's
 * routine runs. Nothing about this panel is terminal-specific except the pixels.
 *
 * SECRETS: env values are typed into a masked field and written in PLAINTEXT to the
 * config on this machine — correct, and the same thing the desktop does: Pi has to
 * hand the real token to the server process. The masking is shoulder-surfing
 * and screen-share hygiene, not a storage claim. (Over the relay it's different —
 * there the value is sealed to the terminal's key; see mcpControl's header.)
 */
import {
  Container,
  fuzzyFilter,
  getKeybindings,
  Input,
  Spacer,
  Text,
  getCapabilities,
  hyperlink,
} from "@earendil-works/pi-tui";
import {
  makeMcpControl,
  migrateMcpProjection,
  type McpDraft,
  type RemoteMcpServer,
} from "../src/remote/mcpControl.ts";
import {
  MCP_CATALOG,
  draftFromCatalog,
  hostedCapable,
  promptOrder,
  type CatalogEntry,
} from "../src/mcp/catalog.ts";
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, isGoogleMcp } from "../src/mcp/googleWorkspace.ts";
import { isHosted } from "../src/config/hosted.ts";

// Minimal views of Pi's theme + TUI handle, mirroring privateer-models.ts — enough to
// color text and request a redraw without coupling this file to Pi internals.
interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}
interface TuiLike {
  requestRender(): void;
}

// What the panel hands back to the command handler when it closes.
export interface ConnectResult {
  // True when the config changed, so the handler knows to reload MCP.
  changed: boolean;
  message?: string;
}

const MAX_VISIBLE = 10;

// ---------------------------------------------------------------------------
// A masked single-line field for credentials.
//
// pi-tui's Input has no mask and keeps `value` private, so a subclass can't render
// dots without breaking the cursor. A token field only needs insert / backspace /
// clear / paste, so we own those few keys directly and render the dots ourselves.
// ---------------------------------------------------------------------------
class SecretField {
  value = "";

  // Returns true when the keystroke was consumed. Escape sequences (arrows, F-keys)
  // are swallowed rather than inserted — the naive "strip control chars" approach
  // would leave "[A" behind from an up-arrow and silently corrupt the token.
  handleInput(data: string): boolean {
    // A PASTE MUST BE UNWRAPPED FIRST. pi-tui's Terminal re-wraps pasted text in
    // bracketed-paste markers and delivers it as ONE chunk (`\x1b[200~…\x1b[201~`,
    // see pi-tui terminal.ts) — which starts with ESC, so the arrow-key guard below
    // would otherwise swallow the entire token and leave the field empty.
    const paste = /^\x1b\[200~([\s\S]*?)\x1b\[201~$/.exec(data);
    if (paste) {
      // Control chars (a trailing newline from the clipboard, most often) are stripped
      // the same way typed input is — a token never legitimately contains one.
      this.value += paste[1].replace(/[\x00-\x1f\x7f]/g, "");
      return true;
    }
    if (data.startsWith("\x1b")) return true;
    if (data === "\x7f" || data === "\b") {
      this.value = this.value.slice(0, -1);
      return true;
    }
    if (data === "\x15") {
      // ctrl+U — clear the field
      this.value = "";
      return true;
    }
    // Ordinary typed input (pastes took the branch above).
    const printable = data.replace(/[\x00-\x1f\x7f]/g, "");
    if (!printable) return false;
    this.value += printable;
    return true;
  }

  // Dots, capped so a long PAT can't wrap the panel. Length is intentionally NOT
  // exact past the cap — it isn't information the user needs, and it leaks the
  // token's length to anyone watching.
  display(): string {
    if (!this.value) return "";
    return "•".repeat(Math.min(this.value.length, 32));
  }
}

// ---------------------------------------------------------------------------
// The wizard's steps. A catalog entry expands into zero or more of these; a custom
// or edited connector into three. Keeping the form as a flat step list (rather than
// a focus-managed multi-field form) means one Input on screen at a time, which is
// both simpler to drive with a keyboard and simpler to reason about.
// ---------------------------------------------------------------------------
interface Step {
  key: string;
  prompt: string;
  hint?: string;
  secret?: boolean;
  initial?: string;
  // A step that may be submitted empty. For an edit, an empty secret means "keep
  // the value already on disk" — mcpControl's env merge rule makes that free.
  optional?: boolean;
  // Ask this step only when the answers so far say it's relevant — the auth questions
  // are meaningless for a local command, and three dead optional prompts in a row is
  // how a wizard teaches people to hammer Enter without reading. Predicates may only
  // read answers from EARLIER steps.
  when?: (answers: Record<string, string>) => boolean;
  // Reject an answer before it becomes an answer, returning the reason to show. For
  // rules mcpControl can't check because it never sees the raw form input, or that it
  // would only catch after the user has typed three more fields for nothing.
  validate?: (value: string) => string | undefined;
}

type View = "list" | "catalog" | "form";

// A pending save: the steps still to collect plus how to turn the answers into a
// draft once they're all in.
interface Pending {
  title: string;
  steps: Step[];
  build(answers: Record<string, string>): McpDraft;
  // Where esc from the FIRST step returns to. Carried explicitly rather than inferred
  // from the title — an edit and a fresh add can look identical on screen.
  origin: View;
  // Shown after a successful save — e.g. the OAuth "authorize on this machine" note.
  note?: string;
}

// Steps for a custom connector, or for editing an existing one. Transport is INFERRED
// from the answer rather than asked as a separate question: an https:// answer is an
// http server, anything else is a stdio command line. That matches mcpControl's own
// inference (`draft.url || prev.url ? "http" : "stdio"`), so there's one rule, not two.
const isHttpTarget = (answers: Record<string, string>) => /^https?:\/\//i.test((answers.target ?? "").trim());

function customSteps(existing?: RemoteMcpServer): Step[] {
  // A hosted agent takes remote OAuth connectors and nothing else (Option B —
  // treeview/docs/HARBOR_CONNECTORS_PLAN.md §2), so the custom form drops to that
  // shape: no local command, and no stored token. Both are refused at the question
  // rather than at first call, because a connector that saves cleanly and then never
  // works is the worse of the two failures.
  const hosted = isHosted();
  const target = existing
    ? existing.transport === "http"
      ? existing.url
      : [existing.command, existing.argsPreview].filter(Boolean).join(" ")
    : undefined;
  return [
    {
      key: "name",
      prompt: "Connector name",
      hint: "Lowercase, no spaces — it prefixes every tool, e.g. github__list_issues",
      initial: existing?.name,
    },
    {
      key: "target",
      prompt: hosted ? "Server URL" : "Launch command, or an https:// URL",
      hint: hosted
        ? "e.g. https://mcp.example.com/mcp — a hosted agent can't run a local command."
        : "e.g. npx -y @modelcontextprotocol/server-memory  ·  or  https://mcp.example.com/mcp",
      initial: target,
      validate: hosted
        ? (v) =>
            /^https?:\/\//i.test(v.trim())
              ? undefined
              : "A hosted agent can only reach remote connectors — this needs an https:// URL."
        : undefined,
    },
    {
      key: "env",
      prompt: "Environment variables (optional)",
      hint: "KEY=value, comma-separated. Leave blank for none.",
      optional: true,
      // Nothing to set them ON when there is no local process to spawn, and their
      // values are credentials at rest — both reasons a hosted agent skips this.
      when: () => !hosted,
    },
    {
      key: "bearerToken",
      prompt: "Bearer token (optional)",
      hint: existing?.bearerTokenSet
        ? "Leave blank to keep the token already saved."
        : "Leave blank to sign in through the browser instead (OAuth).",
      secret: true,
      optional: true,
      // Never asked on a hosted agent: the home is tmpfs and a stored token would have
      // to rest somewhere we can read. OAuth is the only credential it may hold.
      when: (a) => !hosted && isHttpTarget(a),
    },
    {
      key: "headers",
      prompt: "Extra HTTP headers (optional)",
      hint: "KEY=value, comma-separated — e.g. X-Api-Version=2. Leave blank for none.",
      // Header values are credentials as often as not, so this is masked like a token
      // — and for the same reason a hosted agent is never offered it.
      secret: true,
      optional: true,
      when: (a) => !hosted && isHttpTarget(a),
    },
  ];
}

// Parse the "KEY=value, KEY2=value2" answer. Malformed fragments are skipped rather
// than rejected — a stray comma shouldn't cost the user the whole form.
function parseEnv(answer: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of answer.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (key) env[key] = val;
  }
  return env;
}

function buildCustomDraft(answers: Record<string, string>): McpDraft {
  const name = (answers.name ?? "").trim();
  const target = (answers.target ?? "").trim();
  const draft: McpDraft = { name };
  if (/^https?:\/\//i.test(target)) {
    draft.transport = "http";
    draft.url = target;
    const token = (answers.bearerToken ?? "").trim();
    const headers = parseEnv(answers.headers ?? "");
    const hasHeaders = Object.keys(headers).length > 0;
    if (hasHeaders) draft.headers = headers;
    if (token) {
      // A static token: mcpControl projects it into an Authorization header only when
      // auth is "bearer", so this pairing is not optional.
      draft.auth = "bearer";
      draft.bearerToken = token;
    } else if (hasHeaders) {
      // Custom headers ARE the credential here, so claiming "oauth" would be a lie.
      draft.auth = "none";
    } else {
      draft.auth = "oauth";
    }
  } else {
    draft.transport = "stdio";
    const parts = target.split(/\s+/).filter(Boolean);
    draft.command = parts[0] ?? "";
    draft.args = parts.slice(1);
  }
  const env = parseEnv(answers.env ?? "");
  if (Object.keys(env).length > 0) draft.env = env;
  return draft;
}

/** A long address, still clickable whole where it wraps, in terminals that have links. */
const link = (url: string) => (getCapabilities().hyperlinks ? hyperlink(url, url) : url);

// Expand a catalog entry into its wizard. needs:"none"/"oauth" produce zero steps —
// the panel saves immediately and shows the note.
//
// `googleClientSaved`: another Google connector already holds the user's OAuth client,
// which mcpControl.save() reuses, so there is nothing left to ask for.
function pendingFromCatalog(e: CatalogEntry, googleClientSaved = false): Pending {
  const steps: Step[] = [];
  if (e.tokenAuth) {
    steps.push({
      key: "bearerToken",
      prompt: `Paste your ${e.label} token`,
      hint: e.id === "slack"
        ? `Open ${e.credUrl} → Create → Install, then copy the User OAuth Token (xoxp-…).`
        : `Get one at ${e.credUrl}`,
      secret: true,
    });
  } else if (e.needs === "token" && !(googleClientSaved && isGoogleMcp(e.url))) {
    for (const key of promptOrder(e)) {
      if (isGoogleMcp(e.url)) {
        const id = key === GOOGLE_CLIENT_ID;
        steps.push({
          key: `env:${key}`,
          prompt: id ? "Google client ID" : "Google client secret",
          hint: id
            ? `Google needs you to create your own keys, once. All the Google connectors share them.\n  1. Open ${link(e.credUrl!)}\n  2. Keep "Desktop app" and create the client.\n  3. Copy the client ID and paste it here.`
            : "From the same page as the client ID.",
          secret: !id,
        });
        continue;
      }
      steps.push({
        key: `env:${key}`,
        prompt: `Paste your ${key}`,
        hint: e.credUrl ? `Get one at ${e.credUrl}` : undefined,
        secret: true,
        // Only the primary credential is required; the rest can be filled later. Except an
        // OAuth client's id and secret, which are useless apart.
        optional: key !== e.fill && !e.oauth,
      });
    }
  } else if (e.needs === "path" && e.fill) {
    steps.push({
      key: "fill",
      prompt: e.fill.startsWith("postgres") ? "Connection string" : "Folder path",
      hint: `Replaces the placeholder ${e.fill}`,
      initial: e.fill,
    });
  } else if (e.needs === "url") {
    // A server hosted by an app already running HERE. Nothing to paste, but the
    // endpoint is the one thing that can differ per machine (Unreal's port and path
    // are editable in Editor Preferences), and a wrong port is a connector that
    // saves cleanly and never answers — the failure this catalog exists to avoid.
    // Pre-filled with the documented default, so <enter> is the common case.
    steps.push({
      key: "url",
      prompt: "Server URL",
      hint: `Default is ${e.url} — change it only if you moved it.`,
      initial: e.url,
      validate: (v) =>
        /^https?:\/\//i.test(v.trim()) ? undefined : "That needs to be an http:// or https:// URL.",
    });
  }
  return {
    title: e.label,
    steps,
    origin: "catalog",
    build: (answers) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(answers)) {
        if (k.startsWith("env:")) env[k.slice(4)] = v;
      }
      return draftFromCatalog(e, { env, fill: answers.fill, url: answers.url, token: answers.bearerToken });
    },
    note:
      e.oauth
        ? `Authorize it in a browser on THIS machine: /mcp login ${e.name}`
        : e.localHttp
          // Not a warning — a localHttp connector is correct the moment it saves. But
          // it answers only while its host app is up, so a later failure means "the
          // app is closed", and saying that now beats debugging it then.
          ? `Works whenever ${e.label} is running on this machine. Nothing to authorize.`
          : undefined,
  };
}

// One row in the catalog picker. "Custom…" is a real row rather than a separate key
// so there is exactly one way to start an add.
interface CatalogRow {
  entry?: CatalogEntry; // undefined → the "Custom…" row
  label: string;
  blurb: string;
  needsLabel: string;
}

const NEEDS_LABEL: Record<string, string> = {
  token: "needs a token",
  path: "needs a path",
  oauth: "browser sign-in",
  url: "confirm the URL",
  none: "no setup",
};

// On a hosted (Harbor) agent the picker offers only what the runtime can actually
// hold — see hostedCapable(). Offering the other 16 would be offering a connector that
// installs nothing, keeps nothing, and fails at first call: the tenant is `--read-only`
// with no uv/uvx/Python and a tmpfs home wiped on every suspend. Filtering here rather
// than letting them fail later is the difference between "not available on a hosted
// agent" and "I set it up and it just doesn't work."
function catalogRows(): CatalogRow[] {
  const hosted = isHosted();
  const entries = hosted ? MCP_CATALOG.filter(hostedCapable) : MCP_CATALOG;
  const rows: CatalogRow[] = entries.map((e) => ({
    entry: e,
    label: e.label,
    blurb: e.blurb,
    needsLabel: isGoogleMcp(e.url) ? "one-time Google setup" : NEEDS_LABEL[e.needs] ?? "",
  }));
  rows.push({
    label: "Custom…",
    // Custom survives the filter because a custom REMOTE OAuth connector is fine here;
    // it's stdio and stored tokens that aren't. customSteps enforces that.
    blurb: hosted ? "Any https:// URL with browser sign-in." : "Any stdio command or http URL.",
    needsLabel: "",
  });
  return rows;
}

// ---------------------------------------------------------------------------
// The panel.
// ---------------------------------------------------------------------------
class ConnectPanel extends Container {
  private tui: TuiLike;
  private theme: ThemeLike;
  private control = makeMcpControl();
  private close: (r: ConnectResult) => void;

  private view: View = "list";
  private servers: RemoteMcpServer[] = [];
  private changed = false;
  private status = "";

  // list view
  private index = 0;
  // Name of the connector a first `d` has armed for removal; see removeSelected.
  private armedRemoval?: string;

  // catalog view
  private rows: CatalogRow[] = [];
  private filtered: CatalogRow[] = [];
  private catalogIndex = 0;
  private search = new Input();

  // form view
  private pending?: Pending;
  private stepIndex = 0;
  private answers: Record<string, string> = {};
  private field = new Input();
  private secret = new SecretField();

  private body = new Container();
  private footer = new Text("", 1, 0);
  private _focused = false;

  constructor(opts: { tui: TuiLike; theme: ThemeLike; close: (r: ConnectResult) => void }) {
    super();
    this.tui = opts.tui;
    this.theme = opts.theme;
    this.close = opts.close;

    this.addChild(this.body);
    this.addChild(new Spacer(1));
    this.addChild(this.footer);

    this.search.onSubmit = () => this.chooseCatalogRow();
    this.field.onSubmit = () => this.submitStep();

    this.reload();
  }

  get focused(): boolean {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
    this.search.focused = v && this.view === "catalog";
    this.field.focused = v && this.view === "form" && !this.currentStep()?.secret;
  }

  private reload(): void {
    try {
      // Sorted by name, not by however the config file happened to be written. The
      // list is a place you come back to — a row that moves because someone added a
      // connector from the phone is a row you'll toggle or delete by mistake.
      this.servers = this.control.list().sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      this.servers = [];
      this.status = `Couldn't read MCP config: ${(e as Error).message}`;
    }
    if (this.index >= this.servers.length) this.index = Math.max(0, this.servers.length - 1);
    this.refresh();
  }

  private currentStep(): Step | undefined {
    return this.pending?.steps[this.stepIndex];
  }

  // A step is asked only when its `when` predicate (if any) passes against the answers
  // collected so far. Navigation walks over the hidden ones in both directions, and
  // the position counter reports the VISIBLE steps so "2/3" doesn't count a question
  // the user will never see.
  private stepVisible(i: number): boolean {
    const step = this.pending?.steps[i];
    if (!step) return false;
    return step.when ? step.when(this.answers) : true;
  }

  private seekStep(from: number, dir: 1 | -1): number | undefined {
    const total = this.pending?.steps.length ?? 0;
    for (let i = from; i >= 0 && i < total; i += dir) {
      if (this.stepVisible(i)) return i;
    }
    return undefined;
  }

  private visiblePosition(): { at: number; of: number } {
    const total = this.pending?.steps.length ?? 0;
    let at = 0;
    let of = 0;
    for (let i = 0; i < total; i++) {
      if (!this.stepVisible(i)) continue;
      of++;
      if (i <= this.stepIndex) at = of;
    }
    return { at, of };
  }

  // -- rendering ------------------------------------------------------------

  private refresh(): void {
    const t = this.theme;
    this.body.clear();
    if (this.view === "list") this.renderList();
    else if (this.view === "catalog") this.renderCatalog();
    else this.renderForm();
    if (this.status) {
      this.body.addChild(new Spacer(1));
      this.body.addChild(new Text(t.fg("muted", `  ${this.status}`), 1, 0));
    }
    this.tui.requestRender();
  }

  // The one-line summary of a connector's readiness. This is the whole reason the
  // list exists: "saved" and "usable" are different states, and an http/OAuth server
  // that was never authorized fails only at call time otherwise.
  private statusOf(s: RemoteMcpServer): string {
    const t = this.theme;
    const missing = s.envKeys.filter((k) => !s.secretsSet.includes(k));
    if (missing.length > 0) return t.fg("warning", `⚠ needs ${missing.join(", ")}`);
    if (s.transport === "http" && s.oauth) {
      return t.fg("warning", `⚠ authorize: /mcp login ${s.name}`);
    }
    if (s.envKeys.length > 0) {
      return t.fg("success", "⚿ credentials set");
    }
    return t.fg("muted", s.argsPreview ?? s.url ?? "");
  }

  private renderList(): void {
    const t = this.theme;
    this.body.addChild(new Text(t.fg("accent", t.bold("Connect a service")), 1, 0));
    this.body.addChild(
      new Text(t.fg("muted", "MCP connectors on this machine — shared with the app and the harbor."), 1, 0),
    );
    this.body.addChild(new Spacer(1));

    if (this.servers.length === 0) {
      this.body.addChild(new Text(t.fg("muted", "  No connectors yet."), 1, 0));
    } else {
      const width = Math.max(...this.servers.map((s) => s.name.length));
      this.servers.forEach((s, i) => {
        const sel = i === this.index;
        const prefix = sel ? t.fg("accent", "→ ") : "  ";
        const dot = s.enabled ? t.fg("success", "●") : t.fg("muted", "○");
        const name = sel ? t.fg("accent", s.name.padEnd(width)) : t.fg("text", s.name.padEnd(width));
        const transport = t.fg("muted", s.transport.padEnd(5));
        this.body.addChild(new Text(`${prefix}${dot} ${name}  ${transport}  ${this.statusOf(s)}`, 1, 0));
      });
    }

    this.body.addChild(new Spacer(1));
    const addSel = this.index === this.servers.length;
    this.body.addChild(
      new Text(
        addSel ? t.fg("accent", "→ + Add a connector…") : t.fg("muted", "  + Add a connector…"),
        1,
        0,
      ),
    );
    this.footer.setText(
      t.fg("muted", "↑↓ move   space enable/disable   ⏎ edit   a add   d remove   esc done"),
    );
  }

  private renderCatalog(): void {
    const t = this.theme;
    this.body.addChild(new Text(t.fg("accent", t.bold("Add a connector")), 1, 0));
    // Say why the list is short before the user goes looking for GitHub. A filter with
    // no explanation reads as a missing connector, which is a support question.
    if (isHosted()) {
      this.body.addChild(
        new Text(t.fg("muted", "  Hosted agent — remote connectors with browser sign-in only."), 1, 0),
      );
    }
    this.body.addChild(new Spacer(1));
    this.body.addChild(this.search);
    this.body.addChild(new Spacer(1));

    if (this.filtered.length === 0) {
      this.body.addChild(new Text(t.fg("muted", "  No matches"), 1, 0));
    } else {
      const width = Math.max(...this.filtered.map((r) => r.label.length));
      const start = Math.max(
        0,
        Math.min(this.catalogIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE),
      );
      const end = Math.min(start + MAX_VISIBLE, this.filtered.length);
      for (let i = start; i < end; i++) {
        const row = this.filtered[i];
        const sel = i === this.catalogIndex;
        const prefix = sel ? t.fg("accent", "→ ") : "  ";
        const label = sel ? t.fg("accent", row.label.padEnd(width)) : t.fg("text", row.label.padEnd(width));
        const needs = row.needsLabel ? t.fg("muted", `  ${row.needsLabel}`) : "";
        this.body.addChild(new Text(`${prefix}${label}  ${t.fg("muted", row.blurb)}${needs}`, 1, 0));
      }
    }
    this.footer.setText(t.fg("muted", "↑↓ move   ⏎ choose   type to search   esc back"));
  }

  private renderForm(): void {
    const t = this.theme;
    const p = this.pending!;
    const step = this.currentStep()!;
    const pos = this.visiblePosition();
    const counter = pos.of > 1 ? `  ${pos.at}/${pos.of}` : "";
    this.body.addChild(new Text(t.fg("accent", t.bold(p.title)) + t.fg("muted", counter), 1, 0));
    this.body.addChild(new Spacer(1));
    this.body.addChild(new Text(`  ${t.fg("text", step.prompt)}`, 1, 0));
    if (step.hint) this.body.addChild(new Text(`  ${t.fg("muted", step.hint)}`, 1, 0));
    this.body.addChild(new Spacer(1));

    if (step.secret) {
      const shown = this.secret.display();
      this.body.addChild(
        new Text(`  ${shown || t.fg("muted", "(nothing typed yet)")}`, 1, 0),
      );
    } else {
      this.body.addChild(this.field);
    }

    this.footer.setText(
      t.fg(
        "muted",
        step.optional
          ? "⏎ next (blank to skip)   esc back"
          : "⏎ next   esc back",
      ),
    );
  }

  // -- actions --------------------------------------------------------------

  private openCatalog(): void {
    this.view = "catalog";
    this.rows = catalogRows();
    // Servers already configured are still listed — re-picking one is a legitimate
    // way to re-enter a rotated token, and save() merges rather than clobbers.
    this.filtered = this.rows;
    this.catalogIndex = 0;
    this.search.setValue("");
    this.search.focused = this._focused;
    this.field.focused = false;
    this.status = "";
    this.refresh();
  }

  private applySearch(): void {
    const q = this.search.getValue();
    this.filtered = q
      ? fuzzyFilter(this.rows, q, (r: CatalogRow) => `${r.label} ${r.blurb}`)
      : this.rows;
    this.catalogIndex = 0;
    this.refresh();
  }

  private chooseCatalogRow(): void {
    const row = this.filtered[this.catalogIndex];
    if (!row) return;
    const pending = row.entry
      ? pendingFromCatalog(
          row.entry,
          this.servers.some(
            (s) => isGoogleMcp(s.url) && [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET].every((k) => s.secretsSet.includes(k)),
          ),
        )
      : {
          title: "Custom connector",
          steps: customSteps(),
          origin: "catalog" as View,
          build: buildCustomDraft,
        };
    this.startForm(pending);
  }

  private startForm(pending: Pending): void {
    this.pending = pending;
    this.stepIndex = 0;
    this.answers = {};
    // Zero-step entries (Memory, Playwright, Linear) save on the spot — there is
    // nothing to ask, and making the user press enter through an empty form would
    // be ceremony rather than confirmation.
    if (pending.steps.length === 0) {
      this.save();
      return;
    }
    this.view = "form";
    this.loadStep();
  }

  private loadStep(): void {
    const step = this.currentStep()!;
    this.secret.value = "";
    this.field.setValue(step.initial ?? "");
    this.field.focused = this._focused && !step.secret;
    this.search.focused = false;
    this.refresh();
  }

  private submitStep(): void {
    const step = this.currentStep()!;
    const value = step.secret ? this.secret.value : this.field.getValue().trim();
    if (!value && !step.optional) {
      this.status = "That one's required.";
      this.refresh();
      return;
    }
    // Validate only what was actually typed: a blank optional answer means "skip", and
    // a rule about the shape of a value has nothing to say about its absence.
    const bad = value && step.validate ? step.validate(value) : undefined;
    if (bad) {
      this.status = bad;
      this.refresh();
      return;
    }
    this.answers[step.key] = value;
    this.status = "";
    const next = this.seekStep(this.stepIndex + 1, 1);
    if (next !== undefined) {
      this.stepIndex = next;
      this.loadStep();
      return;
    }
    this.save();
  }

  private save(): void {
    const p = this.pending!;
    let res: { ok: boolean; message?: string };
    try {
      res = this.control.save(p.build(this.answers));
    } catch (e) {
      res = { ok: false, message: (e as Error).message };
    }
    if (!res.ok) {
      // Stay in the form so the answers aren't lost to a fixable validation error.
      this.status = res.message ?? "Couldn't save that connector.";
      if (this.view === "form") this.refresh();
      else {
        this.view = "list";
        this.reload();
      }
      return;
    }
    this.changed = true;
    this.status = p.note ? `${res.message} ${p.note}` : (res.message ?? "Saved.");
    this.pending = undefined;
    this.view = "list";
    this.reload();
  }

  private toggleSelected(): void {
    const s = this.servers[this.index];
    if (!s) return;
    const res = this.control.setEnabled(s.name, !s.enabled);
    if (res.ok) this.changed = true;
    this.status = res.message ?? "";
    this.reload();
  }

  // Removal is the one irreversible action here — a deleted connector takes its
  // credential with it, and there is no undo. So `d` ARMS and a second `d` confirms,
  // rather than a single keystroke next to the navigation keys wiping a token you'd
  // have to go re-mint. Any other key (including moving the cursor) disarms.
  private removeSelected(): void {
    const s = this.servers[this.index];
    if (!s) return;
    if (this.armedRemoval !== s.name) {
      this.armedRemoval = s.name;
      this.status = `Press d again to remove "${s.name}"${
        s.secretsSet.length > 0 ? " and its stored credentials" : ""
      }.`;
      this.refresh();
      return;
    }
    this.armedRemoval = undefined;
    const res = this.control.remove(s.name);
    if (res.ok) this.changed = true;
    this.status = res.message ?? "";
    this.reload();
  }

  private editSelected(): void {
    const s = this.servers[this.index];
    if (!s) return;
    this.startForm({
      title: `Edit ${s.name}`,
      steps: customSteps(s),
      origin: "list",
      build: buildCustomDraft,
    });
  }

  // -- input ----------------------------------------------------------------

  handleInput(data: string): void {
    if (this.view === "list") return this.handleListInput(data);
    if (this.view === "catalog") return this.handleCatalogInput(data);
    return this.handleFormInput(data);
  }

  private handleListInput(data: string): void {
    const kb = getKeybindings();
    // The "+ Add a connector…" row sits one past the end of the server list.
    const last = this.servers.length;
    // Anything that isn't a second `d` cancels an armed removal — moving the cursor
    // must never leave a primed delete pointing at a different row.
    if (data !== "d" && data !== "x" && this.armedRemoval) {
      this.armedRemoval = undefined;
      this.status = "";
    }
    if (kb.matches(data, "tui.select.up")) {
      this.index = this.index === 0 ? last : this.index - 1;
      this.refresh();
    } else if (kb.matches(data, "tui.select.down")) {
      this.index = this.index === last ? 0 : this.index + 1;
      this.refresh();
    } else if (kb.matches(data, "tui.select.confirm")) {
      if (this.index === last) this.openCatalog();
      else this.editSelected();
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.close({
        changed: this.changed,
        message: this.changed ? this.status || "MCP connectors updated." : undefined,
      });
    } else if (data === " ") {
      if (this.index !== last) this.toggleSelected();
    } else if (data === "a" || data === "A") {
      this.openCatalog();
    } else if (data === "d" || data === "x") {
      if (this.index !== last) this.removeSelected();
    }
  }

  private handleCatalogInput(data: string): void {
    const kb = getKeybindings();
    if (kb.matches(data, "tui.select.up")) {
      if (!this.filtered.length) return;
      this.catalogIndex = this.catalogIndex === 0 ? this.filtered.length - 1 : this.catalogIndex - 1;
      this.refresh();
    } else if (kb.matches(data, "tui.select.down")) {
      if (!this.filtered.length) return;
      this.catalogIndex = this.catalogIndex === this.filtered.length - 1 ? 0 : this.catalogIndex + 1;
      this.refresh();
    } else if (kb.matches(data, "tui.select.confirm")) {
      this.chooseCatalogRow();
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.view = "list";
      this.search.focused = false;
      this.status = "";
      this.refresh();
    } else {
      this.search.handleInput(data);
      this.applySearch();
    }
  }

  private handleFormInput(data: string): void {
    const kb = getKeybindings();
    const step = this.currentStep()!;
    if (kb.matches(data, "tui.select.cancel")) {
      // Back a step, or out of the form entirely from the first one.
      const prev = this.stepIndex > 0 ? this.seekStep(this.stepIndex - 1, -1) : undefined;
      if (prev !== undefined) {
        this.stepIndex = prev;
        this.loadStep();
      } else {
        this.view = this.pending?.origin ?? "list";
        this.pending = undefined;
        this.status = "";
        this.field.focused = false;
        this.search.focused = this._focused && this.view === "catalog";
        this.refresh();
      }
      return;
    }
    if (kb.matches(data, "tui.select.confirm")) {
      this.submitStep();
      return;
    }
    if (step.secret) {
      this.secret.handleInput(data);
      this.refresh();
      return;
    }
    this.field.handleInput(data);
    this.refresh();
  }
}

// ---------------------------------------------------------------------------
// Extension entrypoint.
// ---------------------------------------------------------------------------
export default function privateerConnect(pi: {
  registerCommand?: (name: string, opts: unknown) => void;
}): void {
  if (typeof pi.registerCommand !== "function") return;
  // Before Pi's MCP support reads mcp.json at session_start: a file an older release
  // wrote in pi-mcp-adapter's format would otherwise lose every HTTP connector in it.
  migrateMcpProjection();

  pi.registerCommand("connect", {
    description: "Add, enable, or remove MCP connectors (GitHub, Notion, Linear, …)",
    handler: async (_args: string, ctx: any): Promise<void> => {
      const ui = ctx?.ui;
      if (!ui?.custom) {
        ui?.notify?.("/connect needs an interactive terminal.", "warning");
        return;
      }

      const result: ConnectResult | undefined = await ui.custom(
        (tui: TuiLike, theme: ThemeLike, _kb: unknown, close: (r?: ConnectResult) => void) =>
          new ConnectPanel({ tui, theme, close: (r) => close(r) }),
      );

      if (!result?.changed) return;
      // Reload so Pi's MCP support re-reads mcp.json in this session (its own docs:
      // "Run /reload after adding, removing, or changing a server outside the
      // session"). Without it the new connector only appears on the next launch,
      // which reads as "it didn't work".
      try {
        await ctx.reload?.();
      } catch {
        /* non-fatal — the config is written either way */
      }
      ui.notify?.(`${result.message ?? "MCP connectors updated."}  Check it with /mcp.`, "info");
    },
  });
}
