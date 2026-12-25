-- The previous image and bulk importers can keep writing just names/titles.
-- documents.slug belongs to Git and is only unique among siblings.
BEGIN;
ALTER TABLE workspaces ADD COLUMN slug text;
ALTER TABLE projects ADD COLUMN slug text;
ALTER TABLE documents ADD COLUMN url_slug text;

CREATE FUNCTION member_slug(label text, fallback text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  WITH normalized AS (
    SELECT coalesce(nullif(trim(both '-' FROM left(regexp_replace(
      lower(normalize(label, NFC)), '[^[:alnum:]]+', '-', 'g'), 80)), ''), fallback) AS base
  )
  -- Keep the display name intact. Reserve only the routes at this level.
  SELECT CASE WHEN
    (fallback IN ('workspace', 'project') AND base IN (
      'access', 'activity', 'agents', 'analytics', 'assistant', 'captures', 'chat', 'conflicts', 'create', 'docs', 'documents', 'glossary', 'import', 'knowledge-health', 'memos', 'merge-requests', 'notes', 'notifications', 'projects', 'qa', 'search', 'settings', 'setup', 'skills', 'u', 'upload', 'workflows'
    )) OR
    (fallback = 'workspace' AND base IN (
      '403', '404', 'admin', 'api', 'assets', 'auth', 'forgot-password', 'login', 'oauth', 'pub', 'reset-password', 's', 'signup', 'site-sign-in', 'verify-email'
    ))
    THEN base || '-2' ELSE base END
  FROM normalized
$$;

-- A double hyphen cannot occur in a normalized name, so numbered copies
-- never take the natural name of another row (including e.g. "Page 2").
WITH ranked AS (
  SELECT id, base, row_number() OVER (PARTITION BY base ORDER BY created_at, id) AS n
  FROM (SELECT id, created_at, member_slug(name, 'workspace') AS base FROM workspaces) w
)
UPDATE workspaces w SET slug = base || CASE WHEN n = 1 THEN '' ELSE '--' || n END
FROM ranked WHERE w.id = ranked.id;

WITH ranked AS (
  SELECT id, base, row_number() OVER (PARTITION BY workspace_id, base ORDER BY created_at, id) AS n
  FROM (SELECT id, created_at, workspace_id, member_slug(name, 'project') AS base FROM projects) p
)
UPDATE projects p SET slug = base || CASE WHEN n = 1 THEN '' ELSE '--' || n END
FROM ranked WHERE p.id = ranked.id;

WITH ranked AS (
  SELECT id, base, row_number() OVER (PARTITION BY project_id, base ORDER BY created_at, id) AS n
  FROM (SELECT id, created_at, project_id, member_slug(title, 'page') AS base FROM documents) d
)
UPDATE documents d SET url_slug = base || CASE WHEN n = 1 THEN '' ELSE '--' || n END
FROM ranked WHERE d.id = ranked.id;

ALTER TABLE workspaces ALTER COLUMN slug SET NOT NULL;
ALTER TABLE projects ALTER COLUMN slug SET NOT NULL;
ALTER TABLE documents ALTER COLUMN url_slug SET NOT NULL;
CREATE UNIQUE INDEX workspaces_slug_key ON workspaces(slug);
CREATE UNIQUE INDEX projects_workspace_id_slug_key ON projects(workspace_id, slug);
CREATE UNIQUE INDEX documents_project_id_url_slug_key ON documents(project_id, url_slug);

-- Serialize only writers competing for the same name in the same scope.
-- Moving a page keeps its slug unless the destination already has it.
CREATE FUNCTION assign_member_slug() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  base text;
  candidate text;
  scope text;
  taken boolean;
  n integer := 1;
BEGIN
  IF TG_TABLE_NAME = 'documents' THEN
    IF TG_OP = 'UPDATE' AND NEW.project_id = OLD.project_id THEN RETURN NEW; END IF;
    scope := NEW.project_id::text;
    candidate := coalesce(NEW.url_slug, member_slug(NEW.title, 'page'));
  ELSIF TG_TABLE_NAME = 'projects' THEN
    scope := NEW.workspace_id::text;
    candidate := member_slug(NEW.name, 'project');
  ELSE
    scope := 'global';
    candidate := member_slug(NEW.name, 'workspace');
  END IF;
  base := split_part(candidate, '--', 1);
  PERFORM pg_advisory_xact_lock(hashtextextended(TG_TABLE_NAME || scope || ':' || base, 0));
  LOOP
    IF TG_TABLE_NAME = 'documents' THEN
      SELECT EXISTS(SELECT FROM documents WHERE project_id = NEW.project_id AND url_slug = candidate) INTO taken;
    ELSIF TG_TABLE_NAME = 'projects' THEN
      SELECT EXISTS(SELECT FROM projects WHERE workspace_id = NEW.workspace_id AND slug = candidate) INTO taken;
    ELSE
      SELECT EXISTS(SELECT FROM workspaces WHERE slug = candidate) INTO taken;
    END IF;
    EXIT WHEN NOT taken;
    n := n + 1;
    candidate := base || '--' || n;
  END LOOP;
  IF TG_TABLE_NAME = 'documents' THEN NEW.url_slug := candidate;
  ELSE NEW.slug := candidate;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER workspace_slug BEFORE INSERT ON workspaces FOR EACH ROW EXECUTE FUNCTION assign_member_slug();
CREATE TRIGGER project_slug BEFORE INSERT ON projects FOR EACH ROW EXECUTE FUNCTION assign_member_slug();
CREATE TRIGGER document_url_slug BEFORE INSERT OR UPDATE OF project_id ON documents FOR EACH ROW EXECUTE FUNCTION assign_member_slug();
COMMIT;
