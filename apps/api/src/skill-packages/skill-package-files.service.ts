import { posix } from 'node:path';
import { ConflictException, Injectable } from '@nestjs/common';
import type { SkillFileDescriptor, SkillPackageBody, SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { wrapUntrusted } from '../common/untrusted.js';
import { t } from '../i18n/t.js';
import { SkillBuiltInCatalog } from './skill-built-in-catalog.service.js';
import { canonicalPrincipal } from './skill-imports.service.js';
import { type SkillPackageContext, SkillPackageResolver } from './skill-package-resolver.service.js';
import { detectRasterMagic, hasBinaryTextControls } from './skill-preflight.js';
import { isSkillManifestPath } from './skill-storage.js';
import { SkillStorageService } from './skill-storage.service.js';
import { SKILL_TREE_MAX_PATH_LENGTH } from './skill-tree.js';

const PAGE_SIZE = 50;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TURN_BYTES = 1024 * 1024;
const MAX_READS = 32;

type Loaded = Omit<SkillPackageBody, 'text'>;

function unavailable(): never {
  throw new ConflictException(t('error.skill.import.fileUnavailable'));
}

/** Direct names are raw manifest paths. Link destinations may additionally start
 * with ./ or climb from a known Markdown file, never above the package root. */
function resolvePath(files: SkillFileDescriptor[], path: string, from?: string) {
  if (from === undefined) return isSkillManifestPath(path) ? path : unavailable();
  if (!isSkillManifestPath(from) || !files.some(f => f.path === from && f.mediaType === 'text/markdown') ||
      typeof path !== 'string' || path.length > SKILL_TREE_MAX_PATH_LENGTH || path.trim() !== path ||
      /[%?#]/.test(path)) unavailable();
  const name = path.replace(/^(?:\.\/|(?:\.\.\/)+)/, '');
  if (!isSkillManifestPath(name)) unavailable();
  const resolved = posix.join(posix.dirname(from), path);
  return isSkillManifestPath(resolved) ? resolved : unavailable();
}

function resource(file: SkillFileDescriptor, bytes: Uint8Array) {
  if (!detectRasterMagic(bytes)) {
    let text: string | undefined;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      // Invalid UTF-8 is binary. Never replace bytes with a lossy decoding.
    }
    if (text !== undefined && !hasBinaryTextControls(text)) {
      return { file, text: wrapUntrusted(text, 'skill_file', 'document') };
    }
  }
  return { file, bytes };
}

export function filePayload(result: ReturnType<typeof resource>) {
  const { file, text, bytes } = result;
  return bytes ? { file, base64: Buffer.from(bytes).toString('base64') } : { file, text };
}

@Injectable()
export class SkillPackageFilesService {
  constructor(
    private readonly resolver: SkillPackageResolver,
    private readonly catalog: SkillBuiltInCatalog,
    private readonly storage: SkillStorageService,
  ) {}

  /** One server-owned budget across all packages in this turn. Only the caller
   * that loaded the instructions supplies selections, never a model or link. */
  forTurn(
    scope: SkillPackageContext,
    loaded: readonly Loaded[],
    reserve?: (size: number, maxBytes: number, maxReads: number) => Promise<boolean>,
  ) {
    const context = structuredClone({ ...scope, turn: true });
    const selections = new Map<string, Loaded>();
    function register({ installationId, activeVersionId, activatedAt, taskRole }: Loaded) {
      if (selections.has(installationId)) unavailable();
      selections.set(installationId, { installationId, activeVersionId, activatedAt, taskRole });
    }
    loaded.forEach(register);
    let remaining = MAX_TURN_BYTES;
    let reads = 0;
    const current = async (id: string, role: SkillTaskRole) => {
      const pin = selections.get(id);
      if (!pin || pin.taskRole !== role) unavailable();
      return this.resolver.verify(context, id, pin);
    };

    return {
      register,
      listFiles: async (id: string, role: SkillTaskRole, offset = 0) => {
        if (!Number.isSafeInteger(offset) || offset < 0) unavailable();
        const { files } = await current(id, role);
        const end = offset + PAGE_SIZE;
        return { files: files.slice(offset, end), ...(end < files.length && { nextOffset: end }) };
      },
      readFile: async (id: string, role: SkillTaskRole, path: string, from?: string) => {
        const { files, target, installationId, activeVersionId } = await current(id, role);
        const resolved = resolvePath(files, path, from);
        const file = files.find(f => f.path === resolved);
        if (!file || file.size > MAX_FILE_BYTES || file.size > remaining || reads >= MAX_READS) unavailable();
        // Reserve synchronously before I/O. Failed fetches count too, including empty files.
        remaining -= file.size;
        reads++;
        // Stateless transports also reserve against the original, shared load.
        if (reserve && !await reserve(file.size, MAX_TURN_BYTES, MAX_READS)) unavailable();
        const reader = target.kind === 'built-in'
          ? this.catalog.forWorkspace(canonicalPrincipal(context.principal), {
              workspaceId: context.workspaceId.toLowerCase(), shared: context.audience?.kind !== 'private',
            })
          : this.storage;
        const bytes = await reader.readFile(installationId, activeVersionId, file.path).catch(unavailable);
        return resource(file, bytes);
      },
    };
  }
}
