import { describe, expect, it, vi } from 'vitest';
import type { AssistantSource } from '@knowledge/contracts';
import { AssistantClient } from '../src/assistant/assistant.client.js';
import { TOOL_LABEL_CHARS, toolCallLabel } from '../src/assistant/assistant-tool-label.js';

/**
 * The name a tool call's transcript row shows instead of its raw JSON (#1598).
 *
 * What is pinned:
 * 1. A page tool names the page: the title of the first page source the call
 *    returned, never the UUID in its arguments.
 * 2. A search names the query the model wrote; a fetch names the URL's host
 *    and path with no scheme and no query string.
 * 3. A repository tool names the path it was given — `code_search` names the
 *    query it searched for, which is the argument the shipped tool takes.
 * 4. Anything else is `undefined`: an unknown tool, unparseable arguments, a
 *    page tool that returned no page, a blank query, a URL that will not parse.
 *    The UI draws the verb alone for those, never raw JSON.
 * 5. The label is capped at 120 characters, ellipsised — a long page title
 *    must not turn into the wall of text this issue removed.
 * 6. A failed call keeps its label where the arguments name a target: the
 *    query is still the query when the search errored.
 */

const PAGE_ID = '11111111-1111-4111-8111-111111110001';

const PAGE: AssistantSource = {
  documentId: PAGE_ID,
  title: 'Архитектура платежей',
  factClass: 'explicit',
};

const args = (value: Record<string, unknown>): string => JSON.stringify(value);

describe('toolCallLabel', () => {
  it('names a read page by its title, not by the UUID in its arguments', () => {
    expect(
      toolCallLabel('read_document', args({ documentId: PAGE_ID }), { sources: [PAGE] }),
    ).toBe('Архитектура платежей');
  });

  it('names the pages a graph walk and a relations list reached', () => {
    const second: AssistantSource = {
      documentId: '11111111-1111-4111-8111-111111110002',
      title: 'Схема списаний',
      factClass: 'inferred',
    };
    for (const tool of ['explore_document_graph', 'list_relations']) {
      expect(
        toolCallLabel(tool, args({ documentId: PAGE_ID }), { sources: [PAGE, second] }),
      ).toBe('Архитектура платежей');
    }
  });

  it('skips a web source a page tool happened to return', () => {
    const web: AssistantSource = {
      kind: 'web',
      url: 'https://example.com/a',
      site: 'example.com',
      title: 'A web page',
    };
    expect(toolCallLabel('read_document', args({}), { sources: [web, PAGE] })).toBe(
      'Архитектура платежей',
    );
  });

  it('takes the first page source, and says nothing when that one has no title', () => {
    const untitled = { documentId: PAGE_ID, title: '   ' } as AssistantSource;
    const second: AssistantSource = {
      documentId: '11111111-1111-4111-8111-111111110002',
      title: 'Схема списаний',
      factClass: 'inferred',
    };
    expect(toolCallLabel('read_document', args({}), { sources: [untitled] })).toBeUndefined();
    // The first page source decides: a later titled page is not substituted
    // for it, because that page is not the one the call led with.
    expect(
      toolCallLabel('read_document', args({}), { sources: [untitled, second] }),
    ).toBeUndefined();
  });

  it('names internal searches but keeps web queries out of the trace', () => {
    expect(toolCallLabel('web_search', args({ query: 'private' }), {})).toBeUndefined();
    for (const tool of ['search_knowledge', 'search_chat']) {
      expect(
        toolCallLabel(tool, args({ query: 'срок жизни сессии', limit: 5 }), { sources: [] }),
      ).toBe('срок жизни сессии');
    }
  });

  it('names a fetched URL by host and path, without scheme or query string', () => {
    expect(
      toolCallLabel('web_fetch', args({ url: 'https://docs.example.com/auth/session?utm=x#top' }), {
        sources: [],
      }),
    ).toBe('docs.example.com/auth/session');
    expect(
      toolCallLabel('web_fetch', args({ url: 'https://example.com' }), { sources: [] }),
    ).toBe('example.com');
    // A model sometimes drops the scheme; the reader still wants the host.
    expect(
      toolCallLabel('web_fetch', args({ url: 'example.com/docs' }), { sources: [] }),
    ).toBe('example.com/docs');
  });

  it('names a repository call by the path it read, listed or outlined', () => {
    for (const tool of ['code_read', 'code_tree', 'code_outline']) {
      expect(
        toolCallLabel(tool, args({ connectorId: 'c-1', path: 'apps/api/src/agent.ts' }), {
          sources: [],
        }),
      ).toBe('apps/api/src/agent.ts');
    }
  });

  it('names a code search by its query — the argument the shipped tool takes', () => {
    expect(
      toolCallLabel('code_search', args({ connectorId: 'c-1', query: 'createHmac' }), {
        sources: [],
      }),
    ).toBe('createHmac');
  });

  it('never substitutes another argument for a target the call did not name', () => {
    // A blank query with a path beside it is not a search for that path; a
    // query on a read tool is not the file it read.
    expect(
      toolCallLabel('code_search', args({ connectorId: 'c-1', path: 'src/a.ts' }), {
        sources: [],
      }),
    ).toBeUndefined();
    expect(
      toolCallLabel('code_read', args({ connectorId: 'c-1', query: 'createHmac' }), {
        sources: [],
      }),
    ).toBeUndefined();
  });

  it('returns undefined for an unknown tool, unparseable arguments and a blank target', () => {
    expect(toolCallLabel('mark_outdated', args({ documentId: PAGE_ID }), { sources: [] }))
      .toBeUndefined();
    expect(toolCallLabel('search_knowledge', '{not json', { sources: [] })).toBeUndefined();
    expect(toolCallLabel('search_knowledge', '[]', { sources: [] })).toBeUndefined();
    expect(toolCallLabel('search_knowledge', args({ query: '   ' }), { sources: [] }))
      .toBeUndefined();
    expect(toolCallLabel('web_fetch', args({ url: 'javascript:alert(1)' }), { sources: [] }))
      .toBeUndefined();
    expect(toolCallLabel('web_fetch', args({ url: 'https://' }), { sources: [] })).toBeUndefined();
  });

  it('names the query even when the call returned no sources', () => {
    expect(
      toolCallLabel('search_knowledge', args({ query: 'деплой' }), { sources: [] }),
    ).toBe('деплой');
  });

  it('caps a long label at 120 characters, ellipsised', () => {
    const long = 'а'.repeat(TOOL_LABEL_CHARS + 40);
    const label = toolCallLabel('search_knowledge', args({ query: long }), { sources: [] });
    expect(label).toHaveLength(TOOL_LABEL_CHARS);
    expect(label?.endsWith('…')).toBe(true);
    expect(label?.startsWith('а'.repeat(TOOL_LABEL_CHARS - 1))).toBe(true);
  });

  it('does not cap a label exactly at the limit', () => {
    const exact = 'б'.repeat(TOOL_LABEL_CHARS);
    expect(toolCallLabel('search_knowledge', args({ query: exact }), { sources: [] }))
      .toBe(exact);
  });

  it('returns undefined when a page tool returns no sources at all', () => {
    expect(toolCallLabel('read_document', args({ documentId: PAGE_ID }), {})).toBeUndefined();
  });
});

/**
 * The label at the layer that owns `ok` (#1598): a failed call keeps the target
 * it named, and a call the round never offered carries no label at all — it
 * never ran, so it has no target.
 */
describe('the trace the harness records', () => {
  /** One round asking for these calls, then a closing answer. */
  function clientAsking(names: string[]) {
    const client = new AssistantClient({} as never);
    let round = 0;
    (client as unknown as { create: unknown }).create = async () => {
      round += 1;
      if (round === 1) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: names.map((name, n) => ({
                  id: `c${n}`,
                  type: 'function',
                  function: { name, arguments: JSON.stringify({ query: 'деплой' }) },
                })),
              },
            },
          ],
        };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Готово.' } }] };
    };
    return client;
  }

  it('passes web arguments to the executor but omits them from the saved trace', async () => {
    const client = clientAsking(['web_search', 'web_fetch']);
    const execute = vi.fn(async () => ({ content: '{}', ok: true }));
    const { trace } = await client.runWithTools(
      { config: { maxToolCalls: 6, model: 'fake' }, userId: 'u', operation: 'ask' } as never,
      [{ role: 'user', content: 'q' }],
      [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
      execute,
    );
    expect(execute).toHaveBeenCalledWith('web_search', { query: 'деплой' }, 'c0', 28_000);
    expect(trace).toEqual([
      { tool: 'web_search', arguments: '', ok: true },
      { tool: 'web_fetch', arguments: '', ok: false },
    ]);
  });

  it('keeps the label of a failed call and leaves the refused one label-less', async () => {
    const client = clientAsking(['search_knowledge', 'not_offered']);
    const execute = vi.fn(async () => ({
      content: '{"error":"upstream"}',
      ok: false,
      label: 'деплой',
    }));
    const { trace } = await client.runWithTools(
      { config: { maxToolCalls: 6, model: 'fake' }, userId: 'u', operation: 'ask' } as never,
      [{ role: 'user', content: 'q' }],
      [
        {
          type: 'function' as const,
          function: { name: 'search_knowledge', parameters: { type: 'object' } },
        },
      ],
      execute,
    );
    expect(trace).toEqual([
      { tool: 'search_knowledge', arguments: '{"query":"деплой"}', ok: false, label: 'деплой' },
      { tool: 'not_offered', arguments: '{"query":"деплой"}', ok: false },
    ]);
    // The refused name never reached the executor.
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
