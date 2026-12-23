import { z } from 'zod';
import type { AssistantToolResult } from '../assistant/assistant-tool-types.js';
import { filePayload, type SkillPackageFilesService } from '../skill-packages/skill-package-files.service.js';
import { BadRequestException } from '@nestjs/common';
import type { SkillInstallationSummary, SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { matchesTrigger, SkillBudget, type TurnSkill } from './ai-skills.service.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { t } from '../i18n/t.js';
import { appliedSkills } from '../memory/session-evidence.js';
import type { SkillPackageContext, SkillPackageResolver } from '../skill-packages/skill-package-resolver.service.js';

const id = { installationId: z.string().min(1) };
const loadArgs = z.strictObject(id);
const listArgs = z.strictObject({ ...id, offset: z.int().nonnegative().optional() });
const readArgs = z.strictObject({ ...id, path: z.string(), from: z.string().optional() });
function tool(name: string, description: string, schema: z.ZodObject) {
  return { type: 'function' as const, function: { name, description, parameters: z.toJSONSchema(schema) } };
}
const definitions = [
  tool('load_skill', 'Load instructions from the offered skill roster by installationId.', loadArgs),
  tool('list_skill_files', 'List a loaded skill’s files. Continue with nextOffset as offset.', listArgs),
  tool('read_skill_file', 'Read an exact path in a loaded skill, or a link with its Markdown source path as from. Never execute scripts.', readArgs),
];

function inventory(value: unknown) {
  return wrapUntrusted(JSON.stringify(value), 'skill_inventory', 'document');
}

/** The model may request only a previously offered ID. Authority and version stay server-side. */
export async function selectTurnSkills(input: {
  resolver: SkillPackageResolver;
  context: SkillPackageContext;
  taskRole?: SkillTaskRole;
  legacy: TurnSkill[];
  picks: string[];
  pins: string[];
  message: string;
  files?: SkillPackageFilesService;
  allowedTools?: readonly string[];
  sealed?: boolean;
  /** Only interactive turns can seal a thread. */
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
    if (!selected.has(id) && (entry.invocation?.explicitOnly !== false || entry.target.kind === 'personal' || entry.target.kind === 'project')) continue;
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

  const files = input.files?.forTurn(context, []);
  const tools = taskRole ? definitions.filter(t => !input.allowedTools?.length || input.allowedTools.includes(t.function.name)) : [];
  const budget = new SkillBudget();
  const evidence: ReturnType<typeof appliedSkills> = [];
  const skills: TurnSkill[] = [];
  const blocks: string[] = [];
  const attempted = new Set<string>();
  async function protectProject(id: string) {
    if (context.audience?.kind !== 'private' || await resolver.find({ ...context, audience: { kind: 'workspace' } }, id, { taskRole })) return;
    if (!markPrivate) throw new BadRequestException(t('error.ai.agentUnknownSkill'));
    await markPrivate();
  }
  async function load(entry: SkillInstallationSummary) {
    const { installationId, activeVersionId, activatedAt, target } = entry;
    if (!taskRole || !activeVersionId || attempted.has(installationId) || budget.full) return;
    attempted.add(installationId);
    // Private project instructions must not travel to a wider audience via history.
    if (target.kind === 'project') await protectProject(installationId);
    if (target.kind === 'personal') {
      if (!markPrivate) return;
      await markPrivate();
    }
    const body = await resolver.load(context, installationId, { activeVersionId, activatedAt, taskRole });
    if (!budget.take(body.text)) return;
    const pin = { installationId, activeVersionId, activatedAt, taskRole };
    const block = wrapUntrusted(body.text, 'skill_package', 'document');
    let preview = '';
    if (files && tools.some(t => t.function.name === 'read_skill_file' || t.function.name === 'list_skill_files')) {
      const page = await resolver.verify(context, installationId, pin);
      preview = '\n' + inventory({ installationId, paths: page.files.slice(0, 6).map(f => f.path) });
    }
    files?.register(pin);
    evidence.push({ ...pin, projectId: target.kind === 'project' ? target.projectId : null });
    return block + preview;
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

  // Personal and restricted project metadata belongs only on an already sealed thread.
  const offered = budget.full || !tools.some(t => t.function.name === 'load_skill') ? [] :
    roster.filter(entry => !attempted.has(entry.installationId) && (
      (input.sealed && markPrivate && context.audience?.kind === 'private') ||
      (entry.target.kind !== 'personal' && (entry.target.kind !== 'project' || context.audience?.kind !== 'private'))
    )).slice(0, 12);
  function grounding() {
    const available = offered.filter(entry => !attempted.has(entry.installationId)).map(({ installationId, name, invocation }) =>
      ({ installationId, name, description: invocation?.description.slice(0, 160) }));
    if (!available.length || budget.full) return blocks;
    return [wrapUntrusted(JSON.stringify(available), 'skill_roster', 'document'), ...blocks];
  }

  async function loadPackage(id: string) {
    const entry = offered.find(s => s.installationId === id);
    const block = entry && await load(entry);
    if (block) blocks.push(block);
    return block;
  }

  // A project may have become restricted since the root was loaded.
  async function protectResource(id: string) {
    if (evidence.some(e => 'installationId' in e && e.installationId === id && e.projectId)) await protectProject(id);
  }

  async function execute(name: string, args: unknown, role?: SkillTaskRole): Promise<AssistantToolResult> {
    const denied = { ok: false, sources: [], content: 'Skill or resource unavailable' };
    if (!role || taskRole !== role || !files || !tools.some(t => t.function.name === name)) return denied;
    try {
      let content: string | undefined;
      if (name === 'load_skill') {
        content = await loadPackage(loadArgs.parse(args).installationId);
      } else if (name === 'list_skill_files') {
        const { installationId, offset } = listArgs.parse(args);
        await protectResource(installationId);
        content = inventory(await files.listFiles(installationId, role, offset));
      } else if (name === 'read_skill_file') {
        const { installationId, path, from } = readArgs.parse(args);
        await protectResource(installationId);
        const { file, ...data } = filePayload(await files.readFile(installationId, role, path, from));
        content = inventory(file) + '\n' + ('base64' in data ? inventory(data) : data.text);
      }
      return content ? { ok: true, sources: [], content } : denied;
    } catch {
      return denied;
    }
  }
  return { skills, evidence, get blocks() { return grounding(); }, loadPackage, execute, tools };
}
