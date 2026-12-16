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

/** Two, so the model can compare before and after. */
export const KEEP_PICTURES = 2;
/** A text-only model's whole view of the screen, and small; one more than pictures. */
export const KEEP_OUTLINES = 3;

const TOOLS = new Set(["screen_capture", "computer_control"]);
export const GONE = "[An older view of the screen was here. Only the newest are kept; capture again if you need to look.]";

type Block = { type?: string; text?: string };

/** The rewritten messages, or undefined when there was nothing old to drop. */
export function trimScreenHistory(messages: any[]): any[] | undefined {
  let pictures = 0;
  let outlines = 0;
  const listed = new Set<string>();
  const drop = new Set<Block>();
  for (let m = messages.length - 1; m >= 0; m--) {
    const msg = messages[m];
    if (msg?.role !== "toolResult" || !TOOLS.has(msg.toolName) || !Array.isArray(msg.content)) continue;
    let shotNote: Block | undefined;
    for (const b of msg.content as Block[]) {
      if (b?.type === "text" && b.text?.startsWith(SHOT_HEAD)) shotNote = b;
      else if (b?.type === "image") {
        if (++pictures > KEEP_PICTURES) {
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
    if (msg?.role !== "toolResult" || !Array.isArray(msg.content) || !msg.content.some((b: Block) => drop.has(b))) return msg;
    const lost = msg.content.some((b: Block) => drop.has(b) && (b.type === "image" || b.text?.startsWith(OUTLINE_HEAD)));
    const content = msg.content.filter((b: Block) => !drop.has(b));
    // Never an empty result: some providers refuse one.
    if (lost || !content.length) content.push({ type: "text", text: GONE });
    return { ...msg, content };
  });
}
