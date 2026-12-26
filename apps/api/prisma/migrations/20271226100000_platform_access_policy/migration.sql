-- Additive. The previous image ignores this table. Leave it in place on rollback.
BEGIN;
CREATE TABLE "platform_access_policy" (
    "id" INTEGER NOT NULL,
    "fresh_install" BOOLEAN NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "policy" JSONB,

    CONSTRAINT "platform_access_policy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "platform_access_policy_singleton" CHECK ("id" = 1),
    CONSTRAINT "platform_access_policy_initialized" CHECK (
        ("revision" = 0 AND "policy" IS NULL) OR
        ("revision" > 0 AND "policy" IS NOT NULL AND jsonb_typeof("policy") = 'object')
    )
);

-- Prisma migrate deploy applies the chain on one direct PostgreSQL session.
-- Compare the initial migration with that session, never an age threshold or
-- user/workspace counts. Even an empty installation upgraded immediately has
-- an earlier completed init. Only the migration owner needs the Prisma ledger.
-- A shadow replay without history creates the schema only. The API refuses
-- to infer an installation type or recreate a missing marker at startup.
DO $$
BEGIN
    IF to_regclass('_prisma_migrations') IS NOT NULL THEN
        INSERT INTO "platform_access_policy" ("id", "fresh_install")
        SELECT 1, m.started_at >= s.backend_start
        FROM "_prisma_migrations" m
        JOIN pg_stat_activity s ON s.pid = pg_backend_pid()
        WHERE m.migration_name = '20260901131241_init'
          AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL
          AND m.applied_steps_count > 0
          AND (m.finished_at < s.backend_start OR m.started_at >= s.backend_start);
    END IF;
END $$;
COMMIT;
