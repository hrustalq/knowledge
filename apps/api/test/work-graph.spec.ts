import { describe, expect, it } from 'vitest';
import type { WorkGraphResponse } from '@knowledge/contracts';
import { estimateTokens } from '../src/ai/ai-usage.service.js';
import { pageText } from '../src/common/page-text.js';
import { packWorkGraph } from '../src/components/work-graph.service.js';

describe('work graph context budget', () => {
  it('trims entire nodes and their edges with the MCP envelope included', () => {
    const input: WorkGraphResponse = {
      nodes: ['root', 'dependency', '🔎'.repeat(1500), 'leaf'].map((title, i) => ({
        kind: 'task', title, taskId: i + 1, status: 'ready', version: 1,
      })),
      edges: [{ from: 1, to: 0, relation: 'blocks' }, { from: 0, to: 2, relation: 'related' }, { from: 2, to: 3, relation: 'parent' }],
      truncated: false, notices: ['partial-index', 'partial-index'],
    };
    const result = packWorkGraph(input, 600);
    expect(result.nodes.map(n => n.title)).toEqual(['root', 'dependency']);
    expect(result.edges).toEqual([{ from: 1, to: 0, relation: 'blocks' }]);
    expect(result.truncated).toBe(true);
    expect(result.notices).toEqual(['partial-index']);
    expect(estimateTokens(pageText(result, 'knowledge_work_graph', 'repo'))).toBeLessThanOrEqual(600);
  });

  it('never silently cuts a single oversized identifier', () => {
    expect(() => packWorkGraph({
      nodes: [{ kind: 'file', title: 'x'.repeat(3000), sourceId: 's', repository: 'repo', branch: 'main', headSha: null }],
      edges: [], notices: [], truncated: false,
    }, 600)).toThrow();
  });
});
