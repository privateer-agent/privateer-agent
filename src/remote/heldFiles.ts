// Files sent to the app, kept until a device says it has saved them.
//
// The relay drops whatever it can't deliver and nothing tells the sender. A phone put away
// for a moment still counts as attached for ~10s, so a file sent then was reported as sent
// and was gone (2026-12-21: "I sent avatar-space-400.png", and no picture in the chat).
// On every attach the app is told what is held (`files_held`), asks for what it lacks
// (`file_want`), and says when it has stored one (`files_kept`). An app too old for this
// ignores the offer and gets files as before.
//
// Memory only, bounded, gone with the session.

export interface HeldFile { id: string; name: string; mediaType: string; base64: string; size: number }

const MAX_FILES = 8;
const MAX_BYTES = 64 * 1024 * 1024; // the largest file (fileLimits.ts) and a few small ones

export class HeldFiles {
  private readonly files = new Map<string, HeldFile>();

  hold(f: HeldFile): void {
    this.files.set(f.id, f);
    // Oldest out first; the newest always stays.
    while (this.files.size > 1 && (this.files.size > MAX_FILES || this.bytes() > MAX_BYTES)) {
      this.files.delete(this.files.keys().next().value as string);
    }
  }

  kept(ids: readonly unknown[]): void { for (const id of ids) this.files.delete(String(id)); }
  get(id: string): HeldFile | undefined { return this.files.get(id); }
  list(): { id: string; name: string; mediaType: string; size: number }[] {
    return [...this.files.values()].map(({ id, name, mediaType, size }) => ({ id, name, mediaType, size }));
  }
  clear(): void { this.files.clear(); }
  private bytes(): number { let n = 0; for (const f of this.files.values()) n += f.size; return n; }
}
