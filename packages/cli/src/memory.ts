import { execFileSync } from 'node:child_process';
import { UUID_RE } from '@knowledge/contracts';
import { CliError } from './errors.js';
import type {
  MemorySessionResponse,
  CaptureResult,
  MemoryBankListResponse,
  MemoryBankProfile,
  MemoryBankSettings,
  MemoryBankStats,
  MemoryBankSummary,
  MemoryClearedResponse,
  MemoryConsolidationResponse,
  MemoryConsolidationStrategy,
  MemoryDirective,
  MemoryDirectiveListResponse,
  MemoryDisposition,
  MemoryMentalModel,
  MemoryMentalModelCreatedResponse,
  MemoryMentalModelHistoryResponse,
  MemoryMentalModelListResponse,
  MemoryMentalModelRefreshResponse,
  MemoryObservationHistoryResponse,
  MemoryObservationScopeListResponse,
  MemoryOperationListResponse,
  MemoryOperationStatusResponse,
  MemoryRecallResponse,
  MemoryReflectResponse,
  MemoryRetainResponse,
  MemoryTagsMatch,
  SkillLearningMode,
  MemoryUnitDetail,
  MemoryUnitKind,
  MemoryUnitListResponse,
  MemoryUnitType,
} from '@knowledge/contracts';
import type { ApiClient } from './api.js';
import type { Profile } from './config.js';

// Never send remote credentials, URL parameters or local paths to the server.
export function repositoryRemote(cwd: string): string | undefined {
  try {
    const raw = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const url = new URL(raw.replace(/^[\w.-]+@([^:/\s]+):/, 'ssh://$1/'));
    if (['ssh:', 'https:', 'http:', 'git:'].includes(url.protocol) && url.host && url.pathname.length > 1)
      return 'https://' + url.host + url.pathname;
  } catch {
    // No origin, unsupported URL, or Git unavailable. Personal memory still works.
  }
  return undefined;
}

function sessionInput(profile: Profile, cwd?: string) {
  if (!profile.workspaceId) throw new CliError('Session memory needs a workspace. Run knowledge init --knowledge workspace.');
  return {
    workspaceId: profile.workspaceId,
    agentKey: profile.agentKey ?? 'external',
    ...(profile.projectId ? { projectId: profile.projectId } : cwd ? { repo: repositoryRemote(cwd) } : {}),
  };
}

export function bankPath(bank: string, suffix = ''): string {
  return `/v1/memory/banks/${encodeURIComponent(bank)}${suffix}`;
}

/** A query string from the fields that are set; arrays join with commas (`?tags=a,b`). */
export function qs(params: object): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params) as [string, unknown][]) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length > 0) out.set(key, (value as unknown[]).map(String).join(','));
    } else {
      out.set(key, String(value));
    }
  }
  const text = out.toString();
  return text ? `?${text}` : '';
}

/* --------------------------------------------------------------- request shapes */

export interface CreateBankInput {
  workspaceId: string;
  bankId: string;
  name?: string;
  mission?: string;
  projectId?: string | null;
}

export interface UpdateBankInput {
  projectId?: string | null;
  name?: string | null;
  mission?: string | null;
  disposition?: MemoryDisposition;
}

export interface ProfileInput {
  mission?: string | null;
  disposition?: MemoryDisposition;
}

export interface SettingsInput {
  enableObservations?: boolean | null;
  reflectMission?: string | null;
  observationsMission?: string | null;
  maxObservationsPerScope?: number | null;
  consolidationSourceFactsMaxTokens?: number | null;
  consolidationSourceFactsMaxTokensPerObservation?: number | null;
  consolidationStrategies?: MemoryConsolidationStrategy[] | null;
  disposition?: MemoryDisposition;
}

export interface RetainItemInput {
  content: string;
  context?: string;
  documentId?: string;
  timestamp?: string;
  tags?: string[];
  updateMode?: 'replace' | 'append';
}

export interface RetainInput {
  items: RetainItemInput[];
  documentTags?: string[];
  async?: boolean;
  operationId?: string;
}

export interface RecallInput {
  query: string;
  types?: MemoryUnitKind[];
  tags?: string[];
  tagsMatch?: MemoryTagsMatch;
  maxTokens?: number;
  prune?: boolean;
  preferObservations?: boolean;
  sourceFacts?: { maxTokens?: number; perObservation?: number };
}

export interface ReflectInput {
  query: string;
  context?: string;
  tags?: string[];
  maxTokens?: number;
  includeFacts?: boolean;
  applyAllDirectives?: boolean;
  excludeMentalModels?: boolean;
  responseSchema?: Record<string, unknown>;
}

export interface ConsolidateInput {
  observationScopes?: string[][];
}

export interface PromoteInput {
  projectId: string;
  title: string;
  kind: 'gotcha' | 'convention' | 'howto';
}

export interface CreateModelInput {
  id?: string;
  name: string;
  sourceQuery: string;
  tags?: string[];
  maxTokens?: number;
  trigger?: Record<string, unknown>;
}

export interface UpdateModelInput {
  name?: string | null;
  sourceQuery?: string | null;
  tags?: string[] | null;
  maxTokens?: number | null;
  trigger?: Record<string, unknown> | null;
}

export interface CreateDirectiveInput {
  name: string;
  content: string;
  priority?: number;
  isActive?: boolean;
  tags?: string[];
}

export interface UpdateDirectiveInput {
  name?: string | null;
  content?: string | null;
  priority?: number | null;
  isActive?: boolean | null;
  tags?: string[] | null;
}

/** One call per route, verbatim (`apps/api/src/memory/memory-api.controller.ts`). */
export class MemoryApi {
  constructor(private readonly api: ApiClient) {}

  async session(profile: Profile, cwd: string): Promise<MemorySessionResponse> {
    const input = sessionInput(profile, cwd);
    const result = await this.api.request<MemorySessionResponse>('GET', '/v1/memory/session' + qs(input));
    const { personal, project } = result;
    if (result.workspaceId !== input.workspaceId || !personal?.bankId.startsWith('agent:' + input.agentKey + ':user:') ||
        personal.projectId !== null || (personal.id !== null && !UUID_RE.test(personal.id)) ||
        (project && (!project.projectId || project.bankId !== 'project:' + project.projectId ||
          (profile.projectId && project.projectId !== profile.projectId) || (project.id !== null && !UUID_RE.test(project.id)))))
      throw new CliError('Invalid session memory binding. Run knowledge doctor.');
    return result;
  }

  retainSession(profile: Profile, input: RetainInput & { skillLearning?: SkillLearningMode }, shareFrom?: string): Promise<MemoryRetainResponse> {
    return this.api.request('POST', '/v1/memory/session/retain', {
      ...sessionInput(profile, shareFrom), ...input, ...(shareFrom ? { shareWithProject: true } : {}),
    });
  }

  // banks
  banks(workspaceId: string): Promise<MemoryBankListResponse> {
    return this.api.request('GET', `/v1/memory/banks${qs({ workspaceId })}`);
  }
  createBank(input: CreateBankInput): Promise<MemoryBankSummary> {
    return this.api.request('POST', '/v1/memory/banks', input);
  }
  bank(bank: string): Promise<MemoryBankSummary> {
    return this.api.request('GET', bankPath(bank));
  }
  bind(bank: string, input: UpdateBankInput): Promise<MemoryBankSummary> {
    return this.api.request('PATCH', bankPath(bank), input);
  }
  deleteBank(bank: string, confirm: string): Promise<void> {
    return this.api.request('DELETE', `${bankPath(bank)}${qs({ confirm })}`);
  }
  profile(bank: string): Promise<MemoryBankProfile> {
    return this.api.request('GET', bankPath(bank, '/profile'));
  }
  setProfile(bank: string, input: ProfileInput): Promise<MemoryBankProfile> {
    return this.api.request('PUT', bankPath(bank, '/profile'), input);
  }
  settings(bank: string): Promise<MemoryBankSettings> {
    return this.api.request('GET', bankPath(bank, '/settings'));
  }
  updateSettings(bank: string, input: SettingsInput): Promise<MemoryBankSettings> {
    return this.api.request('PATCH', bankPath(bank, '/settings'), input);
  }
  resetSettings(bank: string): Promise<MemoryBankSettings> {
    return this.api.request('DELETE', bankPath(bank, '/settings'));
  }

  // retain, recall, reflect, consolidate
  retain(bank: string, input: RetainInput): Promise<MemoryRetainResponse> {
    return this.api.request('POST', bankPath(bank, '/retain'), input);
  }
  recall(bank: string, input: RecallInput): Promise<MemoryRecallResponse> {
    return this.api.request('POST', bankPath(bank, '/recall'), input);
  }
  reflect(bank: string, input: ReflectInput): Promise<MemoryReflectResponse> {
    return this.api.request('POST', bankPath(bank, '/reflect'), input, { timeoutMs: 120_000 });
  }
  consolidate(bank: string, input: ConsolidateInput = {}): Promise<MemoryConsolidationResponse> {
    return this.api.request('POST', bankPath(bank, '/consolidate'), input, { timeoutMs: 120_000 });
  }

  // memories and observations
  memories(bank: string, query: MemoryListQuery = {}): Promise<MemoryUnitListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/memories')}${qs(query)}`);
  }
  memory(bank: string, memoryId: string): Promise<MemoryUnitDetail> {
    return this.api.request('GET', bankPath(bank, `/memories/${encodeURIComponent(memoryId)}`));
  }
  forgetMemory(bank: string, memoryId: string): Promise<void> {
    return this.api.request('DELETE', bankPath(bank, `/memories/${encodeURIComponent(memoryId)}`));
  }
  promote(bank: string, memoryId: string, input: PromoteInput): Promise<CaptureResult> {
    return this.api.request('POST', bankPath(bank, `/memories/${encodeURIComponent(memoryId)}/promote`), input);
  }
  memoryHistory(bank: string, memoryId: string): Promise<MemoryObservationHistoryResponse> {
    return this.api.request('GET', bankPath(bank, `/memories/${encodeURIComponent(memoryId)}/history`));
  }
  observations(bank: string, query: PageQuery = {}): Promise<MemoryUnitListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/observations')}${qs(query)}`);
  }
  clearObservations(bank: string): Promise<MemoryClearedResponse> {
    return this.api.request('DELETE', bankPath(bank, '/observations'));
  }
  observationScopes(bank: string, query: PageQuery = {}): Promise<MemoryObservationScopeListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/observations/scopes')}${qs(query)}`);
  }

  // mental models
  models(bank: string, query: ModelListQuery = {}): Promise<MemoryMentalModelListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/mental-models')}${qs(query)}`);
  }
  model(bank: string, modelId: string, detail?: ModelDetail): Promise<MemoryMentalModel> {
    return this.api.request('GET', `${bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}`)}${qs({ detail })}`);
  }
  createModel(bank: string, input: CreateModelInput): Promise<MemoryMentalModelCreatedResponse> {
    return this.api.request('POST', bankPath(bank, '/mental-models'), input);
  }
  updateModel(bank: string, modelId: string, input: UpdateModelInput): Promise<MemoryMentalModel> {
    return this.api.request('PATCH', bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}`), input);
  }
  deleteModel(bank: string, modelId: string): Promise<void> {
    return this.api.request('DELETE', bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}`));
  }
  refreshModel(bank: string, modelId: string, input: { mode?: 'full' } = {}): Promise<MemoryMentalModelRefreshResponse> {
    return this.api.request('POST', bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}/refresh`), input);
  }
  clearModel(bank: string, modelId: string): Promise<MemoryMentalModel> {
    return this.api.request('POST', bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}/clear`), {});
  }
  modelHistory(bank: string, modelId: string): Promise<MemoryMentalModelHistoryResponse> {
    return this.api.request('GET', bankPath(bank, `/mental-models/${encodeURIComponent(modelId)}/history`));
  }

  // directives
  directives(bank: string, query: DirectiveListQuery = {}): Promise<MemoryDirectiveListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/directives')}${qs(query)}`);
  }
  directive(bank: string, directiveId: string): Promise<MemoryDirective> {
    return this.api.request('GET', bankPath(bank, `/directives/${encodeURIComponent(directiveId)}`));
  }
  createDirective(bank: string, input: CreateDirectiveInput): Promise<MemoryDirective> {
    return this.api.request('POST', bankPath(bank, '/directives'), input);
  }
  updateDirective(bank: string, directiveId: string, input: UpdateDirectiveInput): Promise<MemoryDirective> {
    return this.api.request('PATCH', bankPath(bank, `/directives/${encodeURIComponent(directiveId)}`), input);
  }
  deleteDirective(bank: string, directiveId: string): Promise<void> {
    return this.api.request('DELETE', bankPath(bank, `/directives/${encodeURIComponent(directiveId)}`));
  }
  setDirectiveActive(bank: string, directiveId: string, active: boolean): Promise<MemoryDirective> {
    const action = active ? 'activate' : 'deactivate';
    return this.api.request('POST', bankPath(bank, `/directives/${encodeURIComponent(directiveId)}/${action}`), {});
  }

  // operations and stats
  operations(bank: string, query: OperationListQuery = {}): Promise<MemoryOperationListResponse> {
    return this.api.request('GET', `${bankPath(bank, '/operations')}${qs(query)}`);
  }
  operation(bank: string, operationId: string): Promise<MemoryOperationStatusResponse> {
    return this.api.request('GET', bankPath(bank, `/operations/${encodeURIComponent(operationId)}`));
  }
  cancelOperation(bank: string, operationId: string): Promise<MemoryOperationStatusResponse> {
    return this.api.request('DELETE', bankPath(bank, `/operations/${encodeURIComponent(operationId)}`));
  }
  stats(bank: string): Promise<MemoryBankStats> {
    return this.api.request('GET', bankPath(bank, '/stats'));
  }
}

/* ---------------------------------------------------------------- list queries */

export interface PageQuery {
  limit?: number;
  offset?: number;
}

export interface MemoryListQuery extends PageQuery {
  q?: string;
  type?: MemoryUnitType;
}

export interface ModelListQuery extends PageQuery {
  tags?: string[];
  tagsMatch?: 'any' | 'all' | 'exact';
  detail?: ModelDetail;
}

export type ModelDetail = 'metadata' | 'content' | 'full';

export interface DirectiveListQuery extends PageQuery {
  tags?: string[];
  tagsMatch?: 'any' | 'all' | 'exact';
  activeOnly?: boolean;
}

export interface OperationListQuery extends PageQuery {
  status?: string;
  type?: string;
}
