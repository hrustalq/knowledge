BEGIN;

CREATE TABLE onboarding_requests (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL,
  kind TEXT NOT NULL,
  workspace_id UUID,
  workspace_name TEXT,
  requested_role TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at),
  CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn', 'expired')),
  CHECK (
    (kind = 'registration' AND workspace_id IS NULL AND workspace_name IS NULL AND requested_role IS NULL)
    OR (kind = 'workspace-creation' AND workspace_id IS NULL AND requested_role IS NULL
        AND workspace_name IS NOT NULL AND length(btrim(workspace_name)) BETWEEN 1 AND 120)
    OR (kind IN ('membership', 'elevation') AND workspace_id IS NOT NULL AND workspace_name IS NULL
        AND requested_role IS NOT NULL AND requested_role IN ('viewer', 'editor', 'admin'))
  )
);

-- NULL platform scope must also deduplicate. Changing the requested role
-- does not create another pending application for the same workspace.
CREATE UNIQUE INDEX onboarding_requests_one_pending
  ON onboarding_requests (owner_id, kind, workspace_id, workspace_name) NULLS NOT DISTINCT
  WHERE status = 'pending';
CREATE INDEX onboarding_requests_owner_id_created_at_idx ON onboarding_requests (owner_id, created_at);
CREATE INDEX onboarding_requests_workspace_id_status_created_at_idx ON onboarding_requests (workspace_id, status, created_at);
CREATE INDEX onboarding_requests_status_expires_at_idx ON onboarding_requests (status, expires_at);

CREATE TABLE onboarding_request_events (
  request_id UUID NOT NULL REFERENCES onboarding_requests(id) ON DELETE CASCADE ON UPDATE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn', 'expired')),
  actor_id UUID,
  reason TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (request_id, status),
  CHECK ((status = 'expired') = (actor_id IS NULL))
);

CREATE UNIQUE INDEX onboarding_request_events_one_terminal
  ON onboarding_request_events (request_id) WHERE status <> 'pending';

COMMIT;
