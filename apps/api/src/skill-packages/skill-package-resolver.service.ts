import { ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type {
  SkillInstallationDetail, SkillLibraryResponse, SkillPackageSelection, SkillPackageBody, SkillRoleRequest,
} from '@knowledge/contracts/ai/skills';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import type { Principal } from '../auth/principal.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { t } from '../i18n/t.js';
import { canSee, type Audience } from '../permissions/access-scope.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { canonicalPrincipal } from './skill-imports.service.js';
import { decideSkillPolicy } from './skill-policy.js';
import { installationNotFound, SkillPolicyService, targetOfInstallation } from './skill-policy.service.js';
import { SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from './skill-preflight.js';
import { hasPassingReview } from './skill-review.js';
import { matchSkillRole, skillRoleOptions } from './skill-roles.js';
import { readSkillManifest } from './skill-storage.js';
import { SkillStorageService } from './skill-storage.service.js';

export interface SkillPackageContext {
  principal: Principal;
  workspaceId: string;
  projectId?: string | null;
  /** A private library browse may span projects. A turn never does. */
  turn?: boolean;
  /** A private MCP response can still exclude personal installations. */
  includePersonal?: boolean;
  /** Only a response to the principal alone is private. */
  audience: Audience | { kind: 'private' } | null;
}

function invocationOf(value: Prisma.JsonValue): SkillInstallationDetail['invocation'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { description, explicitOnly, trigger } = value;
  if (typeof description !== 'string' || description.length > 1024 || typeof explicitOnly !== 'boolean') return undefined;
  return { description, explicitOnly, ...(typeof trigger === 'string' && trigger.length <= 100 && { trigger }) };
}

type Lookup = { id: string; inventory?: true };

const PAGE_SIZE = 50;
const MAX_RESULTS = 100;

@Injectable()
export class SkillPackageResolver {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: SkillPolicyService,
    private readonly permissions: PermissionService,
    private readonly tokens: TokenAuthService,
    private readonly catalog: SkillBuiltInCatalog,
    private readonly storage: SkillStorageService,
  ) {}

  async discover(context: SkillPackageContext, request: SkillRoleRequest = {}, offset = 0): Promise<SkillLibraryResponse> {
    const installations = await this.resolve(context, request, undefined, offset);
    if (installations.length <= MAX_RESULTS) return { installations };
    return { installations: installations.slice(0, MAX_RESULTS), nextOffset: offset + MAX_RESULTS };
  }

  async detail(context: SkillPackageContext, id: string, request: SkillRoleRequest = {}): Promise<SkillInstallationDetail> {
    const entry = await this.find(context, id, request);
    if (!entry) throw installationNotFound();
    return entry;
  }

  async find(context: SkillPackageContext, id: string, request: SkillRoleRequest = {}) {
    const [entry] = await this.resolve(context, request, { id: id.toLowerCase() });
    return entry ?? null;
  }

  async inventory(context: SkillPackageContext, id: string, request: SkillRoleRequest = {}) {
    // Raw paths are internal. Public library detail projects display labels only.
    const [entry] = await this.resolve(context, request, { id: id.toLowerCase(), inventory: true });
    if (!entry?.files) throw installationNotFound();
    return { ...entry, files: entry.files };
  }

  async verify(context: SkillPackageContext, id: string, pin: SkillPackageSelection) {
    const entry = await this.inventory(context, id);
    const { installationId, activeVersionId, activatedAt, taskRoles } = entry;
    if (!activeVersionId || activeVersionId !== pin.activeVersionId?.toLowerCase() || activatedAt !== pin.activatedAt) {
      throw new ConflictException(t('error.skill.import.installationChanged'));
    }
    const match = matchSkillRole({ assigned: taskRoles, taskRole: pin.taskRole, explicitPick: true });
    if (!match.eligible || !match.role) {
      throw new ConflictException({ statusCode: 409, reason: match.reason, message: t('error.skill.import.roleMismatch') });
    }

    return { installationId, activeVersionId, activatedAt, taskRole: match.role, taskRoles, enabled: entry.enabled,
      target: entry.target, activeDigest: entry.activeDigest, files: entry.files };
  }

  async load(context: SkillPackageContext, id: string, pin: SkillPackageSelection): Promise<SkillPackageBody> {
    const { installationId, activeVersionId, activatedAt, taskRole, target } = await this.verify(context, id, pin);
    // Both stores verify the raw, root-relative manifest path and exact version.
    let reader: Pick<SkillStorageService, 'readFile'> = this.storage;
    if (target.kind === 'built-in') {
      reader = this.catalog.forWorkspace(canonicalPrincipal(context.principal), {
        workspaceId: context.workspaceId.toLowerCase(), shared: context.audience?.kind !== 'private',
      });
    }
    const bytes = await reader.readFile(installationId, activeVersionId, 'SKILL.md').catch(() => {
      throw new ConflictException(t('error.skill.import.fileUnavailable'));
    });
    return { installationId, activeVersionId, activatedAt, taskRole, text: Buffer.from(bytes).toString('utf8') };
  }

  private resolve(context: SkillPackageContext, request: SkillRoleRequest, lookup?: Lookup, offset = 0) {
    // A second load in the same turn must observe permission changes too.
    return runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.eligible(context, request, lookup, offset));
  }

  private async eligible(
    context: SkillPackageContext, { taskRole }: SkillRoleRequest, lookup: Lookup | undefined, offset: number,
  ): Promise<SkillInstallationDetail[]> {
    const id = lookup?.id;
    const { audience } = context;
    if (!audience || !context.principal) return [];
    const actor = canonicalPrincipal(context.principal);
    const workspaceId = context.workspaceId.toLowerCase();
    const projectId = context.projectId?.toLowerCase();
    const shared = audience.kind !== 'private';
    const policyContext = { workspaceId, shared };
    if (!await this.tokens.isCurrent(actor)) return [];
    const member = await this.policy.memberScope(actor, workspaceId);
    if (!member) return [];
    let guestReaders: string[] = [];
    if (audience.kind === 'document') {
      if (!audience.documentId) return [];
      const destination = await this.prisma.document.findUnique({
        where: { id: audience.documentId }, select: { workspaceId: true, projectId: true, restrictedBy: true, path: true },
      });
      const pins = actor.apiKey?.projectIds;
      if (!destination || destination.workspaceId !== workspaceId || !canSee(member, destination) ||
          (pins?.length && !pins.includes(destination.projectId))) return [];
      // The member clamp cannot cover guests invited to the page alone.
      const guests = await this.prisma.workspaceMember.findMany({ where: { workspaceId, role: 'guest' }, select: { userId: true } });
      const readers = await this.permissions.whoCanOpen({ type: 'document', id: audience.documentId }, guests.map(g => g.userId));
      guestReaders = [...readers];
    } else if (shared && audience.kind !== 'workspace') return [];

    const scope = shared && projectId ? await this.permissions.audienceScope(member, audience) : member;
    const action = id === undefined ? 'discover' : 'load';
    const projectFields = { id: true, workspaceId: true, restricted: true } as const;
    const bound = projectId ? await this.prisma.project.findUnique({ where: { id: projectId }, select: projectFields }) : null;
    if (projectId && !decideSkillPolicy(actor, action, { kind: 'project', workspaceId, projectId }, policyContext,
      { scope: member, project: bound, projectManage: false }).allowed) return [];

    // Count only eligible entries. Hidden or wrong-role rows cannot shift a page.
    let matched = 0;
    function onPage(assigned: unknown) {
      if (taskRole !== undefined && !matchSkillRole({ assigned, taskRole }).eligible) return false;
      return matched++ >= offset;
    }
    const results: SkillInstallationDetail[] = [];
    const bundled = await this.catalog.forWorkspace(actor, policyContext).list();
    for (const { files, provenance, ...entry } of bundled) {
      if (id !== undefined && id !== entry.installationId) continue;
      if (!onPage(entry.taskRoles)) continue;
      if (id !== undefined) return [{ ...entry, files, provenance }];
      results.push(entry);
      if (results.length > MAX_RESULTS) return results;
    }

    // Bound memory even when many rows have invalidated reviews. An exact ID
    // lookup never depends on whether a package made the first page.
    const targets: Prisma.SkillInstallationWhereInput[] = [];
    if (!shared && context.includePersonal !== false) targets.push({ targetKind: 'personal', ownerId: actor.userId });
    if (!guestReaders.length) {
      targets.push({ targetKind: 'workspace' });
      if (projectId || (!shared && !context.turn)) targets.push({ targetKind: 'project', projectId });
    } else {
      if (!projectId) return results;
      const admitted = await this.permissions.whoCanOpen({ type: 'project', id: projectId }, guestReaders);
      if (admitted.size !== guestReaders.length) return results;
      targets.push({ targetKind: 'project', projectId });
    }
    let after: string | undefined;
    for (;;) {
      const rows = await this.prisma.skillInstallation.findMany({
        where: {
          workspaceId, enabled: true, activeVersionId: { not: null }, activatedAt: { not: null },
          ...(id !== undefined && { id }),
          OR: targets,
        },
        include: { activeVersion: { select: {
          id: true, digest: true, manifest: true, invocation: true, reviewAttempts: { where: { policyVersion } },
        } } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }], take: PAGE_SIZE,
        ...(after && { cursor: { id: after }, skip: 1 }),
      });
      const ids = rows.flatMap(row => row.projectId ? [row.projectId] : []);
      const projects = new Map<string, NonNullable<typeof bound>>();
      if (bound) projects.set(bound.id, bound);
      else if (ids.length) {
        for (const p of await this.prisma.project.findMany({ where: { workspaceId, id: { in: ids } }, select: projectFields })) {
          projects.set(p.id, p);
        }
      }
      for (const row of rows) {
        const target = targetOfInstallation(row);
        if (!target || target.kind === 'built-in') continue;
        const project = row.projectId ? projects.get(row.projectId) ?? null : null;
        if (!decideSkillPolicy(actor, action, target, policyContext, { scope, project, projectManage: false }).allowed) continue;
        const live = row.activeVersion;
        if (!live || live.id !== row.activeVersionId || !row.activatedAt) continue;
        if (!hasPassingReview(live, live.reviewAttempts.find(a => a.digest === live.digest))) continue;
        const taskRoles = skillRoleOptions(row.taskRoles);
        if (!taskRoles || !onPage(taskRoles)) continue;
        results.push({
          ...(lookup?.inventory && { files: readSkillManifest(live.manifest) }),
          ...(context.turn && { invocation: invocationOf(live.invocation) }),
          installationId: row.id, name: row.name, target, taskRoles, enabled: true,
          activeVersionId: live.id, activeDigest: live.digest, activatedAt: row.activatedAt.toISOString(),
        });
        if (results.length > MAX_RESULTS) return results;
      }
      if (rows.length < PAGE_SIZE) break;
      after = rows.at(-1)!.id;
    }
    return results;
  }
}
