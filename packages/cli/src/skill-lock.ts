import * as fs from 'node:fs';
import { SKILL_DIRS, type SkillStackResponse } from '@knowledge/contracts';
import { SKILL_STACK_VERSION, STACK_MARKER } from '@knowledge/setup/skill-installer';
import type { HarnessDescriptor } from '@knowledge/setup/harness';
import { normalizeUrl, type ApiClient } from './api.js';
import { skillHash } from './apply.js';
import { CliError } from './errors.js';
import { skillDirKey } from './plan.js';

interface SkillLock {
  version: 1;
  source: string;
  harness: string;
  stamp: string;
  skills: { name: string; sha256: string }[];
}

const NAME = /^knowledge-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STAMP = /^[a-f0-9]{12}$/;

/** Only the configured deployment can receive credentials. Never use a lock as a request URL. */
export function lockSource(url: string | undefined, storedUrl?: string): string {
  if (!url) throw new CliError('configure a server with knowledge config set url <url> first');
  const source = normalizeUrl(url);
  if (storedUrl && source !== normalizeUrl(storedUrl)) throw new CliError('server URL differs from the selected profile');
  if (!URL.canParse(source) || new URL(source).origin !== source) {
    throw new CliError('skill locks require a deployment origin without credentials, path, query or fragment');
  }
  return source;
}

export function readSkillLock(file: string, source: string): SkillLock {
  let lock: SkillLock;
  try {
    lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new CliError('cannot read skill lock as JSON');
  }
  if (lock?.version !== 1 || Object.keys(lock).length !== 5 || typeof lock.harness !== 'string' ||
      typeof lock.stamp !== 'string' || !STAMP.test(lock.stamp) || !Array.isArray(lock.skills) || !lock.skills.length) {
    throw new CliError('invalid skill lock: expected version 1, harness, source, stamp and skills');
  }
  if (lock.source !== source) throw new CliError('skill lock source differs from the selected profile');
  const names = new Set<string>();
  for (const entry of lock.skills) {
    if (typeof entry?.name !== 'string' || !NAME.test(entry.name) || names.has(entry.name) ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || Object.keys(entry).length !== 2) {
      throw new CliError('invalid skill lock: expected distinct skill names and full SHA-256 digests');
    }
    names.add(entry.name);
  }
  return lock;
}

/** Check the handshake and the actual render together. The server may have changed between GETs. */
export async function lockedStack(api: ApiClient, harness: HarnessDescriptor, stamp: string, lock?: SkillLock) {
  if (typeof stamp !== 'string' || !STAMP.test(stamp) || (lock && stamp !== lock.stamp)) {
    throw new CliError('skill stamp unavailable or changed. Review a new lock before upgrading.');
  }
  const dir = skillDirKey(harness);
  const stack = await api.skills(dir).catch(() => { throw new CliError('cannot fetch the authorized skill stack'); });
  if (stack?.version !== SKILL_STACK_VERSION || stack.dir !== SKILL_DIRS[dir] || !Array.isArray(stack.files) || !stack.files.length) {
    throw new CliError('invalid or unavailable skill stack');
  }
  const offered = new Map<string, SkillStackResponse['files'][number]>();
  const marker = `<!-- ${STACK_MARKER} v${SKILL_STACK_VERSION} stamp ${stamp}:`;
  for (const file of stack.files) {
    if (typeof file?.toolset !== 'string') throw new CliError('invalid skill toolset');
    const name = `knowledge-${file.toolset}`;
    const footer = typeof file.content === 'string' && file.content.trimEnd().split('\n').at(-1);
    if (!NAME.test(name) || offered.has(name) || file.path !== `${name}/SKILL.md` ||
        !footer || !footer.startsWith(marker) || !footer.endsWith(' -->') || !file.content.startsWith(`---\nname: ${name}\n`)) {
      throw new CliError('invalid skill stack path, name or marker');
    }
    offered.set(name, file);
  }
  if (!lock) {
    const skills = [...offered.keys()].sort().map(name => ({ name, sha256: skillHash(offered.get(name)!.content) }));
    return { version: 1, source: api.base, harness: harness.id, stamp, skills } satisfies SkillLock;
  }
  return lock.skills.map(({ name, sha256 }) => {
    const file = offered.get(name);
    if (!file) throw new CliError(`locked skill ${name} is no longer offered`);
    if (skillHash(file.content) !== sha256) throw new CliError(`SHA-256 mismatch for ${name}. Review a new lock before upgrading.`);
    return file;
  });
}
