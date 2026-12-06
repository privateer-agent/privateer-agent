// The wire contract for CLI → app reads of the user's STORED files — their Library and
// their project files, cloud and device alike — shared by the modules that have to agree
// on it: RelayClient (sends the frame), RemoteBridge (correlates the reply), and the
// stored-file tools (validate before either runs).
//
// WHY A ROUND TRIP. The same reason chartOps.ts gives: every one of those files is
// ciphertext under keys only the app holds — the account master key for cloud rows, the
// device's local content key for on-device ones, which never leaves that device at all.
// The terminal holds neither, by design. So it asks the app, and the app — already signed
// in, already holding both keys, already owning the services that route each file to
// where it lives — answers with the text.
//
// WHY THE APP WRITES THE ANSWER. The app runs the same Files tools its own on-device agent
// uses (client/services/workspaceTools: search_files / read_file) and sends back their
// text. One implementation, so the rules can't drift between the two agents: zero-data-
// retention projects stay out, a read is capped, a PDF is refused rather than mangled,
// and where a file is kept is a label rather than a second set of tools. This module only
// carries the request there and the words back.
//
// SEALED TO THIS TERMINAL. Over the server relay a successful answer arrives only as
// `sealed`: the app seals { termId, id, result } to this terminal's key — the key the app
// pinned when it linked to this terminal — under its own HKDF label
// (STORED_FILES_SEAL_INFO). The relay forwards ciphertext it cannot open; the id and
// termId inside stop one answer being replayed as another's. A plaintext success over
// the relay is REFUSED, not shown (openStoredFilesFrame). A refusal (`ok: false`)
// carries no file content and may come plain. The desktop app's in-process path
// (desktop/src/main/ipcRelay.ts) never leaves the machine and does not come through here.
//
// READ-ONLY, on purpose. Writes already have their own round trips (save_to_library,
// save_cargo, the chart writes), each with its own wording for "may or may not have
// landed". A read has no such ambiguity, which is why a disconnect here is a plain
// failure the model can retry.
//
// PAGED, NOT CHUNKED. The app returns a read 12,000 characters at a time
// (READ_PAGE_CHARS) and a search 20 rows at a time (SEARCH_PAGE_ROWS); `offset` asks for
// the next page. That keeps every frame well under the relay's 256 KB, and — the reason
// for the sizes — keeps one result from riding in every later model call of the turn at
// full length.

export const STORED_FILE_OPS = ["search", "read"] as const;
export type StoredFileOp = (typeof STORED_FILE_OPS)[number];

/** Kinds the app's search understands. Mirrors KIND_FILTERS in workspaceTools/tools.ts. */
export const STORED_FILE_KINDS = ["document", "text", "pdf", "word", "spreadsheet", "image", "audio", "3d", "sprite"] as const;
export const STORED_FILE_SCOPES = ["any", "library", "projects"] as const;
export const STORED_FILE_WHERE = ["any", "cloud", "device"] as const;

/** Characters in a search query or a handle — anything longer is not one. */
export const MAX_QUERY = 200;
export const MAX_HANDLE = 600;

export type StoredFilesRequest =
  | {
      op: "search";
      query?: string;
      kind?: (typeof STORED_FILE_KINDS)[number];
      scope?: (typeof STORED_FILE_SCOPES)[number];
      project?: string;
      where?: (typeof STORED_FILE_WHERE)[number];
      /** Rows to skip — the next page of a long result. */
      offset?: number;
    }
  | { op: "read"; handle: string; /** Character to start at — the next page of a long file. */ offset?: number };

/** The app's answer: the Files tool's own text, or why it could not run at all. */
export type StoredFilesResult = { ok: true; text: string; isError: boolean } | { ok: false; reason: string };

/** A handle the app gave: `library:<ref>` or `project:<projectId>:<fileId>`. */
export function looksLikeHandle(v: string): boolean {
  if (!v || v.length > MAX_HANDLE) return false;
  if (v.startsWith("library:")) return v.length > "library:".length;
  return /^project:[^:\s]+:[^:\s]+$/.test(v);
}

/** A page offset from a model argument ("20" as often as 20); 0 when absent or nonsense. */
export function offsetArg(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : 0;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 10_000_000) : 0;
}

const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;

/**
 * Build a search request from the model's arguments, refusing values the app would
 * refuse anyway — said here, where the message can name the field, rather than after a
 * round trip.
 */
export function buildSearchRequest(params: Record<string, unknown>): StoredFilesRequest | { error: string } {
  const query = typeof params.query === "string" ? params.query.trim() : "";
  if (query.length > MAX_QUERY) return { error: `query is ${query.length} characters; keep it under ${MAX_QUERY} — a few words of the file name` };
  const req: StoredFilesRequest = { op: "search" };
  if (query) req.query = query;
  for (const [key, list] of [["kind", STORED_FILE_KINDS], ["scope", STORED_FILE_SCOPES], ["where", STORED_FILE_WHERE]] as const) {
    const raw = params[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const v = oneOf(list as readonly string[], raw);
    if (!v) return { error: `${key} must be one of ${list.join(", ")}` };
    (req as Record<string, unknown>)[key] = v;
  }
  const project = typeof params.project === "string" ? params.project.trim() : "";
  if (project) req.project = project.slice(0, MAX_QUERY);
  const offset = offsetArg(params.offset);
  if (offset) req.offset = offset;
  return req;
}

/**
 * Turn a `stored_files_result` frame from the relay into a result, opening the sealed
 * answer and checking it was sealed for THIS request on THIS terminal. `open` is
 * terminalUnseal's openJsonFromApp with the stored-files label (injected for tests).
 */
export function openStoredFilesFrame(
  frame: Record<string, unknown>,
  expect: { id: string; termId: string },
  open: (wire: string) => unknown,
): StoredFilesResult {
  if (typeof frame.sealed === "string") {
    let payload: Record<string, unknown>;
    try {
      payload = (open(frame.sealed) ?? {}) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "the app's answer could not be opened by this terminal — nothing was read; re-link this terminal from the app" };
    }
    if (payload.id !== expect.id || payload.termId !== expect.termId) {
      return { ok: false, reason: "the app's answer was sealed for a different request — it was discarded" };
    }
    return parseStoredFilesResult(payload.result);
  }
  const plain = parseStoredFilesResult(frame.result);
  if (plain.ok) {
    return { ok: false, reason: "the app sent file contents unsealed over the relay, so this terminal refused them — update the Privateer app" };
  }
  return plain;
}

/**
 * Re-type the app's answer rather than trust it: the id keys a pending tool call and the
 * text is quoted to the model. Anything malformed is a failure with a reason, never a
 * silent empty success.
 */
export function parseStoredFilesResult(raw: unknown): StoredFilesResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.ok === true && typeof r.text === "string") return { ok: true, text: r.text, isError: r.isError === true };
  if (r.ok === false) {
    return { ok: false, reason: typeof r.reason === "string" && r.reason ? r.reason : "the app refused without giving a reason" };
  }
  return { ok: false, reason: "the app sent an answer this terminal could not read" };
}
