ALTER TABLE ai_agents
  ADD COLUMN schedule_project_id uuid,
  ADD COLUMN schedule_action text CHECK (schedule_action IN ('report', 'propose', 'apply'));
