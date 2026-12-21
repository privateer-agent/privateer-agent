// "Elicitation": an agent, or an MCP server behind it, asking its user for a few values
// with a small JSON schema. MCP defined it and ACP took it over (elicitation/create), so
// one reader serves both: Claude Code passes its MCP servers' through, and an ACP agent
// asks its own questions this way once we say we can show a form.
//
// Asked one field at a time, as the questions the app already draws. Declining a field
// that must be filled in cancels the form; declining an optional one leaves it out.
//
// Form mode only. URL mode opens a page for a sign-in or a secret, and the spec wants the
// address shown and consent given on the device that opens it; we don't offer that, so
// the caller declines it.

import type { ExternalUi } from "./types.ts";

export type ElicitationResult = { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" };

const MAX_FIELDS = 12;
const MAX_TRIES = 3;

type Choice = { label: string; value: unknown; hint?: string };

function enumChoices(schema: any): Choice[] | null {
  const titled = Array.isArray(schema?.oneOf) ? schema.oneOf : Array.isArray(schema?.anyOf) ? schema.anyOf : null;
  if (titled && titled.length && titled.every((o: any) => o && "const" in o)) {
    return titled.map((o: any) => ({ label: String(o.title ?? o.const), value: o.const, ...(typeof o.description === "string" && o.description.trim() ? { hint: o.description.trim() } : {}) }));
  }
  if (Array.isArray(schema?.enum) && schema.enum.length) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return schema.enum.map((v: unknown, i: number) => ({ label: String(names[i] ?? v), value: v }));
  }
  return null;
}

/** The field that holds an answer in the person's own words to the choice `key`, or
 *  undefined. A form has no way to say "or something else", so OpenCode ("q0_custom") and
 *  Antigravity ("q1_other") put a text field beside each question that allows it. */
function ownWordsKey(key: string, props: readonly [string, any][], required: ReadonlySet<string>): string | undefined {
  return props.find(([k, p]) => (k === `${key}_custom` || k === `${key}_other`) && p?.type === "string" && !enumChoices(p) && !required.has(k))?.[0];
}

/** What is wrong with a typed value, or null. */
function problemWith(schema: any, text: string): string | null {
  if (schema?.type === "number" || schema?.type === "integer") {
    const n = Number(text);
    if (!text.trim() || !Number.isFinite(n)) return "That needs to be a number.";
    if (schema.type === "integer" && !Number.isInteger(n)) return "That needs to be a whole number.";
    if (typeof schema.minimum === "number" && n < schema.minimum) return `That needs to be at least ${schema.minimum}.`;
    if (typeof schema.maximum === "number" && n > schema.maximum) return `That needs to be at most ${schema.maximum}.`;
    return null;
  }
  if (typeof schema?.minLength === "number" && text.length < schema.minLength) return `That needs at least ${schema.minLength} characters.`;
  if (typeof schema?.maxLength === "number" && text.length > schema.maxLength) return `That can be at most ${schema.maxLength} characters.`;
  return null;
}

export async function askElicitation(
  ui: Pick<ExternalUi, "ask" | "confirm" | "input">,
  /** `server`: an MCP server behind the agent, which the person should see named; the
   *  agent itself they are already talking to. */
  req: { from: string; server?: boolean; message: unknown; schema: unknown },
  signal: AbortSignal,
): Promise<ElicitationResult> {
  const message = (typeof req.message === "string" ? req.message.trim() : "") || `${req.from} is asking for something`;
  const schema = req.schema as any;
  const props = schema?.properties && typeof schema.properties === "object" ? Object.entries<any>(schema.properties) : [];
  if (!props.length) {
    return (await ui.confirm(message, "", signal)) ? { action: "accept", content: {} } : { action: "decline" };
  }
  if (props.length > MAX_FIELDS) return { action: "decline" };
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  const content: Record<string, unknown> = {};
  const ownWords = new Map(props
    .filter(([, p]) => enumChoices(p?.type === "array" ? p?.items : p))
    .flatMap(([key]) => { const own = ownWordsKey(key, props, required); return own ? [[key, own] as const] : []; }));
  const taken = new Set(ownWords.values());
  const fields = props.filter(([key]) => !taken.has(key));
  for (let i = 0; i < fields.length; i++) {
    const [key, p] = fields[i]!;
    const own = ownWords.get(key);
    const optional = !required.has(key);
    const name = typeof p?.title === "string" ? p.title.trim() : "";
    const says = typeof p?.description === "string" ? p.description.trim() : "";
    // A field with both has its question in the description and a label in the title.
    const question = says || name || (fields.length > 1 ? key : "");
    const header = req.server || !says || !name || name.length > 30 ? (req.server ? req.from : undefined) : name;
    // The form's own message is what it is all for; a bare heading over the question is not.
    const context = /^(questions?|the agent has a question\.?)$/i.test(message) && question ? "" : message;
    const about = req.server && says && name ? `${name}: ${says}` : question;
    // The app makes the first line the headline: the field's own question when it has one.
    const asks = !req.server && (!!says || /\?$/.test(about));
    const title = !about || about === context ? context : [asks ? about : context, asks ? context : about].filter(Boolean).join("\n");
    const step = fields.length > 1 ? { n: i + 1, of: fields.length } : undefined;
    const many = p?.type === "array";
    const choices = p?.type === "boolean"
      ? [{ label: "Yes", value: true }, { label: "No", value: false }]
      : enumChoices(many ? p?.items : p);
    if (choices) {
      const picked = await ui.ask({
        title, header, multi: many, optional, step, other: !!own,
        options: choices.map(({ label, hint }) => ({ label, ...(hint ? { hint } : {}) })),
      }, signal);
      if (picked === undefined) {
        if (optional && !signal.aborted) continue;
        return { action: "cancel" };
      }
      // Only what was offered: the schema says so, and the answer goes back unread.
      const values = picked.map((l) => choices.find((c) => c.label === l)).filter((c): c is Choice => !!c).map((c) => c.value);
      const words = own ? picked.filter((l) => !choices.some((c) => c.label === l)).join("\n").trim() : "";
      if (words) content[own!] = words;
      if (words && !values.length) continue;
      if (!values.length) {
        if (optional) continue;
        return { action: "cancel" };
      }
      content[key] = many ? values : values[0];
      continue;
    }
    let ask = title;
    for (let tries = 0; ; tries++) {
      const text = await ui.input(ask, p?.default !== undefined ? String(p.default) : undefined, signal);
      if (text === undefined) {
        if (optional && !signal.aborted) break;
        return { action: "cancel" };
      }
      const wrong = problemWith(p, text);
      if (!wrong) {
        content[key] = p?.type === "number" || p?.type === "integer" ? Number(text) : text;
        break;
      }
      if (tries + 1 >= MAX_TRIES) return { action: "cancel" };
      ask = `${title}\n${wrong}`;
    }
  }
  return { action: "accept", content };
}
