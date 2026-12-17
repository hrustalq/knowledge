import { A2UI_VERSION, KNOWLEDGE_A2UI_CATALOG_ID } from '@knowledge/a2ui';
import { UUID_RE, type AssistantUiBlock } from '@knowledge/contracts';
import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { MAX_INLINE_TEXT_CHARS } from '../documents/dto/documents.dto.js';

const number = { type: 'integer', minimum: 1, description: 'Merge request number without the !' };
export const REVIEW_TOOLS: ChatCompletionFunctionTool[] = [
  {
    type: 'function',
    function: {
      name: 'read_merge_request',
      description: 'Inspect !number, its changes and any conflicting pages with Git markers and both revision IDs. Shows a live review card in chat.',
      parameters: { type: 'object', properties: { number }, required: ['number'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resolve_merge_conflicts',
      description: 'Only when asked to resolve conflicts, read_merge_request first. Supply every conflicting page, preserving unrelated edits and frontmatter. Updates the source branch only. Ask if the intended result is unclear. Never approves or merges.',
      parameters: {
        type: 'object',
        required: ['number', 'resolutions'],
        properties: {
          number,
          resolutions: {
            type: 'array', minItems: 1, maxItems: 20,
            items: {
              type: 'object',
              required: ['documentId', 'content'],
              properties: {
                documentId: { type: 'string' },
                content: { type: 'string', description: 'Whole resolved file without conflict markers' },
              },
            },
          },
        },
      },
    },
  },
];

export function validResolutions(rows: unknown): rows is { documentId: string; content: string }[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > 20) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row?.documentId !== 'string' || !UUID_RE.test(row.documentId)) return false;
    if (typeof row.content !== 'string' || !row.content.trim() || row.content.length > MAX_INLINE_TEXT_CHARS || seen.has(row.documentId)) return false;
    seen.add(row.documentId);
  }
  return true;
}

/** One live surface per MR in the thread. A later inspection moves the same review to the latest reply. */
export function reviewBlock(number: number): AssistantUiBlock {
  const surfaceId = `mr-${number}`;
  return {
    component: 'a2ui',
    surfaceId,
    messages: [{
      version: A2UI_VERSION,
      createSurface: {
        surfaceId,
        catalogId: KNOWLEDGE_A2UI_CATALOG_ID,
        components: [{ id: 'root', component: 'MergeRequest', number }],
      },
    }],
  };
}
