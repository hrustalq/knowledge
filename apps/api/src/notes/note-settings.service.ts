import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Env } from '../config/env.js';
import type { Principal } from '../auth/principal.js';

/**
 * The person's own notes switch (#1390, docs/features/88 § Auth). `NOTES_ENABLED`
 * is the server ceiling; this row is the product switch, default off, and an
 * absent row reads as off. Both must say yes before a notes route answers, and
 * the answer is read on execution, never cached on the `Principal` — a settings
 * change must reach a request that is already in flight.
 */
@Injectable()
export class NoteSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** The stored switch; an absent row reads as off, never as the env's value. */
  async enabledFor(userId: string): Promise<boolean> {
    const row = await this.prisma.noteSettings.findUnique({ where: { userId }, select: { enabled: true } });
    return row?.enabled ?? false;
  }

  /**
   * `notesEnabled(principal)` — the env ceiling AND the person's own switch,
   * read on execution. This is the predicate every notes handler asks first and
   * the one `GET /v1/me` reports, so a client never offers notes the API would
   * refuse.
   */
  async availableFor(principal: Principal): Promise<boolean> {
    return this.config.get('NOTES_ENABLED', { infer: true }) && (await this.enabledFor(principal.userId));
  }

  /**
   * Upsert the person's own switch. The dev principal's id has no `users` row,
   * which is fine: `note_settings` carries no FK, like every user column here.
   */
  async setEnabled(userId: string, enabled: boolean): Promise<void> {
    await this.prisma.noteSettings.upsert({
      where: { userId },
      create: { userId, enabled },
      update: { enabled },
    });
  }
}
