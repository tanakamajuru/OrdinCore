-- G05/G06/G07: pause/resume had no actor recorded (only a timestamp + reason), and there was no
-- way to permanently reassign a schedule's owner -- only a single occurrence via takeoverOccurrence
-- (G01). An RM leaving/changing role otherwise left every future occurrence pointing at them forever.

ALTER TABLE governance_schedules
  ADD COLUMN IF NOT EXISTS paused_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS resumed_at timestamptz,
  ADD COLUMN IF NOT EXISTS resumed_by uuid REFERENCES users(id);

CREATE TABLE IF NOT EXISTS governance_schedule_transfers (
  id uuid PRIMARY KEY,
  schedule_id uuid NOT NULL REFERENCES governance_schedules(id),
  company_id uuid NOT NULL,
  previous_owner_id uuid,
  new_owner_id uuid NOT NULL,
  reason text NOT NULL,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS governance_schedule_transfers_schedule_id ON governance_schedule_transfers(schedule_id);
