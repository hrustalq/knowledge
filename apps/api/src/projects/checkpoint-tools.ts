import { z } from 'zod';

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).toLowerCase();
export const checkpointTarget = {
  taskId: z.int32().positive().optional(),
  workId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/).optional().describe('Stable project-local key for work outside a board, e.g. billing/checkout-42'),
  workItemId: z.uuid().optional().describe('The stored issue or pull request ID from knowledge_list_work_items'),
  connectorId: z.uuid().optional().describe('Required only with workItemId'),
  audience: z.enum(['private', 'project']).optional().describe('Defaults to your private note. Select project explicitly for a shared handoff'),
  headSha: sha.optional().describe('Full commit of the checkout for this work'),
};

export const checkpointSave = z.strictObject({
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  ...checkpointTarget,
  expectedVersion: z.int32().nonnegative().describe('Checkpoint version returned by knowledge_context, initially 0'),
  taskVersion: z.int32().positive().optional().describe('Required for a board task, after any board changes'),
  progress: z.string().trim().min(1).max(800).optional(),
  nextAction: z.string().trim().min(1).max(360).optional(),
  tests: z.string().trim().min(1).max(400).optional(),
  ruledOut: z.string().trim().min(1).max(400).optional(),
  files: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  documentIds: z.array(z.uuid()).max(2).optional().describe('Published source pages. Losing access hides the checkpoint'),
  proposalId: z.uuid().optional().describe('Knowledge merge request, tracked separately from published revisions'),
  delete: z.boolean().optional().describe('Erase all saved versions for just this work and audience'),
});
export type CheckpointSave = z.infer<typeof checkpointSave>;
export type CheckpointTarget = Pick<CheckpointSave, 'projectId' | keyof typeof checkpointTarget>;
