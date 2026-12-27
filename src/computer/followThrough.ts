/**
 * Carrying a request through to its end.
 *
 * A reply without a tool call ends the turn. So a model that said "I'll open the invoice
 * next", or "Shall I go on?", or that met one missing button, simply stopped there, and the
 * person had to tell it to carry on with what they had already asked for.
 *
 * When a Copilot turn ends that way, it is sent back to work once. Only on a plain sign that
 * it stopped partway: asking after every reply would cost a model call each time and have a
 * finished task questioned again. Never after a no from the person, never in Guide me (where
 * the next step is theirs), and never twice without something done in between, so a question
 * only they can answer still reaches them.
 *
 * With "Ask fewer questions" on (`assuming`) a question before anything was done is sent back
 * too, and it may happen more often. The same question twice still reaches them.
 *
 * This is no approval of anything. Whatever is held for the person is held as before.
 */
import type { AutopilotMode } from "./autopilot.ts";

export const FOLLOW_TYPE = "copilot-follow-through";
export const MAX_FOLLOW_UPS = 2;
/** …with "Ask fewer questions" on. */
export const MAX_ASSUMING = 4;

export type Unfinished = "announced" | "asked" | "unsure" | "failed";

/** "I'll be here", "I'll wait", "let me know": the ends of finished replies. */
const ANNOUNCES = /^(?:(?:ok(?:ay)?|alright|now|next|then|so|first|great)[,.]?\s+)*(?:i['’]ll|i will|i['’]m going to|i am going to|let me|let['’]s)\s+(?:now\s+|then\s+|just\s+|also\s+)?(?!know\b|be\b|wait\b|stop\b|leave\b|stay\b|remember\b|keep\b|need\b|not\b|never\b)\w/i;

/** Offers and greetings: questions that are no part of a request left undone. */
const OFFERS = /\b(?:(?:want|like|need) me to|shall i also|anything else|(?:can|may|could) i help|help (?:you )?with|(?:what|how) (?:would|do) you (?:like|want) (?:me )?to do)\b/i;

/** What in the last reply says the work was left partway, if anything does. */
export function unfinished(reply: string, did: { acted: boolean; failed: boolean }, assuming = false): Unfinished | undefined {
  const words = reply.trim().replace(/[\s*_"'”’)]+$/, "");
  if (did.failed) return "failed";
  if (did.acted && /[?？؟]$/.test(words)) return "asked";
  if (assuming && /[?？؟]$/.test(words) && !OFFERS.test(words.split(/(?<=[.!?。！？])\s+|\n+/).pop() ?? "")) return "unsure";
  if (/(?::|：|…|\.\.\.)$/.test(words)) return "announced";
  const last = words.split(/(?<=[.!?。！？])\s+|\n+/).pop() ?? "";
  return ANNOUNCES.test(last) ? "announced" : undefined;
}

const WHY: Record<Unfinished, string> = {
  announced: "You said what you would do next, but the turn ended before you did it.",
  asked: "You stopped to ask. What they asked for is already your go-ahead for every step it takes.",
  unsure: "You asked instead of deciding, and they turned on \"Ask fewer questions\". Take the likeliest answer to your own question, go on with it, and say at the end what you assumed.",
  failed: "Your last step didn't work, and you stopped there.",
};

export function followUpPrompt(why: Unfinished): string {
  return [
    `(From Copilot, not the user.) ${WHY[why]}`,
    "If any part of their request is still to do, do it now, starting with the next step. If something didn't work, try another way: a menu, a shortcut, search, scrolling.",
    "Do only what they asked for: nothing extra you offered, and nothing they refused. This approves nothing.",
    "If it is all done, say so in a few words. If you can't go on without something only they can give, ask for just that, in one short sentence.",
  ].join("\n");
}

/** One request, from the person's words to the end of the work on it. */
export class FollowThrough {
  private acted = false;
  private failed = false;
  private refused = false;
  private sent = 0;
  private since = true;

  /** They said something: whatever came before is settled. */
  begin(): void {
    this.acted = this.failed = this.refused = false;
    this.sent = 0;
    this.since = true;
  }
  /** A call on the screen came back. `acted`: it changed something. */
  ran(r: { acted: boolean; failed: boolean }): void {
    this.failed = r.failed;
    if (r.acted) this.acted = this.since = true;
  }
  /** The person said no to something. That ends it until they speak again. */
  no(): void {
    this.refused = true;
  }
  /** The turn is ending on this message. What to send the model, if it should go on. */
  next(message: any, mode: AutopilotMode, assuming = false): string | undefined {
    if (mode === "teach" || this.refused || this.sent >= (assuming ? MAX_ASSUMING : MAX_FOLLOW_UPS) || !this.since) return undefined;
    if (message?.role !== "assistant" || message.stopReason !== "stop" || !Array.isArray(message.content)) return undefined;
    if (message.content.some((b: any) => b?.type === "toolCall")) return undefined;
    const reply = message.content.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("\n");
    const why = unfinished(reply, { acted: this.acted, failed: this.failed }, assuming);
    if (!why) return undefined;
    this.sent++;
    this.since = this.failed = false;
    return followUpPrompt(why);
  }
}
