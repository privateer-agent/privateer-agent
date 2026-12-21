// AGENTS STARTED BY AN AGENT: the "start some agents" tool every harness gets.
// (The same channel carries send_file_to_app, an outside agent's way to hand the person
// a file in the app: see sendFile below.)
//
// Asked to "spin up three agents", each harness used to reach for its own helpers:
// Claude Code's Task subagents, Pi's subagents. Those live and die inside the one
// process, so the Privateer app never sees them and the person can't open, drive or
// stop them. This is the other way: the agent asks the harbor, and the harbor starts
// REAL agents (Privateer's own, or an outside harness), each on its own relay terminal,
// exactly as if the person had started them from the app. They show in the app's agent
// list, and the person opens and drives them there.
//
//   parent agent ─ tool call ─▶ (MCP server / Pi extension / native tool)
//                                  ─ harbor.sock {cmd:"fleet"} ─▶ AgentFleet ─▶ harbor spawn
//
// A parent is known by a random token the harbor hands it at start (registerParent).
// The token is not the security boundary (harbor.sock is owner-only, and anything that
// can reach it can already do more than this); it groups a parent's agents, so `list`,
// `message` and `stop` only ever see the ones that parent started, and it tells the
// harbor whose folder and privacy the new agents inherit.
//
// Rules:
//   • Starting asks the person driving the parent. The parent's own gate does it for the
//     harnesses Privateer gates (Claude Code, Pi, Privateer agents: permissions/classify.ts
//     knows these tool names); for ACP agents, whose own settings decide what they ask
//     about, the fleet asks itself (FleetParent.confirm).
//   • Started agents get no fleet tool of their own: one level, so an agent can't start
//     agents that start agents.
//   • Bounded: MAX_PER_CALL per call, MAX_LIVE running per parent.
//   • One may have Copilot (this computer's screen, mouse and keyboard). That agent runs
//     in the Privateer desktop app, not here, because Copilot's bar and stop controls do,
//     and the app asks the person itself before it starts (harbor/desktopLink.ts).
//   • A private parent (the desktop started it for itself) starts private agents, and a
//     shared one shared agents: read at each start, because the person can share the
//     parent later and drive it from a phone, which never lists a private agent.

import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { COPILOT_MODES } from "./agentsTools.mjs";

export const MAX_PER_CALL = 6;
export const MAX_LIVE = 8;
const MAX_TASK_CHARS = 20_000;
const ANSWER_PREVIEW_CHARS = 4000;
/** The longest one `list` waits: under the minute some harnesses give a tool call. */
const MAX_WAIT_S = 50;

/** The harness id for Privateer's own agent (every other id is an outside agent's, catalog.ts). */
export const PRIVATEER_HARNESS = "privateer";

export interface FleetHarness {
  id: string;
  name: string;
  installed: boolean;
  /** Other names it goes by ("claude" for claude-code), catalog.ts. */
  aliases?: string[];
}

const looseName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The harness a model meant. Models write what the person said ("Claude Code",
 * "claude", "codex cli"), not our ids, so id, name and aliases all count, ignoring case,
 * spaces and dashes. PRIVATEER_HARNESS for Privateer's own; null when nothing matches.
 */
export function matchHarness(typed: string, outside: FleetHarness[]): string | null {
  const t = looseName(typed);
  if (!t) return null;
  if (t === PRIVATEER_HARNESS || t === "privateeragent") return PRIVATEER_HARNESS;
  const hit = outside.find((h) => [h.id, h.name, ...(h.aliases ?? [])].some((n) => looseName(n) === t))
    // "claude code cli", "gemini cli": the name with a trailing word the person added.
    ?? outside.find((h) => t.endsWith("cli") && [h.id, h.name].some((n) => looseName(n) === t.slice(0, -3)));
  return hit?.id ?? null;
}

/** What a started agent reports back as it works (harbor → fleet). */
export interface ChildReport {
  /** A turn is running. */
  running?: boolean;
  /** The closing answer of the last turn. */
  answer?: string;
  /** The last turn failed. */
  failed?: boolean;
  /** It is holding a question or an approval for the person. */
  waiting?: boolean;
  /** The session ended. */
  ended?: boolean;
  /** Why, when there is something to say ("the person closed Copilot"). */
  endedWhy?: string;
}

export type CopilotMode = "act" | "teach" | "full";

export interface ChildRequest {
  harness: string;
  task: string;
  title?: string;
  cwd: string;
  model?: string;
  /** Start it with Copilot on, in this mode. Privateer's own agent only. */
  copilot?: CopilotMode;
  private: boolean;
  /** The agent that asked, for the new agent's label and log. */
  parentName: string;
  report: (r: ChildReport) => void;
}

export interface SpawnedChild {
  termId: string;
  label: string;
  /** Send it another message (a new turn, or steer the running one). */
  send(text: string): void;
  stop(): Promise<void>;
}

export interface FleetDeps {
  spawn(req: ChildRequest): Promise<SpawnedChild>;
  /** The outside harnesses this computer has (Privateer's own is added here). */
  harnesses(): FleetHarness[] | Promise<FleetHarness[]>;
  log?: (line: string) => void;
}

export interface FleetParent {
  termId: string;
  /** "Claude Code", "Privateer", … */
  name: string;
  cwd: string;
  /** Only this computer sees it. A function when that can change while it runs (Share). */
  private: boolean | (() => boolean);
  /**
   * Set for a parent whose own gate doesn't stop our tool calls (ACP agents): asked
   * before any start. Resolve true only on an explicit yes.
   */
  confirm?: (title: string, detail: string) => Promise<boolean>;
  /**
   * Its send_file_to_app (agentsTools.mjs): stream a file, by absolute path, to whoever
   * has this agent open in the app. Unset for a parent with no app connection of its own.
   */
  sendFile?: (absPath: string) => Promise<FleetResult>;
  /**
   * Only send_file_to_app: an agent another agent started. One level, so it starts none
   * of its own; this is where that holds, whatever tools its harness lists.
   */
  filesOnly?: boolean;
}

interface Child {
  ref: string;
  termId: string;
  label: string;
  harness: string;
  title: string;
  cwd: string;
  startedAt: number;
  running: boolean;
  waiting: boolean;
  failed: boolean;
  ended: boolean;
  endedWhy: string;
  answer: string;
  copilot: boolean;
  handle: SpawnedChild;
}

interface ParentEntry extends FleetParent {
  children: Child[];
  seq: number;
}

export interface StartItem {
  harness?: string;
  task: string;
  title?: string;
  folder?: string;
  model?: string;
  copilot?: CopilotMode;
}

export interface FleetResult {
  ok: boolean;
  /** For the model: what happened, in words. */
  text: string;
  /** Structured, for tests and callers that want it. */
  data?: unknown;
}

/** Where a started agent works: the parent's folder unless it names another. Exported for the test. */
export function resolveFolder(folder: string | undefined, parentCwd: string): { ok: true; cwd: string } | { ok: false; error: string } {
  const raw = (folder ?? "").trim();
  if (!raw) return { ok: true, cwd: parentCwd };
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? resolve(homedir(), raw.slice(2)) : raw;
  const cwd = isAbsolute(expanded) ? resolve(expanded) : resolve(parentCwd, expanded);
  try {
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { ok: false, error: `There's no folder at ${cwd}.` };
  } catch {
    return { ok: false, error: `Couldn't open ${cwd}.` };
  }
  return { ok: true, cwd };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** The start call's agents, checked. Exported for the test. */
export function parseStartItems(args: unknown): { ok: true; items: StartItem[] } | { ok: false; error: string } {
  const list = (args as { agents?: unknown })?.agents;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, error: "Give `agents`: a list with one entry per agent, each with a `task`." };
  if (list.length > MAX_PER_CALL) return { ok: false, error: `At most ${MAX_PER_CALL} agents per call.` };
  const items: StartItem[] = [];
  for (const [i, raw] of list.entries()) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const task = str(o.task).trim();
    if (!task) return { ok: false, error: `Agent ${i + 1} has no task. Each agent needs a \`task\`: what it should do.` };
    if (task.length > MAX_TASK_CHARS) return { ok: false, error: `Agent ${i + 1}'s task is too long (${task.length} characters; the most is ${MAX_TASK_CHARS}).` };
    const copilot = str(o.copilot).trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (copilot && !Object.hasOwn(COPILOT_MODES, copilot)) {
      return { ok: false, error: `Agent ${i + 1}: \`copilot\` is one of ${Object.keys(COPILOT_MODES).map((m) => `"${m}"`).join(", ")}.` };
    }
    items.push({
      task,
      ...(str(o.harness).trim() ? { harness: str(o.harness).trim().toLowerCase() } : {}),
      ...(str(o.title).trim() ? { title: str(o.title).trim().slice(0, 48) } : {}),
      ...(str(o.folder).trim() ? { folder: str(o.folder).trim() } : {}),
      ...(str(o.model).trim() ? { model: str(o.model).trim() } : {}),
      ...(copilot ? { copilot: COPILOT_MODES[copilot as keyof typeof COPILOT_MODES] } : {}),
    });
  }
  if (items.filter((i) => i.copilot).length > 1) return { ok: false, error: "Only one agent at a time can have Copilot: there is one mouse." };
  return { ok: true, items };
}

function nameOf(id: string, outside: FleetHarness[]): string {
  if (id === PRIVATEER_HARNESS) return "Privateer";
  return outside.find((h) => h.id === id)?.name ?? id;
}

function statusOf(c: Child): string {
  if (c.ended) return c.endedWhy ? `ended: ${c.endedWhy}` : "ended";
  if (c.waiting) return "waiting for the person";
  if (c.running) return "working";
  if (c.failed) return "stopped on an error";
  return c.answer ? "done, idle" : "idle";
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** What the person is asked before a start. Exported for the test and the gate (permissions/classify.ts). */
export function describeStart(items: StartItem[], harnessName: (id: string) => string): { title: string; detail: string } {
  const n = items.length;
  const named = (i: StartItem) => `${harnessName(i.harness ?? PRIVATEER_HARNESS)}${i.copilot ? " with Copilot" : ""}`;
  const names = [...new Set(items.map(named))];
  const title = `Start ${n === 1 ? "an agent" : `${n} agents`} (${names.join(", ")})`;
  const detail = items
    .map((i, k) => `${k + 1}. ${named(i)}${i.copilot ? " (sees this computer's screen, uses its mouse and keyboard)" : ""}${i.folder ? ` in ${i.folder}` : ""}: ${oneLine(i.title ? `${i.title}. ${i.task}` : i.task, 200)}`)
    .join("\n");
  return { title, detail };
}

export class AgentFleet {
  private readonly parents = new Map<string, ParentEntry>();

  constructor(private readonly deps: FleetDeps) {}

  /** A new parent's token. It goes to that agent alone (its MCP server's or extension's env). */
  registerParent(p: FleetParent): string {
    const token = randomBytes(24).toString("base64url");
    this.parents.set(token, { ...p, children: [], seq: 0 });
    return token;
  }

  /**
   * The parent ended. The agents it started keep running: they are the person's now,
   * in the app's list like any other.
   */
  dropParent(token: string): void {
    this.parents.delete(token);
  }

  /** A parent that can't be asked (a desktop window, over the socket) was shared or unshared. */
  setPrivate(token: string, isPrivate: boolean): boolean {
    const parent = this.parents.get(token);
    if (!parent) return false;
    parent.private = isPrivate;
    return true;
  }

  private async outside(): Promise<FleetHarness[]> {
    try { return await this.deps.harnesses(); } catch { return []; }
  }

  async handle(token: string, op: string, args: unknown): Promise<FleetResult> {
    const parent = this.parents.get(token);
    if (!parent) return { ok: false, text: "This agent can't use Privateer's tools (its session isn't known to the harbor any more)." };
    if (op === "send_file") return this.sendFile(parent, args);
    if (parent.filesOnly) return { ok: false, text: "An agent started by another agent can't start or manage agents of its own." };
    switch (op) {
      case "harnesses":
        return this.harnesses(await this.outside());
      case "start":
        return this.start(parent, args);
      case "list":
        await this.settled(parent, args);
        return this.list(parent, await this.outside());
      case "list+harnesses": {
        await this.settled(parent, args);
        const outside = await this.outside();
        const mine = this.list(parent, outside);
        const h = this.harnesses(outside);
        return { ok: true, text: `${mine.text}\n\n${h.text}`, data: { agents: mine.data, harnesses: h.data } };
      }
      case "message":
        return this.message(parent, args);
      case "stop":
        return this.stop(parent, args);
      default:
        return { ok: false, text: `Unknown request "${op}".` };
    }
  }

  // The file was read by nobody yet: the parent's own session reads and sends it, so it
  // goes to the app that has THAT agent open. Privateer's gate already asked about this
  // call for Claude Code and Pi (permissions/classify.ts: a read of the path); an ACP
  // agent's own settings decide, as for any file it reads and could quote in a reply.
  private async sendFile(parent: ParentEntry, args: unknown): Promise<FleetResult> {
    const path = str((args as { path?: unknown } | undefined)?.path).trim();
    if (!path || !isAbsolute(path)) return { ok: false, text: "Give `path`: the file to send." };
    if (!parent.sendFile) return { ok: false, text: "This session isn't connected to the Privateer app, so it can't send files there. Say where the file is instead." };
    try {
      return await parent.sendFile(path);
    } catch (e) {
      return { ok: false, text: `Couldn't send the file: ${(e as Error).message || "unknown error"}.` };
    }
  }

  private harnesses(outside: FleetHarness[]): FleetResult {
    const list: FleetHarness[] = [{ id: PRIVATEER_HARNESS, name: "Privateer", installed: true }, ...outside];
    const lines = list.map((h) => `- ${h.id}: ${h.name}${h.installed ? "" : " (not installed on this computer)"}`);
    return { ok: true, text: `Harnesses on this computer:\n${lines.join("\n")}`, data: list };
  }

  private async start(parent: ParentEntry, args: unknown): Promise<FleetResult> {
    const parsed = parseStartItems(args);
    if (!parsed.ok) return { ok: false, text: parsed.error };
    const items = parsed.items;
    const live = parent.children.filter((c) => !c.ended).length;
    if (live + items.length > MAX_LIVE) {
      return { ok: false, text: `That would make ${live + items.length} running agents; the most one agent can start is ${MAX_LIVE} at a time. Stop some first (stop_agents), or start fewer.` };
    }
    // Every harness and folder checked before anything starts, so a bad entry doesn't
    // leave half the batch running.
    const outside = await this.outside();
    const known = new Map(outside.map((h) => [h.id, h]));
    const harnessName = (id: string) => nameOf(id, outside);
    const planned: { item: StartItem; harness: string; cwd: string }[] = [];
    for (const [i, item] of items.entries()) {
      const harness = item.harness ? matchHarness(item.harness, outside) : PRIVATEER_HARNESS;
      if (!harness) {
        const ids = [PRIVATEER_HARNESS, ...outside.filter((h) => h.installed).map((h) => h.id)].map((id) => `"${id}"`).join(", ");
        return { ok: false, text: `Agent ${i + 1}: there's no harness called "${item.harness}". Installed here: ${ids}.` };
      }
      if (harness !== PRIVATEER_HARNESS) {
        const h = known.get(harness)!;
        if (item.copilot) return { ok: false, text: `Agent ${i + 1}: only a Privateer agent can have Copilot, not ${h.name}. Leave out \`harness\`.` };
        if (!h.installed) return { ok: false, text: `Agent ${i + 1}: ${h.name} isn't installed on this computer.` };
      }
      const folder = resolveFolder(item.folder, parent.cwd);
      if (!folder.ok) return { ok: false, text: `Agent ${i + 1}: ${folder.error}` };
      planned.push({ item: { ...item, harness }, harness, cwd: folder.cwd });
    }
    if (parent.confirm) {
      const ask = describeStart(planned.map((p) => p.item), harnessName);
      let yes = false;
      try { yes = await parent.confirm(ask.title, ask.detail); } catch { yes = false; }
      if (!yes) return { ok: false, text: "The person didn't agree to start these agents. Don't try again unless they ask." };
    }

    const results = await Promise.all(planned.map(async ({ item, harness, cwd }) => {
      const ref = `a${++parent.seq}`;
      const child: Partial<Child> & { ref: string } = { ref };
      // One in the desktop app can report before its start has been answered.
      const early: ChildReport[] = [];
      const report = (r: ChildReport): void => {
        const c = parent.children.find((x) => x.ref === ref);
        if (!c) { early.push(r); return; }
        if (c.ended) return;
        if (r.running !== undefined) c.running = r.running;
        if (r.waiting !== undefined) c.waiting = r.waiting;
        if (r.failed !== undefined) c.failed = r.failed;
        if (r.answer !== undefined) c.answer = r.answer;
        if (r.ended) { c.ended = true; c.endedWhy = r.endedWhy ?? ""; c.running = false; c.waiting = false; }
      };
      try {
        const handle = await this.deps.spawn({
          harness,
          task: item.task,
          ...(item.title ? { title: item.title } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.copilot ? { copilot: item.copilot } : {}),
          cwd,
          private: typeof parent.private === "function" ? parent.private() : parent.private,
          parentName: parent.name,
          report,
        });
        const full: Child = {
          ref, termId: handle.termId, label: handle.label, harness, title: item.title ?? "", cwd,
          startedAt: Date.now(), running: true, waiting: false, failed: false, ended: false, endedWhy: "", answer: "", copilot: !!item.copilot, handle,
        };
        parent.children.push(full);
        for (const r of early) report(r);
        this.deps.log?.(`fleet: ${parent.name} (${parent.termId}) started ${harness} ${handle.termId}`);
        return { ok: true as const, child: full };
      } catch (e) {
        return { ok: false as const, ref: child.ref, harness, error: (e as Error).message || "it didn't start" };
      }
    }));

    const started = results.filter((r) => r.ok).map((r) => (r as { child: Child }).child);
    const failed = results.filter((r) => !r.ok) as { harness: string; error: string }[];
    const lines: string[] = [];
    if (started.length) {
      lines.push(`Started ${started.length} agent${started.length === 1 ? "" : "s"}. They're working now, and each is in the Privateer app's agent list, where the person can open and drive it:`);
      for (const c of started) lines.push(`- ${c.ref}: ${c.label} (${harnessName(c.harness)}, in ${c.cwd})`);
      const pilot = started.find((c) => c.copilot);
      if (pilot) lines.push(`${pilot.ref} has Copilot: direct it with message_agent, one clear step or goal at a time, and read what it did with list_agents and its wait option. It answers in words; you don't get the screen. Payments, permanent deletion and passwords wait for the person, who can stop it any time. When you're finished, stop_agents turns Copilot off.`);
      lines.push("Check on them with list_agents, which shows each one's status and latest answer. Tell the person they can open these agents in the app.");
    }
    for (const f of failed) lines.push(`- ${harnessName(f.harness)} didn't start: ${f.error}`);
    return {
      ok: started.length > 0,
      text: lines.join("\n"),
      data: { started: started.map((c) => ({ id: c.ref, termId: c.termId, label: c.label, harness: c.harness, folder: c.cwd })), failed },
    };
  }

  /** `wait`: until none of the parent's agents is working, or that many seconds. */
  private async settled(parent: ParentEntry, args: unknown): Promise<void> {
    const s = Number((args as { wait?: unknown } | undefined)?.wait);
    if (!(s > 0)) return;
    const until = Date.now() + Math.min(s, MAX_WAIT_S) * 1000;
    while (Date.now() < until && parent.children.some((c) => c.running && !c.waiting && !c.ended)) {
      await new Promise((r) => setTimeout(r, Math.min(200, until - Date.now())));
    }
  }

  private list(parent: ParentEntry, outside: FleetHarness[]): FleetResult {
    if (!parent.children.length) return { ok: true, text: "You haven't started any agents.", data: [] };
    const rows = parent.children.map((c) => ({
      id: c.ref,
      label: c.label,
      harness: c.harness,
      folder: c.cwd,
      status: statusOf(c),
      ...(c.answer ? { latestAnswer: c.answer.slice(0, ANSWER_PREVIEW_CHARS) } : {}),
    }));
    const text = rows
      .map((r) => `- ${r.id}: ${r.label} (${nameOf(r.harness, outside)}): ${r.status}${r.latestAnswer ? `\n  Latest answer: ${r.latestAnswer.replace(/\n/g, "\n  ")}` : ""}`)
      .join("\n");
    return { ok: true, text, data: rows };
  }

  private pick(parent: ParentEntry, id: unknown): Child | undefined {
    const s = str(id).trim();
    return parent.children.find((c) => c.ref === s || c.termId === s);
  }

  private message(parent: ParentEntry, args: unknown): FleetResult {
    const o = (args ?? {}) as Record<string, unknown>;
    const c = this.pick(parent, o.id);
    if (!c) return { ok: false, text: `You didn't start an agent "${str(o.id)}". list_agents shows yours.` };
    if (c.ended) return { ok: false, text: `${c.ref} has ended${c.endedWhy ? `: ${c.endedWhy}. Don't start another unless they ask` : ""}.` };
    const text = str(o.text).trim();
    if (!text) return { ok: false, text: "Give `text`: the message to send." };
    if (text.length > MAX_TASK_CHARS) return { ok: false, text: "That message is too long." };
    c.handle.send(text);
    c.running = true;
    return { ok: true, text: `Sent to ${c.ref} (${c.label}).` };
  }

  private async stop(parent: ParentEntry, args: unknown): Promise<FleetResult> {
    const o = (args ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(o.ids) ? o.ids.map(str) : [];
    const targets = o.all === true ? parent.children.filter((c) => !c.ended) : ids.map((id) => this.pick(parent, id)).filter((c): c is Child => !!c && !c.ended);
    if (!targets.length) return { ok: false, text: "Nothing to stop. Give `ids` from list_agents, or `all: true`." };
    await Promise.all(targets.map(async (c) => {
      try { await c.handle.stop(); } catch { /* already gone */ }
      c.ended = true;
      c.running = false;
    }));
    return { ok: true, text: `Stopped ${targets.map((c) => c.ref).join(", ")}.` };
  }
}
