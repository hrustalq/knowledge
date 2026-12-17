-- Keep UUID keys and old clients. Backfill in creation order, including closed requests.
BEGIN;
ALTER TABLE "merge_requests" ADD COLUMN "number" INTEGER;
CREATE SEQUENCE "merge_requests_number_seq" AS INTEGER OWNED BY "merge_requests"."number";
WITH numbered AS (
  SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM merge_requests
)
UPDATE merge_requests AS mr SET number = numbered.n FROM numbered WHERE mr.id = numbered.id;
SELECT setval('merge_requests_number_seq', COALESCE(MAX(number), 0) + 1, false) FROM merge_requests;
ALTER TABLE "merge_requests"
  ALTER COLUMN "number" SET DEFAULT nextval('merge_requests_number_seq'),
  ALTER COLUMN "number" SET NOT NULL;
CREATE UNIQUE INDEX "merge_requests_number_key" ON "merge_requests"("number");
COMMIT;
