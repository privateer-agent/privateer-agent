/**
 * Curated MCP connector catalog for the `/connect` TUI picker — the terminal's
 * counterpart to the app's quick-add grid (treeview/client/components/mcpCatalog.ts).
 * Kept in sync with that list by hand: it is small, changes rarely, and duplicating
 * eight entries is cheaper than making the agent depend on the client package.
 *
 * `needs` drives what the wizard asks for after you pick an entry:
 *   token — one prompt per env key (masked); `credUrl` is shown as "get one at …"
 *   path  — one prompt replacing the `fill` placeholder ARG (a folder, a DSN)
 *   oauth — nothing to type here; you authorize in a browser on THIS machine
 *   url   — one prompt to confirm the endpoint of a server already running HERE
 *   none  — runs locally with no credentials, save it as-is
 *
 * Keep this list conservative and correct: a broken command in the catalog is worse
 * than an omission — the user has no way to tell "this server is misconfigured" from
 * "MCP is broken". tests/mcpCatalog.test.ts enforces the structural invariants.
 */
import type { McpDraft, McpTransport } from "../remote/mcpControl.ts";

export type CatalogNeeds = "token" | "path" | "oauth" | "url" | "none";

export interface CatalogEntry {
  // Stable key for the picker; also the default server name written to config.
  id: string;
  name: string;
  label: string; // display name in the picker
  blurb: string; // one line, lowercase-ish, says what it gives the agent
  transport: McpTransport;
  command?: string; // stdio
  args?: string[]; // stdio
  env?: Record<string, string>; // env KEYS the user must fill (values are "")
  url?: string; // http
  oauth?: boolean; // http servers that negotiate OAuth
  needs: CatalogNeeds;
  // needs:"token" → the PRIMARY env key (others are still prompted for).
  // needs:"path"  → the placeholder ARG to replace with a real path/DSN.
  fill?: string;
  // Where to get the credential, shown as a hint in the form.
  credUrl?: string;
  /**
   * An HTTP server running on THIS MACHINE that needs no credential at all.
   *
   * A third shape alongside `oauth` and a stored bearer token, and it needs its own
   * flag rather than falling out of the URL: every other http entry here is a remote
   * service the user authorizes, so "must authenticate" is derived from
   * `transport === "http"` alone. That is false here — there is nothing to authorize
   * — so the flag is what makes draftFromCatalog emit `auth: "none"`, and the app
   * doesn't tell the user to sign in to something with no sign-in.
   *
   * Always pair with `hosted: false`: a hosted enclave has no route to the user's
   * loopback, and hostedCapable()'s derived rule keys on `oauth`, not on this.
   */
  localHttp?: boolean;
  /** Remote HTTP server that takes a pasted access token, sent as a bearer header. */
  tokenAuth?: boolean;
  /**
   * Where to learn how to TURN THE SERVER ON — deliberately not `credUrl`, which
   * means "get a credential here" and would be a lie for an entry that has none.
   */
  docsUrl?: string;
  // Can this connector run on a HOSTED (Harbor) agent? Leave unset to take the derived
  // answer from hostedCapable() below; set it explicitly only to say "no" to something
  // that would otherwise qualify.
  hosted?: boolean;
}

/**
 * Whether an entry can run on a hosted agent, as opposed to a local daemon/desktop.
 *
 * The rule is not a preference, it is the runtime: a Harbor tenant is `--read-only`,
 * `--cap-drop ALL`, has no `uv`/`uvx`/Python/browser, and its home is tmpfs wiped on
 * every suspend. A stdio entry would have to download and execute unmeasured
 * third-party code inside an attested enclave at runtime, which defeats the point of
 * the measurement; and a token-bearing entry would need a durable secret at rest,
 * which we decided against (Option B — see treeview/docs/HARBOR_CONNECTORS_PLAN.md §2).
 * What is left is remote HTTP + OAuth.
 *
 * The `/connect` picker filters on this (extensions/privateer-connect.ts →
 * catalogRows) rather than showing 21 options of which 16 cannot work. It shapes the
 * custom-connector form there too: no local command, no stored token.
 *
 * It does NOT gate mcpControl.save() — the app-over-relay path can still write a
 * connector this returns false for. Fixing that means teaching mcpControl about
 * hosted mode, which is a bigger change than a picker filter.
 */
export function hostedCapable(e: CatalogEntry): boolean {
  if (e.hosted !== undefined) return e.hosted;
  return e.transport === "http" && e.oauth === true;
}

// Google Cloud's "Personal mode": creates a Desktop app client for the user's own account
// and turns on the Workspace APIs, with no app review.
const GOOGLE_CLIENT_URL =
  "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";
const GOOGLE_GUIDE_URL = "https://developers.google.com/workspace/guides/configure-mcp-servers";

export const MCP_CATALOG: CatalogEntry[] = [
  // ── Google Workspace, first in the list (the user's own OAuth client, then browser sign-in) ────────
  // Google's own MCP servers. See googleWorkspace.ts for why they need a client id and
  // secret. `hosted: false`: the secret would have to rest on a hosted agent. One client serves all of them.
  {
    id: "gmail",
    name: "gmail",
    label: "Gmail",
    blurb: "Read, search, draft, and send email. Google sign-in.",
    transport: "http",
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    id: "google-calendar",
    name: "google-calendar",
    label: "Google Calendar",
    blurb: "Events and scheduling. Google sign-in.",
    transport: "http",
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    id: "google-drive",
    name: "google-drive",
    label: "Google Drive",
    blurb: "Files and folders in your Drive. Google sign-in.",
    transport: "http",
    url: "https://drivemcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    id: "google-docs",
    name: "google-docs",
    label: "Google Docs",
    blurb: "Read and edit your documents. Google sign-in.",
    transport: "http",
    url: "https://docsmcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    id: "google-sheets",
    name: "google-sheets",
    label: "Google Sheets",
    blurb: "Read and edit your spreadsheets. Google sign-in.",
    transport: "http",
    url: "https://sheetsmcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    id: "google-slides",
    name: "google-slides",
    label: "Google Slides",
    blurb: "Read and edit your presentations. Google sign-in.",
    transport: "http",
    url: "https://slidesmcp.googleapis.com/mcp/v1",
    env: { GOOGLE_OAUTH_CLIENT_ID: "", GOOGLE_OAUTH_CLIENT_SECRET: "" },
    oauth: true,
    hosted: false,
    needs: "token",
    fill: "GOOGLE_OAUTH_CLIENT_ID",
    credUrl: GOOGLE_CLIENT_URL,
    docsUrl: GOOGLE_GUIDE_URL,
  },
  {
    // Slack's own MCP server, with the person's own user token: it acts as them, so there
    // is no bot to invite to channels. Slack takes no client registration, and only
    // Marketplace or internal apps, so each person creates a small internal app; credUrl
    // opens Slack with it filled in (treeview server/data/slackAppManifest.js). Replaced
    // @modelcontextprotocol/server-slack (deprecated, bot token + team id) 2026-12-28.
    id: "slack",
    name: "slack",
    label: "Slack",
    blurb: "Search, read, and post messages as you.",
    transport: "http",
    url: "https://mcp.slack.com/mcp",
    tokenAuth: true,
    needs: "token",
    credUrl: "https://api.privateer.pro/setup/slack",
  },
  {
    id: "github",
    name: "github",
    label: "GitHub",
    blurb: "Repos, issues, and pull requests.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: "" },
    needs: "token",
    fill: "GITHUB_PERSONAL_ACCESS_TOKEN",
    credUrl: "https://github.com/settings/tokens",
  },
  {
    id: "filesystem",
    name: "filesystem",
    label: "Filesystem",
    blurb: "Read and write files in a folder you pick.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/folder"],
    needs: "path",
    fill: "/path/to/folder",
  },
  {
    // The vault is a folder of Markdown, so this works on the files directly: no
    // Obsidian plugin, no API key, and Obsidian need not be open. The alternative is
    // the Local REST API plugin's own MCP server, which needs all three, plus a
    // self-signed certificate to trust.
    //
    // MCPVault (MIT) rather than the plain filesystem server because it understands
    // frontmatter, tags and wiki links, and refuses `.obsidian`, dotfiles and paths
    // outside the vault. PINNED, unlike the vendors' own servers here: it is one
    // maintainer's package with write access to private notes, so a new release
    // reaches people only after we have looked at it.
    id: "obsidian",
    name: "obsidian",
    label: "Obsidian",
    blurb: "Read, search, and write notes in your vault.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@bitbonsai/mcpvault@0.20.0", "/path/to/vault"],
    needs: "path",
    fill: "/path/to/vault",
  },
  {
    id: "notion",
    name: "notion",
    label: "Notion",
    blurb: "Pages, databases, and blocks.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@notionhq/notion-mcp-server"],
    env: { NOTION_TOKEN: "" },
    needs: "token",
    fill: "NOTION_TOKEN",
    credUrl: "https://www.notion.so/my-integrations",
  },
  {
    id: "linear",
    name: "linear",
    label: "Linear",
    blurb: "Issues and projects. Sign in via browser.",
    transport: "http",
    // /sse is GONE — it 404s on both GET and POST (checked 2026-07-31). Linear moved
    // to the Streamable HTTP endpoint; the old URL silently failed for anyone who
    // added Linear from this picker. Mirrored from the client copy on 2026-08-06.
    url: "https://mcp.linear.app/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "postgres",
    name: "postgres",
    label: "PostgreSQL",
    blurb: "Query a Postgres database (read-only).",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"],
    needs: "path",
    fill: "postgresql://localhost/mydb",
  },
  {
    id: "playwright",
    name: "playwright",
    label: "Browser (Playwright)",
    blurb: "Drive a real browser to fetch and click.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    needs: "none",
  },
  {
    id: "memory",
    name: "memory",
    label: "Memory",
    blurb: "A local knowledge-graph scratchpad.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    needs: "none",
  },

  // ── Remote, browser-authorized (OAuth) ──────────────────────────────────────
  {
    id: "sentry",
    name: "sentry",
    label: "Sentry",
    blurb: "Errors, issues, and releases. Sign in via browser.",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "atlassian",
    name: "atlassian",
    label: "Jira & Confluence",
    blurb: "Atlassian issues and pages. Sign in via browser.",
    transport: "http",
    // Streamable HTTP; /v1/sse is the legacy SSE endpoint, which Pi does not speak.
    url: "https://mcp.atlassian.com/v1/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "stripe",
    name: "stripe",
    label: "Stripe",
    blurb: "Payments, customers, and invoices. Sign in via browser.",
    transport: "http",
    url: "https://mcp.stripe.com",
    oauth: true,
    needs: "oauth",
  },

  // ── More remote OAuth servers (added 2026-10-20) ───────────────────────────
  // Mirrors the block of the same name in treeview client/components/mcpCatalog.ts,
  // minus the rows whose registration refuses a loopback redirect (Calendly). Each
  // was probed on 2026-10-20: initialize → 401, OAuth discovery, and a dynamic
  // client registration with http://127.0.0.1:<port>/callback. A full consent →
  // tools/list round trip has not been run.
  {
    // Distinct id from the stdio `notion` entry: the two coexist, and this one
    // needs no integration token.
    id: "notion-remote",
    name: "notion-remote",
    label: "Notion",
    blurb: "Pages, databases, and search. Sign in via browser.",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "supabase-remote",
    name: "supabase-remote",
    label: "Supabase",
    blurb: "Projects, tables, and SQL. Sign in via browser.",
    transport: "http",
    url: "https://mcp.supabase.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "gitlab",
    name: "gitlab",
    label: "GitLab",
    blurb: "Projects, issues, and merge requests. Sign in via browser.",
    transport: "http",
    url: "https://gitlab.com/api/v4/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "vercel",
    name: "vercel",
    label: "Vercel",
    blurb: "Deployments, logs, and projects. Sign in via browser.",
    transport: "http",
    url: "https://mcp.vercel.com/",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "netlify",
    name: "netlify",
    label: "Netlify",
    blurb: "Sites, deploys, and forms. Sign in via browser.",
    transport: "http",
    url: "https://netlify-mcp.netlify.app/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "cloudflare",
    name: "cloudflare",
    label: "Cloudflare",
    blurb: "Your whole Cloudflare account through its API. Sign in via browser.",
    transport: "http",
    url: "https://mcp.cloudflare.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "cloudflare-workers",
    name: "cloudflare-workers",
    label: "Cloudflare Workers",
    blurb: "Workers, KV, R2, and D1. Sign in via browser.",
    transport: "http",
    url: "https://bindings.mcp.cloudflare.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "cloudflare-observability",
    name: "cloudflare-observability",
    label: "Cloudflare Observability",
    blurb: "Worker logs and analytics. Sign in via browser.",
    transport: "http",
    url: "https://observability.mcp.cloudflare.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "neon",
    name: "neon",
    label: "Neon",
    blurb: "Serverless Postgres projects, branches, and SQL. Sign in via browser.",
    transport: "http",
    url: "https://mcp.neon.tech/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "prisma",
    name: "prisma",
    label: "Prisma Postgres",
    blurb: "Databases, migrations, and queries. Sign in via browser.",
    transport: "http",
    url: "https://mcp.prisma.io/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "instantdb",
    name: "instantdb",
    label: "InstantDB",
    blurb: "Apps, schemas, and data. Sign in via browser.",
    transport: "http",
    url: "https://mcp.instantdb.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "buildkite",
    name: "buildkite",
    label: "Buildkite",
    blurb: "Pipelines, builds, and jobs. Sign in via browser.",
    transport: "http",
    url: "https://mcp.buildkite.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "grafana",
    name: "grafana",
    label: "Grafana",
    blurb: "Dashboards, metrics, and alerts. Sign in via browser.",
    transport: "http",
    url: "https://mcp.grafana.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "honeycomb",
    name: "honeycomb",
    label: "Honeycomb",
    blurb: "Traces, queries, and SLOs. Sign in via browser.",
    transport: "http",
    url: "https://mcp.honeycomb.io/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "posthog",
    name: "posthog",
    label: "PostHog",
    blurb: "Product analytics, flags, and errors. Sign in via browser.",
    transport: "http",
    url: "https://mcp.posthog.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "amplitude",
    name: "amplitude",
    label: "Amplitude",
    blurb: "Charts, cohorts, and experiments. Sign in via browser.",
    transport: "http",
    url: "https://mcp.amplitude.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "mixpanel",
    name: "mixpanel",
    label: "Mixpanel",
    blurb: "Events, funnels, and reports. Sign in via browser.",
    transport: "http",
    url: "https://mcp.mixpanel.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "semgrep",
    name: "semgrep",
    label: "Semgrep",
    blurb: "Scan code for security issues. Sign in via browser.",
    transport: "http",
    url: "https://mcp.semgrep.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "port",
    name: "port",
    label: "Port",
    blurb: "Your software catalog and developer portal. Sign in via browser.",
    transport: "http",
    url: "https://mcp.port.io/v1",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "stytch",
    name: "stytch",
    label: "Stytch",
    blurb: "Auth projects, users, and settings. Sign in via browser.",
    transport: "http",
    url: "https://mcp.stytch.dev/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "globalping",
    name: "globalping",
    label: "Globalping",
    blurb: "Ping, traceroute, and DNS from probes worldwide. Sign in via browser.",
    transport: "http",
    url: "https://mcp.globalping.dev/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "apify",
    name: "apify",
    label: "Apify",
    blurb: "Run scrapers and actors. Sign in via browser.",
    transport: "http",
    url: "https://mcp.apify.com",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "parallel-search",
    name: "parallel-search",
    label: "Parallel Search",
    blurb: "Web search built for agents. Sign in via browser.",
    transport: "http",
    url: "https://search-mcp.parallel.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "clickup",
    name: "clickup",
    label: "ClickUp",
    blurb: "Tasks, docs, and spaces. Sign in via browser.",
    transport: "http",
    url: "https://mcp.clickup.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "monday",
    name: "monday",
    label: "monday.com",
    blurb: "Boards, items, and updates. Sign in via browser.",
    transport: "http",
    url: "https://mcp.monday.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "todoist",
    name: "todoist",
    label: "Todoist",
    blurb: "Tasks, projects, and due dates. Sign in via browser.",
    transport: "http",
    url: "https://ai.todoist.net/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "airtable",
    name: "airtable",
    label: "Airtable",
    blurb: "Bases, tables, and records. Sign in via browser.",
    transport: "http",
    url: "https://mcp.airtable.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "miro",
    name: "miro",
    label: "Miro",
    blurb: "Boards, sticky notes, and diagrams. Sign in via browser.",
    transport: "http",
    url: "https://mcp.miro.com/",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "canva",
    name: "canva",
    label: "Canva",
    blurb: "Find, create, and export designs. Sign in via browser.",
    transport: "http",
    url: "https://mcp.canva.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "webflow",
    name: "webflow",
    label: "Webflow",
    blurb: "Sites, pages, and CMS collections. Sign in via browser.",
    transport: "http",
    url: "https://mcp.webflow.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "wix",
    name: "wix",
    label: "Wix",
    blurb: "Sites, stores, and bookings. Sign in via browser.",
    transport: "http",
    url: "https://mcp.wix.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "cloudinary",
    name: "cloudinary",
    label: "Cloudinary",
    blurb: "Upload, search, and transform media assets. Sign in via browser.",
    transport: "http",
    url: "https://asset-management.mcp.cloudinary.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "attio",
    name: "attio",
    label: "Attio",
    blurb: "CRM records, lists, and notes. Sign in via browser.",
    transport: "http",
    url: "https://mcp.attio.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "intercom",
    name: "intercom",
    label: "Intercom",
    blurb: "Conversations, contacts, and tickets. Sign in via browser.",
    transport: "http",
    url: "https://mcp.intercom.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "zapier",
    name: "zapier",
    label: "Zapier",
    blurb: "Run actions across thousands of apps. Sign in via browser.",
    transport: "http",
    url: "https://mcp.zapier.com/api/mcp/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "paypal",
    name: "paypal",
    label: "PayPal",
    blurb: "Invoices, orders, and transactions. Sign in via browser.",
    transport: "http",
    url: "https://mcp.paypal.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "square",
    name: "square",
    label: "Square",
    blurb: "Payments, catalog, and orders. Sign in via browser.",
    transport: "http",
    url: "https://mcp.squareup.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "ramp",
    name: "ramp",
    label: "Ramp",
    blurb: "Spend, cards, and reimbursements. Sign in via browser.",
    transport: "http",
    url: "https://ramp-mcp-remote.ramp.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "morningstar",
    name: "morningstar",
    label: "Morningstar",
    blurb: "Fund and stock research data. Sign in via browser.",
    transport: "http",
    url: "https://mcp.morningstar.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "thoughtspot",
    name: "thoughtspot",
    label: "ThoughtSpot",
    blurb: "Ask questions of your analytics data. Sign in via browser.",
    transport: "http",
    url: "https://agent.thoughtspot.app/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "jam",
    name: "jam",
    label: "Jam",
    blurb: "Bug reports with recordings and logs. Sign in via browser.",
    transport: "http",
    url: "https://mcp.jam.dev/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "granola",
    name: "granola",
    label: "Granola",
    blurb: "Your meeting notes. Sign in via browser.",
    transport: "http",
    url: "https://mcp.granola.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "fathom",
    name: "fathom",
    label: "Fathom",
    blurb: "Meeting recordings, transcripts, and summaries. Sign in via browser.",
    transport: "http",
    url: "https://api.fathom.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "fireflies",
    name: "fireflies",
    label: "Fireflies.ai",
    blurb: "Meeting transcripts and summaries. Sign in via browser.",
    transport: "http",
    url: "https://api.fireflies.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "otter",
    name: "otter",
    label: "Otter.ai",
    blurb: "Meeting transcripts and notes. Sign in via browser.",
    transport: "http",
    url: "https://mcp.otter.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "read-ai",
    name: "read-ai",
    label: "Read AI",
    blurb: "Meeting reports and recaps. Sign in via browser.",
    transport: "http",
    url: "https://api.read.ai/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "tldv",
    name: "tldv",
    label: "tl;dv",
    blurb: "Meeting recordings and highlights. Sign in via browser.",
    transport: "http",
    url: "https://mcp.tldv.io/mcp",
    oauth: true,
    needs: "oauth",
  },

  // ── Popular additions (2026-12-28) ─────────────────────────────────────────
  // Mirrors the block of the same name in treeview client/components/mcpCatalog.ts,
  // which says how each was checked and why Asana is gone.
  {
    id: "context7",
    name: "context7",
    label: "Context7",
    blurb: "Up-to-date docs for code libraries. Sign in via browser.",
    transport: "http",
    url: "https://mcp.context7.com/mcp/oauth",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "exa",
    name: "exa",
    label: "Exa",
    blurb: "Web search and page contents for agents. Sign in via browser.",
    transport: "http",
    url: "https://mcp.exa.ai/mcp/oauth",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "tavily",
    name: "tavily",
    label: "Tavily",
    blurb: "Web search, page extraction, and crawling. Sign in via browser.",
    transport: "http",
    url: "https://mcp.tavily.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "firecrawl",
    name: "firecrawl",
    label: "Firecrawl",
    blurb: "Read, crawl, and search websites. Sign in via browser.",
    transport: "http",
    url: "https://mcp.firecrawl.dev/v2/mcp-oauth",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "huggingface",
    name: "huggingface",
    label: "Hugging Face",
    blurb: "Models, datasets, Spaces, and papers. Sign in via browser.",
    transport: "http",
    url: "https://huggingface.co/mcp?login",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "consensus",
    name: "consensus",
    label: "Consensus",
    blurb: "Search peer-reviewed research papers. Sign in via browser.",
    transport: "http",
    url: "https://mcp.consensus.app/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "readwise",
    name: "readwise",
    label: "Readwise",
    blurb: "Your saved highlights and reading list. Sign in via browser.",
    transport: "http",
    url: "https://mcp2.readwise.io/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "resend",
    name: "resend",
    label: "Resend",
    blurb: "Send email and manage domains and contacts. Sign in via browser.",
    transport: "http",
    url: "https://mcp.resend.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "dropbox",
    name: "dropbox",
    label: "Dropbox",
    blurb: "Find and work with your files. Sign in via browser.",
    transport: "http",
    url: "https://mcp.dropbox.com/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "gamma",
    name: "gamma",
    label: "Gamma",
    blurb: "Make presentations, documents, and web pages. Sign in via browser.",
    transport: "http",
    url: "https://mcp.gamma.app/mcp",
    oauth: true,
    needs: "oauth",
  },
  {
    id: "buffer",
    name: "buffer",
    label: "Buffer",
    blurb: "Draft and schedule social posts. Sign in via browser.",
    transport: "http",
    url: "https://mcp.buffer.com/mcp",
    oauth: true,
    needs: "oauth",
  },

  // ── Local, token-authorized ─────────────────────────────────────────────────
  {
    id: "brave-search",
    name: "brave-search",
    label: "Brave Search",
    blurb: "Web and local search results.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-brave-search"],
    env: { BRAVE_API_KEY: "" },
    needs: "token",
    fill: "BRAVE_API_KEY",
    credUrl: "https://brave.com/search/api/",
  },
  {
    id: "google-maps",
    name: "google-maps",
    label: "Google Maps",
    blurb: "Places, directions, and geocoding.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-google-maps"],
    env: { GOOGLE_MAPS_API_KEY: "" },
    needs: "token",
    fill: "GOOGLE_MAPS_API_KEY",
    credUrl: "https://console.cloud.google.com/google/maps-apis/credentials",
  },
  {
    id: "supabase",
    name: "supabase",
    label: "Supabase",
    blurb: "Query and manage your Supabase project.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@supabase/mcp-server-supabase@latest"],
    env: { SUPABASE_ACCESS_TOKEN: "" },
    needs: "token",
    fill: "SUPABASE_ACCESS_TOKEN",
    credUrl: "https://supabase.com/dashboard/account/tokens",
  },
  {
    id: "figma",
    name: "figma",
    label: "Figma",
    blurb: "Read designs, frames, and components.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "figma-developer-mcp", "--stdio"],
    env: { FIGMA_API_KEY: "" },
    needs: "token",
    fill: "FIGMA_API_KEY",
    credUrl: "https://www.figma.com/developers/api#access-tokens",
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    label: "Sequential Thinking",
    blurb: "A step-by-step reasoning scratchpad.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    needs: "none",
  },

  // ── Local apps that host their own MCP server ───────────────────────────────
  // http, but on 127.0.0.1: nothing to install, nothing to authorize, nothing
  // leaving the machine. See `localHttp` on CatalogEntry for why that needs a flag.
  {
    // Unreal Engine 5.8 embeds an MCP server in the EDITOR PROCESS (plugin
    // `ModelContextProtocol`, surfaced as "Unreal MCP"; the tools come from the
    // "All Toolsets" plugin, which has to be enabled too). Three facts shape this:
    //
    //  1. NO AUTHENTICATION, of any kind. Hence localHttp + auth:"none".
    //  2. LOOPBACK ONLY. It binds per [HTTPServer.Listeners] DefaultBindAddress
    //     (default `localhost`) AND rejects non-loopback `Origin` headers — so the
    //     agent has to be on the same machine as the editor. True for this CLI and
    //     for the desktop app; not true for a hosted agent, hence hosted: false.
    //  3. IT IS ONLY UP WHILE THE EDITOR IS. A connector that fails here usually
    //     means "Unreal isn't running", not "this is misconfigured".
    //
    // The port and path are editable in Editor Preferences → Model Context
    // Protocol, so `needs: "url"`: the one setup step is confirming the endpoint
    // rather than pasting a secret. `ModelContextProtocol.GenerateClientConfig` in
    // the UE console prints the URL the editor is actually serving.
    id: "unreal",
    name: "unreal",
    label: "Unreal Engine",
    blurb: "Drive the Unreal Editor: actors, lighting, materials, tests.",
    transport: "http",
    url: "http://127.0.0.1:8000/mcp",
    localHttp: true,
    needs: "url",
    hosted: false,
    docsUrl: "https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor",
  },
  {
    // Godot ships no MCP server of its own. This is the "Godot MCP Native" editor
    // plugin (MIT, Godot Asset Library) — chosen because it serves streamable HTTP
    // from INSIDE the editor process, which is the same shape as the Unreal entry
    // above and needs nothing installed on the machine outside Godot itself.
    //
    // Deliberately NOT one of the npx-launched Godot servers: those shell out to the
    // `godot` BINARY headlessly (a second, non-interactive copy of the project rather
    // than the editor the user is looking at), and every one of them is configured by
    // a GODOT_PATH env var — a filesystem path, which is neither a token nor a
    // placeholder arg, so this catalog has no `needs` that could ask for it honestly.
    //
    // Two things differ from Unreal, and they are the only two:
    //  1. THE PLUGIN IS NOT PART OF THE ENGINE. Install "Godot MCP Native" from the
    //     Asset Library and enable it in Project → Project Settings → Plugins. Until
    //     that is done the port is simply closed, which looks identical to "Godot is
    //     not running" — so the setup guide below matters more here than it does for
    //     Unreal, where the plugin ships with 5.8.
    //  2. ITS BIND ADDRESS IS NOT DOCUMENTED UPSTREAM. Unreal's is (loopback, plus an
    //     Origin check); this one's is not, so the honest claim is only that WE dial
    //     127.0.0.1 — never that the editor cannot be reached from the LAN. Its own
    //     `auth_enabled` is off by default (user://mcp_settings.cfg), which is the
    //     knob to turn on when the machine sits on a network you don't trust.
    //
    // Everything else matches Unreal: nothing to authorize on the wire we use (hence
    // localHttp + auth:"none"), it answers only while the editor is open, and the port
    // is editable (`http_port`) — hence needs:"url", confirm the endpoint.
    id: "godot",
    name: "godot",
    label: "Godot Engine",
    blurb: "Drive the Godot editor: scenes, nodes, scripts, resources.",
    transport: "http",
    url: "http://127.0.0.1:9080/mcp",
    localHttp: true,
    needs: "url",
    // Same reason as Unreal: hostedCapable() derives its answer from `oauth`, so
    // http-with-no-auth would otherwise read as hostable. An enclave cannot reach a
    // loopback port on the user's desk.
    hosted: false,
    docsUrl: "https://github.com/yurineko73/Godot-MCP-Native",
  },
];

export function catalogEntry(id: string): CatalogEntry | undefined {
  return MCP_CATALOG.find((e) => e.id === id);
}

// The env keys the wizard prompts for, primary (`fill`) first so the token you
// actually care about is asked for before the incidentals (Slack's TEAM_ID).
export function promptOrder(e: CatalogEntry): string[] {
  const keys = Object.keys(e.env ?? {});
  if (!e.fill || !keys.includes(e.fill)) return keys;
  return [e.fill, ...keys.filter((k) => k !== e.fill)];
}

// Build the draft mcpControl.save() persists, from a catalog entry plus whatever the
// user typed. PURE — the whole reason this lives outside the TUI component.
//
//   input.env  — env VALUES by key. An empty/omitted value is passed through as ""
//                and mcpControl treats that as "clear this key" — so a skipped
//                optional credential is simply absent, never a bogus empty one.
//   input.fill — the real path/DSN replacing the placeholder ARG (needs:"path").
//   input.url  — the endpoint the user confirmed (needs:"url"); blank keeps the
//                catalog default, so a straight <enter> is the documented port.
export function draftFromCatalog(
  e: CatalogEntry,
  input: { env?: Record<string, string>; fill?: string; url?: string; token?: string } = {},
): McpDraft {
  const draft: McpDraft = { name: e.name, transport: e.transport };

  if (e.transport === "stdio") {
    draft.command = e.command;
    // Replace the placeholder ARG in place (not by index) so reordering the catalog's
    // args can never silently overwrite the wrong one.
    const filled = input.fill?.trim();
    draft.args = (e.args ?? []).map((a) => (e.fill && a === e.fill && filled ? filled : a));
  } else {
    draft.url = input.url?.trim() || e.url;
    // Emit our `auth` vocabulary rather than the legacy boolean. A localHttp entry
    // authenticates to nothing — saying "oauth" there would put a sign-in prompt in
    // front of a server that has no sign-in.
    draft.auth = e.localHttp ? "none" : e.tokenAuth ? "bearer" : (e.oauth ?? true) ? "oauth" : "none";
    if (e.tokenAuth && input.token?.trim()) draft.bearerToken = input.token.trim();
  }

  const keys = Object.keys(e.env ?? {});
  if (keys.length > 0) {
    const env: Record<string, string> = {};
    for (const k of keys) env[k] = input.env?.[k] ?? "";
    draft.env = env;
  }
  return draft;
}
