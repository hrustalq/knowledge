import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { AgentRun } from '@prisma/client';
import { MAINTENANCE_AGENTS, type AgentFinding, type AgentRunDetails, type AgentRunInput } from '@knowledge/contracts';
import { AccessService } from '../auth/access.service.js';
import { Ticker } from '../common/ticker.js';
import { asLocale } from '../i18n/locale.js';
import { t, withLocale } from '../i18n/t.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BoardService } from '../projects/board.service.js';
import { AgentFindingsService } from './agent-findings.service.js';

// The API owns writes. Retry abandoned leases, but never replay old decisions after a long outage.
// The finding claim and board version gate also survive a crash between a write and the final stamp.
@Injectable()
export class MaintenancePublishSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly ticker = new Ticker(new Logger(MaintenancePublishSweeper.name));

  constructor(
    private readonly db: PrismaService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly board: BoardService,
    private readonly findings: AgentFindingsService,
  ) {}

  onModuleInit() {
    this.ticker.every(30_000, () => this.sweep());
  }

  onModuleDestroy() {
    this.ticker.stop();
  }

  async sweep() {
    await this.ticker.exclusive(async () => {
      const rows = await this.db.$queryRaw<{ id: string }[]>`
        UPDATE agent_runs SET input = input || jsonb_build_object('publishingAt', now())
        WHERE id IN (
          SELECT id FROM agent_runs
          WHERE trigger = 'schedule' AND status = 'succeeded'
            AND agent_key = ANY(${[...MAINTENANCE_AGENTS]}::text[])
            AND finished_at > now() - interval '24 hours'
            AND input->>'maintenanceAction' IN ('apply', 'propose')
            AND input->>'publishedAt' IS NULL
            AND (input->>'publishingAt' IS NULL OR (input->>'publishingAt')::timestamptz < now() - interval '10 minutes')
          ORDER BY finished_at LIMIT 5 FOR UPDATE SKIP LOCKED
        ) RETURNING id`;
      for (const { id } of rows) {
        const run = await this.db.agentRun.findUnique({ where: { id } });
        if (run) await withLocale(asLocale(run.locale), () => this.publish(run));
      }
    });
  }

  async publish(run: AgentRun) {
    const { workspaceId, projectId, agentKey, createdBy } = run;
    const input = run.input as AgentRunInput;
    const plan = (run.details as AgentRunDetails | null)?.maintenance;
    const boardRun = agentKey === 'board-groomer';
    const action = boardRun ? 'apply' : 'propose';
    if (!projectId || !plan || run.trigger !== 'schedule' || run.status !== 'succeeded' ||
        input?.maintenanceAction !== action || input.publishedAt || !MAINTENANCE_AGENTS.some(k => k === agentKey)) return;
    const warnings = Array.isArray(run.warnings) ? [...run.warnings] : [];
    const skipped = () => warnings.push(t('agent.maintenanceSkipped'));
    const applied: number[] = [];
    try {
      const owner = await this.access.principalFor(createdBy, asLocale(run.locale));
      const scope = await this.permissions.scopeFor(owner, workspaceId);
      const candidates = (run.findings ?? []) as unknown as AgentFinding[];
      for (const [index, finding] of candidates.entries()) {
        if (finding.dismissedAt || finding.mergeRequestId) continue;
        const edit = plan.edits?.find(e => e.index === index);
        if (boardRun ? !edit : !finding.draft) continue;
        await this.access.requireRole(owner, workspaceId, 'admin');
        const active = await this.db.aiAgent.findFirst({ where: {
          workspaceId, key: agentKey, enabled: true, scheduleEnabled: true, scheduleOwner: createdBy,
          scheduleProjectId: projectId, scheduleAction: action, OR: [{ scheduleChangedAt: null }, { scheduleChangedAt: { lte: run.createdAt } }],
        } });
        if (!active || !await this.db.project.findFirst({ where: { workspaceId, id: projectId, restricted: false } })) {
          skipped();
          break;
        }
        const documentId = finding.documentIds[0];
        const head = documentId && plan.heads?.[documentId];
        const page = head && await this.db.document.findFirst({
          where: { workspaceId, projectId, id: documentId, archivedAt: null, restrictedBy: { isEmpty: true } },
          select: { defaultBranch: true, branches: { select: { name: true, headRevisionId: true } } },
        });
        if (!page || !page.branches.some(b => b.name === page.defaultBranch && b.headRevisionId === head)) {
          skipped();
          continue;
        }
        try {
          if (boardRun && edit) {
            const { taskId, version, description, related, blockedBy } = edit;
            const task = await this.db.boardTask.findFirst({ where: { id: taskId, projectId, version, status: { not: 'done' } } });
            if (!task || task.related.some(id => related && !related.includes(id)) ||
                task.blockedBy.some(id => blockedBy && !blockedBy.includes(id))) {
              skipped();
              continue;
            }
            await this.board.saveFromTool({ projectId, taskId, version, ...(description && { description }),
              ...(related && { related }), ...(blockedBy && { blockedBy }) }, scope);
            applied.push(taskId);
          } else if (!boardRun) {
            await this.findings.propose(workspaceId, run.id, index, owner);
          }
        } catch {
          skipped();
        }
      }
    } catch {
      skipped();
    }
    let summary = run.summary ?? '';
    if (applied.length) summary += ' ' + t('agent.maintenanceApplied', { tasks: applied.join(', ') });
    if (warnings.length > (Array.isArray(run.warnings) ? run.warnings.length : 0)) summary += ' ' + t('agent.maintenanceSkipped');
    await this.db.agentRun.update({ where: { id: run.id }, data: {
      input: { ...input, publishedAt: new Date().toISOString() } as object, warnings, summary,
    } });
  }
}
