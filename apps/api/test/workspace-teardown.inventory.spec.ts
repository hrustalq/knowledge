import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  WORKSPACE_REFERENCE_ROWS,
  WORKSPACE_ROWS,
  WORKSPACE_TEARDOWN,
  nullWorkspaceReferences,
} from '../src/workspaces/workspace-teardown.inventory.js';

/**
 * #479: a workspace's teardown is only as complete as this inventory. A new
 * table must be filed before it ships, or a deleted workspace would leave its
 * rows behind with nothing pointing at them.
 */
describe('workspace teardown inventory', () => {
  const models = Prisma.dmmf.datamodel.models;
  const hasWorkspaceId = (name: string) => models.find((m) => m.name === name)!.fields.some((f) => f.name === 'workspaceId');

  it('files every Prisma model', () => {
    expect(Object.keys(WORKSPACE_TEARDOWN).sort()).toEqual(models.map((m) => m.name).sort());
  });

  it('deletes, keeps or unfiles every table with a workspaceId', () => {
    const misfiled = models
      .filter((m) => hasWorkspaceId(m.name))
      .filter((m) => !['workspace', 'audit', 'page', 'reference'].includes(WORKSPACE_TEARDOWN[m.name as Prisma.ModelName]))
      .map((m) => m.name);
    expect(misfiled).toEqual([]);
  });

  it('only deletes by workspaceId where the column exists', () => {
    expect(WORKSPACE_ROWS.filter((m) => !hasWorkspaceId(m))).toEqual([]);
  });

  it('never sweeps a reference row', () => {
    expect(WORKSPACE_REFERENCE_ROWS).toContain('Note');
    expect(WORKSPACE_REFERENCE_ROWS.filter((m) => WORKSPACE_ROWS.includes(m))).toEqual([]);
    expect(WORKSPACE_ROWS).not.toContain('Note');
  });

  it('keeps both filing columns nullable on every reference model', () => {
    // `nullWorkspaceReferences` writes `workspaceId: null, projectId: null`; a model missing either column,
    // or carrying it as required, would make the teardown transaction throw and the workspace never delete.
    const fieldsOf = (name: string) => models.find((m) => m.name === name)!.fields;
    const unusable = WORKSPACE_REFERENCE_ROWS.filter((m) => {
      const fields = fieldsOf(m);
      return (
        !fields.some((f) => f.name === 'workspaceId' && !f.isRequired) ||
        !fields.some((f) => f.name === 'projectId' && !f.isRequired)
      );
    });
    expect(unusable).toEqual([]);
  });

  it('clears what RESTRICTs a parent before the parent', () => {
    const at = (m: Prisma.ModelName) => WORKSPACE_ROWS.indexOf(m);
    expect(at('WorkflowRun')).toBeLessThan(at('WorkflowDefinition'));
    for (const child of ['GlossaryTerm', 'Connector', 'PublishedSite'] as const) expect(at(child)).toBeLessThan(at('Project'));
    expect(at('MergeRequestCheck')).toBeGreaterThanOrEqual(0);
    expect(WORKSPACE_ROWS.at(-1)).toBe('WorkspaceMember');
  });

  it('shares a voice profile with its workspace, above the membership row (#1403)', () => {
    // `voice_profiles` carries a non-null `workspace_id`, so `workspace` is the
    // only valid disposition, and its `VoiceProfile` vertex leaves with the
    // graph. It is not the row that RESTRICTs the workspace, so it goes above
    // `WorkspaceMember` — the last `workspace` row on purpose.
    expect(WORKSPACE_ROWS).toContain('VoiceProfile');
    expect(WORKSPACE_TEARDOWN.VoiceProfile).toBe('workspace');
    expect(WORKSPACE_ROWS.indexOf('VoiceProfile')).toBeLessThan(WORKSPACE_ROWS.indexOf('WorkspaceMember'));
  });

  it('unfiles every reference row once and never deletes one', async () => {
    const writes: Array<{ model: string; method: string; args: unknown }> = [];
    const tx = new Proxy(
      {},
      {
        get: (_target, property) => ({
          updateMany: (args: unknown) => {
            writes.push({ model: String(property), method: 'updateMany', args });
            return Promise.resolve({ count: 0 });
          },
          deleteMany: (args: unknown) => {
            writes.push({ model: String(property), method: 'deleteMany', args });
            return Promise.resolve({ count: 0 });
          },
        }),
      },
    ) as unknown as Prisma.TransactionClient;

    await nullWorkspaceReferences(tx, 'ws-1');

    expect(writes.map((w) => w.method)).toEqual(WORKSPACE_REFERENCE_ROWS.map(() => 'updateMany'));
    expect(writes.map((w) => w.model)).toEqual(
      WORKSPACE_REFERENCE_ROWS.map((m) => m.charAt(0).toLowerCase() + m.slice(1)),
    );
    for (const write of writes) {
      expect(write.args).toEqual({ where: { workspaceId: 'ws-1' }, data: { workspaceId: null, projectId: null } });
    }
  });
});
