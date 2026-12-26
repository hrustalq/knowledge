BEGIN;

CREATE TABLE "questionnaire_attempts" (
    "id" UUID PRIMARY KEY,
    "user_id" UUID NOT NULL,
    "workspace_id" UUID,
    "project_id" UUID REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "publication" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'not-started' CHECK ("state" IN (
        'not-started', 'in-progress', 'awaiting-approval', 'ready-for-review',
        'applying', 'completed', 'skipped', 'needs-attention'
    )),
    "depth" TEXT NOT NULL DEFAULT 'guided' CHECK ("depth" IN ('quick', 'guided', 'explore')),
    "cursor" TEXT,
    "draft" JSONB NOT NULL DEFAULT '{}',
    "revision" UUID NOT NULL DEFAULT gen_random_uuid(),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,
    CHECK ("project_id" IS NULL OR "workspace_id" IS NOT NULL)
);
CREATE INDEX "questionnaire_attempts_user_id_workspace_id_project_id_crea_idx"
    ON "questionnaire_attempts" ("user_id", "workspace_id", "project_id", "created_at");
CREATE INDEX "questionnaire_attempts_workspace_id_idx" ON "questionnaire_attempts" ("workspace_id");
CREATE INDEX "questionnaire_attempts_project_id_idx" ON "questionnaire_attempts" ("project_id");
CREATE UNIQUE INDEX "questionnaire_attempts_open" ON "questionnaire_attempts"
    ("user_id", "workspace_id", "project_id") NULLS NOT DISTINCT
    WHERE "state" NOT IN ('completed', 'skipped');

-- Even a privacy edit must invalidate an outstanding autosave.
CREATE FUNCTION guard_questionnaire_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.user_id, OLD.workspace_id, OLD.project_id, OLD.publication)
        IS DISTINCT FROM (NEW.user_id, NEW.workspace_id, NEW.project_id, NEW.publication) THEN
        RAISE EXCEPTION 'Questionnaire owner, context and publication are immutable';
    END IF;
    NEW.revision := gen_random_uuid();
    RETURN NEW;
END;
$$;

CREATE TRIGGER guard_questionnaire_attempt BEFORE UPDATE ON questionnaire_attempts
    FOR EACH ROW EXECUTE FUNCTION guard_questionnaire_attempt();

COMMIT;
