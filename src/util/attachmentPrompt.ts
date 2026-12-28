// What a prompt carries for the files the app sent with it.
//
// A picture has to travel as a picture. These files used to become ONLY the "#n" note,
// so a screenshot dropped into a desktop chat reached the model as its filename: it
// answered "I can't open the image, only the attachment notice", on every model, and
// vision delegation (providers/visionDelegate.ts) had no image block to describe either.
//
// One helper because three paths drive a session from the app and each had its own copy
// of the note: the desktop window (treeview desktop/src/main/agentSession.ts), harbor
// agents (remote/liveTaskSession.ts) and a driven terminal (extensions/privateer-gate.ts).

import { readFile, stat } from "node:fs/promises";
import type { StoredAttachment } from "./attachmentStore.ts";
import type { MentionImage } from "./fileMentions.ts";

// Pi downsizes a prompt's images to the provider's inline limit, so this only bounds
// what we read into memory (a desktop attachment is a path, with no size cap). A
// full-screen Retina PNG passes 5 MB easily.
export const MAX_PROMPT_IMAGE_BYTES = 25 * 1024 * 1024;
// A message added to a RUNNING turn skips that downsizing (agent-session.js
// _queueSteer), so its images go out exactly as they are.
export const MAX_STEER_IMAGE_BYTES = 5 * 1024 * 1024;

// The formats every vision provider takes inline. Others (HEIC, SVG, TIFF) stay
// note-only: the agent can still save and convert them.
const INLINE_MIME: Record<string, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

export interface AttachmentPrompt {
  /** Appended to the prompt text; "" when nothing was attached. The app recognises its
   *  own prompt in a snapshot by this starting "\n\n[" (client/utils/harborTurn.ts). */
  note: string;
  /** For the prompt's `images`. */
  images: MentionImage[];
}

/** The prompt as the person wrote it: the text without the note above. The app matches a
 *  chat to a transcript by its last message, and the note made a message sent with a file
 *  one it had never seen, so nothing said after it was ever added to the chat. */
export function withoutAttachmentNote(text: string): string {
  const at = text.lastIndexOf("\n\n[Files attached from the app: #");
  if (at < 0 || !text.trimEnd().endsWith("Use the save_attachment tool with the ref number to write one to disk.]")) return text;
  return text.slice(0, at);
}

export async function attachmentsForPrompt(
  files: readonly Pick<StoredAttachment, "n" | "name" | "mediaType" | "path">[],
  opts: { steer?: boolean } = {},
): Promise<AttachmentPrompt> {
  if (!files.length) return { note: "", images: [] };
  const max = opts.steer ? MAX_STEER_IMAGE_BYTES : MAX_PROMPT_IMAGE_BYTES;
  const images: MentionImage[] = [];
  const shown: string[] = [];
  for (const f of files) {
    const mimeType = INLINE_MIME[f.mediaType.split(";")[0].trim().toLowerCase()];
    if (!mimeType) continue;
    try {
      const st = await stat(f.path);
      if (!st.isFile() || st.size === 0 || st.size > max) continue;
      images.push({ type: "image", data: (await readFile(f.path)).toString("base64"), mimeType });
      shown.push(`#${f.n}`);
    } catch { /* unreadable: the note still names it */ }
  }
  const note =
    `\n\n[Files attached from the app: ${files.map((f) => `#${f.n} ${f.name} (${f.mediaType})`).join(", ")}. ` +
    (shown.length ? `Included in this message as images, in order: ${shown.join(", ")}. ` : "") +
    `Use the save_attachment tool with the ref number to write one to disk.]`;
  return { note, images };
}
