import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CAPABILITY_CATALOGUE, CAPABILITY_IDS,
  type CapabilityAction, type CapabilityAvailability, type CapabilityAvailabilityResponse,
  type CapabilityPrerequisite, type CapabilityId, type PersonalPreferences, type WorkspaceAction,
} from '@knowledge/contracts';
import { AgentRegistryService } from '../agents/agent-registry.service.js';
import { AiConfigService } from '../ai/ai-config.service.js';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import { transcriptionState } from '../memos/memos.service.js';
import { NoteSettingsService } from '../notes/note-settings.service.js';
import { PermissionService } from '../permissions/permission.service.js';
import { PermissionsResolver } from '../permissions/permissions.resolver.js';
import { PublishingSettingsService } from '../publishing/publishing-settings.service.js';
import { newAccessContext, runInAccessContext } from './access-context.js';
import { allowsApiKeys, AuthPolicyService } from './auth-policy.service.js';
import { CapabilityResources } from './capability-resources.js';
import { FeaturesService } from './features.service.js';
import { recommendationsV1 } from '@knowledge/contracts/onboarding/recommendations';
import { listedAnswers } from './personalization-answers.js';
import { PersonalizationService } from './personalization.service.js';
import { PlatformAccessPolicyService } from './platform-access-policy.service.js';
import type { Principal } from './principal.js';
import { workspaceCreationRefusal } from './workspace-creation.js';

// The catalogue describes a setup, which can require more than opening its landing page.
// Project creation, for example, needs contribution. Connecting a repository needs admin.
const requirements: Record<CapabilityId, readonly WorkspaceAction[]> = {
  'page-writing': ['workspace:contribute'],
  'page-templates': ['workspace:contribute'],
  'project-blueprints': ['workspace:contribute'],
  'file-import': ['workspace:contribute'],
  'web-sources': ['workspace:contribute'],
  search: ['workspace:view'],
  'knowledge-graph': ['workspace:view'],
  'assisted-research': ['workspace:view'],
  'decision-capture': ['workspace:contribute'],
  'git-remote': ['workspace:history'],
  'repository-import': ['workspace:admin'],
  'architecture-diagrams': ['workspace:contribute'],
  'api-reference': ['workspace:contribute'],
  'api-testing': ['api-test-suites:generate', 'api-test-suites:run'],
  'test-fixtures': ['workspace:contribute'],
  'page-comments': ['workspace:view'],
  'merge-review': ['workspace:contribute'],
  'knowledge-health': ['workspace:contribute'],
  'conflict-resolution': ['workspace:contribute'],
  'ai-chat': ['workspace:view'],
  'connected-clients': [],
  'agent-runs': ['workspace:contribute'],
  'agent-memory': ['workspace:contribute'],
  workflows: ['workspace:contribute'],
  'personal-notes': [],
  'workspace-recordings': ['workspace:contribute'],
  'share-links': ['workspace:contribute'],
  'published-sites': ['workspace:admin'],
  export: ['workspace:view'],
  'usage-analytics': ['workspace:admin'],
  'search-gaps': ['workspace:admin'],
};

// Creation needs an editable project root or an editable parent page.
const createUnder = new Set<CapabilityId>(['page-writing', 'file-import', 'web-sources', 'api-reference', 'test-fixtures']);

type Decision = Omit<CapabilityAvailability, 'capabilityId' | 'hidden'>;
type Workspace = Awaited<ReturnType<CapabilitiesService['context']>>;

function decide(status: Decision['status'], reason: Decision['reason'], ...actions: CapabilityAction[]): Decision {
  return { status, reason, blockedBy: null, actions: ['learn', ...actions] };
}

/** Private, read-only setup advice. Neither the guard nor any tool takes this as authorization. */
@Injectable()
export class CapabilitiesService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly platform: PlatformAccessPolicyService,
    private readonly features: FeaturesService,
    private readonly permissions: PermissionService,
    private readonly grants: PermissionsResolver,
    private readonly resources: CapabilityResources,
    private readonly notes: NoteSettingsService,
    private readonly publishing: PublishingSettingsService,
    private readonly ai: AiConfigService,
    private readonly agents: AgentRegistryService,
    private readonly personalization: PersonalizationService,
    private readonly authPolicy: AuthPolicyService,
  ) {}

  async resolve(principal: Principal, workspaceId?: string, projectId?: string): Promise<CapabilityAvailabilityResponse> {
    return (await this.snapshot(principal, workspaceId, projectId)).availability;
  }

  async recommendations(principal: Principal, workspaceId?: string, projectId?: string) {
    const { availability, profile, overrides } = await this.snapshot(principal, workspaceId, projectId);
    return recommendationsV1(availability, [...listedAnswers(profile), ...listedAnswers(overrides)]);
  }

  private snapshot(principal: Principal, workspaceId?: string, projectId?: string) {
    // The handler runs outside the guard's fresh memo. Include checks that run
    // after context resolution, such as the runnable agent roster.
    return runInAccessContext({ ...newAccessContext(), fresh: true }, () => this.readSnapshot(principal, workspaceId, projectId));
  }

  // Administrative previews must never load personal answers or display choices.
  async workspaceOptions(principal: Principal, workspaceId: string) {
    const ids = CAPABILITY_IDS.filter(id => CAPABILITY_CATALOGUE[id].scope !== 'person');
    const { decisions, disabled } = await runInAccessContext({ ...newAccessContext(), fresh: true },
      () => this.decisionsFor(principal, workspaceId, undefined, 'shared', ids));
    const capabilities = ids.filter((_, i) => {
      const status = decisions[i]!.status;
      return status === 'enabled' || status === 'missing-prerequisite';
    });
    return { capabilities, disabled };
  }

  private async decisionsFor(
    principal: Principal, workspaceId: string | undefined, projectId: string | undefined,
    audience: 'personal' | 'shared', ids: readonly CapabilityId[] = CAPABILITY_IDS,
  ) {
    if (principal.mode === 'api-key') throw new ForbiddenException(t('error.auth.sessionRequired'));
    const ws = workspaceId ? await this.context(principal, workspaceId, projectId, audience) : null;
    const create = !ws && workspaceCreationRefusal(principal, (await this.platform.read()).policy) === null;
    const unavailable = this.features.unavailable();
    const platform = this.platformRestrictions();
    const decisions = new Map<CapabilityId, Promise<Decision>>();
    const resolve = (id: CapabilityId): Promise<Decision> => {
      const cached = decisions.get(id);
      if (cached) return cached;
      const pending = check(id);
      decisions.set(id, pending);
      return pending;
    };
    const check = async (id: CapabilityId): Promise<Decision> => {
      const { scope, feature, prerequisites, dependencies } = CAPABILITY_CATALOGUE[id];
      if (feature && unavailable.includes(feature)) return decide('unavailable', 'platform');
      if (prerequisites.some(key => platform.has(key))) return decide('unavailable', 'platform');
      if (!ws && id === 'decision-capture' && !this.config.get('CAPTURE_ENABLED', { infer: true })) {
        return decide('unavailable', 'platform');
      }
      if (scope === 'person') {
        if (prerequisites.includes('notes-enabled') && !(await this.notes.availableFor(principal))) {
          return decide('missing-prerequisite', 'notes-enabled', 'enable-notes');
        }
        return decide('enabled', null, 'setup');
      }
      if (!ws) {
        if (create) return decide('missing-prerequisite', 'workspace', 'create-workspace');
        return decide('missing-prerequisite', 'workspace');
      }
      const gate = await this.gate(id, ws);
      if (gate) return gate;
      for (const dependency of dependencies) {
        const required = await resolve(dependency);
        // Testing consumes an existing reference. A QA grantee need not be its author.
        if (id === 'api-testing' && dependency === 'api-reference' && required.status === 'denied') continue;
        if (required.status !== 'enabled') return { ...decide(required.status, 'dependency'), blockedBy: dependency };
      }
      for (const prerequisite of prerequisites) {
        const missing = await this.prerequisite(id, prerequisite, ws);
        if (missing) return missing;
      }
      return decide('enabled', null, 'setup');
    };

    // The inherited questions and shared tasks must use the same switches,
    // including when another administrator changes policy during preview.
    const disabled = new Set([...unavailable, ...(ws?.disabled ?? [])]);
    return { decisions: await Promise.all(ids.map(resolve)), disabled };
  }

  private async readSnapshot(principal: Principal, workspaceId?: string, projectId?: string) {
    const { decisions: results } = await this.decisionsFor(principal, workspaceId, projectId, 'personal');
    // Apply only the owner's display choices, after every access decision. Never pass answers
    // to a workspace service, an agent or a provider.
    const { profile } = (await this.personalization.profile(principal)).body;
    let overrides: PersonalPreferences = {};
    if (workspaceId) overrides = (await this.personalization.workspace(principal, workspaceId)).body.overrides;
    const interests = new Map([...(profile.interests ?? []), ...(overrides.interests ?? [])].map(c => [c.capabilityId, c.interest]));
    const capabilities = CAPABILITY_IDS.map((capabilityId, i) => {
      const choice = interests.get(capabilityId);
      const hidden = choice === 'later' || choice === 'not-relevant';
      const decision = results[i]!;
      if (hidden && decision.status === 'enabled') decision.actions.push('restore');
      return { capabilityId, hidden, ...decision };
    });
    const availability = { workspaceId: workspaceId ?? null, projectId: projectId ?? null, capabilities };
    return { availability, profile, overrides };
  }

  private platformRestrictions() {
    const off = new Set<CapabilityPrerequisite>();
    const ceiling = this.publishing.ceiling();
    if (!ceiling.sharingEnabled) off.add('public-sharing');
    if (!ceiling.sitesEnabled) off.add('site-publishing');
    if (!this.config.get('GIT_REMOTE_ENABLED', { infer: true })) off.add('git-service');
    if (!this.config.get('NOTES_ENABLED', { infer: true })) off.add('notes-enabled');
    const transcription = transcriptionState(
      this.config.get('TRANSCRIPTION_PROVIDER', { infer: true }),
      this.config.get('TRANSCRIPTION_BASE_URL', { infer: true }),
      this.config.get('TRANSCRIPTION_API_KEY', { infer: true }),
    );
    if (!transcription.enabled) off.add('transcription');
    return off;
  }

  private async context(principal: Principal, workspaceId: string, projectId: string | undefined, audience: 'personal' | 'shared') {
    const scope = await this.permissions.scopeFor(principal, workspaceId);
    const [resources, rights, disabled, publishing, capture] = await Promise.all([
      this.resources.inScope(scope, projectId),
      this.grants.workspaceGrants(principal, workspaceId),
      this.features.disabled(workspaceId),
      this.publishing.effective(workspaceId),
      this.ai.captureSettings(workspaceId),
    ]);
    if (!rights['workspace:view']) throw new ForbiddenException(t('error.auth.notMember', { workspaceId }));
    // Check the Tester switch before offering steps to add an operation. Keep secrets out of the result.
    let tester: { enabled: boolean; ready: boolean } | undefined;
    if (!disabled.includes('qa') && requirements['api-testing'].every(action => rights[action])) {
      const agent = await this.agents.resolve(workspaceId, 'tester');
      tester = { enabled: agent.enabled, ready: agent.config.enabled && !agent.missing.length };
    }
    // Git accepts keys only. An editor's personal exemption cannot authorize a shared task.
    const gitKeys = (audience === 'personal' && (principal.mode === 'dev' || principal.isAdmin))
      || allowsApiKeys(await this.authPolicy.effective(workspaceId));
    return { workspaceId, projectId, resources, rights, disabled, publishing, capture, tester, gitKeys };
  }

  private async gate(id: CapabilityId, ws: Workspace): Promise<Decision | null> {
    const { feature, scope, prerequisites } = CAPABILITY_CATALOGUE[id];
    const { rights, projectId, resources } = ws;
    if (feature && ws.disabled.includes(feature)) return decide('unavailable', 'workspace-policy');
    if (id === 'git-remote' && !ws.gitKeys) return decide('unavailable', 'workspace-policy');
    if (prerequisites.includes('public-sharing') && !ws.publishing.allowShareLinks) return decide('unavailable', 'workspace-policy');
    if (prerequisites.includes('site-publishing') && !ws.publishing.allowPublicSites) return decide('unavailable', 'workspace-policy');
    if (id === 'decision-capture' && !ws.capture.enabled.effective) {
      return decide('unavailable', ws.capture.enabled.ceiling ? 'workspace-policy' : 'platform');
    }
    if (!requirements[id].every(action => rights[action])) return decide('denied', 'permission');
    if (id === 'api-testing' && !ws.tester?.enabled) return decide('unavailable', 'workspace-policy');
    if (id === 'agent-runs' && !(await this.agents.runnable(ws.workspaceId)).length) return decide('unavailable', 'workspace-policy');
    // A workspace-wide template takes admin. An editor can define one for a project.
    const projectOnly = scope === 'project' || (id === 'page-templates' && !rights['workspace:admin']);
    if (projectOnly && !projectId) {
      const actions: CapabilityAction[] = [];
      if (resources.hasProject) actions.push('select-project');
      if (rights['workspace:contribute']) actions.push('create-project');
      return decide('missing-prerequisite', 'project', ...actions);
    }
    if (createUnder.has(id) && !(await resources.canCreate())) {
      if (await resources.canRequestEdit()) return decide('denied', 'project-edit', 'request-project-edit');
      return decide('denied', 'project-edit');
    }
    return null;
  }

  private async prerequisite(id: CapabilityId, key: CapabilityPrerequisite, ws: Workspace): Promise<Decision | null> {
    const { resources, rights } = ws;
    switch (key) {
      case 'page': {
        if (await this.hasPage(id, ws)) return null;
        if (id !== 'share-links' && id !== 'published-sites' && await resources.canCreate()) {
          return decide('missing-prerequisite', key, 'write-page');
        }
        return decide('missing-prerequisite', key);
      }
      case 'ai-provider': {
        if (id === 'assisted-research') return null; // the same thread provider as the required ai-chat
        // A default Ask turn resolves Researcher and checks the resolved provider.
        const ready = id === 'api-testing' ? ws.tester?.ready : (await this.agents.resolve(ws.workspaceId, 'researcher')).config.enabled;
        if (ready) return null;
        if (rights['workspace:admin']) return decide('missing-prerequisite', key, 'configure-ai');
        return decide('missing-prerequisite', key);
      }
      case 'http-operation':
        if (await resources.operation()) return null;
        if (await resources.canCreate()) return decide('missing-prerequisite', key, 'add-api-specification');
        return decide('missing-prerequisite', key);
      case 'merge-request':
        if (await resources.review()) return null;
        return decide('missing-prerequisite', key);
      case 'open-conflict':
        if (await resources.conflict()) return null;
        return decide('missing-prerequisite', key);
      case 'workflow':
        if (await resources.workflow()) return null;
        if (rights['workspace:admin']) return decide('missing-prerequisite', key, 'create-workflow');
        return decide('missing-prerequisite', key);
      // Already checked as policies before scope, permission and data prerequisites.
      case 'git-service': case 'transcription': case 'public-sharing': case 'site-publishing': case 'notes-enabled':
        return null;
    }
  }

  private hasPage(id: CapabilityId, { resources }: Workspace) {
    if (id === 'share-links' || id === 'published-sites') return resources.publicPage();
    if (id === 'workflows' || id === 'knowledge-health') return resources.editablePage();
    return resources.page();
  }
}
