import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  UUID_RE,
  SESSION_DIGEST_MAX_CHARS,
  MEMORY_PROMOTE_KINDS,
  MEMORY_UNIT_KINDS,
  MEMORY_UNIT_TYPES,
  type ApiKeyScope,
  type CaptureResult,
  type MemorySessionResponse,
  type MemoryBankListResponse,
  type MemoryBankProfile,
  type MemoryBankSettings,
  type MemoryBankStats,
  type MemoryBankSummary,
  type MemoryDirective,
  type MemoryDisposition,
  type MemoryMentalModel,
  type MemoryObservationScopeListResponse,
  type MemoryOperationListResponse,
  type MemoryRecallResponse,
  type MemoryUnitDetail,
  type MemoryUnitListResponse,
} from '@knowledge/contracts';
import { oneOf, parseBoolFlag, type Flags, type Parsed } from './args.js';
import { ApiError } from './api.js';
import { readConfig, type Profile } from './config.js';
import { CliError } from './errors.js';
import {
  MemoryApi,
  type ConsolidateInput,
  type CreateBankInput,
  type CreateDirectiveInput,
  type CreateModelInput,
  type DirectiveListQuery,
  type MemoryListQuery,
  type ModelListQuery,
  type OperationListQuery,
  type PageQuery,
  type ProfileInput,
  type PromoteInput,
  type RecallInput,
  type ReflectInput,
  type RetainInput,
  type RetainItemInput,
  type SettingsInput,
  type UpdateBankInput,
  type UpdateDirectiveInput,
  type UpdateModelInput,
} from './memory.js';
import { IMPORT_MAX_CHARS, batches, collectImportItems } from './memory-import.js';
import { configPath } from './paths.js';
import * as prompts from './prompts.js';
import type { Reporter } from './report.js';
import { readStdin } from './stdin.js';
import { resolveTarget, validateTarget } from './target.js';

/**
 * `knowledge memory …` (#1783): the whole `/v1/memory` REST surface as a
 * command, plus two local workflows built on it — `import` (a loop of retains
 * over existing local memory files) and `revoke` (list → confirm → delete).
 * Session defaults resolve on the server. An explicit name selects a visible REST row.
 */
export interface MemoryContext {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof globalThis.fetch;
  reporter?: Reporter;
  /** Overrides the TTY check: tests run without a prompt. */
  interactive?: boolean;
  stdin?: string;
}

const MEMORY_USAGE = `knowledge memory <group> <action> [flags]

Groups
  banks        list | create <bankId> | get [bankId] | bind [bankId] --project <id|none> | delete [bankId] --confirm <bankId>
  profile      get | set [--mission …] [--skepticism n --literalism n --empathy n]
  settings     get | set [--observations on|off] [--reflect-mission …] [--observations-mission …]
               [--max-observations n] [--consolidation-tokens n] [--consolidation-tokens-per-observation n]
               [--strategies <json|@file>] | reset
  retain       <text> | --file <path> | --stdin  [--document-id <id>] [--tag <t>] [--context <c>] [--update-mode replace|append] [--async]
  recall       <query> [--tag <t>] [--type world|experience|observation] [--max-tokens n]
  reflect      <query> [--context <c>] [--max-tokens n] [--include-facts]
  consolidate  [--scope tag,tag]
  memories     list | show <id> | history <id> | forget <id> | promote <id> --project <id> --title <t> --kind gotcha|convention|howto
  forget       <id>
  observations list | scopes | delete --yes
  mental-models list | show <id> | create <name> --source-query <q> | update <id> | delete <id> | refresh <id> | clear <id> | history <id>
  directives   list | show <id> | create <name> --content <text|@file> | update <id> | delete <id> | activate <id> | deactivate <id>
  operations   list | get <id> | cancel <id>
  stats
  import       <path>  (memory.jsonl, a memories/ or memory-bank/ folder, CLAUDE.md / AGENTS.md) [--tag <t>] [--async]
  revoke       --query <q> | --before <date>  [--yes]

A directory binding selects the target. Retain defaults to owner-only and import is always private.
Use --bank <name|row UUID> for a deliberate named command in the selected project.
Use --project <id> to read project memory. Only retain <reviewed decision> --share-with-project
shares a decision with project readers. Add --propose-skill to request review of a verified procedure
after enabling defaults.skillLearning (propose or auto). Shared changes always require admin approval.
Never share private context, drafts or attachments.`;

/** Everything a group handler needs: the connected client, the chosen bank and the flags. */
interface Run {
  flags: Flags;
  bank: string;
  profile: Profile & { workspaceId: string };
  memory: MemoryApi;
  reporter: Reporter;
  cwd: string;
  interactive: boolean;
}

export async function memoryCommand(parsed: Parsed, reporter: Reporter, ctx: MemoryContext = {}): Promise<number> {
  try {
    return await executeMemory(parsed, reporter, ctx);
  } catch (err) {
    if (err instanceof ApiError) throw new CliError('Memory request failed. Check the bank and access with knowledge doctor.');
    throw err;
  }
}

async function executeMemory(parsed: Parsed, reporter: Reporter, ctx: MemoryContext): Promise<number> {
  const [group = 'help', second, third] = parsed.positionals;
  if (group === 'help') {
    reporter.line(MEMORY_USAGE);
    return 0;
  }
  const run = await connectRun(parsed, reporter, ctx);
  const action = second ?? 'list';
  switch (group) {
    case 'banks':
      return banksGroup(run, action, third);
    case 'profile':
      return profileGroup(run, action);
    case 'settings':
      return settingsGroup(run, action);
    case 'retain':
      return retainCommand(run, parsed, ctx);
    case 'recall':
      return recallCommand(run, second);
    case 'reflect':
      return reflectCommand(run, second);
    case 'consolidate':
      return consolidateCommand(run);
    case 'memories':
      return memoriesGroup(run, action, third);
    case 'forget':
      return forgetMemory(run, requireArg(second, 'forget <id>'));
    case 'observations':
      return observationsGroup(run, action);
    case 'mental-models':
      return modelsGroup(run, action, third);
    case 'directives':
      return directivesGroup(run, action, third);
    case 'operations':
      return operationsGroup(run, action, third);
    case 'stats':
      return statsCommand(run);
    case 'import':
      return importCommand(run, parsed);
    case 'revoke':
      return revokeCommand(run);
    default:
      throw new CliError(`unknown memory group: ${group}\n\n${MEMORY_USAGE}`);
  }
}

// Recall and reflect are POST reads. Only retain routes accept capture keys for writes.
function requiredScope(group: string, action: string, flags: Flags): ApiKeyScope {
  if (group === 'retain' || group === 'import') return 'capture';
  if (['recall', 'reflect', 'stats'].includes(group)) return 'read';
  if (group === 'revoke' && flags.json && !flags.yes) return 'read';
  if (['banks', 'profile', 'settings', 'memories', 'observations', 'mental-models', 'directives', 'operations'].includes(group) &&
      ['list', 'get', 'show', 'history', 'scopes'].includes(action)) return 'read';
  return 'write';
}

async function connectRun(parsed: Parsed, reporter: Reporter, ctx: MemoryContext): Promise<Run> {
  const { flags } = parsed;
  const [group = 'help', action = 'list', third] = parsed.positionals;
  const env = ctx.env ?? process.env;
  const cwd = ctx.cwd ?? process.cwd();
  const cfg = readConfig(configPath(env));
  // For banks bind, "none" is a requested change to the bank, never a project ID.
  const unbind = group === 'banks' && action === 'bind' && (flags.project === 'none' || flags.project === 'null');
  const target = resolveTarget(cfg, cwd, unbind ? { ...flags, project: undefined } : flags, env);
  const { profile } = target;
  const bound = target.sources.profile === 'binding';
  if (bound && (unbind || (group === 'banks' && action === 'create' && !flags.project)))
    throw new CliError('Use --project for a bound bank or select a workspace profile with --profile.');
  if (group === 'banks' && third && flags.bank && third !== flags.bank)
    throw new CliError('Select one bank by name or --bank.');
  if (group === 'import' && flags.bank) throw new CliError('Imports are owner-only. Remove --bank.');
  if (flags.proposeSkill) {
    if (!flags.shareWithProject || flags.async) throw new CliError('--propose-skill requires synchronous retain with --share-with-project');
    const mode = profile.defaults?.skillLearning;
    if (mode !== 'propose' && mode !== 'auto') throw new CliError('Enable skill review with knowledge config set defaults.skillLearning propose');
  }
  if (flags.shareWithProject && (group !== 'retain' || flags.bank || flags.stdin || flags.file || flags.context || flags.tag ||
      flags.tags || flags.updateMode || flags.documentId?.startsWith('session:')))
    throw new CliError('--share-with-project needs a standalone decision: memory retain <text> [--project <id>]');
  if (group === 'revoke' && Boolean(flags.query) === Boolean(flags.before)) throw new CliError('usage: knowledge memory revoke --query <q> | --before <date>');

  const verified = await validateTarget(target, requiredScope(group, action, flags), { fetch: ctx.fetch });
  if (!verified.ok) throw verified.error;
  const { session } = verified;
  const projectId = flags.shareWithProject ? session.project?.projectId ?? undefined : profile.projectId;
  if (flags.shareWithProject && !projectId)
    throw new CliError('Sharing requires an eligible project. Supply --project or check access with knowledge doctor.');
  const memory = new MemoryApi(verified.api);
  return {
    flags,
    bank: await selectBank(parsed, memory, session, bound),
    profile: { ...profile, workspaceId: session.workspaceId, projectId },
    memory,
    reporter,
    cwd,
    interactive: ctx.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
  };
}

async function selectBank({ flags, positionals }: Parsed, memory: MemoryApi, session: MemorySessionResponse, bound: boolean): Promise<string> {
  const [group, action = 'list', third] = positionals;
  if (group === 'banks' && !['get', 'bind', 'delete'].includes(action)) return 'personal';
  const named = group === 'banks' ? third ?? flags.bank : flags.bank;
  if (group === 'banks' && action === 'delete' && (!named || !flags.confirm || (!UUID_RE.test(named) && flags.confirm !== named)))
    throw new CliError(`deleting a bank needs --confirm ${named ?? '<bankId>'}`);
  if (named) {
    // A UUID alone proves neither workspace membership nor project scope.
    const { banks } = await memory.banks(session.workspaceId);
    const byId = UUID_RE.test(named);
    const match = Array.isArray(banks) && banks.find(b => (byId ? b?.id : b?.bankId) === named);
    if (!match || !UUID_RE.test(match.id) || typeof match.bankId !== 'string') throw new CliError('Named memory bank unavailable. Check knowledge memory banks list.');
    const bindingBank = group === 'banks' && action === 'bind';
    const pin = bound || (flags.project && !bindingBank);
    if ((pin || match.projectId !== null) && (!match.projectId || match.projectId !== session.project?.projectId))
      throw new CliError('Bank conflicts with the selected project. Choose a matching --bank or select another --profile.');
    if (group === 'banks' && action === 'delete' && flags.confirm !== match.bankId)
      throw new CliError('Confirm deletion with --confirm <bank name>. Check knowledge memory banks list.');
    if (group === 'retain' && match.bankId.startsWith('project:'))
      throw new CliError('Use --share-with-project for a reviewed decision instead of --bank.');
    return match.id;
  }
  if (group === 'retain' || group === 'import') return 'personal'; // Server creates the verified destination on first use.
  const project = flags.project && group !== 'banks' && !(group === 'memories' && action === 'promote');
  const destination = project ? session.project : session.personal;
  if (!destination?.id) throw new CliError('No eligible memory bank yet. Retain a decision first.');
  return destination.id;
}

/** `--json` prints the response document; otherwise the handler's human summary. */
function emit(run: Run, value: unknown, human?: string): number {
  if (run.flags.json) run.reporter.document(value);
  else if (human !== undefined) run.reporter.line(human);
  return 0;
}

/* --------------------------------------------------------------------- banks */

async function banksGroup(run: Run, action: string, arg: string | undefined): Promise<number> {
  switch (action) {
    case 'list':
      return banksList(run);
    case 'create':
      return banksCreate(run, arg);
    case 'get':
      return banksGet(run);
    case 'bind':
      return banksBind(run);
    case 'delete':
      return banksDelete(run, arg);
    default:
      throw new CliError(`unknown banks action: ${action} (known: list, create, get, bind, delete)`);
  }
}

async function banksList(run: Run): Promise<number> {
  const res = await run.memory.banks(run.profile.workspaceId);
  return emit(run, res, formatBankList(res));
}

async function banksCreate(run: Run, arg: string | undefined): Promise<number> {
  const bankId = arg ?? requireArg(run.flags.bank, 'banks create <bankId>');
  const input: CreateBankInput = { workspaceId: run.profile.workspaceId, bankId };
  if (run.flags.name) input.name = run.flags.name;
  if (run.flags.mission) input.mission = run.flags.mission;
  if (run.flags.project) input.projectId = run.flags.project;
  const res = await run.memory.createBank(input);
  return emit(run, res, `created bank ${res.bankId}`);
}

async function banksGet(run: Run): Promise<number> {
  const res = await run.memory.bank(run.bank);
  return emit(run, res, formatBank(res));
}

async function banksBind(run: Run): Promise<number> {
  const project = run.flags.project;
  if (!project) throw new CliError('usage: knowledge memory banks bind [bankId] --project <id|none>');
  const input: UpdateBankInput = { projectId: project === 'none' || project === 'null' ? null : project };
  const res = await run.memory.bind(run.bank, input);
  return emit(run, res, `bound bank ${res.bankId} to ${res.projectId ?? 'the whole workspace'}`);
}

async function banksDelete(run: Run, arg: string | undefined): Promise<number> {
  const bankId = arg ?? run.flags.bank ?? run.bank;
  await run.memory.deleteBank(run.bank, requireArg(run.flags.confirm, '--confirm <bankId>'));
  return emit(run, { deleted: bankId }, `deleted bank ${bankId}`);
}

/* ------------------------------------------------------------ profile/settings */

async function profileGroup(run: Run, action: string): Promise<number> {
  if (action === 'set') {
    const input = profileInput(run.flags, run.cwd);
    if (input.mission === undefined && input.disposition === undefined) {
      throw new CliError('profile set needs --mission and/or all three disposition traits');
    }
    const res = await run.memory.setProfile(run.bank, input);
    return emit(run, res, `updated profile of bank ${run.bank}`);
  }
  const res = await run.memory.profile(run.bank);
  return emit(run, res, formatProfile(res));
}

async function settingsGroup(run: Run, action: string): Promise<number> {
  if (action === 'set') {
    const input = settingsInput(run.flags, run.cwd);
    if (Object.keys(input).length === 0) throw new CliError('settings set needs at least one settings flag');
    const res = await run.memory.updateSettings(run.bank, input);
    return emit(run, res, `updated settings of bank ${run.bank}`);
  }
  if (action === 'reset') {
    const res = await run.memory.resetSettings(run.bank);
    return emit(run, res, `reset settings of bank ${run.bank} to the platform defaults`);
  }
  const res = await run.memory.settings(run.bank);
  return emit(run, res, formatSettings(res));
}

function profileInput(flags: Flags, cwd: string): ProfileInput {
  const input: ProfileInput = {};
  if (flags.mission !== undefined) input.mission = flags.mission === 'null' ? null : textArg(flags.mission, cwd);
  const disposition = dispositionFrom(flags);
  if (disposition) input.disposition = disposition;
  return input;
}

function dispositionFrom(flags: Flags): MemoryDisposition | undefined {
  const skepticism = numFlag(flags.skepticism, 'skepticism');
  const literalism = numFlag(flags.literalism, 'literalism');
  const empathy = numFlag(flags.empathy, 'empathy');
  if (skepticism === undefined && literalism === undefined && empathy === undefined) return undefined;
  if (skepticism === undefined || literalism === undefined || empathy === undefined) {
    throw new CliError('disposition needs all three traits: --skepticism --literalism --empathy (1–5 each)');
  }
  return { skepticism, literalism, empathy };
}

function settingsInput(flags: Flags, cwd: string): SettingsInput {
  const input: SettingsInput = {};
  if (flags.observations !== undefined) {
    if (flags.observations === 'null') input.enableObservations = null;
    else input.enableObservations = flags.observations === 'on' || flags.observations === 'true' || flags.observations === 'yes';
  }
  if (flags.reflectMission !== undefined) {
    input.reflectMission = flags.reflectMission === 'null' ? null : textArg(flags.reflectMission, cwd);
  }
  if (flags.observationsMission !== undefined) {
    input.observationsMission = flags.observationsMission === 'null' ? null : textArg(flags.observationsMission, cwd);
  }
  assignNumber(input, 'maxObservationsPerScope', flags.maxObservations, 'max-observations');
  assignNumber(input, 'consolidationSourceFactsMaxTokens', flags.consolidationTokens, 'consolidation-tokens');
  assignNumber(
    input,
    'consolidationSourceFactsMaxTokensPerObservation',
    flags.consolidationTokensPerObservation,
    'consolidation-tokens-per-observation',
  );
  if (flags.strategies !== undefined) {
    input.consolidationStrategies =
      flags.strategies === 'null' ? null : jsonArg<SettingsInput['consolidationStrategies']>(flags.strategies, cwd, 'strategies');
  }
  const disposition = dispositionFrom(flags);
  if (disposition) input.disposition = disposition;
  return input;
}

function assignNumber<K extends keyof SettingsInput>(
  input: SettingsInput,
  key: K,
  raw: string | undefined,
  flag: string,
): void {
  if (raw === undefined) return;
  input[key] = (raw === 'null' ? null : numFlag(raw, flag)) as SettingsInput[K];
}

/* ------------------------------------------------------- retain/recall/reflect */

function retainBatch(run: Run, input: RetainInput) {
  if (run.flags.bank) return run.memory.retain(run.bank, input);
  const body = run.flags.proposeSkill ? { ...input, skillLearning: 'propose' as const } : input;
  return run.memory.retainSession(run.profile, body, run.flags.shareWithProject);
}

async function retainCommand(run: Run, parsed: Parsed, ctx: MemoryContext): Promise<number> {
  const item = await retainItem(run, parsed, ctx);
  if (!item) throw new CliError('usage: knowledge memory retain <text> | --file <path> | --stdin');
  const tags = tagValues(run.flags);
  if (tags.length > 0) item.tags = [...(item.tags ?? []), ...tags];
  const input: RetainInput = { items: [item] };
  if (run.flags.async) input.async = true;
  if (run.flags.proposeSkill && item.content.length > SESSION_DIGEST_MAX_CHARS)
    throw new CliError(`A procedure can contain at most ${SESSION_DIGEST_MAX_CHARS} characters`);
  const res = await retainBatch(run, input);
  const operation = res.operationId ? ` (operation ${res.operationId})` : '';
  return emit(run, res, `retained ${res.itemsCount} item(s) in bank ${res.bankId}${operation}`);
}

async function retainItem(run: Run, parsed: Parsed, ctx: MemoryContext): Promise<RetainItemInput | null> {
  const { flags } = run;
  let content: string | null = null;
  if (flags.file) content = fs.readFileSync(path.resolve(run.cwd, flags.file), 'utf8');
  else if (flags.stdin) content = ctx.stdin ?? (await readStdin());
  else if (parsed.positionals[1]) content = parsed.positionals[1];
  if (content === null || !content.trim()) return null;
  const item: RetainItemInput = { content };
  if (flags.documentId) item.documentId = flags.documentId;
  if (flags.context) item.context = flags.context;
  const mode = oneOf(flags.updateMode, 'update-mode', ['replace', 'append']);
  if (mode) item.updateMode = mode;
  return item;
}

async function recallCommand(run: Run, queryArg: string | undefined): Promise<number> {
  const query = run.flags.query ?? queryArg;
  if (!query) throw new CliError('usage: knowledge memory recall <query>');
  const input: RecallInput = { query };
  const tags = tagValues(run.flags);
  if (tags.length > 0) input.tags = tags;
  const type = oneOf(run.flags.type, 'type', MEMORY_UNIT_KINDS);
  if (type) input.types = [type];
  const maxTokens = numFlag(run.flags.maxTokens, 'max-tokens');
  if (maxTokens !== undefined) input.maxTokens = maxTokens;
  const res = await run.memory.recall(run.bank, input);
  return emit(run, res, formatRecall(res));
}

async function reflectCommand(run: Run, queryArg: string | undefined): Promise<number> {
  const query = run.flags.query ?? queryArg;
  if (!query) throw new CliError('usage: knowledge memory reflect <query>');
  const input: ReflectInput = { query };
  if (run.flags.context) input.context = run.flags.context;
  const maxTokens = numFlag(run.flags.maxTokens, 'max-tokens');
  if (maxTokens !== undefined) input.maxTokens = maxTokens;
  if (run.flags.includeFacts) input.includeFacts = true;
  const res = await run.memory.reflect(run.bank, input);
  return emit(run, res, res.text);
}

async function consolidateCommand(run: Run): Promise<number> {
  const tags = (run.flags.scope ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const input: ConsolidateInput = tags.length > 0 ? { observationScopes: [tags] } : {};
  const res = await run.memory.consolidate(run.bank, input);
  const suffix = res.deduplicated ? ' (already queued)' : '';
  return emit(run, res, `consolidation operation ${res.operationId}${suffix}`);
}

/* ------------------------------------------------------ memories/observations */

async function memoriesGroup(run: Run, action: string, arg: string | undefined): Promise<number> {
  switch (action) {
    case 'list':
      return memoriesList(run);
    case 'show':
      return memoriesShow(run, arg);
    case 'history':
      return memoriesHistory(run, arg);
    case 'forget':
      return forgetMemory(run, arg);
    case 'promote':
      return memoriesPromote(run, arg);
    default:
      throw new CliError(`unknown memories action: ${action} (known: list, show, history, forget, promote)`);
  }
}

async function memoriesList(run: Run): Promise<number> {
  const res = await run.memory.memories(run.bank, memoryListQuery(run.flags));
  return emit(run, res, formatMemoryList(res));
}

function memoryListQuery(flags: Flags): MemoryListQuery {
  const query: MemoryListQuery = pageQuery(flags);
  const q = flags.q ?? flags.query;
  if (q) query.q = q;
  const type = oneOf(flags.type, 'type', MEMORY_UNIT_TYPES);
  if (type) query.type = type;
  return query;
}

async function memoriesShow(run: Run, arg: string | undefined): Promise<number> {
  const res = await run.memory.memory(run.bank, requireArg(arg, 'memories show <id>'));
  return emit(run, res, formatMemoryDetail(res));
}

async function memoriesHistory(run: Run, arg: string | undefined): Promise<number> {
  const res = await run.memory.memoryHistory(run.bank, requireArg(arg, 'memories history <id>'));
  const human = res.items.length
    ? res.items.map((h) => `${h.createdAt.slice(0, 10)}  ${flat(h.text)}`).join('\n')
    : 'no history for this memory';
  return emit(run, res, human);
}

async function forgetMemory(run: Run, arg: string | undefined): Promise<number> {
  const memoryId = requireArg(arg, 'memories forget <id>');
  await run.memory.forgetMemory(run.bank, memoryId);
  return emit(run, { deleted: memoryId }, `forgot memory ${memoryId} from bank ${run.bank}`);
}

async function memoriesPromote(run: Run, arg: string | undefined): Promise<number> {
  const memoryId = requireArg(arg, 'memories promote <id>');
  const projectId = run.profile.projectId;
  if (!projectId) throw new CliError('memories promote needs --project <id> (or a profile projectId)');
  const title = run.flags.title;
  if (!title) throw new CliError('memories promote needs --title <title>');
  const kind = oneOf(run.flags.kind, 'kind', MEMORY_PROMOTE_KINDS);
  if (!kind) throw new CliError('memories promote needs --kind gotcha|convention|howto');
  const input: PromoteInput = { projectId, title, kind };
  const res = await run.memory.promote(run.bank, memoryId, input);
  return emit(run, res, formatPromote(res));
}

async function observationsGroup(run: Run, action: string): Promise<number> {
  switch (action) {
    case 'list':
      return observationsList(run);
    case 'scopes':
      return observationScopesList(run);
    case 'delete':
      return observationsDelete(run);
    default:
      throw new CliError(`unknown observations action: ${action} (known: list, scopes, delete)`);
  }
}

async function observationsList(run: Run): Promise<number> {
  const query: PageQuery = pageQuery(run.flags);
  const res = await run.memory.observations(run.bank, query);
  return emit(run, res, formatMemoryList(res));
}

async function observationScopesList(run: Run): Promise<number> {
  const res = await run.memory.observationScopes(run.bank, pageQuery(run.flags));
  return emit(run, res, formatScopes(res));
}

async function observationsDelete(run: Run): Promise<number> {
  const question = `Delete every observation of bank ${run.bank}? The facts stay.`;
  if (!(await confirmDestructive(run, question))) {
    throw new CliError('pass --yes to delete every observation of the bank');
  }
  const res = await run.memory.clearObservations(run.bank);
  return emit(run, res, `cleared ${res.deleted} observation(s) of bank ${run.bank}`);
}

/* ------------------------------------------------------------- mental models */

async function modelsGroup(run: Run, action: string, arg: string | undefined): Promise<number> {
  switch (action) {
    case 'list':
      return modelsList(run);
    case 'show':
      return modelsShow(run, arg);
    case 'create':
      return modelsCreate(run, arg);
    case 'update':
      return modelsUpdate(run, arg);
    case 'delete':
      return modelsDelete(run, arg);
    case 'refresh':
      return modelsRefresh(run, arg);
    case 'clear':
      return modelsClear(run, arg);
    case 'history':
      return modelsHistory(run, arg);
    default:
      throw new CliError(`unknown mental-models action: ${action} (known: list, show, create, update, delete, refresh, clear, history)`);
  }
}

async function modelsList(run: Run): Promise<number> {
  const query: ModelListQuery = pageQuery(run.flags);
  const tags = tagValues(run.flags);
  if (tags.length > 0) query.tags = tags;
  const detail = oneOf(run.flags.detail, 'detail', ['metadata', 'content', 'full']);
  if (detail) query.detail = detail;
  const res = await run.memory.models(run.bank, query);
  const human = res.items.length
    ? res.items.map((m) => formatModelRow(m)).join('\n')
    : 'no mental models in this bank';
  return emit(run, res, human);
}

async function modelsShow(run: Run, arg: string | undefined): Promise<number> {
  const detail = oneOf(run.flags.detail, 'detail', ['metadata', 'content', 'full']);
  const res = await run.memory.model(run.bank, requireArg(arg, 'mental-models show <id>'), detail);
  return emit(run, res, formatModel(res));
}

async function modelsCreate(run: Run, arg: string | undefined): Promise<number> {
  if (!arg) throw new CliError('usage: knowledge memory mental-models create <name> --source-query <question>');
  if (!run.flags.sourceQuery) throw new CliError('mental-models create needs --source-query <question>');
  const input: CreateModelInput = { name: arg, sourceQuery: run.flags.sourceQuery };
  if (run.flags.id) input.id = run.flags.id;
  const tags = tagValues(run.flags);
  if (tags.length > 0) input.tags = tags;
  const maxTokens = numFlag(run.flags.maxTokens, 'max-tokens');
  if (maxTokens !== undefined) input.maxTokens = maxTokens;
  if (run.flags.trigger) input.trigger = jsonArg<Record<string, unknown>>(run.flags.trigger, run.cwd, 'trigger');
  const res = await run.memory.createModel(run.bank, input);
  return emit(run, res, `created mental model ${res.mentalModelId} (operation ${res.operationId})`);
}

async function modelsUpdate(run: Run, arg: string | undefined): Promise<number> {
  const modelId = requireArg(arg, 'mental-models update <id>');
  const input: UpdateModelInput = {};
  if (run.flags.name !== undefined) input.name = run.flags.name;
  if (run.flags.sourceQuery !== undefined) input.sourceQuery = run.flags.sourceQuery;
  const tags = tagValues(run.flags);
  if (tags.length > 0) input.tags = tags;
  const maxTokens = numFlag(run.flags.maxTokens, 'max-tokens');
  if (maxTokens !== undefined) input.maxTokens = maxTokens;
  if (run.flags.trigger !== undefined) input.trigger = jsonArg<Record<string, unknown>>(run.flags.trigger, run.cwd, 'trigger');
  const res = await run.memory.updateModel(run.bank, modelId, input);
  return emit(run, res, `updated mental model ${modelId}`);
}

async function modelsDelete(run: Run, arg: string | undefined): Promise<number> {
  const modelId = requireArg(arg, 'mental-models delete <id>');
  await run.memory.deleteModel(run.bank, modelId);
  return emit(run, { deleted: modelId }, `deleted mental model ${modelId}`);
}

async function modelsRefresh(run: Run, arg: string | undefined): Promise<number> {
  const modelId = requireArg(arg, 'mental-models refresh <id> [--mode full]');
  const mode = oneOf(run.flags.mode, 'mode', ['full']);
  const res = await run.memory.refreshModel(run.bank, modelId, mode ? { mode } : {});
  return emit(run, res, `refresh ${res.operationId} queued for mental model ${modelId}`);
}

async function modelsClear(run: Run, arg: string | undefined): Promise<number> {
  const modelId = requireArg(arg, 'mental-models clear <id>');
  const res = await run.memory.clearModel(run.bank, modelId);
  return emit(run, res, `cleared mental model ${modelId}`);
}

async function modelsHistory(run: Run, arg: string | undefined): Promise<number> {
  const modelId = requireArg(arg, 'mental-models history <id>');
  const res = await run.memory.modelHistory(run.bank, modelId);
  const human = res.items.length
    ? res.items
        .map((h) => `${h.changedAt.slice(0, 10)}  ${h.outcome ?? h.kind ?? 'refresh'}${h.errorMessage ? `  ${h.errorMessage}` : ''}`)
        .join('\n')
    : 'no history for this mental model';
  return emit(run, res, human);
}

/* ---------------------------------------------------------------- directives */

async function directivesGroup(run: Run, action: string, arg: string | undefined): Promise<number> {
  switch (action) {
    case 'list':
      return directivesList(run);
    case 'show':
      return directivesShow(run, arg);
    case 'create':
      return directivesCreate(run, arg);
    case 'update':
      return directivesUpdate(run, arg);
    case 'delete':
      return directivesDelete(run, arg);
    case 'activate':
    case 'deactivate':
      return directivesSetActive(run, arg, action === 'activate');
    default:
      throw new CliError(`unknown directives action: ${action} (known: list, show, create, update, delete, activate, deactivate)`);
  }
}

async function directivesList(run: Run): Promise<number> {
  const query: DirectiveListQuery = pageQuery(run.flags);
  const tags = tagValues(run.flags);
  if (tags.length > 0) query.tags = tags;
  const active = parseBoolFlag(run.flags.active, 'active');
  if (active === true) query.activeOnly = true;
  const res = await run.memory.directives(run.bank, query);
  const human = res.items.length ? res.items.map((d) => formatDirectiveRow(d)).join('\n') : 'no directives in this bank';
  return emit(run, res, human);
}

async function directivesShow(run: Run, arg: string | undefined): Promise<number> {
  const res = await run.memory.directive(run.bank, requireArg(arg, 'directives show <id>'));
  return emit(run, res, formatDirective(res));
}

async function directivesCreate(run: Run, arg: string | undefined): Promise<number> {
  if (!arg) throw new CliError('usage: knowledge memory directives create <name> --content <text|@file>');
  if (!run.flags.content) throw new CliError('directives create needs --content <text|@file>');
  const input: CreateDirectiveInput = { name: arg, content: textArg(run.flags.content, run.cwd) };
  const priority = numFlag(run.flags.priority, 'priority');
  if (priority !== undefined) input.priority = priority;
  const tags = tagValues(run.flags);
  if (tags.length > 0) input.tags = tags;
  const active = parseBoolFlag(run.flags.active, 'active');
  if (active !== undefined) input.isActive = active;
  const res = await run.memory.createDirective(run.bank, input);
  return emit(run, res, `created directive ${res.id} in bank ${run.bank}`);
}

async function directivesUpdate(run: Run, arg: string | undefined): Promise<number> {
  const directiveId = requireArg(arg, 'directives update <id>');
  const input: UpdateDirectiveInput = {};
  if (run.flags.name !== undefined) input.name = run.flags.name;
  if (run.flags.content !== undefined) input.content = textArg(run.flags.content, run.cwd);
  const priority = numFlag(run.flags.priority, 'priority');
  if (priority !== undefined) input.priority = priority;
  const tags = tagValues(run.flags);
  if (tags.length > 0) input.tags = tags;
  const active = parseBoolFlag(run.flags.active, 'active');
  if (active !== undefined) input.isActive = active;
  const res = await run.memory.updateDirective(run.bank, directiveId, input);
  return emit(run, res, `updated directive ${directiveId}`);
}

async function directivesDelete(run: Run, arg: string | undefined): Promise<number> {
  const directiveId = requireArg(arg, 'directives delete <id>');
  await run.memory.deleteDirective(run.bank, directiveId);
  return emit(run, { deleted: directiveId }, `deleted directive ${directiveId}`);
}

async function directivesSetActive(run: Run, arg: string | undefined, active: boolean): Promise<number> {
  const directiveId = requireArg(arg, `directives ${active ? 'activate' : 'deactivate'} <id>`);
  const res = await run.memory.setDirectiveActive(run.bank, directiveId, active);
  return emit(run, res, `${active ? 'activated' : 'deactivated'} directive ${directiveId}`);
}

/* ---------------------------------------------------------------- operations */

async function operationsGroup(run: Run, action: string, arg: string | undefined): Promise<number> {
  switch (action) {
    case 'list':
      return operationsList(run);
    case 'get':
      return operationsGet(run, arg);
    case 'cancel':
      return operationsCancel(run, arg);
    default:
      throw new CliError(`unknown operations action: ${action} (known: list, get, cancel)`);
  }
}

async function operationsList(run: Run): Promise<number> {
  const query: OperationListQuery = pageQuery(run.flags);
  if (run.flags.status) query.status = run.flags.status;
  if (run.flags.type) query.type = run.flags.type;
  const res = await run.memory.operations(run.bank, query);
  return emit(run, res, formatOperations(res));
}

async function operationsGet(run: Run, arg: string | undefined): Promise<number> {
  const res = await run.memory.operation(run.bank, requireArg(arg, 'operations get <id>'));
  return emit(run, res, `${res.operationId}  ${res.status}${res.errorMessage ? `  ${res.errorMessage}` : ''}`);
}

async function operationsCancel(run: Run, arg: string | undefined): Promise<number> {
  const operationId = requireArg(arg, 'operations cancel <id>');
  const res = await run.memory.cancelOperation(run.bank, operationId);
  return emit(run, res, `cancelled operation ${operationId}`);
}

async function statsCommand(run: Run): Promise<number> {
  const res = await run.memory.stats(run.bank);
  return emit(run, res, formatStats(res));
}

/* -------------------------------------------------------------------- import */

async function importCommand(run: Run, parsed: Parsed): Promise<number> {
  const source = parsed.positionals[1];
  if (!source) throw new CliError('usage: knowledge memory import <path> [--tag <t>] [--async]');
  const resolved = path.resolve(run.cwd, source);
  const outcome = collectImportItems(resolved, IMPORT_MAX_CHARS);
  if (outcome.items.length === 0) {
    throw new CliError(`nothing to import from ${source} (${outcome.files} file(s) read, ${outcome.skipped} skipped)`);
  }
  const groups = batches(outcome.items);
  const summary = {
    bankId: run.bank,
    source,
    items: outcome.items.length,
    files: outcome.files,
    skipped: outcome.skipped,
    truncated: outcome.truncated,
    batches: groups.length,
  };
  if (run.flags.dryRun) {
    const documentIds = outcome.items.map((item) => item.documentId ?? null);
    if (run.flags.json) return emit(run, { ...summary, dryRun: true, documentIds });
    const cut = summary.truncated > 0 ? `; ${summary.truncated} file(s) cut at ${IMPORT_MAX_CHARS} characters` : '';
    return emit(
      run,
      summary,
      `Would retain ${summary.items} item(s) from ${summary.files} file(s) into bank ${run.bank} in ${groups.length} batch(es)${cut} (dry run: nothing sent)`,
    );
  }
  const tags = tagValues(run.flags);
  let retained = 0;
  const operations: string[] = [];
  for (const [index, group] of groups.entries()) {
    const input: RetainInput = { items: group };
    if (tags.length > 0) input.documentTags = tags;
    if (run.flags.async) input.async = true;
    const res = await retainBatch(run, input);
    retained += res.itemsCount ?? group.length;
    if (res.operationId) operations.push(res.operationId);
    if (!run.flags.json) run.reporter.line(`  batch ${index + 1}/${groups.length}: ${group.length} item(s)`);
  }
  const result = { ...summary, retained, operations };
  const cut = summary.truncated > 0 ? ` (${summary.truncated} file(s) cut at ${IMPORT_MAX_CHARS} characters)` : '';
  const operationLine = operations.length > 0 ? `\noperations: ${operations.join(', ')}` : '';
  return emit(
    run,
    result,
    `retained ${retained} item(s) from ${summary.files} file(s) into bank ${run.bank} in ${groups.length} batch(es)${cut}${operationLine}`,
  );
}

/* -------------------------------------------------------------------- revoke */

interface RevokeMatch {
  id: string;
  type: string;
  text: string;
  createdAt: string;
}

async function revokeCommand(run: Run): Promise<number> {
  const before = run.flags.before ? parseBefore(run.flags.before) : null;
  const matches = await revokeMatches(run, before);
  if (run.flags.json && !run.flags.yes) return emit(run, { bankId: run.bank, matches, deleted: 0, dryRun: true });
  if (!run.flags.json) run.reporter.line(formatRevokeList(run.bank, matches));
  if (matches.length === 0) return emit(run, { bankId: run.bank, matches, deleted: 0 });
  const question = `Delete ${matches.length} memory(ies) from bank ${run.bank}?`;
  if (!(await confirmDestructive(run, question))) {
    if (run.flags.json) return emit(run, { bankId: run.bank, matches, deleted: 0, needsConfirm: true });
    throw new CliError('nothing was deleted: pass --yes to delete these memories');
  }
  for (const match of matches) await run.memory.forgetMemory(run.bank, match.id);
  return emit(run, { bankId: run.bank, matches, deleted: matches.length }, `deleted ${matches.length} memory(ies) from bank ${run.bank}`);
}

function parseBefore(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new CliError(`--before must be a date (got ${value})`);
  return parsed;
}

/** The memories a revoke names: paged (bounded), filtered by query or created before a date. */
async function revokeMatches(run: Run, before: number | null): Promise<RevokeMatch[]> {
  const matches: RevokeMatch[] = [];
  const limit = 200;
  for (let offset = 0; offset < 2000; offset += limit) {
    const page = await run.memory.memories(run.bank, {
      limit,
      offset,
      ...(run.flags.query ? { q: run.flags.query } : {}),
    });
    const items = page.items;
    for (const item of items) {
      if (before !== null && Date.parse(item.createdAt) >= before) continue;
      matches.push({ id: item.id, type: item.type, text: flat(item.text), createdAt: item.createdAt });
    }
    if (items.length < limit || offset + items.length >= page.total) break;
  }
  return matches;
}

function formatRevokeList(bank: string, matches: readonly RevokeMatch[]): string {
  const header = `${matches.length} memory(ies) in bank ${bank} match:`;
  const rows = matches.map((m) => `  ${m.id}  ${m.type}  ${m.createdAt.slice(0, 10)}  ${m.text.slice(0, 120)}`);
  return [header, ...rows].join('\n');
}

/* ------------------------------------------------------------------- helpers */

function tagValues(flags: Flags): string[] {
  return [...(flags.tag ?? []), ...(flags.tags ?? [])]
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
}

function requireArg(value: string | undefined, usage: string): string {
  if (!value) throw new CliError(`usage: knowledge memory ${usage}`);
  return value;
}

function numFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new CliError(`--${flag} must be an integer (got ${value})`);
  return n;
}

function pageQuery(flags: Flags): PageQuery {
  const query: PageQuery = {};
  const limit = numFlag(flags.limit, 'limit');
  if (limit !== undefined) query.limit = limit;
  const offset = numFlag(flags.offset, 'offset');
  if (offset !== undefined) query.offset = offset;
  return query;
}

/** A flag value that is `@path` reads the file; anything else is the literal text. */
function textArg(value: string, cwd: string): string {
  if (!value.startsWith('@')) return value;
  return fs.readFileSync(path.resolve(cwd, value.slice(1)), 'utf8');
}

function jsonArg<T>(value: string, cwd: string, flag: string): T {
  const text = textArg(value, cwd);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new CliError(`--${flag} must be JSON (or @file holding JSON)`);
  }
}

async function confirmDestructive(run: Run, question: string): Promise<boolean> {
  if (run.flags.yes) return true;
  if (run.flags.json || !run.interactive) return false;
  return prompts.askConfirm(question, false);
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/* ----------------------------------------------------------------- format */

function formatBank(b: MemoryBankSummary): string {
  return [
    `${b.bankId} (${b.name})`,
    `  project: ${b.projectId ?? 'whole workspace'}`,
    `  ${b.facts} facts, ${b.observations} observations`,
    `  last write: ${b.lastWriteAt ?? 'never'}`,
  ].join('\n');
}

function formatBankList(res: MemoryBankListResponse): string {
  if (res.banks.length === 0) return 'no memory banks in this workspace';
  return res.banks
    .map(
      (b) =>
        `${b.bankId}  ${b.name}  ${b.facts} facts, ${b.observations} observations${b.projectId ? `  project ${b.projectId}` : ''}`,
    )
    .join('\n');
}

function formatProfile(p: MemoryBankProfile): string {
  return [
    `bank ${p.bankId} (${p.name})`,
    `mission: ${p.mission || '(none)'}`,
    `disposition: skepticism ${p.disposition.skepticism}, literalism ${p.disposition.literalism}, empathy ${p.disposition.empathy}`,
  ].join('\n');
}

function formatSettings(s: MemoryBankSettings): string {
  return [
    `bank ${s.bankId}`,
    `  observations: ${s.enableObservations ? 'on' : 'off'}`,
    `  reflect mission: ${s.reflectMission || '(none)'}`,
    `  observations mission: ${s.observationsMission || '(none)'}`,
    `  max observations per scope: ${s.maxObservationsPerScope}`,
    `  consolidation source tokens: ${s.consolidationSourceFactsMaxTokens} (per observation ${s.consolidationSourceFactsMaxTokensPerObservation})`,
    `  consolidation strategies: ${s.consolidationStrategies.length}`,
    `  disposition: skepticism ${s.disposition.skepticism}, literalism ${s.disposition.literalism}, empathy ${s.disposition.empathy}`,
  ].join('\n');
}

function formatMemoryList(res: MemoryUnitListResponse): string {
  if (res.items.length === 0) return `no memories in bank ${res.bank.bankId}`;
  const rows = res.items.map((m) => `${m.id}  ${m.type.padEnd(11)} ${m.createdAt.slice(0, 10)}  ${flat(m.text).slice(0, 120)}`);
  return [...rows, '', `${res.total} total`].join('\n');
}

function formatMemoryDetail(m: MemoryUnitDetail): string {
  const lines = [`${m.id} (${m.type})`, m.text];
  if (m.context) lines.push(`context: ${m.context}`);
  lines.push(`document: ${m.documentId}`);
  if (m.tags.length > 0) lines.push(`tags: ${m.tags.join(', ')}`);
  lines.push(`updated: ${m.updatedAt}`);
  return lines.join('\n');
}

function formatRecall(res: MemoryRecallResponse): string {
  if (res.results.length === 0) return 'no memories matched';
  return res.results
    .map((r, i) => {
      const tags = r.tags.length > 0 ? ` #${r.tags.join(' #')}` : '';
      return `${i + 1}. ${flat(r.text)}\n   [${r.id}] ${r.type}${tags}`;
    })
    .join('\n');
}

function formatScopes(res: MemoryObservationScopeListResponse): string {
  if (res.scopes.length === 0) return 'no observation scopes';
  const rows = res.scopes.map((s) => `${s.tags.length > 0 ? s.tags.join(', ') : '(untagged)'}  ${s.count}`);
  return [...rows, '', `${res.total} total`].join('\n');
}

function formatModelRow(m: MemoryMentalModel): string {
  const stale = m.isStale ? 'stale' : 'fresh';
  const refreshed = m.lastRefreshedAt ? m.lastRefreshedAt.slice(0, 10) : 'never refreshed';
  return `${m.id}  ${m.name}  ${stale}  ${refreshed}  ${flat(m.sourceQuery ?? '')}`;
}

function formatModel(m: MemoryMentalModel): string {
  const lines = [`${m.id} (${m.name})`, `source query: ${m.sourceQuery ?? '(none)'}`];
  if (m.tags.length > 0) lines.push(`tags: ${m.tags.join(', ')}`);
  lines.push(`refreshed: ${m.lastRefreshedAt ?? 'never'}${m.isStale ? ' (stale)' : ''}`);
  if (m.content) lines.push('', m.content);
  return lines.join('\n');
}

function formatDirectiveRow(d: MemoryDirective): string {
  const tags = d.tags.length > 0 ? ` #${d.tags.join(' #')}` : '';
  return `${d.id}  ${d.isActive ? 'active' : 'off   '}  p${d.priority}  ${d.name}${tags}`;
}

function formatDirective(d: MemoryDirective): string {
  const lines = [`${d.id} (${d.name})`, `priority: ${d.priority}, ${d.isActive ? 'active' : 'inactive'}`];
  if (d.tags.length > 0) lines.push(`tags: ${d.tags.join(', ')}`);
  lines.push('', d.content);
  return lines.join('\n');
}

function formatOperations(res: MemoryOperationListResponse): string {
  if (res.operations.length === 0) return `no operations in bank ${res.bankId}`;
  const rows = res.operations.map(
    (o) =>
      `${o.operationId}  ${o.operationType}  ${o.status}  ${o.itemsCount} item(s)  ${o.createdAt.slice(0, 10)}${o.errorMessage ? `  ${o.errorMessage}` : ''}`,
  );
  return [...rows, '', `${res.total} total`].join('\n');
}

function formatStats(s: MemoryBankStats): string {
  return [
    `bank ${s.bankId}`,
    `  memories: ${s.totalNodes} (${s.totalObservations} observations, ${s.totalDocuments} documents)`,
    `  operations: ${s.pendingOperations} pending, ${s.failedOperations} failed`,
    `  consolidation pending: ${s.pendingConsolidation}`,
    `  paused mental models: ${s.pausedMentalModels}`,
    `  last write: ${s.lastMemoryWriteAt ?? 'never'}`,
  ].join('\n');
}

function formatPromote(res: CaptureResult): string {
  const where = res.webUrl ?? res.mergeRequestId ?? res.captureId;
  return `promoted as a capture (${res.outcome ?? res.state}): ${where}`;
}
