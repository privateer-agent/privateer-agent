/**
 * Panels: small pieces of interface the agent makes up as it goes, drawn under Copilot's
 * bar (tools/computer.ts `copilot_panel`; the desktop's renderer/autopilot-panel.mjs).
 *
 * THE FORMAT is A2UI 1.0's component model (a2ui.org): a flat list of components that name
 * their children by id, and a data model they can bind to with {"@path": "/x"}. Models
 * already know it, a flat list survives a weak model better than a deep tree, and it is
 * DATA: the agent never sends markup or script, so a panel can only ever be made of the
 * parts below. That matters more here than in a web page, because this floats over every
 * app on the computer, where free HTML could draw a convincing password prompt.
 *
 * THE CATALOG is ours: A2UI's basic parts where they fit, plus a few it lacks (Steps,
 * Progress, Table, Chart). Left out on purpose: anything that loads from the network, and
 * fields that hide what is typed.
 *
 * This file is the only reader of what the model sent. It resolves bindings, builds the
 * tree, bounds everything, and says what is wrong in words a model can act on. What comes
 * out is plain strings and numbers.
 */

export interface PanelOption {
  label: string;
  value: string;
}

export type PanelNode =
  | { kind: "text"; text: string; style: "title" | "heading" | "body" | "caption" }
  | { kind: "row" | "column" | "card"; children: PanelNode[] }
  | { kind: "divider" }
  | { kind: "button"; label: string; action: string; primary: boolean }
  | { kind: "field"; name: string; label: string; value: string; input: "text" | "long" | "number" }
  | { kind: "check"; name: string; label: string; value: boolean }
  | { kind: "choice"; name: string; label: string; options: PanelOption[]; many: boolean; value: string[] }
  | { kind: "slider"; name: string; label: string; min: number; max: number; step: number; value: number }
  | { kind: "steps"; items: Array<{ text: string; state: "done" | "now" | "next" }> }
  | { kind: "progress"; label: string; value: number }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "chart"; shape: "bar" | "line"; label: string; points: Array<{ label: string; value: number }> };

export interface Panel {
  title: string;
  root: PanelNode;
  /** There is something to press or fill in, so someone should wait for the answer. */
  interactive: boolean;
  /** Only one thing can be answered and tapping it is the answer: no button needed. */
  instant: boolean;
}

/** What the person did with it. `action` is the button's, or "choose"/"done" when there was none. */
export interface PanelAnswer {
  action: string;
  values: Record<string, string | number | boolean | string[]>;
}

/** Wrong in a way the model can fix. */
export class PanelError extends Error {}

export const PANEL_PARTS = "Text, Row, Column, Card, Divider, Button, TextField, CheckBox, ChoicePicker, Slider, Steps, Progress, Table, Chart";
const MAX_PARTS = 80;
const MAX_DEPTH = 8;

/** Anything that asks for a secret: those are typed into the app they belong to, by the person. */
const SECRET = /\b(pass(word|code|phrase)?|pin( code)?|otp|one[- ]time code|2fa|cvv|cvc|seed phrase|recovery phrase|private key|secret key|card number)\b/i;

type Raw = Record<string, any>;

const isObject = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

function at(data: unknown, path: string): unknown {
  let v: any = data;
  for (const key of path.split("/").filter(Boolean)) v = v == null ? undefined : v[key.replace(/~1/g, "/").replace(/~0/g, "~")];
  return v;
}

/** A model that sends its list as a JSON string meant the list. */
export function asList(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    throw new PanelError("`components` is not valid JSON.");
  }
}

export function buildPanel(title: unknown, componentsIn: unknown, data: unknown = {}): Panel {
  const list = asList(componentsIn);
  if (!Array.isArray(list) || !list.length) throw new PanelError("`components` should be a list of parts.");
  if (list.length > MAX_PARTS) throw new PanelError(`Too many parts: at most ${MAX_PARTS}. Show less.`);

  const byId = new Map<string, Raw>();
  list.forEach((c, i) => {
    if (!isObject(c)) throw new PanelError(`Part ${i + 1} is not an object.`);
    const id = c.id != null ? String(c.id) : `_${i}`;
    if (byId.has(id)) throw new PanelError(`Two parts are called "${id}".`);
    byId.set(id, c);
  });

  const bind = (v: any): unknown => {
    if (!isObject(v)) return v;
    if (typeof v["@path"] === "string") return at(data, v["@path"]);
    if (typeof v.path === "string" && Object.keys(v).length === 1) return at(data, v.path);
    if ("@call" in v) throw new PanelError("Functions (@call) are not supported here: send the finished value.");
    return v;
  };
  const str = (v: unknown, max = 600): string => {
    const x = bind(v);
    return x == null || typeof x === "object" ? "" : String(x).trim().slice(0, max);
  };
  const num = (v: unknown, fallback: number): number => {
    const n = Number(bind(v));
    return bind(v) != null && Number.isFinite(n) ? n : fallback;
  };
  const many = (v: unknown): any[] => {
    const x = bind(v);
    return Array.isArray(x) ? x : x == null ? [] : [x];
  };
  /** What an answer is called: the bound path, else the part's id. */
  const nameOf = (c: Raw, id: string): string =>
    isObject(c.value) && typeof c.value["@path"] === "string" ? c.value["@path"].replace(/^\/+/, "") || id : id;

  let parts = 0;
  let interactive = 0;
  let buttons = 0;
  let soleChoice = false;
  const names = new Set<string>();
  const used = new Set<string>();

  const asked = (c: Raw, id: string, label: string): { name: string; label: string } => {
    const name = nameOf(c, id);
    if (c.variant === "obscured" || SECRET.test(label) || SECRET.test(name.replace(/[_-]/g, " "))) {
      throw new PanelError("A panel never asks for passwords, codes or card numbers. Let the user type those into the app themselves.");
    }
    if (names.has(name)) throw new PanelError(`Two inputs answer to "${name}".`);
    names.add(name);
    interactive++;
    return { name, label };
  };

  const child = (ref: unknown, depth: number, trail: string[]): PanelNode => {
    if (typeof ref === "string" || typeof ref === "number") {
      const id = String(ref);
      const c = byId.get(id);
      if (!c) throw new PanelError(`There is no part with the id "${id}".`);
      if (trail.includes(id)) throw new PanelError(`"${id}" contains itself.`);
      used.add(id);
      return build(c, id, depth, [...trail, id]);
    }
    // Written in place instead of by id: clear enough, so taken as meant.
    if (isObject(ref)) return build(ref, ref.id != null ? String(ref.id) : `_in${parts}`, depth, trail);
    throw new PanelError("`children` should list the ids of other parts.");
  };
  const children = (c: Raw, depth: number, trail: string[]): PanelNode[] =>
    [...many(c.children), ...(c.child != null ? [c.child] : [])].map((x) => child(x, depth + 1, trail));
  const labelOf = (c: Raw): string => {
    const own = str(c.label ?? c.text, 120);
    if (own || typeof c.child !== "string") return own;
    // A2UI's button holds its label as a child Text.
    used.add(c.child);
    const inner = byId.get(c.child);
    return inner ? str(inner.text, 120) : "";
  };

  function build(c: Raw, id: string, depth: number, trail: string[]): PanelNode {
    if (++parts > MAX_PARTS) throw new PanelError(`Too many parts: at most ${MAX_PARTS}. Show less.`);
    if (depth > MAX_DEPTH) throw new PanelError("The parts are nested too deeply.");
    const type = String(c.component ?? c.type ?? "").toLowerCase();
    switch (type) {
      case "text": {
        const v = String(c.variant ?? c.usageHint ?? "body").toLowerCase();
        // A2UI's Text carries simple Markdown; a heading mark is honoured, the rest is plain.
        const raw = str(c.text);
        const mark = /^(#{1,6})\s+/.exec(raw);
        const text = raw.replace(/^#{1,6}\s+/, "").replace(/\*\*(.+?)\*\*/g, "$1");
        const style = /^(h1|title)$/.test(v) || mark?.[1].length === 1 ? "title" : /^(h[2-6]|heading|subtitle)$/.test(v) || mark ? "heading" : v === "caption" ? "caption" : "body";
        return { kind: "text", text, style };
      }
      case "row":
      case "column":
      case "list":
      case "card":
        return { kind: type === "list" ? "column" : type, children: children(c, depth, trail) };
      case "divider":
        return { kind: "divider" };
      case "button": {
        const label = labelOf(c);
        if (!label) throw new PanelError(`The button "${id}" has no label.`);
        interactive++;
        buttons++;
        const action = typeof c.action === "string" ? c.action : c.action?.event?.name ?? c.action?.name ?? id;
        return { kind: "button", label, action: String(action).slice(0, 80), primary: c.variant === "primary" || c.primary === true };
      }
      case "textfield": {
        const label = str(c.label, 160);
        const v = String(c.variant ?? "");
        return { kind: "field", ...asked(c, id, label), value: str(c.value, 2000), input: v === "longText" ? "long" : v === "number" ? "number" : "text" };
      }
      case "checkbox":
      case "toggle":
      case "switch":
        return { kind: "check", ...asked(c, id, str(c.label, 160)), value: bind(c.value) === true };
      case "choicepicker": {
        const options = many(c.options).slice(0, 30).map((o) => {
          const label = str(isObject(o) ? o.label ?? o.text ?? o.value : o, 160);
          return { label, value: isObject(o) && o.value != null ? str(o.value, 160) : label };
        }).filter((o) => o.label);
        if (!options.length) throw new PanelError(`"${id}" has no options.`);
        const multi = /^(multipleSelection|multiple)$/i.test(String(c.variant ?? "")) || c.multiple === true;
        const picked = many(c.value).map(String).filter((v) => options.some((o) => o.value === v));
        soleChoice = !multi;
        return { kind: "choice", ...asked(c, id, str(c.label, 160)), options, many: multi, value: multi ? picked : picked.slice(0, 1) };
      }
      case "slider": {
        const min = num(c.min ?? c.minValue, 0);
        const max = Math.max(min + 1e-6, num(c.max ?? c.maxValue, 100));
        const step = num(c.step, 0) > 0 ? num(c.step, 1) : max - min > 10 || (Number.isInteger(min) && Number.isInteger(max) && max - min > 1) ? 1 : (max - min) / 100;
        return { kind: "slider", ...asked(c, id, str(c.label, 160)), min, max, step, value: Math.min(max, Math.max(min, num(c.value, min))) };
      }
      case "steps":
        return {
          kind: "steps",
          items: many(c.items).slice(0, 20).map((s) => {
            const st = String(isObject(s) ? bind(s.state) ?? "" : "").toLowerCase();
            return { text: str(isObject(s) ? s.text ?? s.label : s, 200), state: st === "done" ? ("done" as const) : st === "now" ? ("now" as const) : ("next" as const) };
          }),
        };
      case "progress": {
        const v = num(c.value, 0);
        // 0 to 1; a bigger number is a percentage.
        return { kind: "progress", label: str(c.label, 160), value: Math.min(1, Math.max(0, v > 1 ? v / 100 : v)) };
      }
      case "table": {
        const columns = many(c.columns).slice(0, 8).map((x) => str(isObject(x) ? x.label ?? x.title ?? x.key : x, 80));
        const keys = many(c.columns).slice(0, 8).map((x) => (isObject(x) ? String(x.key ?? x.label ?? "") : String(x)));
        const rows = many(c.rows).slice(0, 50).map((r) => (Array.isArray(r) ? r : isObject(r) ? keys.map((k) => r[k]) : [r]).slice(0, 8).map((x) => str(x, 200)));
        return { kind: "table", columns, rows };
      }
      case "chart": {
        const labels = many(c.labels);
        const points = many(c.values ?? c.points ?? c.data).slice(0, 60).map((p, i) =>
          isObject(p) ? { label: str(p.label ?? p.x ?? labels[i], 40), value: num(p.value ?? p.y, 0) } : { label: str(labels[i], 40), value: num(p, 0) });
        if (points.length < 2) throw new PanelError(`The chart "${id}" needs at least two values.`);
        return { kind: "chart", shape: String(c.variant ?? c.kind ?? "bar").toLowerCase() === "line" ? "line" : "bar", label: str(c.label, 160), points };
      }
      default:
        throw new PanelError(`There is no part called ${JSON.stringify(String(c.component ?? c.type ?? "").slice(0, 40))}. The parts are: ${PANEL_PARTS}.`);
    }
  }

  let root: PanelNode;
  if (byId.has("root")) {
    root = child("root", 0, []);
  } else {
    // No root: whatever nothing else holds, in the order it was given.
    const held = new Set<string>();
    for (const c of byId.values()) for (const k of [...(Array.isArray(c.children) ? c.children : []), c.child]) if (typeof k === "string") held.add(k);
    const top = [...byId.keys()].filter((id) => !held.has(id));
    if (!top.length) throw new PanelError("No part is the outermost one. Call one `root`.");
    root = { kind: "column", children: top.map((id) => child(id, 1, [])) };
  }
  return {
    title: typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "",
    root,
    interactive: interactive > 0,
    instant: soleChoice && names.size === 1 && buttons === 0,
  };
}

/** The answer, for the model. */
export function sayAnswer(a: PanelAnswer): string {
  const values = Object.entries(a.values);
  const said = values.length ? ` ${JSON.stringify(a.values)}` : "";
  if (a.action === "choose" || a.action === "done") return `The user answered:${said || " done"}`;
  return `The user pressed ${JSON.stringify(a.action)}.${said ? ` The panel held:${said}` : ""}`;
}

/** The overlay's reply, held to strings, numbers and booleans of a sane size. */
export function cleanAnswer(raw: any): PanelAnswer {
  const values: PanelAnswer["values"] = {};
  for (const [k, v] of Object.entries(isObject(raw?.values) ? raw.values : {}).slice(0, MAX_PARTS)) {
    if (typeof v === "string") values[k.slice(0, 80)] = v.slice(0, 4000);
    else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) values[k.slice(0, 80)] = v;
    else if (Array.isArray(v)) values[k.slice(0, 80)] = v.slice(0, 30).map((x) => String(x).slice(0, 200));
  }
  return { action: String(raw?.action ?? "done").slice(0, 80), values };
}
