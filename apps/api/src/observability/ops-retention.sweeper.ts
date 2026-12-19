import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { backtestDir } from '@knowledge/observability';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { Ticker } from '../common/ticker.js';

const TICK_MS = 60 * 60 * 1000;
const BATCH = 5000;
/** Batches per tick: a backlog drains over several hours rather than one long lock. */
const MAX_BATCHES = 20;

/**
 * Retention for ops_events (#1240), worker-only so one process sweeps. Once an
 * hour it deletes rows older than OPS_EVENTS_RETENTION_DAYS, in batches over
 * the created_at index.
 */
@Injectable()
export class OpsRetentionSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OpsRetentionSweeper.name);
  private readonly ticker = new Ticker(this.logger);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    this.ticker.every(TICK_MS, () => this.sweep());
    void this.sweep();
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      await expireAgentDiagnostics(backtestDir()).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') this.logger.warn('Could not expire agent diagnostics');
      });
      const days = this.config.get('OPS_EVENTS_RETENTION_DAYS', { infer: true });
      let removed = 0;
      for (let i = 0; i < MAX_BATCHES; i += 1) {
        const n = await this.prisma.$executeRaw`
          DELETE FROM ops_events WHERE id IN (
            SELECT id FROM ops_events WHERE created_at < now() - make_interval(days => ${days}::int) LIMIT ${BATCH})`;
        removed += n;
        if (n < BATCH) break;
      }
      if (removed) this.logger.log(`Ops events retention: ${removed} rows deleted`);
    });
  }
}

/** Drop the whole UTC bucket before its oldest sample exceeds 30 days. */
export async function expireAgentDiagnostics(dir: string, now = Date.now()) {
  const cutoff = new Date(now - 30 * 86_400_000).toISOString().slice(0, 10);
  for (const file of await readdir(dir)) {
    const day = /^ops-agent-(?:api|worker)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)?.[1];
    if (day && day <= cutoff) await unlink(join(dir, file));
  }
}
