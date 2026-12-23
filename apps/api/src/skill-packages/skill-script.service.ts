import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  SkillFileDescriptor, SkillScriptCapability, SkillScriptConsentStatus, SkillScriptDenial, SkillScriptInspection, SkillTarget,
} from '@knowledge/contracts/ai/skills';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { AccessService } from '../auth/access.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { lockSubject, withSubjectLock } from '../common/subject-lock.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { canonicalPrincipal, invalidRequest } from './skill-imports.service.js';
import { SkillPackageResolver } from './skill-package-resolver.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { maskScriptText } from './skill-script-text.js';
import { manifestLabel } from './skill-preview.js';
import { SkillRunnerClient } from './skill-runner-client.js';
import { prepareSkillScript, skillScriptInput } from './skill-script-contract.js';
import type { SkillScriptGrant } from './skill-script-policy.js';
import {
  audience, recipient, type ScriptConsentDto, type ScriptEntryEditDto, type ScriptGrantEditDto,
  type ScriptInspectionDto, type ScriptPathDto, type ScriptPolicyDto,
} from './skill-script.dto.js';
import { SkillStorageService } from './skill-storage.service.js';
import { SKILL_TREE_MAX_FILE_BYTES, SKILL_TREE_MAX_FILES, SKILL_TREE_MAX_TOTAL_BYTES } from './skill-tree.js';

type ScriptEntryScope = Omit<SkillScriptGrant, 'grantee' | 'audience'>;
type GrantDestination = Pick<SkillScriptGrant, 'grantee' | 'audience'>;
type Edit = ScriptEntryEditDto | ScriptGrantEditDto;
interface Consent {
  state: SkillScriptCapability;
  enabledPaths: string[];
  grant: SkillScriptGrant | null;
  denial: SkillScriptDenial | null;
}

const denied = (reason: SkillScriptDenial = 'scope-denied') =>
  new ForbiddenException({ statusCode: 403, message: t('error.skill.scriptDenied'), reason });
const stale = () => new ConflictException({
  statusCode: 409, message: t('error.skill.import.installationChanged'), reason: 'stale-selection',
});

function safeLabel(value: string | null) {
  return value && maskScriptText(value) === value ? manifestLabel(value) : null;
}

function destination(actor: Principal, input: ScriptConsentDto): GrantDestination {
  const who = recipient.safeParse(input.grantee);
  const where = audience.safeParse(input.audience);
  if (!who.success || !where.success) throw invalidRequest('invalid-input');
  const grantee = who.data.kind === 'agent' ? who.data : { ...who.data, userId: actor.userId };
  return { grantee, audience: where.data };
}

@Injectable()
export class SkillScriptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly tokens: TokenAuthService,
    private readonly access: AccessService,
    private readonly policy: SkillPolicyService,
    private readonly resolver: SkillPackageResolver,
    private readonly catalog: SkillBuiltInCatalog,
    private readonly storage: SkillStorageService,
    private readonly audit: AuditService,
    private readonly runner: SkillRunnerClient = new SkillRunnerClient(null),
  ) {}

  private async ceiling(workspaceId: string): Promise<SkillScriptCapability> {
    const row = await this.prisma.skillScriptPolicy.findUnique({ where: { workspaceId } });
    const operatorEnabled = this.config.get('SKILL_SCRIPTS_ENABLED') === true;
    const workspaceEnabled = row?.enabled === true;
    let reason: SkillScriptCapability['reason'] = null;
    if (!operatorEnabled) reason = 'operator-disabled';
    else if (!workspaceEnabled) reason = 'workspace-disabled';
    return { operatorEnabled, workspaceEnabled, effective: !reason, reason, revision: row?.revision ?? null };
  }

  private async member(actor: Principal, workspaceId: string, role: 'admin' | 'viewer') {
    if (!await this.tokens.isCurrent(actor)) throw denied();
    await this.access.requireRole(actor, workspaceId, role);
  }

  capability(actor: Principal, id: string) {
    const workspaceId = id.toLowerCase();
    return runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
      await this.member(actor, workspaceId, 'viewer');
      return this.ceiling(workspaceId);
    });
  }

  // Always lock workspace before installation. The library holds the latter
  // through activation/removal. No object-store reads inside either lock.
  private locked<T>(workspaceId: string, id: string | null, fn: (state: SkillScriptCapability) => Promise<T>) {
    return withSubjectLock(this.prisma, `skill-script-policy:${workspaceId}`, async () => {
      if (id) await lockSubject(this.prisma, `skill-installation:${id}`);
      return runInAccessContext({ ...newAccessContext(), fresh: true }, async () => fn(await this.ceiling(workspaceId)));
    });
  }

  configure(actor: Principal, input: ScriptPolicyDto) {
    const workspaceId = input.workspaceId.toLowerCase();
    const { enabled } = input;
    return this.locked(workspaceId, null, async state => {
      await this.member(actor, workspaceId, 'admin');
      if (actor.apiKey?.projectIds?.length) throw denied();
      if (state.revision !== input.expectedRevision) throw stale();
      if (enabled && !state.operatorEnabled) throw denied('operator-disabled');
      const revision = randomUUID();
      await this.prisma.skillScriptPolicy.upsert({
        where: { workspaceId }, create: { workspaceId, enabled, revision }, update: { enabled, revision },
      });
      if (!enabled) await this.prisma.skillScriptEntry.deleteMany({ where: { workspaceId } });
      await this.audit.recordRequired({
        workspaceId, actor: actor.userId, action: 'ai.skill.script.policy', ok: true, params: { enabled },
      });
      return this.ceiling(workspaceId);
    });
  }

  private async authorize(actor: Principal, workspaceId: string, target: SkillTarget, shared: boolean) {
    // Release packages cannot be managed, but their tenant consent requires the same bypass as execution.
    if (actor.apiKey?.projectIds?.length && target.kind !== 'project') throw denied();
    const action = target.kind === 'built-in' ? 'execute' : 'manage';
    if (!(await this.policy.decide(actor, action, target, { workspaceId, shared })).allowed) throw denied();
  }

  private async verifyRecipient(actor: Principal, scope: ScriptEntryScope, { grantee, audience }: GrantDestination) {
    const { workspaceId, target } = scope;
    if (audience.kind === 'document' && target.kind === 'project') {
      const doc = await this.prisma.document.findUnique({
        where: { id: audience.documentId, workspaceId, projectId: target.projectId }, select: { id: true },
      });
      if (!doc) throw denied();
    }
    if (grantee.kind === 'agent') {
      const agent = await this.prisma.aiAgent.findUnique({
        where: { id: grantee.agentId, workspaceId, enabled: true }, select: { id: true },
      });
      if (!agent) throw denied();
      return;
    }
    const connection = await this.tokens.mcpConnection(actor, grantee.connectionId);
    if (!connection) throw denied();
    await runInAccessContext({ ...newAccessContext(), fresh: true }, () =>
      this.authorize(connection, workspaceId, target, audience.kind !== 'private'));
  }

  private async selection(actor: Principal, id: string, input: ScriptPathDto | (ScriptInspectionDto & { index: number }), to?: GrantDestination) {
    const workspaceId = input.workspaceId.toLowerCase();
    const projectId = input.projectId?.toLowerCase();
    const audience = to?.audience ?? { kind: 'private' };
    // Inventory resolves the real target, current review/release, membership and audience together.
    const current = await this.resolver.inventory({ principal: actor, workspaceId, projectId, audience, turn: true }, id);
    const { target, activeVersionId, activeDigest, activatedAt, files } = current;
    if (target.kind === 'project' && target.projectId !== projectId) throw denied();
    await this.authorize(actor, workspaceId, target, audience.kind !== 'private');
    if (!current.enabled || !activeVersionId || !activeDigest || current.installationId !== id ||
        activeVersionId !== input.activeVersionId.toLowerCase() || activeDigest !== input.activeDigest ||
        activatedAt !== input.activatedAt || (target.kind === 'built-in') !== (activatedAt === null)) throw stale();
    const path = 'index' in input ? files[input.index]?.path : input.path;
    if (!path || !skillScriptInput.shape.path.safeParse(path).success) throw invalidRequest('invalid-input');
    const scope: ScriptEntryScope = { workspaceId, target, installationId: id, activeVersionId, activeDigest, activatedAt, path };
    return { scope, files };
  }

  async inspect(principal: Principal, installationId: string, index: number, input: ScriptInspectionDto): Promise<SkillScriptInspection> {
    const actor = canonicalPrincipal(principal);
    const id = installationId.toLowerCase();
    const selection = { ...input, index };
    const { scope, files } = await this.selection(actor, id, selection);
    const { path, workspaceId, target } = scope;
    if (target.kind === 'built-in' || files[index]?.kind !== 'script' || !safeLabel(path)) throw denied();
    const contents = await this.snapshot(actor, scope, files);
    const check = prepareSkillScript({ path }, scope.activeDigest, files, contents);
    if (!check.ok && check.reason === 'invalid-snapshot') throw denied(check.reason);
    const projectId = target.kind === 'project' ? target.projectId : undefined;
    const connections = await this.tokens.scriptConnections(actor, workspaceId, projectId);
    const agents = await this.prisma.aiAgent.findMany({
      where: { workspaceId, enabled: true }, select: { id: true, name: true, key: true },
    });
    return this.locked(workspaceId, id, async state => {
      const current = await this.selection(actor, id, selection);
      if (!isDeepStrictEqual(current.scope, scope)) throw stale();
      return {
        ...state, path, sha256: files[index]!.sha256, runnerConfigured: this.runner.configured,
        interpreter: check.ok ? check.request.interpreter : null,
        entryEnabled: (await this.entries(scope)).some(row => row.path === path),
        agents: agents.map(({ id, name, key }) => ({ id, name: safeLabel(name) ?? safeLabel(key) ?? id })),
        connections: connections.map(({ id, name }) => ({ id, name: safeLabel(name) ?? 'MCP' })),
      };
    });
  }

  async snapshot(actor: Principal, scope: ScriptEntryScope, files: SkillFileDescriptor[], signal?: AbortSignal) {
    const { installationId, activeVersionId, path, workspaceId } = scope;
    if (files.length > SKILL_TREE_MAX_FILES || files.some(file => file.size > SKILL_TREE_MAX_FILE_BYTES) ||
        files.reduce((sum, file) => sum + file.size, 0) > SKILL_TREE_MAX_TOTAL_BYTES) throw denied('invalid-snapshot');
    if (!files.some(file => file.path === path && file.kind === 'script')) throw denied('unsupported-source');
    const reader = scope.target.kind === 'built-in' ? this.catalog.forWorkspace(actor, { workspaceId }) : this.storage;
    const contents = new Map<string, Uint8Array>();
    for (const file of files) {
      signal?.throwIfAborted();
      const bytes = await reader.readFile(installationId, activeVersionId, file.path, signal).catch(() => { throw denied('invalid-snapshot'); });
      contents.set(file.path, bytes);
    }
    return contents;
  }

  private entries(scope: ScriptEntryScope) {
    const { workspaceId, installationId, activeVersionId, activatedAt, activeDigest, target } = scope;
    return this.prisma.skillScriptEntry.findMany({
      where: { workspaceId, installationId, activeVersionId, activatedAt, activeDigest, target: { equals: target } },
      select: { id: true, path: true },
    });
  }

  async edit(principal: Principal, installationId: string, input: Edit) {
    const actor = canonicalPrincipal(principal);
    const id = installationId.toLowerCase();
    const workspaceId = input.workspaceId.toLowerCase();
    const to = 'grantee' in input ? destination(actor, input) : undefined;
    const { enabled } = input;
    let checked: ScriptEntryScope | undefined;
    if (enabled) {
      const state = await this.capability(actor, workspaceId);
      if (state.reason) throw denied(state.reason);
      if (state.revision !== input.expectedRevision) throw stale();
      const { scope, files } = await this.selection(actor, id, input, to);
      const contents = await this.snapshot(actor, scope, files);
      const prepared = prepareSkillScript({ path: scope.path }, scope.activeDigest, files, contents);
      if (!prepared.ok) throw denied(prepared.reason);
      checked = scope;
    }
    return this.locked(workspaceId, id, async state => {
      if (state.revision !== input.expectedRevision) throw stale();
      if (!state.workspaceEnabled) throw denied('workspace-disabled');
      if (enabled && state.reason) throw denied(state.reason);
      // A manager can still withdraw consent after a destination or connection loses access.
      const { scope } = await this.selection(actor, id, input, enabled ? to : undefined);
      if (checked && !isDeepStrictEqual(checked, scope)) throw stale();
      const { path, activeVersionId, activatedAt } = scope;
      const entry = (await this.entries(scope)).find(row => row.path === path);
      if (!entry && (!enabled || to)) throw denied('entry-disabled');
      const entryId = entry?.id ?? randomUUID();
      const event = {
        workspaceId, actor: actor.userId, target: id, ok: true,
        params: { entryId, enabled, activeVersionId, activatedAt, recipient: to?.grantee.kind, audience: to?.audience.kind },
      };
      if (to) {
        const data = { entryId, ...to };
        if (enabled) {
          await this.verifyRecipient(actor, scope, to);
          await this.prisma.skillScriptGrant.upsert({ where: { entryId_grantee_audience: data }, create: data, update: {} });
          await this.audit.recordRequired({ ...event, action: 'ai.skill.script.granted' });
        } else {
          const removed = await this.prisma.skillScriptGrant.deleteMany({
            where: { entryId, grantee: { equals: to.grantee }, audience: { equals: to.audience } },
          });
          if (!removed.count) throw denied('grant-required');
          await this.audit.recordRequired({ ...event, action: 'ai.skill.script.revoked' });
        }
      } else {
        if (!enabled || !entry) {
          await this.prisma.skillScriptEntry.deleteMany({ where: { workspaceId, installationId: id, path } });
          if (enabled) await this.prisma.skillScriptEntry.create({ data: { id: entryId, ...scope } });
        }
        await this.audit.recordRequired({ ...event, action: 'ai.skill.script.entry' });
      }
      const revision = randomUUID();
      await this.prisma.skillScriptPolicy.update({ where: { workspaceId }, data: { revision } });
      return { ...state, revision };
    });
  }

  /** Internal broker lookup. Authorization, role and invocation still belong to decideSkillScript. */
  consent(principal: Principal, installationId: string, input: ScriptConsentDto): Promise<Consent> {
    const actor = canonicalPrincipal(principal);
    const id = installationId.toLowerCase();
    const workspaceId = input.workspaceId.toLowerCase();
    const to = destination(actor, input);
    return this.locked<Consent>(workspaceId, id, async state => {
      await this.member(actor, workspaceId, 'viewer');
      const empty = { state, enabledPaths: [], grant: null };
      if (state.reason) return { ...empty, denial: state.reason };
      try {
        const { scope } = await this.selection(actor, id, input, to);
        await this.verifyRecipient(actor, scope, to);
        const entries = await this.entries(scope);
        const enabledPaths = entries.map(row => row.path);
        const entry = entries.find(row => row.path === scope.path);
        if (!entry) return { state, enabledPaths, grant: null, denial: 'entry-disabled' };
        const live = await this.prisma.skillScriptGrant.findUnique({
          where: { entryId_grantee_audience: { entryId: entry.id, ...to } }, select: { entryId: true },
        });
        const grant = live ? { ...scope, ...to } : null;
        return { state, enabledPaths, grant, denial: live ? null : 'grant-required' };
      } catch (error) {
        if (error instanceof ConflictException) return { ...empty, denial: 'stale-selection' };
        if (error instanceof ForbiddenException || error instanceof NotFoundException) return { ...empty, denial: 'scope-denied' };
        throw error;
      }
    });
  }

  async status(actor: Principal, id: string, input: ScriptConsentDto): Promise<SkillScriptConsentStatus> {
    const { state, enabledPaths, grant, denial } = await this.consent(actor, id, input);
    return { ...state, entryEnabled: enabledPaths.includes(input.path), granted: !!grant, denial };
  }
}
