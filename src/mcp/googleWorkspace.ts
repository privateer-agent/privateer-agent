/**
 * Google's own MCP servers (gmailmcp.googleapis.com and friends).
 *
 * They differ from every other OAuth connector in two ways:
 *   • Google has no dynamic client registration, so the user brings an OAuth client
 *     (Google Cloud "Personal mode": their own account only, no app review). Its id and
 *     secret are stored in the entry's `env`, which every manager already treats as
 *     write-only secrets and seals over the relay. They never reach a process: this
 *     module turns them into Pi's `oauth` config.
 *   • `initialize` and `tools/list` answer without a sign-in, so nothing challenges us
 *     at connect time. The Pi patch in extensions/mcp/runtime.js covers that: a server
 *     with a fixed client id and no stored tokens is "needs sign-in", not connected.
 *
 * The client must be a "Desktop app": Google then accepts any loopback port as the
 * redirect and always issues a refresh token. A "Web application" client does neither.
 *
 * Google may ask for a confirmation of its own (MCP elicitation) before a sensitive call,
 * and the Pi patch puts it to the person. Don't count on it: a send_message to the user's
 * own address went straight out without one (2026-12-28). What guards sending, sharing and
 * deleting is our own gate, through googleApproval() below.
 */
const SCOPE = "https://www.googleapis.com/auth/";

/** What each server's sign-in asks for. Without this, Pi asks for everything the server lists. */
const SCOPES: Record<string, string[]> = {
  "gmailmcp.googleapis.com": ["gmail.readonly", "gmail.compose", "gmail.modify"],
  "calendarmcp.googleapis.com": [
    "calendar.calendarlist.readonly",
    "calendar.events.freebusy",
    "calendar.events.readonly",
    "calendar.events",
  ],
  "drivemcp.googleapis.com": ["drive.readonly", "drive.file"],
  "docsmcp.googleapis.com": ["documents"],
  "sheetsmcp.googleapis.com": ["spreadsheets"],
  "slidesmcp.googleapis.com": ["presentations"],
};

export const GOOGLE_CLIENT_ID = "GOOGLE_OAUTH_CLIENT_ID";
export const GOOGLE_CLIENT_SECRET = "GOOGLE_OAUTH_CLIENT_SECRET";

interface EntryLike {
  url?: string;
  env?: Record<string, string>;
}

function scopesFor(url: string | undefined): string[] | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && Object.hasOwn(SCOPES, u.hostname) ? SCOPES[u.hostname] : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this URL is one of Google's MCP servers. */
export function isGoogleMcp(url: string | undefined): boolean {
  return scopesFor(url) !== undefined;
}

/** The user's OAuth client for a Google server, with the scopes to ask for. */
export function googleOAuth(e: EntryLike): { clientId: string; clientSecret?: string; scope: string } | undefined {
  const scopes = scopesFor(e.url);
  const clientId = e.env?.[GOOGLE_CLIENT_ID]?.trim();
  if (!scopes || !clientId) return undefined;
  const clientSecret = e.env?.[GOOGLE_CLIENT_SECRET]?.trim();
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scope: scopes.map((s) => SCOPE + s).join(" "),
  };
}

/**
 * The OAuth client another Google connector already uses, so the keys are pasted once.
 * Both values come from the SAME entry: an id with another client's secret never works.
 */
export function savedGoogleClient(entries: Iterable<EntryLike>): Record<string, string> | undefined {
  for (const e of entries) {
    const id = e.env?.[GOOGLE_CLIENT_ID]?.trim();
    const secret = e.env?.[GOOGLE_CLIENT_SECRET]?.trim();
    if (isGoogleMcp(e.url) && id && secret) return { [GOOGLE_CLIENT_ID]: id, [GOOGLE_CLIENT_SECRET]: secret };
  }
  return undefined;
}

/** Calls that reach other people or can't be undone, and what the approval calls them. */
const ALWAYS_ASK: Record<string, string> = {
  send_message: "Send an email",
  reply: "Reply to an email",
  forward: "Forward an email",
  delete_event: "Delete a calendar event",
  share_file: "Share a Drive file",
  request_access: "Ask for access to a Drive file",
  add_comment_reply: "Reply to a comment on a Drive file",
};
const FIRST = ["to", "cc", "bcc", "subject"];
const LAST = ["htmlBody", "body"];

/**
 * How to ask about a Google call that must always reach a person, or undefined for one the
 * ordinary connector prompt covers. `server` is the connector's name as it appears in the
 * tool name, so a connector the user renamed to something else is asked about the ordinary way.
 *
 * Every argument is shown except attachment bytes. The text comes last, so that a long one,
 * cut on its way to the phone, never hides a recipient or an attachment; and `htmlBody`
 * before `body`, because where they differ it is the one the recipient sees.
 */
export function googleApproval(server: string, tool: string, input: Record<string, unknown>): { title: string; detail: string } | undefined {
  if (!/gmail|google/i.test(server) || !Object.hasOwn(ALWAYS_ASK, tool)) return undefined;
  const keys = [
    ...FIRST.filter((k) => k in input),
    ...Object.keys(input).filter((k) => !FIRST.includes(k) && !LAST.includes(k)),
    ...LAST.filter((k) => k in input),
  ];
  const lines = keys.map((k) => {
    const v = input[k];
    if (k === "attachments" && Array.isArray(v)) {
      return `attachments: ${v.map((a) => String((a as { filename?: unknown } | null)?.filename ?? "unnamed file")).join(", ")}`;
    }
    const plain = Array.isArray(v) && v.every((x) => typeof x === "string");
    const text = plain ? (v as string[]).join(", ") : typeof v === "string" ? v : JSON.stringify(v);
    return LAST.includes(k) ? `${k}:\n${text}` : `${k}: ${text}`;
  });
  if (input.draftId) lines.unshift("This sends a saved draft. Read it in Gmail first: its text isn't shown here.");
  return { title: ALWAYS_ASK[tool]!, detail: lines.join("\n") };
}
