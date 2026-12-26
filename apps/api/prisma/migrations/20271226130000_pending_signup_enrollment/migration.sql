BEGIN;

-- Existing accounts and links never acquire a pending grant by backfill.
ALTER TABLE "email_verification_tokens"
  ADD COLUMN "pending_workspace_id" UUID,
  ADD COLUMN "pending_role" TEXT;

-- All grant writers, including older APIs and managed provisioning, supersede
-- the signup default. Removing that membership later must not restore it.
CREATE FUNCTION cancel_signup_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Lock before inserting the membership, in the same order as verification.
  -- Accounts without a pending grant need no extra lock.
  PERFORM 1 FROM users
    WHERE id = NEW.user_id AND EXISTS (
      SELECT 1 FROM email_verification_tokens
       WHERE user_id = NEW.user_id AND pending_workspace_id IS NOT NULL
    ) FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  UPDATE email_verification_tokens
     SET pending_workspace_id = NULL, pending_role = NULL
   WHERE user_id = NEW.user_id AND pending_workspace_id IS NOT NULL;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cancel_signup_enrollment_on_grant
BEFORE INSERT ON workspace_members
FOR EACH ROW EXECUTE FUNCTION cancel_signup_enrollment();

COMMIT;
