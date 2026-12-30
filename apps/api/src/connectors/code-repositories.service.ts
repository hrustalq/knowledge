import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { LISTED_PAGE } from '../common/listed-page.js';
import { codeLinksFor } from '../components/code-links.js';
import type { AccessScope } from '../permissions/access-scope.js';
import { t } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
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

  async refresh(connectionId: string, id: string, force = true) {
    const pendingId = randomUUID();
    const claimed = await this.prisma.codeRepository.updateMany({
      where: { id, connectionId, bindings: { some: {} }, ...(!force && { pendingId: null }) },
      data: { pendingId, failed: false },
    });
    if (!claimed.count) {
      if (force) throw new NotFoundException();
      return;
    }
    try {
      await this.producer.enqueueCode(id, pendingId);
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

  async index(id: string, pendingId: string) {
    const repo = await this.prisma.codeRepository.findFirst({ where: { id, pendingId, bindings: { some: {} } } });
    if (!repo) return;
    try {
      const ctx = await this.connectors.codeIndexContext(repo);
      const { files, headSha, submodules } = await codeCheckout(ctx);
      const { edges } = await collectImportEdges(files.keys(), createFileResolver(files), path => {
        ctx.signal?.throwIfAborted();
        return importOutline(this.parser, path, files);
      });
      ctx.signal?.throwIfAborted();
      await this.prisma.$transaction(async tx => {
        // Compare-and-set inside the replacement transaction. A superseded download cannot overwrite a newer index.
        const current = await tx.codeRepository.updateMany({
          where: { id, pendingId },
          data: { headSha, submodules: submodules as unknown as Prisma.InputJsonValue, indexedAt: new Date(), pendingId: null, failed: false },
        });
        if (!current.count) return;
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
