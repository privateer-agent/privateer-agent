// The shape of a question put to the app, and the two places that shape is lost.
//
// A question is more than a title and a list of strings: its options say what each one
// means, some let you choose several, and most accept an answer of your own. The app
// draws all of that (client components/AgentPromptSheets) when the frame carries it.
//
// 1. Pi's dialog API only has select(title, string[]) and input(title). The
//    ask_user_question tool (rpiv-ask-user-question, rpc-fallback.ts) therefore writes
//    its structure INTO those strings: "2. Blender — rebuild the scene", and for a
//    choose-several question a text box with the options listed in its title and "1,3"
//    as the answer. readWalkerSelect / readWalkerInput read it back out. Done in the
//    bridge, so every session that runs the tool gets it: the CLI, a spawn, a desktop
//    tab, and somebody's own Pi. Anything that doesn't match exactly is left alone.
//
// 2. A choose-several answer is one string on the wire (select_response.value is signed
//    as a string). encodeChoices / decodeChoices are that encoding. An app too old to
//    choose several answers with one plain value, which decodes to a list of one.

export interface QuestionOption {
  value: string;
  label: string;
  hint?: string;
  /** A sample of what choosing it gives (a mockup, a snippet). */
  preview?: string;
}

export interface QuestionShape {
  title: string;
  /** A word or two saying what it is about ("Auth method"). */
  header?: string;
  options: QuestionOption[];
  /** Several may be chosen: the answer is encodeChoices. */
  multi?: boolean;
  /** An answer in the person's own words is welcome (any value that is no option). */
  other?: boolean;
  /** The option that only says "type something": an app with its own text box hides it. */
  otherValue?: string;
  /** Which question of how many, when several are asked together. */
  step?: { n: number; of: number };
}

export function encodeChoices(values: readonly string[]): string {
  return JSON.stringify(values);
}

export function decodeChoices(value: string): string[] {
  if (value.startsWith("[")) {
    try {
      const v = JSON.parse(value);
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v;
    } catch { /* the person's own words, starting with a bracket */ }
  }
  return [value];
}

const DASH = " — ";
const HEADER = /^\[([^\]\n]{1,24})\] /;

function splitHeader(title: string): { header?: string; title: string } {
  const m = HEADER.exec(title);
  return m ? { header: m[1], title: title.slice(m[0].length) } : { title };
}

/** "2. Label — what it means" as line `n` (1-based) of a numbered list, or null. */
function readLine(line: string, n: number): { label: string; hint?: string } | null {
  const lead = `${n}. `;
  if (!line.startsWith(lead)) return null;
  const rest = line.slice(lead.length);
  const at = rest.indexOf(DASH);
  if (at <= 0) return rest.trim() ? { label: rest.trim() } : null;
  const hint = rest.slice(at + DASH.length).trim();
  return { label: rest.slice(0, at).trim(), ...(hint ? { hint } : {}) };
}

/**
 * ask_user_question's pick-one dialog: numbered options, each with its description, then
 * one more that says "Type something." Values stay the lines themselves, which is what
 * the tool matches an answer against.
 */
export function readWalkerSelect(title: string, options: readonly { value: string; label: string }[]): QuestionShape | null {
  if (options.length < 3 || options.length > 12) return null;
  const read = options.map((o, i) => (o.value === o.label ? readLine(o.value, i + 1) : null));
  if (read.some((r) => !r)) return null;
  const last = options.length - 1;
  if (options[last]!.value.includes(DASH) || options.slice(0, last).some((o) => !o.value.includes(DASH))) return null;
  return {
    ...splitHeader(title),
    options: options.map((o, i) => ({ value: o.value, ...read[i]! })),
    other: true,
    otherValue: options[last]!.value,
  };
}

/** The choose-several dialog's placeholder; not translated by the tool. */
const WALKER_MULTI_PLACEHOLDER = "1,3; custom answer";

/** ask_user_question's choose-several dialog: a text box titled with the numbered options. */
export function readWalkerInput(title: string, placeholder: string | undefined): QuestionShape | null {
  if (placeholder !== WALKER_MULTI_PLACEHOLDER) return null;
  // question, options, instructions: the question may itself hold blank lines.
  const parts = title.split("\n\n");
  if (parts.length < 3) return null;
  parts.pop();
  const lines = parts.pop()!.split("\n");
  const options: QuestionOption[] = [];
  for (const line of lines) {
    const r = line.includes(DASH) ? readLine(line, options.length + 1) : null;
    if (r) options.push({ value: String(options.length + 1), ...r });
    // A description that runs over several lines belongs to the option above it.
    else if (options.length) options[options.length - 1]!.hint = `${options[options.length - 1]!.hint ?? ""}\n${line}`.trim();
    else return null;
  }
  if (options.length < 2) return null;
  return { ...splitHeader(parts.join("\n\n")), options, multi: true, other: true };
}

/** What the tool's text box takes for a choose-several answer: "1,3; my own words". */
export function walkerMultiAnswer(value: string, count: number): string {
  const picked: string[] = [];
  const own: string[] = [];
  for (const v of decodeChoices(value)) {
    const n = /^\d+$/.test(v) ? Number(v) : 0;
    if (n >= 1 && n <= count) picked.push(v);
    else if (v.trim()) own.push(v.trim());
  }
  if (!own.length) return picked.join(",");
  return picked.length ? `${picked.join(",")}; ${own.join("; ")}` : own.join("; ");
}
