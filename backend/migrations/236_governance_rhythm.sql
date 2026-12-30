-- Governance Rhythm (30 Dec 2026 brief): recurring RM governance activities (routine supervision,
-- team meetings, appraisals, file/medication/safety audits) as a distinct, scheduled workflow,
-- separate from one-off corrective actions. Extends the existing canonical risk_actions table
-- (the one action infrastructure behind My Work / Action Tracker / Complete Action) rather than
-- building a parallel task engine, per the brief's explicit instruction.

CREATE TABLE governance_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  activity_type text NOT NULL CHECK (activity_type IN (
    'supervision','team_meeting','appraisal','file_audit','medication_audit','safety_audit'
  )),
  scope_type text NOT NULL CHECK (scope_type IN ('person','service')),
  house_id uuid REFERENCES houses(id),
  subject_user_id uuid REFERENCES users(id),
  title text NOT NULL,
  frequency_days integer NOT NULL CHECK (frequency_days > 0),
  due_date_rule text NOT NULL DEFAULT 'fixed_interval',
  owner_user_id uuid NOT NULL REFERENCES users(id),
  start_date date NOT NULL,
  active boolean NOT NULL DEFAULT true,
  paused_reason text,
  paused_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (scope_type = 'service' OR subject_user_id IS NOT NULL)
);
CREATE INDEX governance_schedules_scope ON governance_schedules(company_id, house_id, active);

-- Recurring-governance occurrences live in risk_actions (the canonical action table) so My Work,
-- Action Tracker and every existing reporting query keep working unchanged for them; activity_type
-- distinguishes a scheduled occurrence from an ordinary one-off corrective action (default).
ALTER TABLE risk_actions
  ADD COLUMN activity_type text NOT NULL DEFAULT 'corrective'
    CHECK (activity_type IN ('corrective','recurring_governance')),
  ADD COLUMN schedule_id uuid REFERENCES governance_schedules(id),
  ADD COLUMN occurrence_period date,
  -- Distinct from the pre-existing completion_outcome column (used by the generic Complete
  -- Action flow for ordinary corrective actions, e.g. 'Work confirmed'/'Risk escalated') so the
  -- two forms never collide.
  ADD COLUMN supervision_outcome text
    CHECK (supervision_outcome IN ('Completed','Partially completed','Postponed','Not completed')),
  ADD COLUMN rearranged_date date,
  ADD COLUMN recovery_owner_id uuid REFERENCES users(id),
  ADD COLUMN incomplete_reason text;

-- Idempotent generation guarantee (brief §6 / acceptance test 03): one occurrence per schedule
-- and period, on top of the existing company-wide idempotency_key uniqueness.
CREATE UNIQUE INDEX risk_actions_schedule_period_uq
  ON risk_actions(company_id, schedule_id, occurrence_period)
  WHERE schedule_id IS NOT NULL;

-- Multiple distinct concerns per occurrence (brief §5): local follow-up actions and material
-- concerns both recorded here, with local follow-ups also linking their own risk_actions row and
-- material concerns linking the signal/escalation created through the existing pathway.
CREATE TABLE governance_occurrence_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id uuid NOT NULL REFERENCES risk_actions(id),
  company_id uuid NOT NULL REFERENCES companies(id),
  kind text NOT NULL CHECK (kind IN ('local_followup','material_concern')),
  theme text NOT NULL,
  concern_text text NOT NULL,
  next_step text,
  owner_user_id uuid REFERENCES users(id),
  deadline date,
  linked_action_id uuid REFERENCES risk_actions(id),
  linked_signal_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX governance_occurrence_followups_action ON governance_occurrence_followups(action_id);
