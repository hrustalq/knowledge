BEGIN;

-- Existing rows start private. Old API instances can still insert without
-- naming a revision. An identical replacement must invalidate consent too.
ALTER TABLE "personal_profiles" ADD COLUMN "revision" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "workspace_personalizations" ADD COLUMN "revision" UUID NOT NULL DEFAULT gen_random_uuid();

CREATE TABLE "answer_consents" (
    "user_id" UUID NOT NULL,
    "revision" UUID NOT NULL,
    "answer_key" TEXT NOT NULL,
    "workspace_id" UUID,
    "audience" TEXT NOT NULL CHECK ("audience" IN ('personal', 'workspace', 'platform')),
    "provider_allowed" BOOLEAN NOT NULL,
    CONSTRAINT "answer_consents_pkey" PRIMARY KEY ("user_id", "revision", "answer_key"),
    CHECK ("audience" <> 'workspace' OR "workspace_id" IS NOT NULL)
);
CREATE INDEX "answer_consents_workspace_id_idx" ON "answer_consents"("workspace_id");

-- Cover the original #2029 upserts and deletes even during a rolling
-- deployment or rollback. Only a revision-checked edit in the new API
-- carries forward decisions for untouched answers in the same transaction.
CREATE FUNCTION invalidate_answer_consents() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM answer_consents WHERE user_id = OLD.user_id AND revision = OLD.revision;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    NEW.revision := gen_random_uuid();
    RETURN NEW;
END;
$$;

CREATE TRIGGER invalidate_profile_consents BEFORE UPDATE OR DELETE ON personal_profiles
    FOR EACH ROW EXECUTE FUNCTION invalidate_answer_consents();
CREATE TRIGGER invalidate_override_consents BEFORE UPDATE OR DELETE ON workspace_personalizations
    FOR EACH ROW EXECUTE FUNCTION invalidate_answer_consents();

COMMIT;
