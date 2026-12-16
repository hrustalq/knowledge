import { CliError } from './errors.js';

/** Every flag the CLI accepts, wherever it appears. `.` in a name is accepted as `-`. */
type FlagKind = 'string' | 'multi' | 'boolean';

const FLAGS: Record<string, FlagKind> = {
  url: 'string',
  profile: 'string',
  harness: 'multi',
  os: 'string',
  knowledge: 'string',
  workspace: 'string',
  project: 'string',
  mcp: 'string',
  hooks: 'string',
  skills: 'string',
  skill: 'string',
  kit: 'string',
  auth: 'string',
  'api-key': 'string',
  yes: 'boolean',
  'dry-run': 'boolean',
  force: 'boolean',
  json: 'boolean',
  'keep-config': 'boolean',
  help: 'boolean',
  version: 'boolean',
  // memory (#1783), memory hooks and `memory import|revoke`
  memory: 'string',
  bank: 'string',
  query: 'string',
  before: 'string',
  file: 'string',
  stdin: 'boolean',
  tag: 'multi',
  tags: 'multi',
  type: 'string',
  q: 'string',
  limit: 'string',
  offset: 'string',
  'max-tokens': 'string',
  'include-facts': 'boolean',
  context: 'string',
  'document-id': 'string',
  'update-mode': 'string',
  async: 'boolean',
  mission: 'string',
  name: 'string',
  skepticism: 'string',
  literalism: 'string',
  empathy: 'string',
  observations: 'string',
  'reflect-mission': 'string',
  'observations-mission': 'string',
  'max-observations': 'string',
  'consolidation-tokens': 'string',
  'consolidation-tokens-per-observation': 'string',
  strategies: 'string',
  scope: 'string',
  title: 'string',
  kind: 'string',
  priority: 'string',
  content: 'string',
  active: 'string',
  id: 'string',
  'source-query': 'string',
  trigger: 'string',
  mode: 'string',
  confirm: 'string',
  detail: 'string',
  status: 'string',
};

export interface Flags {
  url?: string;
  profile?: string;
  harness?: string[];
  os?: string;
  knowledge?: string;
  workspace?: string;
  project?: string;
  mcp?: string;
  hooks?: string;
  skills?: string;
  skill?: string;
  kit?: string;
  auth?: string;
  apiKey?: string;
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  json?: boolean;
  keepConfig?: boolean;
  help?: boolean;
  version?: boolean;
  memory?: string;
  bank?: string;
  query?: string;
  before?: string;
  file?: string;
  stdin?: boolean;
  tag?: string[];
  tags?: string[];
  type?: string;
  q?: string;
  limit?: string;
  offset?: string;
  maxTokens?: string;
  includeFacts?: boolean;
  context?: string;
  documentId?: string;
  updateMode?: string;
  async?: boolean;
  mission?: string;
  name?: string;
  skepticism?: string;
  literalism?: string;
  empathy?: string;
  observations?: string;
  reflectMission?: string;
  observationsMission?: string;
  maxObservations?: string;
  consolidationTokens?: string;
  consolidationTokensPerObservation?: string;
  strategies?: string;
  scope?: string;
  title?: string;
  kind?: string;
  priority?: string;
  content?: string;
  active?: string;
  id?: string;
  sourceQuery?: string;
  trigger?: string;
  mode?: string;
  confirm?: string;
  detail?: string;
  status?: string;
}

export interface Parsed {
  command: string | null;
  positionals: string[];
  flags: Flags;
}

const SHORT: Record<string, string> = { h: 'help', v: 'version', y: 'yes' };

export function parseArgs(argv: readonly string[]): Parsed {
  const flags: Flags = {};
  const positionals: string[] = [];
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('-') || token === '-') {
      if (command === null) command = token;
      else positionals.push(token);
      continue;
    }
    if (!token.startsWith('--')) {
      const name = SHORT[token.slice(1)];
      if (!name) throw new CliError(`unknown flag: ${token}`, 2);
      setFlag(flags, name, 'boolean', true);
      continue;
    }
    const eq = token.indexOf('=');
    const name = (eq === -1 ? token.slice(2) : token.slice(2, eq)).replace(/\./g, '-');
    const kind = FLAGS[name];
    if (!kind) throw new CliError(`unknown flag: --${name}`, 2);
    if (kind === 'boolean') {
      setFlag(flags, name, kind, eq === -1 ? true : token.slice(eq + 1) !== 'false');
      continue;
    }
    let value: string;
    if (eq !== -1) value = token.slice(eq + 1);
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new CliError(`--${name} needs a value`, 2);
      value = next;
      i++;
    }
    if (kind === 'multi') {
      for (const part of value.split(',')) {
        if (part.trim()) pushMulti(flags, name, part.trim());
      }
    } else setFlag(flags, name, kind, value);
  }
  return { command, positionals, flags };
}

function setFlag(flags: Flags, name: string, _kind: FlagKind, value: unknown): void {
  (flags as Record<string, unknown>)[camel(name)] = value;
}

function pushMulti(flags: Flags, name: string, value: string): void {
  const key = camel(name);
  const list = ((flags as Record<string, unknown>)[key] as string[] | undefined) ?? [];
  list.push(value);
  (flags as Record<string, unknown>)[key] = list;
}

function camel(name: string): string {
  return name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}

/** One of a closed set of values, or a refusal naming what was allowed. */
export function oneOf<T extends string>(value: string | undefined, flag: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliError(`--${flag} must be one of: ${allowed.join(', ')} (got ${value})`, 2);
  }
  return value as T;
}

export function parseBoolFlag(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === 'yes' || value === 'true') return true;
  if (value === 'no' || value === 'false') return false;
  throw new CliError(`--${flag} must be yes or no (got ${value})`, 2);
}
