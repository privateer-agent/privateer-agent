/**
 * Which screens the model is sent, with each request.
 *
 * Every look at the screen used to stay in the session and be sent again with every later
 * model call: the twentieth step of a task carried twenty screenshots. Measured on a 1080p
 * display that was 65 MB uploaded and 210 pictures billed over twenty steps. Worse than
 * slow: the old element lists are numbered too, and `element: 14` from three steps ago is a
 * different control now.
 *
 * Then only the newest was sent, and that was too little: with nothing to compare, the
 * model couldn't tell what its last step had done (2026-12-20). So now the newest of each
 * display goes whole, and so does the one before it; those before that go small. All stand
 * in their places between the steps, so how one screen led to the next can be followed.
 * Measured with the default model on a change only the picture shows (one seat of 28 turning
 * red): right 12 times in 12 with the last two whole, 4 in 12 with the older of them small.
 *
 * The session itself holds no pictures, only their numbers (screenMemory.ts). They are put
 * in here, in the per-request copy (Pi's `context` event), and nowhere else.
 *
 * Called by extensions/privateer-vision.ts, first: a text-only model's describer must
 * never be asked about pictures that are about to be dropped.
 */

import { LIST_HEAD, OUTLINE_HEAD, SHOT_HEAD } from "./reading.ts";
import { keptScreen, unmark } from "./screenMemory.ts";

/** Whole pictures: the newest of each display, at most this many. */
export const KEEP_PICTURES = 2;
/**
 * Earlier screens, small: never fewer than the first (once there are that many) nor more
 * than the second. They are let go several at a time, because every change this far back
 * makes the provider read again everything after it.
 */
export const KEEP_EARLIER = [4, 7] as const;
/** For a text-only model each is a description already made, and a long one. */
const KEEP_DESCRIBED = 2;
/** A text-only model's whole view of the screen, and small; one more than pictures. */
export const KEEP_OUTLINES = 3;

const TOOLS = new Set(["screen_capture", "computer_control"]);
/** The screen that rides with each thing the person says to Copilot (tools/computer.ts `glance`). */
export const GLANCE_TYPE = "copilot-screen";
/** A picture taken between two steps of one call (tools/computer.ts `glimpse`). */
export const WAY_HEAD = "On the way, about when step ";
const holdsScreen = (msg: any): boolean =>
  (msg?.role === "toolResult" && TOOLS.has(msg.toolName)) || (msg?.role === "custom" && msg.customType === GLANCE_TYPE);
export const GONE = "[An older view of the screen was here. Only the newest are kept; capture again if you need to look.]";
const COMPARE = "Smaller, and only to compare with the newest: never aim by it.";

type Block = { type?: string; text?: string; data?: string; mimeType?: string };

const earlierToKeep = (n: number): number => {
  const [least, most] = KEEP_EARLIER;
  return n <= most ? n : least + ((n - least) % (most - least + 1));
};

/**
 * The messages with their pictures put in and what is too old left out, or undefined when
 * there was nothing to do. `describe`: the model can't see, and has each put into words.
 */
export function trimScreenHistory(messages: any[], { describe = false } = {}): any[] | undefined {
  const pictured = new Set<string>();
  const before = new Set<string>();
  const listed = new Set<string>();
  let outlines = 0;
  /** What each block becomes; nothing, when it is dropped. */
  const now = new Map<Block, Block[]>();
  const earlier: Array<{ note: Block; text: string; image?: Block }> = [];
  for (let m = messages.length - 1; m >= 0; m--) {
    const msg = messages[m];
    if (!holdsScreen(msg) || !Array.isArray(msg.content)) continue;
    const blocks = msg.content as Block[];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b?.type !== "text" || !b.text) continue;
      const way = b.text.startsWith(WAY_HEAD);
      if (way || b.text.startsWith(SHOT_HEAD)) {
        const { note, id } = unmark(b.text);
        // A conversation from before the pictures moved out has them right after the note.
        const old = !id && blocks[i + 1]?.type === "image" ? blocks[i + 1] : undefined;
        const kept = keptScreen(id);
        const whole: Block | undefined = old ?? (kept && { type: "image", data: kept.data, mimeType: kept.mimeType });
        const display = way ? "" : note.slice(SHOT_HEAD.length).split(" ", 1)[0];
        if (way || pictured.has(display) || pictured.size >= KEEP_PICTURES) {
          const small: Block | undefined = describe ? whole : kept?.small && { type: "image", ...kept.small };
          if (old) now.set(old, []);
          // The one just before goes whole: what only a picture shows (a seat that turned red)
          // is missed when one of the two is small.
          const last = !way && !describe && !!small && !before.has(display);
          if (!way) before.add(display);
          earlier.push({
            note: b,
            text: way ? `${note} ${COMPARE}` : last ? `The screen of display ${display} just before the newest. Only to compare with it: never aim by it.` : `An earlier screen of display ${display}. ${COMPARE}`,
            image: last ? whole : small,
          });
        } else {
          pictured.add(display);
          if (!old) now.set(b, whole ? [{ type: "text", text: note }, whole] : []);
        }
      } else if (b.text.startsWith(OUTLINE_HEAD)) {
        if (++outlines > KEEP_OUTLINES) now.set(b, []);
      } else if (b.text.startsWith(LIST_HEAD)) {
        // One list per display: only the newest numbers mean anything.
        const display = b.text.slice(LIST_HEAD.length).split(" ", 1)[0];
        if (listed.has(display)) now.set(b, []);
        listed.add(display);
      }
    }
  }
  const seen = earlier.filter((e) => e.image);
  const keep = new Set(seen.slice(0, describe ? KEEP_DESCRIBED : earlierToKeep(seen.length)));
  for (const e of earlier) now.set(e.note, keep.has(e) ? [{ type: "text", text: e.text }, e.image!] : []);
  if (!now.size) return undefined;
  return messages.map((msg) => {
    if (!holdsScreen(msg) || !Array.isArray(msg.content) || !msg.content.some((b: Block) => now.has(b))) return msg;
    const lost = msg.content.some((b: Block) => now.get(b)?.length === 0 && (b.text?.startsWith(SHOT_HEAD) || b.text?.startsWith(OUTLINE_HEAD)));
    const content = msg.content.flatMap((b: Block) => now.get(b) ?? [b]);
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
