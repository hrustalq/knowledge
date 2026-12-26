import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';

// PostgreSQL only. Run the committed migration against a private ledger on
// the same backend, without touching the real installation or its history.
const db = new PrismaClient();
const migration = readFileSync(new URL('../prisma/migrations/20271226100000_platform_access_policy/migration.sql', import.meta.url), 'utf8');
afterAll(() => db.$disconnect());

describe('platform access migration (#2015)', () => {
  it.each(['fresh', 'upgrade', 'empty or interrupted', 'missing history'])('records the installation marker for %s', async scenario => {
    const rollback = new Error('end migration probe');
    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL search_path = pg_temp`;
      await tx.$executeRaw`CREATE TEMP TABLE _prisma_migrations (
        migration_name text, started_at timestamptz, finished_at timestamptz,
        rolled_back_at timestamptz, applied_steps_count int
      )`;
      await tx.$executeRaw`CREATE TEMP TABLE users (id int)`;
      await tx.$executeRaw`CREATE TEMP TABLE workspaces (id int)`;
      if (scenario === 'upgrade') await tx.$executeRaw`INSERT INTO users VALUES (1)`;
      if (scenario !== 'missing history') {
        await tx.$executeRaw`INSERT INTO _prisma_migrations
          SELECT '20260901131241_init', started, started, NULL::timestamptz, 1
          FROM (SELECT CASE WHEN ${scenario} = 'fresh' THEN now() ELSE 'epoch'::timestamptz END AS started) init`;
      }
      // The surrounding interactive transaction owns BEGIN and COMMIT.
      const body = migration.replace(/^(BEGIN|COMMIT);$/gm, '');
      await tx.$executeRawUnsafe(`DO $probe$ BEGIN ${body} END $probe$`);
      const rows = await tx.$queryRaw`SELECT * FROM platform_access_policy`;
      if (scenario === 'missing history') expect(rows).toEqual([]);
      else expect(rows).toEqual([{ id: 1, fresh_install: scenario === 'empty or interrupted' ? null : scenario === 'fresh', revision: 0, policy: null }]);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
