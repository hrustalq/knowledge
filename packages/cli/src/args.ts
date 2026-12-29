import { CliError } from './errors.js';

/** Every flag the CLI accepts, wherever it appears. `.` in a name is accepted as `-`. */
type FlagKind = 'string' | 'multi' | 'boolean';

const FLAGS: Record<string, FlagKind> = {
  path: 'string',
  root: 'multi',
  repo: 'multi',
  entry: 'multi',
  adopt: 'multi',
  'all-managed': 'boolean',
  'profile-only': 'boolean',
  url: 'string',
  'api-base': 'string',
  profile: 'string',
  harness: 'multi',
  os: 'string',
  knowledge: 'string',
  workspace: 'string',
  project: 'string',
  mcp: 'string',
  hooks: 'string',
  skills: 'string',
  lock: 'string',
  skill: 'string',
  kit: 'string',
  auth: 'string',
  'sign-in': 'string',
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
  'propose-skill': 'boolean',
  'share-with-project': 'boolean',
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
  path?: string;
  root?: string[];
  repo?: string[];
  entry?: string[];
  adopt?: string[];
  allManaged?: boolean;
  profileOnly?: boolean;
  url?: string;
  apiBase?: string;
  profile?: string;
  harness?: string[];
  os?: string;
  knowledge?: string;
  workspace?: string;
  project?: string;
  mcp?: string;
  hooks?: string;
  skills?: string;
  lock?: string;
  skill?: string;
  kit?: string;
  auth?: string;
  signIn?: string;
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
  proposeSkill?: boolean;
  shareWithProject?: boolean;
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
  const values = flags as Record<string, unknown>;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    if (!token.startsWith('--')) {
      const short = token.slice(1);
      if (!Object.hasOwn(SHORT, short)) throw new CliError(`unknown flag: ${token}`, 2);
      values[SHORT[short]!] = true;
      continue;
    }
    const eq = token.indexOf('=');
    const name = token.slice(2, eq === -1 ? undefined : eq).replace(/\./g, '-');
    if (!Object.hasOwn(FLAGS, name)) throw new CliError(`unknown flag: --${name}`, 2);
    const kind = FLAGS[name];
    const key = camel(name);
    if (kind === 'boolean') {
      values[key] = eq === -1 ? true : parseBoolFlag(token.slice(eq + 1), name);
      continue;
    }
    const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (!value?.trim() || (eq === -1 && /^-(?:-|[a-z])/i.test(value))) {
      throw new CliError(`--${name} needs a value`, 2);
    }
    if (kind === 'multi') {
      const parts = name === 'root' || name === 'repo' ? [value] : value.split(',').map((part) => part.trim());
      if (parts.includes('')) throw new CliError(`--${name} needs a value`, 2);
      const list = (values[key] ??= []) as string[];
      list.push(...parts);
    } else values[key] = value;
  }
  if (flags.apiBase) {
    if (flags.url) throw new CliError('Use --api-base with --path or supply --url alone.', 2);
    flags.url = flags.apiBase;
  }
  return { command: positionals.shift() ?? null, positionals, flags };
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
