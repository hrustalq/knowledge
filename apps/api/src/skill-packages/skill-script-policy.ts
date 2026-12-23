import { isDeepStrictEqual } from 'node:util';
import type { SkillReviewAttempt } from '@prisma/client';
import {
  validateSkillTarget, type SkillFileDescriptor, type SkillPackageBody, type SkillPackageSelection,
  type SkillScriptDenial, type SkillScriptRequest, type SkillTarget, type SkillTaskRole,
} from '@knowledge/contracts/ai/skills';
import type { Audience } from '../permissions/access-scope.js';
import { decideSkillPolicy, type SkillPolicyFacts } from './skill-policy.js';
import { hasPassingReview } from './skill-review.js';
import { matchSkillRole } from './skill-roles.js';
import { prepareSkillScript } from './skill-script-contract.js';

type ScriptAudience = Audience | { kind: 'private' };
type Grantee = { kind: 'agent'; agentId: string } | { kind: 'mcp'; userId: string; connectionId: string };
type Version = { installationId: string; activeVersionId: string; activeDigest: string };

/** #1928 supplies only live grants. Release installations also need a tenant. */
export interface SkillScriptGrant extends Version {
  workspaceId: string;
  target: SkillTarget;
  activatedAt: string | null;
  path: string;
  grantee: Grantee;
  audience: ScriptAudience;
}

/** Server facts, never tool input. Resolve afresh for each explicit invocation. */
export interface SkillScriptFacts {
  operatorEnabled: boolean;
  workspace: { workspaceId: string; scriptsEnabled: boolean };
  invocation: 'explicit' | null;
  principal: Parameters<typeof decideSkillPolicy>[0];
  workspaceId: string;
  projectId: string | null;
  access: SkillPolicyFacts;
  audience: ScriptAudience;
  audienceAllowed: boolean;
  caller: Grantee;
  loaded: Omit<SkillPackageBody, 'text'>;
  current: SkillPackageSelection & Version & {
    target: SkillTarget;
    enabled: boolean;
    taskRoles: SkillTaskRole[];
    files: SkillFileDescriptor[];
    enabledPaths: readonly string[];
  };
  review: SkillReviewAttempt | null;
  release: Version | null;
  grant: SkillScriptGrant | null;
  contents: ReadonlyMap<string, Uint8Array>;
}

export type SkillScriptDecision =
  | { allowed: false; reason: SkillScriptDenial }
  | { allowed: true; request: SkillScriptRequest };

function denyScript(reason: SkillScriptDenial): SkillScriptDecision {
  return { allowed: false, reason };
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && id !== '*';
}

function activationStamp(value: string | null): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function verifiedCaller({ principal, caller }: SkillScriptFacts): boolean {
  if (caller?.kind === 'agent') return validId(caller.agentId);
  return caller?.kind === 'mcp' && caller.userId === principal.userId &&
    validId(caller.connectionId) && caller.connectionId === principal.apiKey?.id;
}

export function decideSkillScript(facts: SkillScriptFacts, input: unknown): SkillScriptDecision {
  const { workspaceId, workspace, principal, access, audience, loaded, current, caller } = facts;
  if (facts.operatorEnabled !== true) return denyScript('operator-disabled');
  if (!validId(workspaceId) || workspace?.workspaceId !== workspaceId || workspace.scriptsEnabled !== true) {
    return denyScript('workspace-disabled');
  }
  if (facts.invocation !== 'explicit') return denyScript('explicit-required');
  const target = current?.target;
  if (!validateSkillTarget(target).ok || !validId(principal?.userId) || access?.scope?.userId !== principal.userId ||
      access.scope.workspaceId !== workspaceId || access.scope.readOnly !== false ||
      (target.kind === 'project' && target.projectId !== facts.projectId) ||
      facts.audienceAllowed !== true || !verifiedCaller(facts) ||
      !(audience?.kind === 'private' || audience?.kind === 'workspace' ||
        (audience?.kind === 'document' && validId(audience.documentId)))) return denyScript('scope-denied');
  const context = { workspaceId, shared: audience.kind !== 'private' };
  if (!decideSkillPolicy(principal, 'execute', target, context, access).allowed) return denyScript('scope-denied');

  const { installationId, activeVersionId, activatedAt, activeDigest, files, taskRole } = current;
  if (current.enabled !== true || !validId(installationId) || !validId(activeVersionId) ||
      loaded?.installationId !== installationId || loaded.activeVersionId !== activeVersionId ||
      loaded.activatedAt !== activatedAt || (target.kind === 'built-in' ? activatedAt !== null : !activationStamp(activatedAt))) {
    return denyScript('stale-selection');
  }
  if (loaded.taskRole !== taskRole || !matchSkillRole({ assigned: current.taskRoles, taskRole }).eligible) {
    return denyScript('role-mismatch');
  }
  const version = { installationId, activeVersionId, activeDigest };
  if (target.kind === 'built-in') {
    if (!isDeepStrictEqual(facts.release, version)) return denyScript('review-required');
  } else if (!hasPassingReview({ id: activeVersionId, digest: activeDigest, manifest: files }, facts.review)) {
    return denyScript('review-required');
  }

  const prepared = prepareSkillScript(input, activeDigest, files, facts.contents);
  if (!prepared.ok) return denyScript(prepared.reason);
  const { path } = prepared.request.entry;
  if (!Array.isArray(current.enabledPaths) || !current.enabledPaths.includes(path)) return denyScript('entry-disabled');
  const required: SkillScriptGrant = { ...version, workspaceId, target, activatedAt, path, grantee: caller, audience };
  if (!isDeepStrictEqual(facts.grant, required)) return denyScript('grant-required');
  return { allowed: true, request: prepared.request };
}
