// How big a file the agent may send to the app, and how fast.
//
// The app says what it takes (`fileMax`, with each prompt and each `file_want`): 50 MB on the
// desktop and web, less on a phone. An app that doesn't say is an older one, and its own cap
// is 10 MB. An app that does say also confirms chunks as they arrive (`file_got`), and the
// sender keeps only a few unconfirmed: a 50 MB file is 67 MB of frames, and pushed out in one
// go they hold up the keepalive pings behind them until the server drops the link, and pile
// up in the relay on the way.

/** An app that says nothing about its limit. */
export const FILE_MAX_DEFAULT = 10 * 1024 * 1024;
/** The most any app may ask for. */
export const FILE_MAX = 50 * 1024 * 1024;
/** Unconfirmed chunks on the way at once (~1.4 MB of frames). */
export const FILE_WINDOW = 8;
/** No chunk confirmed for this long: the app is not taking the file. */
export const FILE_STALL_MS = 30_000;

/** What the app said it takes, or undefined when it said nothing usable. */
export function readFileMax(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.min(Math.floor(v), FILE_MAX);
}
