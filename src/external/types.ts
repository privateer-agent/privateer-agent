// EXTERNAL AGENTS — another vendor's coding agent, driven from the Privateer app.
//
// Privateer's own terminals reach the app through RemoteBridge + RelayClient. An
// external agent rides the SAME path: a host process (external/host.ts) starts the
// foreign agent as a child, translates its stream into EngineEvents, and registers on
// the relay as one more terminal. The phone and the desktop app then find it in their
// terminal lists and drive it with the screens they already have.
//
// What changes for the user is WHERE the work goes, and the app must say so: an
// external agent talks to its own model provider with its own settings, so none of
// Privateer's privacy guarantees (TEE inference, ZDR routing, the PII filter) cover
// it. The `external` block of the context frame and the `ext-` termId prefix are how
// the app knows to badge it.
//
// A driver is Pi-free and relay-free on purpose, so each one can be tested against a
// fake child process with nothing else running.

import type { EngineEvent } from "../engine/events.ts";

/**
 * An outside agent's id: a built-in ("pi", "claude-code", "openclaw", "antigravity"), a preset
 * ACP agent ("codex", "cursor", …) or one the person added (catalog.ts). It is part of
 * the termId, so it is short and plain: catalog.ts AGENT_ID_RE.
 */
export type ExternalKind = string;

/** The termId prefix the app reads to badge a row before any frame arrives. */
export const EXTERNAL_TERM_PREFIX = "ext-";

/**
 * The questions an external agent puts to its user. The host answers them through the
 * bridge (the phone or the desktop app); a driver only knows it asked.
 */
export interface ExternalUi {
  /**
   * A tool is about to run. Resolve true to let it run. Fail closed: anything other
   * than an explicit allow must resolve false.
   */
  approveTool(toolName: string, input: unknown, signal: AbortSignal): Promise<boolean>;
  /** A yes/no question the agent itself asked (not a tool approval). */
  confirm(title: string, message: string, signal: AbortSignal): Promise<boolean>;
  select(title: string, options: string[], signal: AbortSignal): Promise<string | undefined>;
  input(title: string, placeholder: string | undefined, signal: AbortSignal): Promise<string | undefined>;
  /**
   * A question with everything it came with. Resolves with the labels chosen (one, or
   * several when `multi`), the person's own words among them when `other`; undefined when
   * they declined.
   */
  ask(q: ExternalQuestion, signal: AbortSignal): Promise<string[] | undefined>;
  notify(text: string): void;
}

export interface ExternalQuestion {
  title: string;
  header?: string;
  options: { label: string; hint?: string; preview?: string }[];
  multi?: boolean;
  /** An answer in the person's own words counts too. */
  other?: boolean;
  /** Declining leaves it out rather than stopping the agent's question. */
  optional?: boolean;
  step?: { n: number; of: number };
}

/** One slash command an outside agent offers, for the app's command list. */
export interface AgentCommand {
  name: string;
  description?: string;
  /** What goes after the name (Claude Code's argumentHint, ACP's input hint). */
  hint?: string;
}

/** One model an outside agent can switch to, in the agent's OWN terms. */
export interface AgentModelChoice {
  /** What the agent's own switch takes (Claude Code "opus", Pi "anthropic/claude-…"). */
  id: string;
  name: string;
  description?: string;
  /** The effort levels this model takes, lowest first; absent = no effort choice. */
  efforts?: string[];
}

/**
 * What the app may change on an outside agent while it runs: its model and its
 * effort, through the agent's OWN switches (Claude Code's control requests, Pi's RPC,
 * ACP's session/set_model or config options). The host relays it as `agent_controls`
 * and turns the app's `/model <id>` and `/effort <level>` into these calls.
 */
export interface AgentControls {
  models: AgentModelChoice[];
  /** The id of the model in use, when it is one of `models`. */
  model?: string;
  effort?: string;
}

/** A driver that can switch model or effort mid-session. */
export interface SwitchableDriver {
  controls(): AgentControls | null;
  /** Resolve with an error message for the person, or undefined once switched. */
  setModel(id: string): Promise<string | undefined>;
  setEffort(level: string): Promise<string | undefined>;
}

export function isSwitchable(d: unknown): d is SwitchableDriver {
  return !!d && typeof (d as SwitchableDriver).controls === "function" && typeof (d as SwitchableDriver).setModel === "function";
}

export interface ExternalDriver {
  readonly kind: ExternalKind;
  /** "provider:id" once known, for the app's banner. */
  readonly model: string | undefined;
  /** The agent's slash commands, for the app's command list. */
  readonly commands?: AgentCommand[];
  /** True from an accepted prompt until the agent settles. */
  readonly running: boolean;
  start(): Promise<void>;
  /**
   * Send the user's message. While a run is in flight it steers that run instead of
   * starting a new one. Never throws: a refusal arrives as an `error` event, so every
   * driven turn ends with exactly one terminal event (finish / aborted / error).
   */
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  /** Shut the child down. Safe to call twice. */
  stop(): Promise<void>;
}

export interface DriverHooks {
  onEvent(ev: EngineEvent): void;
  /** The agent's commands, models or effort changed outside a switch we asked for. */
  onControlsChanged?(): void;
  /** The child went away. `expected` is false for a crash. */
  onExit(info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean; stderrTail: string }): void;
}
