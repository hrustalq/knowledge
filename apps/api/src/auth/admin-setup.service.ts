import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RequestMeta } from '../common/client-ip.js';
import { currentLocale } from '../i18n/t.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAdminLogins } from './admin-login.js';
import { inspectAdminLink, unavailable } from './admin-setup.js';
import { writeRequiredAudit } from './audit.service.js';
import { hashToken } from './auth-tokens.js';
import { hashPassword } from './password.js';
import { SessionsService } from './sessions.service.js';

@Injectable()
export class AdminSetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly sessions: SessionsService,
  ) {}

  inspect(token: string) {
    return inspectAdminLink(this.prisma, this.config, token);
  }

  async redeem(token: string, confirmedEmail: string, password: string, meta: RequestMeta) {
    // Refuse bad capabilities before scrypt. Recheck under the lock after hashing.
    const preview = await this.inspect(token);
    if (preview.state !== 'ready') throw unavailable(preview.state);
    if (preview.email !== confirmedEmail.trim().toLowerCase()) throw unavailable('invalid');
    const passwordHash = await hashPassword(password);
    const tokenHash = hashToken(token);
    return this.prisma.withTransaction(async () => {
      await lockAdminLogins(this.prisma);
      const link = await this.inspect(token);
      if (link.state !== 'ready') throw unavailable(link.state);
      const { email, mode } = link;
      const now = new Date();
      const [spent] = await this.prisma.adminSetupLink.updateManyAndReturn({
        where: { tokenHash, email, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now }, select: { userId: true },
      });
      if (!spent) throw unavailable('expired');

      // The trusted operator attests only this address. No signup, mail,
      // workspace, grant, key or exception to ordinary session verification.
      const data = { passwordHash, emailVerifiedAt: now };
      const user = spent.userId === null
        ? await this.prisma.user.create({
            data: { ...data, isAdmin: true, email, displayName: email.split('@')[0], locale: currentLocale() },
          })
        : await this.prisma.user.update({ where: { id: spent.userId, isAdmin: true, disabledAt: null }, data: { ...data, email } });
      if (mode === 'recovery') {
        await this.sessions.revokeAllForUser(user.id);
        await this.prisma.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
        await this.prisma.emailVerificationToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
      }
      const issued = await this.sessions.create(user.id, { ...meta, authMethod: 'password' });
      await writeRequiredAudit(this.prisma, {
        workspaceId: null, ok: true,
        actor: 'server-operator', action: 'auth.admin_link_redeemed', target: user.id, ip: meta.ip,
        params: { mode, email, sessionId: issued.session.id },
      });
      return { token: issued.token, expiresAt: issued.session.expiresAt.toISOString(), ok: true };
    });
  }
}
