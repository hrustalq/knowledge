import type { ConfigService } from '@nestjs/config';
import type { IdentityProvider, Prisma } from '@prisma/client';
import { IDP_KINDS, type IdpKind, type SsoLoginProvider } from '@knowledge/contracts';
import type { Env } from '../../config/env.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { liveIdpKinds } from './live-kinds.js';
import { presetOf } from './oidc-presets.js';

export const toLoginProvider = (p: Pick<IdentityProvider, 'id' | 'name' | 'kind' | 'preset'>): SsoLoginProvider => ({
  id: p.id,
  name: p.name,
  kind: (IDP_KINDS as readonly string[]).includes(p.kind) ? (p.kind as IdpKind) : 'oidc',
  preset: presetOf(p.preset),
});

/** Only pass a scope proven by a member session or a live invitation. A verified
 * domain can pin a single provider within that scope. */
export async function loginButtons(
  prisma: PrismaService,
  config: ConfigService<Env, true>,
  scope?: { workspaceId: string; providerId?: string | null },
): Promise<SsoLoginProvider[]> {
  const offered: Prisma.IdentityProviderWhereInput[] = [{ platformWide: true }];
  if (scope) offered.push({ workspaceId: scope.workspaceId, id: scope.providerId ?? undefined });
  const rows = await prisma.identityProvider.findMany({
    where: {
      enabled: true,
      showOnLogin: true,
      kind: { in: liveIdpKinds(config) },
      OR: offered,
    },
    select: { id: true, name: true, kind: true, preset: true, workspaceId: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  if (!rows.length) return [];
  // IdentityProvider has no workspace relation. Teardown can leave providers
  // (including platform-wide ones) behind until the sweeper catches up.
  const owners = await prisma.workspace.findMany({
    where: { id: { in: [...new Set(rows.map(p => p.workspaceId))] }, deletedAt: null },
    select: { id: true },
  });
  const live = new Set(owners.map(w => w.id));
  return rows.filter(p => live.has(p.workspaceId)).map(toLoginProvider);
}
