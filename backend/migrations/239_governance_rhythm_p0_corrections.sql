-- Outstanding developer corrections (31 Dec 2026), P0 -- Governance Rhythm data integrity (G01-G04).
--
-- G04: a material-concern signal was created as a side effect AFTER the supervision outcome and
-- its follow-up row had already committed. If pulseService.createPulse then failed (network/DB),
-- the occurrence was already 'Completed' (recordSupervisionOutcome blocks re-editing a completed
-- occurrence), so the concern's signal could never be created or retried -- it silently vanished.
-- These columns make that a durable, retryable intent instead of a fire-and-forget side effect.
ALTER TABLE governance_occurrence_followups
  ADD COLUMN IF NOT EXISTS signal_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (signal_status IN ('not_applicable','pending','in_progress','created','failed')),
  ADD COLUMN IF NOT EXISTS signal_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS signal_last_error text,
  -- The original domain/signal/severity a material concern was raised under, so a later retry
  -- recreates the SAME signal rather than needing the original submission payload again.
  ADD COLUMN IF NOT EXISTS signal_domain text,
  ADD COLUMN IF NOT EXISTS signal_label text,
  ADD COLUMN IF NOT EXISTS signal_severity text;

-- Existing material-concern rows that already have a signal are 'created'; rows somehow missing
-- one (the exact gap G04 describes) are marked 'pending' so the new retry sweep picks them up
-- rather than leaving them stranded forever.
UPDATE governance_occurrence_followups
   SET signal_status = CASE WHEN linked_signal_id IS NOT NULL THEN 'created' ELSE 'pending' END
 WHERE kind = 'material_concern';

CREATE INDEX IF NOT EXISTS governance_occurrence_followups_signal_pending
  ON governance_occurrence_followups(company_id, signal_status)
  WHERE kind = 'material_concern' AND signal_status IN ('pending', 'failed');

-- G01: formal reassignment/authorised takeover of a recurring-governance occurrence needs its own
-- audit trail, distinct from governance_schedules' pause/resume history (migration 236) and from
-- the generic audit_logs table (which several other services already use for this purpose, e.g.
-- governanceDecisions.service.ts / governanceWorkflow.service.ts) -- kept here, scoped to this
-- feature, so "who held this occurrence and when" stays queryable without joining audit_logs'
-- generic resource/action text columns.
CREATE TABLE IF NOT EXISTS governance_occurrence_takeovers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id uuid NOT NULL REFERENCES risk_actions(id),
  company_id uuid NOT NULL REFERENCES companies(id),
  previous_owner_id uuid REFERENCES users(id),
  new_owner_id uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS governance_occurrence_takeovers_action
  ON governance_occurrence_takeovers(action_id);
