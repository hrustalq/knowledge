import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { TaskCheckpointResponse } from '@knowledge/contracts';
import { estimateTokens } from '../../ai/ai-usage.service.js';
import { pageText } from '../../common/page-text.js';
import { clampBudget } from '../../context/context.service.js';
import { requireCheckpointProject } from '../../projects/checkpoint.service.js';
import type { CheckpointTarget } from '../../projects/checkpoint-tools.js';
import type { McpToolContext } from './context.js';

/** Reuse the connector tool's guards and visibility checks, including both pages of a conflict.
 * Read one stored projection. Never refresh the whole tracker on session startup. */
export async function checkpointAccess(ctx: McpToolContext, workspaceId: string, target: CheckpointTarget) {
  if (!ctx.offered('knowledge_read_board')) throw new ForbiddenException();
  requireCheckpointProject(ctx.principal, target.projectId);
  const scope = await ctx.guard.scope(workspaceId);
  if (!target.workItemId) return { scope };
  if (!target.connectorId || !ctx.offered('knowledge_list_work_items')) throw new ForbiddenException();
  await ctx.guard.connector(target.connectorId, 'viewer');
  const item = await ctx.svc.prisma.connectorWorkItem.findFirst({
    where: {
      id: target.workItemId, workspaceId, connectorId: target.connectorId,
      connector: { workspaceId, projectId: target.projectId, enabled: true, scopePaused: false },
    },
  });
  if (!item || !(await ctx.svc.workItems.visible(scope, [item])).length) throw new NotFoundException();
  return { scope, item };
}

function fits(value: unknown, budget?: number) {
  return estimateTokens(pageText(value, 'knowledge_context', 'task')) <= clampBudget(budget);
}

export function taskChoices(candidates: { id: number; title: string }[], budget?: number) {
  const out = { candidates: candidates.map(c => ({ id: c.id, title: c.title.slice(0, 64) })) };
  while (!fits(out, budget)) out.candidates.pop();
  return out;
}

/** Measure the actual MCP payload including escaped text and the untrusted-task wrapper. */
export function packCheckpoint(full: TaskCheckpointResponse, budget?: number) {
  if (fits(full, budget)) return full;
  const { task, tracker, note, pages, ...rest } = full;
  const out = {
    ...rest, truncated: true,
    task: task && { id: task.id, version: task.version, status: task.status, blocked: !!task.blockedBy.length },
    tracker: tracker && { id: tracker.id, state: tracker.state },
    note: note && { nextAction: note.nextAction },
  };
  // A string of JSON control characters can exceed the budget even at the input length limit.
  while (out.note && out.note.nextAction.length > 1 && !fits(out, budget)) {
    out.note.nextAction = out.note.nextAction.slice(0, Math.floor(out.note.nextAction.length * 0.8)) + '…';
    if (out.note.nextAction.length < 6) break;
  }
  function add(obj: object | null | undefined, field: string, value: unknown) {
    if (!obj || !value) return;
    Object.assign(obj, { [field]: value });
    if (!fits(out, budget)) Reflect.deleteProperty(obj, field);
  }
  add(out.task, 'title', task?.title);
  add(out.tracker, 'title', tracker?.title);
  add(out.note, 'progress', note?.progress);
  add(out.note, 'tests', note?.tests);
  add(out.note, 'ruledOut', note?.ruledOut);
  add(out, 'pages', pages.map(({ id, revisionId }) => ({ id, revisionId })));
  add(out.task, 'blockedBy', task?.blockedBy);
  add(out.note, 'headSha', note?.headSha);
  add(out.note, 'files', note?.files);
  return out;
}
