import { Processor, WorkerHost } from '@nestjs/bullmq';
import { HttpException } from '@nestjs/common';
import type { Job } from 'bullmq';
import { authMethodOf, keyToolsetsOf } from '@knowledge/contracts';
import { AccessService } from '../auth/access.service.js';
import { projectPinOf } from '../auth/api-keys.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { manageRequired } from './skill-imports.service.js';
import { targetOfInstallation } from './skill-policy.service.js';
import { SKILL_PREVIEW_QUEUE } from './skill-preview.producer.js';
import { asJson, SkillPreviewService } from './skill-preview.service.js';
import { resolvePreview, type PreviewData } from './skill-preview.js';
import { skillObjectKey, skillStagingPrefix } from './skill-storage.js';

@Processor(SKILL_PREVIEW_QUEUE, { concurrency: 2 })
export class SkillPreviewProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly previews: SkillPreviewService,
    private readonly access: AccessService,
    private readonly storage: StorageService,
  ) {
    super();
  }

  private async actor(userId: string, data: PreviewData) {
    const actor = await this.access.principalFor(userId, 'en');
    if (data.keyId) {
      const key = await this.prisma.apiKey.findFirst({
        where: { id: data.keyId, userId, scope: 'write', revokedAt: null },
        select: {
          id: true,
          workspaceId: true,
          projectIds: true,
          toolsets: true,
          expiresAt: true,
          purpose: true,
          oauthClientId: true,
        },
      });
      if (
        !key ||
        (key.expiresAt && key.expiresAt <= new Date()) ||
        keyToolsetsOf(key.toolsets) ||
        key.purpose === 'install' ||
        key.oauthClientId
      )
        throw manageRequired();
      actor.apiKey = {
        id: key.id,
        scope: 'write',
        workspaceId: key.workspaceId,
        projectIds: projectPinOf(key.projectIds),
      };
    } else if (data.sessionId) {
      const session = await this.prisma.session.findFirst({
        where: { id: data.sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true, createdAt: true, authMethod: true, providerId: true },
      });
      if (!session) throw manageRequired();
      return {
        ...actor,
        mode: 'session' as const,
        sessionId: session.id,
        authMethod: authMethodOf(session.authMethod),
        providerId: session.providerId ?? undefined,
        sessionCreatedAt: session.createdAt.toISOString(),
      };
    } else if (actor.mode !== 'dev') throw manageRequired();
    return actor;
  }

  async process({ name, data: { id } }: Pick<Job<{ id: string }>, 'name' | 'data'>) {
    if (name !== 'queued' && name !== 'selected') return;
    const where = () => ({ id, previewState: name, status: 'pending-upload', expiresAt: { gt: new Date() } });
    const job = await this.prisma.skillImportJob.findFirst({ where: where() });
    if (!job?.createdBy || !job.workspaceId) return;
    const data = job.preview as unknown as PreviewData;
    if (!data?.remote || (name === 'selected') !== !!data.selection) return;
    const fail = async (errorCode: string) => {
      await this.prisma.skillImportJob.updateMany({ where: where(), data: { previewState: 'failed', errorCode } });
    };
    try {
      const actor = await this.actor(job.createdBy, data);
      await this.previews.authorize(actor, targetOfInstallation(job));
      if (!job.expiresAt || job.expiresAt <= new Date()) return;
      const result = await resolvePreview(data.remote, data.selection);
      if (!result.ok) {
        // Only these stable reasons are suitable for an installer-facing response.
        const actionable = ['source-unavailable', 'too-many-candidates', 'rate-limited', 'tree-truncated', 'too-many-entries'];
        return fail(actionable.includes(result.reason) ? result.reason : result.code);
      }
      if ('choices' in result.value) {
        const selection = result.value;
        // A tree link, a branch URL and owner/repo can identify the same root.
        if (data.remote.source === 'github') data.remote.locator = selection.choices[0].repository;
        await this.prisma.skillImportJob.updateMany({
          where: where(),
          data: {
            previewState: 'choices',
            sourceLocator: data.remote.locator,
            sourceRevision: selection.choices[0].revision,
            preview: asJson({ ...data, selection }),
          },
        });
        return;
      }
      const { summary, entries } = result.value;
      const files = new Map(entries.map((entry) => [entry.path, entry.bytes]));
      const prefix = skillStagingPrefix(job.workspaceId, id);
      const versions: string[] = [];
      for (const file of summary.files) {
        if (job.expiresAt <= new Date()) return;
        const bytes = files.get(file.path);
        if (!bytes) return fail('invalid-manifest');
        const version = await this.storage.putObjectBytesVersioned(
          skillObjectKey(prefix, file.path),
          bytes,
          file.mediaType,
        );
        if (!version || version === 'null') return fail('storage-unavailable');
        versions.push(version);
      }
      await this.prisma.skillImportJob.updateMany({
        where: where(),
        data: {
          previewState: 'ready',
          sourceRevision: summary.provenance.revision,
          preview: asJson({ summary, versions, taskRoles: data.taskRoles }),
        },
      });
    } catch (error) {
      // Neither adapter messages nor storage exceptions belong in Redis or HTTP.
      await fail(error instanceof HttpException ? 'access-denied' : 'source-unavailable');
    }
  }
}
