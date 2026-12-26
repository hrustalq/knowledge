import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITY_CATALOGUE, CAPABILITY_IDS, WORKSPACE_ACTIONS, WORKSPACE_FEATURES,
  type CapabilityId, type PersonalProfile, type WorkspaceAction, type WorkspaceFeature,
} from '@knowledge/contracts';
import { CapabilitiesService } from '../src/auth/capabilities.service.js';
import type { Principal } from '../src/auth/principal.js';
import { platformPolicy } from './auth-policy-fakes.js';

const person = { mode: 'session', userId: 'owner', emailVerified: true } as Principal;

function rig() {
  const disabled: WorkspaceFeature[] = [];
  const rights = Object.fromEntries(WORKSPACE_ACTIONS.map(action => [action, true])) as Record<WorkspaceAction, boolean>;
  const present = async () => true;
  const resources = {
    hasProject: true, canCreate: present, page: present, editablePage: present, publicPage: present,
    operation: present, workflow: present, review: present, conflict: present,
  };
  const config = new ConfigService({
    GIT_REMOTE_ENABLED: true, NOTES_ENABLED: true, TRANSCRIPTION_PROVIDER: 'openai-compatible',
    TRANSCRIPTION_BASE_URL: 'https://example.test', TRANSCRIPTION_API_KEY: '',
  });
  const agents = {
    runnable: async () => [{ key: 'curator' }],
    resolve: vi.fn(async (_workspaceId: string, _key: string) => ({ enabled: true, config: { enabled: true }, missing: [] })),
  };
  const profile: PersonalProfile = {};
  const local = new Set<CapabilityId>();
  const service = new CapabilitiesService(
    config as never, platformPolicy(),
    { unavailable: () => [], disabled: async () => disabled } as never,
    { scopeFor: async () => ({}) } as never,
    { workspaceGrants: async () => rights } as never,
    { inScope: async () => resources } as never,
    { availableFor: present } as never,
    {
      ceiling: () => ({ sharingEnabled: true, sitesEnabled: true }),
      effective: async () => ({ allowShareLinks: true, allowPublicSites: true }),
    } as never,
    { captureSettings: async () => ({ enabled: { effective: true } }) } as never,
    agents as never,
    {
      profile: async () => ({ body: { profile } }),
      workspace: async (_person: Principal, id: string) => {
        const interests = [...local].map(capabilityId => ({ capabilityId, interest: 'not-relevant' }));
        return { body: { overrides: { interests: id === 'workspace' ? interests : [] } } };
      },
    } as never,
    { effective: async () => ({ ssoEnforced: false, allowApiKeys: true }) } as never,
  );
  const read = async () => (await service.resolve(person, 'workspace', 'project')).capabilities;
  return { service, read, disabled, rights, local, config, agents, profile };
}

describe('capability setup decisions (#2028)', () => {
  it('resolves every ID once and keeps every hidden setup and its dependencies reachable', async () => {
    const { read, local } = rig();
    const shown = await read();
    expect(shown.map(c => c.capabilityId)).toEqual(CAPABILITY_IDS);
    for (const row of shown) {
      expect(row, row.capabilityId).toMatchObject({ status: 'enabled', reason: null, hidden: false, actions: ['learn', 'setup'] });
      local.add(row.capabilityId);
    }
    expect(await read()).toEqual(shown.map(c => ({ ...c, hidden: true, actions: ['learn', 'setup', 'restore'] })));
    local.clear();
    expect(await read()).toEqual(shown);
  });

  it('applies every workspace switch to exactly its catalogue entries, even for an admin', async () => {
    const { read, disabled } = rig();
    for (const feature of WORKSPACE_FEATURES) {
      disabled.splice(0, 1, feature);
      const blocked = (await read()).filter(c => c.status !== 'enabled');
      expect(blocked.map(c => c.capabilityId)).toEqual(CAPABILITY_IDS.filter(id => CAPABILITY_CATALOGUE[id].feature === feature));
      for (const row of blocked) expect(row).toMatchObject({ status: 'unavailable', reason: 'workspace-policy', actions: ['learn'] });
    }
  });

  it('keeps Git history, tester grants and the tester switch separate from related tools', async () => {
    const { read, agents, rights } = rig();
    rights['workspace:history'] = false;
    rights['api-test-suites:run'] = false;
    const denied = await read();
    for (const capabilityId of ['git-remote', 'api-testing']) {
      expect(denied).toContainEqual(expect.objectContaining({ capabilityId, status: 'denied', actions: ['learn'] }));
    }
    expect(agents.resolve).not.toHaveBeenCalledWith('workspace', 'tester');
    rights['api-test-suites:run'] = true;
    agents.resolve.mockImplementation(async (_, key) => ({ enabled: key !== 'tester', config: { enabled: true }, missing: [] }));
    const disabled = await read();
    expect(disabled).toContainEqual(expect.objectContaining({ capabilityId: 'api-testing', status: 'unavailable' }));
    for (const capabilityId of ['repository-import', 'api-reference', 'test-fixtures']) {
      expect(disabled).toContainEqual(expect.objectContaining({ capabilityId, status: 'enabled' }));
    }
  });

  it('checks deployment limits before suggesting workspace creation', async () => {
    const { service, config } = rig();
    config.set('GIT_REMOTE_ENABLED', false);
    const { capabilities } = await service.resolve(person);
    expect(capabilities).toContainEqual(expect.objectContaining({ capabilityId: 'git-remote', reason: 'platform', actions: ['learn'] }));
    expect(capabilities).toContainEqual(expect.objectContaining({ capabilityId: 'repository-import', reason: 'workspace', actions: ['learn', 'create-workspace'] }));
  });
});

describe('recommendations from current setup decisions (#2035)', () => {
  it('rechecks policy, permissions and prerequisites ahead of an essential preference', async () => {
    const { service, disabled, rights, profile, config } = rig();
    profile.interests = [{ capabilityId: 'git-remote', interest: 'essential' }];
    const read = () => service.recommendations(person, 'workspace', 'project');
    config.set('GIT_REMOTE_ENABLED', false);
    disabled.push('git');
    rights['workspace:history'] = false;
    for (const reason of ['platform', 'workspace-policy', 'permission']) {
      expect(await read()).toMatchObject({
        suggestions: [], blocked: [{ capabilityId: 'git-remote', reason, actions: ['learn'] }],
      });
      if (reason === 'platform') config.set('GIT_REMOTE_ENABLED', true);
      if (reason === 'workspace-policy') disabled.pop();
    }
    rights['workspace:history'] = true;
    expect(await service.recommendations(person, 'workspace')).toMatchObject({
      suggestions: [], blocked: [{ reason: 'project', actions: ['learn', 'select-project', 'create-project'] }],
    });
    expect(await read()).toMatchObject({
      suggestions: [{ capabilityId: 'git-remote', action: 'setup' }], blocked: [],
    });
    rights['workspace:view'] = false;
    await expect(read()).rejects.toMatchObject({ status: 403 });
  });

  it('keeps local overrides in scope and never returns free text or accepts API keys', async () => {
    const { service, local, profile } = rig();
    profile.responsibilities = 'private responsibilities';
    profile.interests = [{ capabilityId: 'personal-notes', interest: 'essential' }];
    local.add('personal-notes');
    expect(await service.recommendations(person, 'workspace')).toMatchObject({
      workspaceId: 'workspace', suggestions: [], rejected: ['personal-notes'],
    });
    for (const id of [undefined, 'other']) {
      const plan = await service.recommendations(person, id);
      expect(plan).toMatchObject({
        workspaceId: id ?? null, projectId: null, suggestions: [{ capabilityId: 'personal-notes' }], rejected: [],
      });
      expect(JSON.stringify(plan)).not.toContain(profile.responsibilities);
    }
    await expect(service.recommendations({ ...person, mode: 'api-key' })).rejects.toMatchObject({ status: 403 });
  });
});
