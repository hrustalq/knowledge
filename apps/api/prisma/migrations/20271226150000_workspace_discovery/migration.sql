-- Existing workspaces and inserts from older API instances stay private.
ALTER TABLE workspaces ADD COLUMN discovery TEXT NOT NULL DEFAULT 'private'
  CHECK (discovery IN ('private', 'verified', 'domain'));
