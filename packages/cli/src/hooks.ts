import type { ConfigFile, Profile } from './config.js';
import { readConfig, resolveProfile } from './config.js';
import { configPath } from './paths.js';

/**
 * `knowledge hook <event>` — the runtime a harness hook entry calls (#1783).
 *
 * A hook file carries no key and no URL: harness hook entries call this
 * command, which reads the event's JSON on stdin and the CLI's own profile for
 * the connection. Handlers (`session-start`, `stop`, `pre-compact`) land with
 * the memory hooks issue; this is the skeleton they register in, with the
 * contract every handler keeps: read stdin once, never throw, print only what
 * the harness should inject, and always exit 0 so a broken CLI can never wedge
 * a person's agent session.
 */
export const HOOK_EVENTS = ['session-start', 'stop', 'session-end', 'pre-compact'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookHandler {
  (input: { event: string; payload: Record<string, unknown>; profile: Profile | null }): string | Promise<string>;
}

/** Handlers by event. Empty until the memory hooks issue (#1783) fills it. */
export const HOOK_HANDLERS: Partial<Record<string, HookHandler>> = {};

export interface HookContext {
  cfg?: ConfigFile;
  env?: NodeJS.ProcessEnv;
  profileName?: string;
  handlers?: Partial<Record<string, HookHandler>>;
}

export interface HookOutcome {
  /** What the runtime printed for the harness (nothing for a no-op). */
  stdout: string;
  exitCode: 0;
}

/** Run one hook event. Any failure is swallowed as a no-op: a hook must never break the session. */
export async function runHook(event: string, input: string, ctx: HookContext = {}): Promise<HookOutcome> {
  try {
    const payload = parsePayload(input);
    const handlers = ctx.handlers ?? HOOK_HANDLERS;
    const handler = handlers[event];
    if (!handler) return { stdout: '', exitCode: 0 };
    const env = ctx.env ?? process.env;
    const cfg = ctx.cfg ?? readConfig(configPath(env));
    const { profile } = resolveProfile(cfg, env, ctx.profileName);
    const stdout = await handler({ event, payload, profile: profile.url ? profile : null });
    return { stdout: stdout ? `${stdout.replace(/\n$/, '')}\n` : '', exitCode: 0 };
  } catch {
    return { stdout: '', exitCode: 0 };
  }
}

/** The hook's JSON body; a non-object or unparsable body becomes an empty payload. */
export function parsePayload(input: string): Record<string, unknown> {
  if (!input.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(input);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The session id a harness hook payload carries (`session_id` for Claude Code/Codex, `conversation_id` for Cursor). */
export function hookSessionId(payload: Record<string, unknown>): string | null {
  for (const key of ['session_id', 'conversation_id', 'sessionId']) {
    const value = payload[key];
    if (typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value)) return value;
  }
  return null;
}
