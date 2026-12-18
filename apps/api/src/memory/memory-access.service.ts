import { visibleMemoryProjects } from './memory-projects.js';
import { ASCII_CONTROLS } from '../common/ascii-controls.js';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { MemoryBank } from '@prisma/client';
import { UUID_RE } from '@knowledge/contracts';
import { AccessService } from '../auth/access.service.js';
import { FeaturesService } from '../auth/features.service.js';
import type { Principal } from '../auth/principal.js';
import { t } from '../i18n/t.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { isReservedBankId, personalMemoryBankId, projectMemoryBankId } from './memory-reserved.js';
import { restrictedNodeIds } from '../permissions/acl-read.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** A memory request, resolved: who is asking, in which workspace, and what they may see there. */
export interface MemoryCaller {
  principal: Principal;
  workspaceId: string;
  scope: AccessScope;
}

/** What a memory route needs of its caller: a viewer recalls and reflects, an editor retains. */
export type MemoryRole = 'viewer' | 'editor';

// A bank id is the client's free text, so it travels in URLs and logs: bounded, and printable.
const BANK_ID_RE = new RegExp(`^[^${ASCII_CONTROLS}]{1,200}$`);

/**
 * The one place a memory request becomes a workspace and a bank (#986).
 * Every memory route and the per-bank MCP endpoint ask here, so no surface
 * restates the rule:
 *
 * 1. `MEMORY_ENABLED` off → 404, before anything else is read.
 * 2. `default` in the path is the key's pinned workspace; a key with no pin
 *    (or a browser session) is a 400. Under `AUTH_MODE=none` the workspace is
 *    named by the `X-Workspace-Id` header.
 * 3. `AccessService.requireRole`: membership, the role, and what the key
 *    narrows — a read-only key never retains, a `capture` key only where the
 *    route says so. A key limited to MCP toolsets never gets this far:
 *    `AuthGuard` refuses it on every route that is not `@McpKeyOk`.
 * 4. The workspace's `memory` section → 404 when off, told only to a member.
 * 5. A bank bound to a project follows that project's restriction: hidden
 *    from whoever cannot see the project, as a 404.
 */
@Injectable()
export class MemoryAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly features: FeaturesService,
    private readonly permissions: PermissionService,
  ) {}

  /** 404 while the server has memory off — for the routes that resolve no workspace. */
  requireEnabled(): void {
    if (this.features.unavailable().includes('memory'))
      throw new NotFoundException(t('error.memory.disabled'));
  }

  async caller(
    principal: Principal,
    workspaceHeader: string | undefined,
    role: MemoryRole,
    opts: { capture?: boolean } = {},
  ): Promise<MemoryCaller> {
    this.requireEnabled();
    const workspaceId = this.workspaceOf(principal, workspaceHeader);
    await this.access.requireRole(principal, workspaceId, role, false, {
      capture: opts.capture === true,
    });
    await this.features.require(workspaceId, 'memory');
    return {
      principal,
      workspaceId,
      scope: await this.permissions.scopeFor(principal, workspaceId),
    };
  }

  /** The bank `bankId` names in the caller's workspace; 404 when there is none, or its project is hidden from them. */
  async bank(caller: MemoryCaller, bankId: string): Promise<MemoryBank> {
    const row = await this.find(caller, bankId);
    if (!row)
      throw new NotFoundException(t('error.memory.bankNotFound', { bankId }));
    return row;
  }

  /** As `bank`, or null where a caller may go on to create it. A hidden bank still throws: it exists. */
  async find(caller: MemoryCaller, bankId: string): Promise<MemoryBank | null> {
    if (!BANK_ID_RE.test(bankId))
      throw new BadRequestException(t('error.memory.bankIdInvalid'));
    const row = await this.named(caller.workspaceId, bankId);
    if (!row) return null;
    if (!(await this.visible(caller.scope, [row])).length)
      throw new NotFoundException(t('error.memory.bankNotFound', { bankId }));
    return row;
  }

  /** The bank a path names in a workspace, by its id. No visibility test: `find` adds it. */
  async named(workspaceId: string, bankId: string): Promise<MemoryBank | null> {
    return this.prisma.memoryBank.findUnique({
      where: { workspaceId_bankId: { workspaceId, bankId } },
    });
  }

  /** Personal banks are owner-only; project banks follow `canSeeProject`. An admin bypass never opens somebody else's personal memory. */
  async visible<B extends Pick<MemoryBank, 'bankId' | 'projectId' | 'agentKey' | 'ownerId'>>(scope: AccessScope, rows: B[]): Promise<B[]> {
    const projectIds = rows.flatMap((b) => (b.projectId ? [b.projectId] : []));
    const visible = new Set(await visibleMemoryProjects(this.prisma, scope, { projectIds }));
    return rows.filter((b) => {
      if (b.ownerId && b.ownerId !== scope.userId) return false;
      if (b.projectId && !visible.has(b.projectId)) return false;
      // A stale row must not become readable by naming its UUID or reserved name directly.
      if (!isReservedBankId(b.bankId)) return true;
      if (b.projectId) return !b.ownerId && !b.agentKey && b.bankId === projectMemoryBankId(b.projectId);
      return !!b.ownerId && !!b.agentKey && b.bankId === personalMemoryBankId(b.agentKey, b.ownerId);
    });
  }

  /**
   * Whether whatever `scope` could read may also be read by everyone who reads project
   * `projectId`'s bank: every restricted node of the workspace other than that project is
   * already denied to it. A bypassing scope passes only where nothing else is restricted.
   * The test before a turn is copied into a shared project bank (doc 80).
   */
  async withinProjectAudience(scope: AccessScope, projectId: string): Promise<boolean> {
    const restricted = await restrictedNodeIds(this.prisma, scope.workspaceId);
    return restricted.every((id) => id === projectId || (!scope.bypass && scope.denied.has(id)));
  }

  /** An explicit project takes precedence. Never guess between visible repository bindings. */
  async sessionProject(caller: MemoryCaller, input: { projectId?: string; repo?: string }): Promise<string | null> {
    const ids = await visibleMemoryProjects(this.prisma, caller.scope, input.projectId ? { projectIds: [input.projectId] } : { repo: input.repo }, true);
    const pin = caller.principal.apiKey?.projectIds;
    const eligible = pin?.length ? ids.filter((id) => pin.includes(id)) : ids;
    return eligible.length === 1 ? eligible[0]! : null;
  }

  /** Step 2 of the rule above: the workspace a memory request names, before any role is checked. */
  workspaceOf(
    principal: Principal,
    header: string | undefined,
  ): string {
    if (principal.mode === 'dev') {
      if (!header || !UUID_RE.test(header))
        throw new BadRequestException(
          t('error.memory.workspaceHeaderRequired'),
        );
      return header;
    }
    const pinned = principal.apiKey?.workspaceId;
    if (!pinned)
      throw new BadRequestException(t('error.memory.workspaceRequired'));
    return pinned;
  }
}
