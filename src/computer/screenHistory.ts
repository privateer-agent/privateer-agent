/**
 * Old screens out of the conversation.
 *
 * Every look at the screen used to stay in the session and be sent again with every later
 * model call: the twentieth step of a task carried twenty screenshots, nineteen of them of
 * a screen that no longer existed. Measured on a 1080p display that was 65 MB uploaded and
 * 210 pictures billed over twenty steps. Worse than slow: the old element lists are
 * numbered too, and `element: 14` from three steps ago is a different control now.
 *
 * So each request keeps the newest few and says where the rest were. Only the per-request
 * copy is rewritten (Pi's `context` event); the session keeps everything, so scrolling
 * back, exporting or resuming still shows it all.
 *
 * Called by extensions/privateer-vision.ts, first: a text-only model's describer must
 * never be asked about pictures that are about to be dropped.
 */

import { LIST_HEAD, OUTLINE_HEAD, SHOT_HEAD } from "./reading.ts";

/**
 * One of each display, at most this many. It used to be the last two of anything, to compare
 * before and after; what changed is said in words now (tools/computer.ts whatChanged), and
 * the second picture was half of every upload and read again by the model each step.
 */
export const KEEP_PICTURES = 2;
/** A text-only model's whole view of the screen, and small; one more than pictures. */
export const KEEP_OUTLINES = 3;

const TOOLS = new Set(["screen_capture", "computer_control"]);
/** The screen that rides with each thing the person says to Copilot (tools/computer.ts `glance`). */
export const GLANCE_TYPE = "copilot-screen";
const holdsScreen = (msg: any): boolean =>
  (msg?.role === "toolResult" && TOOLS.has(msg.toolName)) || (msg?.role === "custom" && msg.customType === GLANCE_TYPE);
export const GONE = "[An older view of the screen was here. Only the newest are kept; capture again if you need to look.]";

type Block = { type?: string; text?: string };

/** The rewritten messages, or undefined when there was nothing old to drop. */
export function trimScreenHistory(messages: any[]): any[] | undefined {
  const pictured = new Set<string>();
  let outlines = 0;
  const listed = new Set<string>();
  const drop = new Set<Block>();
  for (let m = messages.length - 1; m >= 0; m--) {
    const msg = messages[m];
    if (!holdsScreen(msg) || !Array.isArray(msg.content)) continue;
    let shotNote: Block | undefined;
    for (const b of msg.content as Block[]) {
      if (b?.type === "text" && b.text?.startsWith(SHOT_HEAD)) shotNote = b;
      else if (b?.type === "image") {
        const display = shotNote?.text?.slice(SHOT_HEAD.length).split(" ", 1)[0] ?? "";
        const old = pictured.has(display) || pictured.size >= KEEP_PICTURES;
        pictured.add(display);
        if (old) {
          drop.add(b);
          if (shotNote) drop.add(shotNote);
        }
      } else if (b?.type === "text" && b.text?.startsWith(OUTLINE_HEAD)) {
        if (++outlines > KEEP_OUTLINES) drop.add(b);
      } else if (b?.type === "text" && b.text?.startsWith(LIST_HEAD)) {
        // One list per display: only the newest numbers mean anything.
        const display = b.text.slice(LIST_HEAD.length).split(" ", 1)[0];
        if (listed.has(display)) drop.add(b);
        listed.add(display);
      }
    }
  }
  if (!drop.size) return undefined;
  return messages.map((msg) => {
    if (!holdsScreen(msg) || !Array.isArray(msg.content) || !msg.content.some((b: Block) => drop.has(b))) return msg;
    const lost = msg.content.some((b: Block) => drop.has(b) && (b.type === "image" || b.text?.startsWith(OUTLINE_HEAD)));
    const content = msg.content.filter((b: Block) => !drop.has(b));
    // Never an empty result: some providers refuse one.
    if (lost || !content.length) content.push({ type: "text", text: GONE });
    return { ...msg, content };
  });
}

/**
 * Each attached screen, as the model is sent it: a look it has already taken. The session
 * keeps the plain message; only the per-request copy is written this way.
 *
 * Sent as a message it read like part of the request, and Gemma 4 answered a numbered list
 * of controls with actions written out as text instead of calling the tool: 7 of 8 tries
 * (2026-12-16), against 0 of 3 like this. The default model was right either way.
 */
export function looksTaken(messages: any[]): any[] | undefined {
  if (!messages.some((m) => m?.role === "custom" && m.customType === GLANCE_TYPE)) return undefined;
  return messages.flatMap((m, i) => {
    if (m?.role !== "custom" || m.customType !== GLANCE_TYPE) return [m];
    const id = `look_${i}_${m.timestamp ?? 0}`;
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return [
      {
        role: "assistant",
        content: [{ type: "toolCall", id, name: "screen_capture", arguments: {} }],
        // No model wrote this, so it must never be taken for the current one's own words.
        api: "copilot", provider: "copilot", model: "copilot",
        usage: { ...none, totalTokens: 0, cost: { ...none, total: 0 } },
        stopReason: "toolUse",
        timestamp: m.timestamp,
      },
      { role: "toolResult", toolCallId: id, toolName: "screen_capture", content: m.content, isError: false, timestamp: m.timestamp },
    ];
  });
}
