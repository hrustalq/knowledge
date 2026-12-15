-- The binding pipeline (#1694, docs/features/91 § The binding pipeline).
-- Additive: `pipeline = NULL` is every existing connector and keeps meaning the
-- legacy derivation from `config`, so nothing is backfilled and the previous
-- image (which never selects the column) keeps syncing untouched rows.

-- AlterTable
ALTER TABLE "connectors" ADD COLUMN     "pipeline" JSONB;
