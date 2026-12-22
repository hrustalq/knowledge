import { vi } from 'vitest';
import { AssistantClient } from '../src/assistant/assistant.client.js';

type Evidence = { manifestIndex: number; start: number; end: number; path: string; text: string };
type Request = { messages: { role: string; content: string }[]; model: string };

export function evidence(request: Request): Evidence[] {
  return JSON.parse(request.messages[1].content.split('\n')[2]);
}

export function answer(request: Request, overrides: object = {}, finish = 'stop') {
  const covered = evidence(request).map(({ manifestIndex, start, end }) => ({ manifestIndex, start, end }));
  const content = JSON.stringify({ verdict: 'pass', covered, findings: [], ...overrides });
  return { choices: [{ finish_reason: finish, message: { content } }] };
}

export function offlineProvider(usage: { record: unknown }) {
  const client = new AssistantClient(usage as never);
  const create = vi.fn(async (request: Request) => answer(request));
  const warn = vi.fn();
  Object.assign(client, { clientFor: () => ({ chat: { completions: { create } } }), logger: { warn } });
  return { client, create, warn };
}
