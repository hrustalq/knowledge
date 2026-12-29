import { z } from 'zod';
import { BOARD_KINDS, BOARD_STATUSES } from '@knowledge/contracts';

const taskId = z.int().positive();
const links = z.array(taskId).max(100);
export const boardRead = z.strictObject({
  projectId: z.uuid(),
  taskId: taskId.optional(),
  status: z.enum(BOARD_STATUSES).optional(),
  documentId: z.uuid().optional(),
  offset: z.int().nonnegative().optional(),
});

export const boardSave = z.strictObject({
  projectId: z.uuid(),
  taskId: taskId.optional(),
  version: z.int().positive().optional(),
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().max(16000).optional(),
  kind: z.enum(BOARD_KINDS).optional(),
  status: z.enum(BOARD_STATUSES).optional(),
  parentId: taskId.nullable().optional(),
  related: links.optional(),
  blockedBy: links.optional(),
  documentIds: z.array(z.uuid()).max(100).optional(),
  unlinkDocumentIds: z.array(z.uuid()).max(100).optional(),
  tags: z.array(z.string().max(48)).max(32).optional(),
  area: z.string().max(80).optional(),
  releaseId: z.uuid().nullable().optional(),
  children: z.array(z.string().trim().min(1).max(240)).max(50).optional(),
});
export type BoardRead = z.infer<typeof boardRead>;
export type BoardSave = z.infer<typeof boardSave>;

export const READ_BOARD = 'Read native project work, distinct from external issues. Supply taskId for full details or filter by status/documentId. Follow nextOffset for more.';
export const SAVE_BOARD = 'Create a native board task with title, or edit only supplied fields with taskId and current version. Use children for new subtask titles. Use documentIds to add sources, unlinkDocumentIds to remove sources. Task links and tags replace their lists. Null clears parentId or releaseId. Changes are live and project-visible.';
export const boardTools = [
  { name: 'board_read', description: READ_BOARD + ' Omit projectId to discover available projects.', schema: boardRead.partial({ projectId: true }) },
  { name: 'board_save', description: SAVE_BOARD, schema: boardSave },
].map(({ name, description, schema }) => ({
  type: 'function' as const, function: { name, description, parameters: z.toJSONSchema(schema, { io: 'input' }) },
}));
