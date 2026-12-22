import { BadRequestException } from '@nestjs/common';
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { matchesTrigger, SkillBudget, type TurnSkill } from './ai-skills.service.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { t } from '../i18n/t.js';
import { appliedSkills } from '../memory/session-evidence.js';
import type { SkillPackageContext, SkillPackageResolver } from '../skill-packages/skill-package-resolver.service.js';

/** The model may request only a previously offered ID. Authority and version stay server-side. */
export async function selectTurnSkills(input: {
  resolver: SkillPackageResolver;
  context: SkillPackageContext;
  taskRole?: SkillTaskRole;
  legacy: TurnSkill[];
  picks: string[];
  pins: string[];
  message: string;
  /** Only interactive turns can seal a thread or offer late loads. */
  markPrivate?: () => Promise<void>;
}) {
  const { resolver, context, taskRole, legacy, picks, pins, markPrivate } = input;
  const selected = new Set(picks.map(id => id.toLowerCase()));
  const ordered = new Set([...selected, ...pins.map(id => id.toLowerCase())]);
  const candidates: (TurnSkill | SkillInstallationSummary)[] = [];
  // Validate every composer pick before reading even the first body, including over-budget picks.
  for (const id of ordered) {
    const skill = legacy.find(s => s.id === id);
    if (skill) {
      candidates.push(skill);
      continue;
    }
    const entry = taskRole && await resolver.find(context, id, { taskRole });
    if (!entry) {
      if (selected.has(id)) throw new BadRequestException(t('error.ai.agentUnknownSkill'));
      continue;
    }
    if (!selected.has(id) && (entry.target.kind === 'personal' || entry.target.kind === 'project')) continue;
    candidates.push(entry);
  }

  const message = input.message.toLowerCase();
  candidates.push(...legacy.filter(s => !ordered.has(s.id) && matchesTrigger(s, message)));
  const page = taskRole ? await resolver.discover(context, { taskRole }) : { installations: [] };
  const roster = page.installations.filter(entry => entry.invocation?.explicitOnly === false);
  // An unseen page might contain the same trigger. Never break a tie by name or catalog order.
  const matches = roster.filter(entry => entry.invocation?.trigger &&
    matchesTrigger({ triggers: [entry.invocation.trigger] }, message));
  const match = matches[0];
  if (match && matches.length === 1 && page.nextOffset === undefined && !ordered.has(match.installationId) &&
      page.installations.filter(entry => entry.name === match.name).length === 1) candidates.push(match);

  const budget = new SkillBudget();
  const evidence: ReturnType<typeof appliedSkills> = [];
  const skills: TurnSkill[] = [];
  const blocks: string[] = [];
  const attempted = new Set<string>();
  async function load(entry: SkillInstallationSummary) {
    const { installationId, activeVersionId, activatedAt, target } = entry;
    if (!taskRole || !activeVersionId || attempted.has(installationId) || budget.full) return;
    attempted.add(installationId);
    // Private project instructions must not travel to a wider audience via history.
    if (target.kind === 'personal' || (target.kind === 'project' && context.audience?.kind === 'private' &&
        !await resolver.find({ ...context, audience: { kind: 'workspace' } }, installationId, { taskRole }))) {
      if (!markPrivate) return;
      await markPrivate();
    }
    const body = await resolver.load(context, installationId, { activeVersionId, activatedAt, taskRole });
    if (!budget.take(body.text)) return;
    evidence.push({ installationId, activeVersionId, activatedAt, taskRole, projectId: target.kind === 'project' ? target.projectId : null });
    return wrapUntrusted(body.text, 'skill_package', 'document');
  }
  for (const candidate of candidates) {
    if (budget.full) break;
    if ('installationId' in candidate) {
      const block = await load(candidate);
      if (block) blocks.push(block);
    } else if (budget.take(candidate.instructions)) {
      skills.push(candidate);
      evidence.push(...appliedSkills([candidate]));
    }
  }

  // No personal metadata on an ordinary turn. A later owner-only load must first seal the thread.
  const offered = !markPrivate ? [] : roster.filter(entry => !attempted.has(entry.installationId)).slice(0, 12);
  const publicRoster = offered.filter(entry => entry.target.kind !== 'personal' &&
    (entry.target.kind !== 'project' || context.audience?.kind !== 'private'))
    .map(({ installationId, name, invocation }) => ({ installationId, name, description: invocation?.description.slice(0, 160) }));
  if (publicRoster.length && !budget.full) blocks.unshift(wrapUntrusted(JSON.stringify(publicRoster), 'skill_roster', 'document'));
  return {
    skills, evidence, blocks,
    async loadPackage(id: string) {
      const entry = offered.find(s => s.installationId === id);
      return entry && load(entry);
    },
  };
}
