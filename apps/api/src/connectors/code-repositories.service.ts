import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { CodeSubmodule } from '@knowledge/contracts';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { LISTED_PAGE } from '../common/listed-page.js';
import { codeLinksFor } from '../components/code-links.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveHeadSha } from './adapters/repo-history.js';
import { resolveBranch } from './adapters/repo-archive.js';
import { codeCheckout, remoteUrl } from './adapters/code-checkout.js';
import { collectImportEdges, importOutline } from './adapters/import-edges.js';
import { createFileResolver } from './adapters/import-resolver.js';
import { TreeSitterService } from './adapters/tree-sitter.service.js';
import type { LinkCodeDto } from './connections.dto.js';
import { ConnectorProducer } from './connector.producer.js';
import { ConnectorsService } from './connectors.service.js';

@Injectable()
export class CodeRepositoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connectors: ConnectorsService,
    private readonly producer: ConnectorProducer,
    private readonly parser: TreeSitterService,
  ) {}

  async list(connectionId: string, scope: AccessScope) {
    return { links: await codeLinksFor(this.prisma, scope, connectionId) };
  }

  async link(connectionId: string, workspaceId: string, input: LinkCodeDto, reach: (id: string) => Promise<boolean>) {
    const repoUrl = remoteUrl(input.repoUrl);
    const folder = (input.folder ?? '').trim().replace(/^\/+|\/+$/g, '');
    const branch = (input.branch ?? '').trim();
    if (!repoUrl || (folder && (folder.includes('\\') || folder.split('/').some(p => !p || p === '.' || p === '..')))) {
      throw new BadRequestException(t('error.connector.codeLocation'));
    }
    const projectId = input.projectId ?? null;
    const documentId = input.documentId ?? null;
    if ((input.scope !== 'workspace') !== !!projectId || (input.scope === 'document') !== !!documentId) {
      throw new BadRequestException(t('error.connector.codeScope'));
    }
    if (projectId && !await this.prisma.project.count({ where: { workspaceId, id: projectId } })) throw new NotFoundException();
    if (documentId && !await this.prisma.document.count({ where: { workspaceId, projectId: projectId!, id: documentId, archivedAt: null, ...LISTED_PAGE } })) {
      throw new NotFoundException();
    }
    await this.connectors.validateCodeRepository(workspaceId, connectionId, repoUrl, reach);
    const target = input.scope + ':' + (documentId ?? projectId ?? workspaceId);
    const key = { connectionId, repoUrl, branch };
    const repo = await this.prisma.$transaction(async tx => {
      const repository = await tx.codeRepository.upsert({
        where: { connectionId_repoUrl_branch: key }, create: { workspaceId, ...key }, update: { repoUrl },
      });
      const binding = { repositoryId: repository.id, target, folder };
      await tx.codeBinding.upsert({
        where: { repositoryId_target_folder: binding }, create: { ...binding, projectId, documentId }, update: { projectId },
      });
      return repository;
    });
    if (!repo.indexedAt || repo.failed) await this.refresh(connectionId, repo.id, false);
  }

  /** One hourly check per checkout, including recovery of a lost job. Never publishes. */
  async refreshDue() {
    const cutoff = new Date(Date.now() - 60 * 60_000);
    const due = await this.prisma.codeRepository.findMany({
      where: { bindings: { some: {} }, OR: [{ requestedAt: null }, { requestedAt: { lt: cutoff } }] },
      select: { id: true, connectionId: true, requestedAt: true },
      orderBy: { requestedAt: { sort: 'asc', nulls: 'first' } }, take: 20,
    });
    for (const row of due) await this.refresh(row.connectionId, row.id, false, row.requestedAt);
  }

  async refresh(connectionId: string, id: string, force = true, scheduledAt?: Date | null) {
    const pendingId = randomUUID();
    const where: Prisma.CodeRepositoryWhereInput = { id, connectionId, bindings: { some: {} } };
    if (scheduledAt !== undefined) where.requestedAt = scheduledAt;
    else if (!force) where.pendingId = null;
    const claimed = await this.prisma.codeRepository.updateMany({
      where,
      data: { pendingId, requestedAt: new Date(), failed: false },
    });
    if (!claimed.count) {
      if (force) throw new NotFoundException();
      return;
    }
    try {
      await this.producer.enqueueCode(id, pendingId, scheduledAt !== undefined);
    } catch (err) {
      await this.fail(id, pendingId);
      throw err;
    }
  }

  async unlink(connectionId: string, id: string) {
    await this.prisma.$transaction(async tx => {
      const link = await tx.codeBinding.findFirst({ where: { id, repository: { connectionId } } });
      if (!link) throw new NotFoundException();
      await tx.codeBinding.delete({ where: { id } });
      await tx.codeRepository.deleteMany({ where: { id: link.repositoryId, connectionId, bindings: { none: {} } } });
    });
  }

  private fail(id: string, pendingId: string) {
    return this.prisma.codeRepository.updateMany({ where: { id, pendingId }, data: { pendingId: null, failed: true } });
  }

  async index(id: string, pendingId: string, scheduled = false) {
    const repo = await this.prisma.codeRepository.findFirst({ where: { id, pendingId, bindings: { some: {} } } });
    if (!repo) return;
    try {
      const ctx = await this.connectors.codeIndexContext(repo);
      if (scheduled && repo.hasInventory && repo.headSha && !(repo.submodules as unknown as CodeSubmodule[]).some(m => m.status !== 'indexed')) {
        const head = await resolveHeadSha(ctx, await resolveBranch(ctx));
        if (head === repo.headSha) {
          await this.prisma.codeRepository.updateMany({ where: { id, pendingId }, data: { pendingId: null } });
          return;
        }
      }
      const { files, headSha, submodules, skippedPaths } = await codeCheckout(ctx);
      const { edges } = await collectImportEdges(files.keys(), createFileResolver(files), path => {
        ctx.signal?.throwIfAborted();
        return importOutline(this.parser, path, files);
      });
      ctx.signal?.throwIfAborted();
      await this.prisma.$transaction(async tx => {
        // Compare-and-set inside the replacement transaction. A superseded download cannot overwrite a newer index.
        const current = await tx.codeRepository.updateMany({
          where: { id, pendingId },
          data: { headSha, hasInventory: true, submodules: submodules as unknown as Prisma.InputJsonValue, indexedAt: new Date(), pendingId: null, failed: false },
        });
        if (!current.count) return;
        const inventory = [...files.keys()].map(path => ({ repositoryId: id, path, skipped: false }));
        for (const path of skippedPaths) inventory.push({ repositoryId: id, path, skipped: true });
        await tx.codeRepositoryFile.deleteMany({ where: { repositoryId: id } });
        for (let i = 0; i < inventory.length; i += 5000) {
          await tx.codeRepositoryFile.createMany({ data: inventory.slice(i, i + 5000), skipDuplicates: true });
        }
        await tx.codeRepositoryImport.deleteMany({ where: { repositoryId: id } });
        for (let i = 0; i < edges.length; i += 5000) {
          await tx.codeRepositoryImport.createMany({
            data: edges.slice(i, i + 5000).map(e => ({ repositoryId: id, importerPath: e.importer, importedPath: e.imported, names: e.names })),
          });
        }
      }, { timeout: 120_000 });
    } catch {
      await this.fail(id, pendingId);
      throw new Error('Code indexing failed for repository ' + id);
    }
  }
}
