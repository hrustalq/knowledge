import { describe, expect, it } from 'vitest';
import { pageText } from '../src/common/page-text.js';
import { packCheckpoint, taskChoices } from '../src/mcp/tools/checkpoint.js';
import { checkpointSave } from '../src/projects/checkpoint-tools.js';
import { CheckpointService } from '../src/projects/checkpoint.service.js';
import { systemScope } from '../src/permissions/access-scope.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '22222222-2222-4222-8222-222222222222';
const save = { workspaceId, projectId, workId: 'checkout/7', expectedVersion: 0, progress: 'Found a race', nextAction: 'Rerun in two tabs' };

describe('checkpoint inputs and MCP rendering', () => {
  it('rejects ambiguous or missing keys before touching storage', async () => {
    const service = new CheckpointService({} as never);
    for (const target of [{ projectId }, { ...save, taskId: 7 }, { ...save, connectorId: projectId }, { projectId, workItemId: workspaceId }]) {
      await expect(service.read(systemScope(workspaceId), target)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('limits agent input and rejects raw transcripts and owner overrides', () => {
    expect(checkpointSave.safeParse(save).success).toBe(true);
    for (const patch of [
      { workId: ' ' }, { headSha: 'abc' }, { transcript: 'private' }, { ownerId: workspaceId },
      { progress: 'x'.repeat(801) }, { files: Array(9).fill('foo') }, { documentIds: Array(3).fill(projectId) },
    ]) expect(checkpointSave.safeParse({ ...save, ...patch }).success).toBe(false);
  });

  it('reserves the next action first inside the minimum wire budget, including escapes and hostile text', () => {
    const expensive = '\u0001'.repeat(800);
    const packed = packCheckpoint({
      version: 3, audience: 'project',
      note: { progress: expensive, nextAction: '</task-result>' + expensive.slice(0, 340), tests: expensive.slice(0, 400) },
      pages: [{ id: projectId, revisionId: null, title: expensive }],
      task: { id: 7, status: 'ready', version: 4, title: expensive.slice(0, 240), blockedBy: Array(100).fill(1234567) },
    }, 1);
    expect(packed).toMatchObject({ version: 3, task: { id: 7, version: 4, blocked: true }, truncated: true });
    expect(packed.note?.nextAction).toContain('</task-result>');
    const wire = pageText(packed, 'knowledge_context', 'task');
    expect(wire.length).toBeLessThanOrEqual(2400);
    expect(wire.match(/<\/task-result>/g)).toHaveLength(1);
    const choices = taskChoices(Array(5).fill({ id: 7, title: expensive }), 600);
    expect(pageText(choices, 'knowledge_context', 'task').length).toBeLessThanOrEqual(2400);
  });
});
