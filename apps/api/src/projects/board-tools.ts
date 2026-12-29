import { z } from 'zod';
import { BOARD_KINDS, BOARD_STATUSES, type BoardStatus } from '@knowledge/contracts';

export const BOARD_PAGE_SIZE = 25;
const taskId = z.int32().positive();
const links = z.array(taskId).max(100);
const lane = z.enum(BOARD_STATUSES);

/** One filter vocabulary for REST, chat and MCP. Every condition narrows; omitted ones do not apply. */
export interface BoardFilter {
  status?: BoardStatus | BoardStatus[];
  blocked?: boolean;
  documentId?: string;
  hasDocuments?: boolean;
  area?: string;
  tag?: string;
}

export const boardRead = z.strictObject({
  projectId: z.uuid(),
  taskId: taskId.optional().describe('Read one task in full; filters are ignored'),
  status: z.union([lane, z.array(lane).min(1).max(BOARD_STATUSES.length)]).optional().describe('Lane, or any of several lanes'),
  blocked: z.boolean().optional().describe('true: waits on an unfinished blockedBy task. false: nothing blocks it'),
  documentId: z.uuid().optional().describe('Linked to this page'),
  hasDocuments: z.boolean().optional().describe('true: has a visible source page. false: has none'),
  area: z.string().trim().max(80).optional().describe('Exact area, case-insensitive. Empty string: tasks without an area'),
  tag: z.string().trim().min(1).max(48).optional().describe('Carries this tag'),
  limit: z.int().min(0).max(BOARD_PAGE_SIZE).optional().describe('Maximum tasks (default 25). Use 0 for just the count'),
  offset: z.int32().nonnegative().optional(),
}) satisfies z.ZodType<BoardFilter>;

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

export const READ_BOARD = 'Read native project work, distinct from external issues. Lists are compact: total, up to 25 tasks without descriptions, documents as a count, empty fields omitted. Narrow with status, blocked, documentId, hasDocuments, area and tag before paging with offset=nextOffset. Supply taskId for one task in full.';
export const SAVE_BOARD = 'Create a native board task with title, or edit only supplied fields with taskId and current version. Use children for new subtask titles. Use documentIds to add sources, unlinkDocumentIds to remove sources. Task links and tags replace their lists. Null clears parentId or releaseId. Changes are live and project-visible.';
export const boardTools = [
  { name: 'board_read', description: READ_BOARD + ' Omit projectId to discover available projects.', schema: boardRead.partial({ projectId: true }) },
  { name: 'board_save', description: SAVE_BOARD, schema: boardSave },
].map(({ name, description, schema }) => ({
  type: 'function' as const, function: { name, description, parameters: z.toJSONSchema(schema, { io: 'input' }) },
}));
