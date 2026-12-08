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
 * An outside agent's id: a built-in ("pi", "claude-code", "openclaw", "gemini"), a preset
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
  notify(text: string): void;
}

export interface ExternalDriver {
  readonly kind: ExternalKind;
  /** "provider:id" once known, for the app's banner. */
  readonly model: string | undefined;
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
  /** The child went away. `expected` is false for a crash. */
  onExit(info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean; stderrTail: string }): void;
}
