-- Pipeline steering (#1736, docs/features/91 § Scope inheritance and the
-- repository file): the connector's plugin source and its inheritance flag.
-- Additive only: every existing connector keeps `pipeline_source = 'connector'`
-- (the behaviour it has today) and `pipeline_inherited = true`, and the
-- previous image ignores both columns.

-- AlterTable
ALTER TABLE "connectors"
    ADD COLUMN "pipeline_source" TEXT NOT NULL DEFAULT 'connector',
    ADD COLUMN "pipeline_inherited" BOOLEAN NOT NULL DEFAULT true;
