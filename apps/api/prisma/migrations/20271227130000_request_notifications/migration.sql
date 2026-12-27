BEGIN;

-- The event is the content. Do not copy addresses, answers or free text.
CREATE TABLE request_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  status TEXT NOT NULL,
  user_id UUID NOT NULL,
  read_at TIMESTAMPTZ,
  emailed_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (request_id, status) REFERENCES onboarding_request_events(request_id, status)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE (request_id, status, user_id)
);
CREATE INDEX request_notifications_next_attempt_at_idx ON request_notifications(next_attempt_at) WHERE emailed_at IS NULL;

-- Cover every writer, including old API instances and credential-time expiry.
-- An invitation's single approval event isn't an application. Existing history
-- remains readable without mailing people about old decisions on upgrade.
CREATE FUNCTION notify_request_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r onboarding_requests%ROWTYPE;
BEGIN
  SELECT * INTO STRICT r FROM onboarding_requests WHERE id = NEW.request_id;
  IF NEW.status <> 'pending' AND NOT EXISTS (
    SELECT FROM onboarding_request_events WHERE request_id = r.id AND status = 'pending'
  ) THEN RETURN NEW; END IF;

  INSERT INTO request_notifications(request_id, status, user_id)
    SELECT r.id, NEW.status, r.owner_id
    UNION ALL
    SELECT r.id, NEW.status, u.id FROM users u
     WHERE u.disabled_at IS NULL AND u.id <> r.owner_id AND u.id IS DISTINCT FROM NEW.actor_id
       AND ((r.workspace_id IS NULL AND u.is_admin)
         OR (r.workspace_id IS NOT NULL AND u.id IN (
           SELECT user_id FROM workspace_members WHERE workspace_id = r.workspace_id AND role = 'admin'
         )));
  RETURN NEW;
END;
$$;
CREATE TRIGGER request_notification_event AFTER INSERT ON onboarding_request_events
  FOR EACH ROW EXECUTE FUNCTION notify_request_event();

COMMIT;
