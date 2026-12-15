import { parseArgs } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ComponentsCoreModule } from '../components/components-core.module.js';
import { ComponentsService } from '../components/components.service.js';
import { BootstrapModule } from '../config/bootstrap.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * One-time rebuild of every `code` edge in a workspace (#1708).
 *
 * `ComponentsService.rebuild(workspaceId)` does both halves the 5.2 deploy left
 * for a runnable command: it sweeps the rows written before `connectorId`
 * existed — no pull ever deletes those, because every pull now deletes only its
 * own connector's rows — and then re-runs every connector's builders, so a
 * binding that had no edges until now (or a page that only recently started
 * declaring a repository) gets its set.
 *
 *   make code-edges-rebuild                          every workspace
 *   make code-edges-rebuild ARGS="--workspace <id>"  one workspace
 *   make code-edges-rebuild ARGS="--dry-run"         count only
 *
 * Idempotent: the sweep and each connector's delete-then-write touch only
 * derived rows, and a second run answers the same edge count.
 */

@Module({ imports: [BootstrapModule, PrismaModule, ComponentsCoreModule] })
class RebuildModule {}

const { values } = parseArgs({ options: { workspace: { type: 'string' }, 'dry-run': { type: 'boolean' } } });

async function main(): Promise<void> {
  const workspaceId = values.workspace;
  const dryRun = values['dry-run'] === true;

  const app = await NestFactory.createApplicationContext(RebuildModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  const components = app.get(ComponentsService);

  // A torn-down workspace owns nothing worth rebuilding; a workspace the caller
  // named must exist, so a typo is a failure rather than a silent no-op.
  const workspaces = await prisma.workspace.findMany({
    where: workspaceId ? { id: workspaceId, deletedAt: null } : { deletedAt: null },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  if (workspaceId && workspaces.length === 0) {
    console.error(`workspace ${workspaceId} not found`);
    process.exitCode = 1;
    await app.close();
    return;
  }

  for (const workspace of workspaces) {
    if (dryRun) {
      const [connectors, declarations] = await Promise.all([
        components.codeConnectors(workspace.id),
        prisma.componentDeclaration.count({ where: { workspaceId: workspace.id } }),
      ]);
      console.log(`workspace ${workspace.id}: ${connectors.length} connector(s), ${declarations} declaration(s)`);
      continue;
    }
    const written = await components.rebuild(workspace.id);
    console.log(`workspace ${workspace.id}: ${written} edge(s) written`);
  }
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
