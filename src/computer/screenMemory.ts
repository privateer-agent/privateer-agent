/**
 * The pictures of the screen, and the only place they are kept: this process's memory.
 *
 * A screenshot shows whatever the person has open, so it must never outlive the task. It
 * used to sit in the conversation itself, which the terminal writes to a session file and
 * anything that exports or copies a conversation takes along. Now the conversation holds a
 * number, the picture stays here, and the two meet only in the copy of the conversation
 * that is sent to the model (screenHistory.ts). Nothing here is ever written to disk.
 *
 * Reached by number from extensions/privateer-vision.ts, which may be loaded as another
 * instance of this module: hence one map for the process. A session only ever adds and
 * forgets its own, and its numbers are its own (the desktop runs a session per window).
 */

import { randomBytes } from "node:crypto";

export interface KeptScreen {
  data: string;
  mimeType: string;
  /** The same moment at SMALL_EDGE, for when it is only there to compare with. */
  small?: { data: string; mimeType: string };
}

/** Longest edge of an earlier screen: windows, headings and most labels still read. */
export const SMALL_EDGE = 768;
/** Pictures one session holds at a time. A little more than a request ever carries. */
export const MOST_KEPT = 14;

const KEY = Symbol.for("privateer.screens");
const all: Map<string, KeptScreen> = ((globalThis as any)[KEY] ??= new Map());

const MARK = /\n\[picture ([a-z0-9]+-\d+)\]$/;
/** A note about a picture, with the picture's number on its last line. */
export const marked = (note: string, id: string): string => `${note}\n[picture ${id}]`;
/** The number in such a note, and the note without it. */
export function unmark(note: string): { note: string; id?: string } {
  const m = MARK.exec(note);
  return m ? { note: note.slice(0, m.index), id: m[1] } : { note };
}

export const keptScreen = (id: string | undefined): KeptScreen | undefined => (id ? all.get(id) : undefined);

export class ScreenMemory {
  private readonly name = randomBytes(5).toString("hex");
  private count = 0;
  private mine: Array<{ id: string; display: string }> = [];

  keep(display: string, screen: KeptScreen): string {
    const id = `${this.name}-${++this.count}`;
    all.set(id, screen);
    this.mine.push({ id, display });
    while (this.mine.length > MOST_KEPT) {
      // The oldest goes, but never the newest of a display: that one is still how it looks.
      const i = this.mine.findIndex((s, n) => this.mine.some((o, k) => k > n && o.display === s.display));
      const [gone] = this.mine.splice(Math.max(0, i), 1);
      all.delete(gone.id);
    }
    return id;
  }

  /** Copilot stopped, or the session ended: they are gone. */
  forget(): void {
    for (const { id } of this.mine) all.delete(id);
    this.mine = [];
  }
}
