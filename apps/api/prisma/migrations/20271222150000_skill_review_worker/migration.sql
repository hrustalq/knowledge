-- Additive. Older writers omit actor_id, so their rows cannot authorize a charge.
ALTER TABLE skill_review_attempts
  ADD COLUMN actor_id UUID,
  ADD COLUMN preflight JSONB,
  ADD COLUMN coverage JSONB,
  ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
  ADD COLUMN due_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN failure_code TEXT,
  ADD CONSTRAINT skill_review_attempts_report_check CHECK (
    jsonb_typeof(preflight) = 'object' AND jsonb_typeof(coverage) = 'object'
  );

-- Expiry cancels the handle but retains its immutable version link. Never
-- guess the winner from timestamps or from the installation creator.
WITH staged AS (
  SELECT v.id, v.digest, min(j.created_by::text)::uuid AS actor_id
  FROM skill_package_versions v
  JOIN skill_import_jobs j ON j.staged_version_id = v.id AND j.installation_id = v.installation_id
  WHERE j.workspace_id IS NOT NULL
  GROUP BY v.id
  HAVING count(*) = count(j.created_by) AND count(DISTINCT j.created_by) = 1
)
INSERT INTO skill_review_attempts (id, version_id, digest, policy_version, actor_id, status)
SELECT gen_random_uuid(), id, digest, 'skill-preflight/1', actor_id, 'pending' FROM staged
ON CONFLICT (version_id, digest, policy_version) DO UPDATE SET actor_id = excluded.actor_id
WHERE skill_review_attempts.status = 'pending' AND skill_review_attempts.actor_id IS NULL;

CREATE INDEX skill_review_attempts_due ON skill_review_attempts (policy_version, due_at, id);
