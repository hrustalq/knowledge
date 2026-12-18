import { SESSION_DIGEST_MAX_CHARS, type SkillLearningMode } from '@knowledge/contracts';
import { t } from '../i18n/t.js';
import { MemoryRuntimeService, type SessionSelection } from './memory-runtime.service.js';
import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { MemoryCaller } from './memory-access.service.js';
import { MemoryBanksService } from './memory-banks.service.js';
import { readRetainItems } from './memory-facts.js';
import { MemoryOperationsService } from './memory-operations.service.js';
import { MemoryRateService } from './memory-rate.service.js';
import { MemoryRetainService } from './memory-retain.service.js';
import type { ReviewInput } from './session-evidence.js';
import type { RetainResponse } from './memory-service.types.js';

export interface RetainRequest {
  items: ReadonlyArray<Record<string, unknown>>;
  document_tags?: unknown;
  async?: boolean | null;
  operation_id?: string | null;
}

/**
 * The one door a retain comes in through (#986), whichever surface it arrived
 * on — the REST route or the MCP `memory` toolset: the per-key rate, the
 * request's ceilings, the bank created on a first retain, then sync or async.
 *
 * API-only: the rate limiter is the API's (`MemoryRateService`), and the worker never takes a
 * request — it runs `MemoryRetainService` on an operation's row.
 */
@Injectable()
export class MemoryIntakeService {
  private readonly limits: { maxItems: number; maxChars: number };

  constructor(
    private readonly banks: MemoryBanksService,
    private readonly retainer: MemoryRetainService,
    private readonly operations: MemoryOperationsService,
    private readonly rate: MemoryRateService,
    config: ConfigService<Env, true>,
    private readonly runtime: MemoryRuntimeService,
  ) {
    this.limits = { maxItems: config.get('MEMORY_RETAIN_MAX_ITEMS', { infer: true }), maxChars: config.get('MEMORY_RETAIN_MAX_CHARS', { infer: true }) };
  }

  /** `caller` must have been resolved as an editor (`{ capture: true }`): this checks no role of its own. */
  async retain(caller: MemoryCaller, destination: string | (SessionSelection & { shareWithProject?: boolean; skillLearning?: SkillLearningMode }), request: RetainRequest): Promise<RetainResponse> {
    const { principal } = caller;
    await this.rate.check('retain', principal);
    const items = readRetainItems(request.items, request.document_tags, this.limits);
    // A named bank must never bypass the project decision and audience checks.
    if (typeof destination === 'string') {
      // Older hooks posted their digest directly to a cached, potentially shared row.
      if (destination.startsWith('project:') || items.some((item) => item.documentId.startsWith('session:')))
        throw new BadRequestException(t('error.memory.sessionUnavailable'));
    } else if (destination.shareWithProject) {
      // Only a separately authored decision. No transcript, context, attachments or metadata.
      const [item] = request.items;
      if (request.items.length !== 1 || !item || request.document_tags || String(item.document_id).startsWith('session:') ||
          Object.keys(item).some((key) => key !== 'content' && key !== 'document_id'))
        throw new BadRequestException(t('error.memory.sessionUnavailable'));
    }
    const bank = typeof destination === 'string'
      ? await this.banks.ensure(caller, destination)
      : await this.runtime.sessionBank(caller, destination, { project: destination.shareWithProject === true, create: true });
    const done = { success: true, bank_id: bank.bankId, items_count: items.length };
    // The audit row for the REST route and the MCP tools alike (#1168).
    const audit = (async: boolean) => this.banks.recordWrite(caller.workspaceId, principal.userId, bank.bankId, { action: 'memory.retained', params: { items: items.length, async } });
    if (request.async === true) {
      const operation_id = await this.operations.submit(bank, { items, userId: principal.userId, operationId: request.operation_id });
      audit(true);
      return { ...done, async: true, operation_id };
    }
    const [item] = items;
    const mode = typeof destination === 'string' ? undefined : destination.skillLearning;
    let review: ReviewInput | undefined;
    if (typeof destination !== 'string' && (mode === 'propose' || mode === 'auto') &&
        items.length === 1 && item && !item.append && item.content.length <= SESSION_DIGEST_MAX_CHARS) {
      // Project evidence must pass the standalone decision check above. A hook digest is always private.
      const shared = destination.shareWithProject;
      if (shared ? mode === 'propose' : item.documentId.startsWith('session:') && item.content.split('\n- ').length >= 3) {
        review = {
          kind: shared ? 'project-session' : 'session', durableOnly: false, principal, agentKey: destination.agentKey ?? 'external',
          projectId: shared ? bank.projectId : destination.projectId ?? null, mode,
          signals: { skills: [], steps: 0, failures: 0, correctionOf: null },
        };
      }
    }
    const { usage } = await this.retainer.retain({ workspaceId: caller.workspaceId, bank, userId: principal.userId, items, review });
    audit(false);
    return { ...done, async: false, ...(usage ? { usage } : {}) };
  }
}
