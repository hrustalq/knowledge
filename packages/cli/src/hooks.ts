import * as fs from 'node:fs';
import type { ConfigFile, Profile } from './config.js';
import { memoryModeOf, readConfig, resolveProfile } from './config.js';
import { ApiClient } from './api.js';
import { MemoryApi, chooseBank } from './memory.js';
import { configPath } from './paths.js';

/**
 * `knowledge hook <event>` — the runtime a harness hook entry calls (#1783).
 *
 * A hook file carries no key and no URL: harness hook entries call this
 * command, which reads the event's JSON on stdin and the CLI's own profile for
 * the connection. The contract every handler keeps: read stdin once, never
 * throw, print only what the harness should inject, and always exit 0 so a
 * broken CLI can never wedge a person's agent session.
 *
 * The memory handlers follow the profile's `defaults.memory` mode:
 * - `auto` — `session-start` recalls from the bank and injects the memories;
 *   `stop`/`session-end`/`pre-compact` retain a bounded session digest.
 * - `nudge` — `session-start` prints a one-line reminder naming the memory
 *   tools and the bank; nothing is called and nothing is retained.
 * - `off` — nothing at all.
 */
export const HOOK_EVENTS = ['session-start', 'stop', 'session-end', 'pre-compact'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Characters a session digest may hold: the server masks the text, and the cap keeps the item small. */
export const SESSION_DIGEST_MAX_CHARS = 4_000;
/** Characters `session-start` injects into the harness context at most. */
export const HOOK_INJECT_MAX_CHARS = 2_000;
/** Messages read off the tail of a harness transcript for the digest. */
const TRANSCRIPT_MESSAGES = 20;
/** Longest one transcript message may be inside the digest. */
const TRANSCRIPT_MESSAGE_CHARS = 400;
/** Bytes read from the end of a large transcript file. */
const TRANSCRIPT_TAIL_BYTES = 256_000;

export interface HookHandlerInput {
  event: string;
  payload: Record<string, unknown>;
  /** The resolved profile when it has a server URL; null otherwise. */
  profile: Profile | null;
  /** The harness whose hook entry ran (`--harness` on the command line). */
  harness: string | null;
  /** Injected for tests. */
  fetch?: typeof globalThis.fetch;
}

export interface HookHandler {
  (input: HookHandlerInput): string | Promise<string>;
}

/** Handlers by event. */
export const HOOK_HANDLERS: Partial<Record<string, HookHandler>> = {
  'session-start': sessionStart,
  stop: (input) => retainSessionDigest(input, 'replace'),
  'session-end': (input) => retainSessionDigest(input, 'replace'),
  'pre-compact': (input) => retainSessionDigest(input, 'append'),
};

export interface HookContext {
  cfg?: ConfigFile;
  env?: NodeJS.ProcessEnv;
  profileName?: string;
  harness?: string;
  fetch?: typeof globalThis.fetch;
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
    const stdout = await handler({
      event,
      payload,
      profile: profile.url ? profile : null,
      harness: ctx.harness ?? null,
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    });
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

/* -------------------------------------------------------------------- memory */

function memoryClient(profile: Profile, fetch?: typeof globalThis.fetch): MemoryApi {
  return new MemoryApi(new ApiClient({ url: profile.url!, apiKey: profile.apiKey ?? null, ...(fetch ? { fetch } : {}) }));
}

/** The one-line nudge `session-start` prints in `nudge` mode: no network, just the reminder. */
export function memoryNudgeText(bank: string): string {
  return (
    `Knowledge memory (bank "${bank}"): call knowledge_recall_memory before answering when earlier context matters, ` +
    `and knowledge_retain_memory when you learn something worth keeping.`
  );
}

function sessionStart(input: HookHandlerInput): Promise<string> | string {
  const { profile, payload, fetch } = input;
  if (!profile) return '';
  const mode = memoryModeOf(profile);
  if (mode === 'off') return '';
  const bank = chooseBank(profile);
  if (mode === 'nudge') return memoryNudgeText(bank);
  return recallIntoContext(profile, bank, payload, fetch);
}

async function recallIntoContext(
  profile: Profile,
  bank: string,
  payload: Record<string, unknown>,
  harnessFetch?: typeof globalThis.fetch,
): Promise<string> {
  try {
    const res = await memoryClient(profile, harnessFetch).recall(bank, {
      query: sessionQuery(payload),
      maxTokens: 1200,
    });
    const lines = res.results
      .map((r) => r.text.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .map((text) => `- ${text}`);
    if (lines.length === 0) return '';
    return capText(`## Memory (bank "${bank}")\n${lines.join('\n')}`, HOOK_INJECT_MAX_CHARS);
  } catch {
    return '';
  }
}

/** What `session-start` recalls with when the harness payload carries no prompt. */
export function sessionQuery(payload: Record<string, unknown>): string {
  for (const key of ['prompt', 'query', 'user_prompt']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 4_000);
  }
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  return cwd ? `Recent context and decisions for ${cwd}` : 'Recent context and decisions';
}

async function retainSessionDigest(input: HookHandlerInput, updateMode: 'replace' | 'append'): Promise<string> {
  const { profile, payload, harness, fetch } = input;
  if (!profile) return '';
  if (memoryModeOf(profile) !== 'auto') return '';
  const sessionId = hookSessionId(payload);
  if (!sessionId) return '';
  const content = sessionDigest(payload, harness);
  if (!content) return '';
  const documentId = `session:${harness ?? 'harness'}:${sessionId}`;
  try {
    await memoryClient(profile, fetch).retain(chooseBank(profile), {
      items: [{ content, documentId, updateMode, context: `session ${sessionId}` }],
    });
  } catch {
    // A hook that cannot reach the server is a no-op, never a failed session.
  }
  return '';
}

/**
 * The bounded digest `stop` / `session-end` / `pre-compact` retains: the newest
 * transcript messages, oldest dropped first when they do not fit under the cap
 * (the latest words are the ones worth keeping).
 */
export function sessionDigest(payload: Record<string, unknown>, harness: string | null): string {
  const header: string[] = [];
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  if (cwd) header.push(`Harness: ${harness ?? 'unknown'}; working directory: ${cwd}`);
  const messages = transcriptMessages(transcriptPath(payload));
  if (messages.length > 0) return fitDigest(header.join('\n'), messages);
  const event = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : '';
  if (event) header.push(`Hook event: ${event}`);
  return header.length > 0 ? capText(header.join('\n'), SESSION_DIGEST_MAX_CHARS) : '';
}

/** The header plus as many of the newest `- message` lines as fit in the digest cap. */
function fitDigest(header: string, messages: readonly string[]): string {
  const intro = `${header}${header ? '\n' : ''}Last messages:`;
  let budget = SESSION_DIGEST_MAX_CHARS - intro.length - 1;
  const kept: string[] = [];
  for (let i = messages.length - 1; i >= 0 && budget > 0; i--) {
    const line = `- ${messages[i]}`;
    if (line.length > budget) {
      if (kept.length === 0) kept.unshift(capText(line, budget));
      break;
    }
    kept.unshift(line);
    budget -= line.length + 1;
  }
  return `${intro}\n${kept.join('\n')}`;
}

function transcriptPath(payload: Record<string, unknown>): string | null {
  for (const key of ['transcript_path', 'transcriptPath']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** The last few user/assistant messages of a harness JSONL transcript, bounded and tolerant of odd shapes. */
function transcriptMessages(file: string | null): string[] {
  if (!file) return [];
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return [];
    if (stat.size <= TRANSCRIPT_TAIL_BYTES) {
      text = fs.readFileSync(file, 'utf8');
    } else {
      const fd = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(TRANSCRIPT_TAIL_BYTES);
        fs.readSync(fd, buffer, 0, TRANSCRIPT_TAIL_BYTES, stat.size - TRANSCRIPT_TAIL_BYTES);
        text = buffer.toString('utf8');
        // The first line is cut mid-way; drop it.
        const firstNewline = text.indexOf('\n');
        if (firstNewline !== -1) text = text.slice(firstNewline + 1);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const message = transcriptLineText(line);
    if (message) out.push(message.slice(0, TRANSCRIPT_MESSAGE_CHARS));
  }
  return out.slice(-TRANSCRIPT_MESSAGES);
}

/** One transcript line's text: `message.content` as a string or a list of text blocks. */
export function transcriptLineText(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const message = record.message;
  if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
    return contentText((message as Record<string, unknown>).content);
  }
  return contentText(record.content);
}

function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() ? content.replace(/\s+/g, ' ').trim() : null;
  if (!Array.isArray(content)) return null;
  const texts = content
    .map((part) => {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) return '';
      const p = part as Record<string, unknown>;
      return p.type === 'text' || typeof p.text === 'string' ? String(p.text ?? '') : '';
    })
    .map((t) => t.trim())
    .filter(Boolean);
  return texts.length > 0 ? texts.join(' ').replace(/\s+/g, ' ') : null;
}

/** Cut text at a character cap, marking the cut. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = '…';
  return `${text.slice(0, Math.max(0, max - marker.length)).trimEnd()}${marker}`;
}
