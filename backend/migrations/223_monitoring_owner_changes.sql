-- 5 Dec 2026 request: "If the owner of a task is not available, how do Team Leaders know who is
-- picking up the task, and who it is assigned to?"
--
-- A Monitor decision's owner (governance_reviews.decision_owner_id) could previously only change
-- if the RM recorded a whole new Monitor decision, and the separate "Reassign signal" control
-- moved governance_pulses.assigned_to without touching the monitoring owner — so the task stayed
-- in an absent colleague's My Work and nobody else could see who held it.
--
-- This table is the permanent, append-only record of every hand-over of a live monitoring task:
-- who it moved from, who it moved to, who did it, when, and why. It is deliberately separate from
-- signal_monitoring_updates — a hand-over is not monitoring evidence, and must never count as the
-- owner "having done the task" on the RM's Decisions Due card.

CREATE TABLE IF NOT EXISTS monitoring_owner_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  governance_review_id uuid NOT NULL REFERENCES governance_reviews(id),
  pulse_entry_id uuid NOT NULL REFERENCES governance_pulses(id),
  from_owner_id uuid REFERENCES users(id),
  to_owner_id uuid NOT NULL REFERENCES users(id),
  changed_by uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_monitoring_owner_changes_review
  ON monitoring_owner_changes(governance_review_id, created_at);
CREATE INDEX IF NOT EXISTS idx_monitoring_owner_changes_pulse
  ON monitoring_owner_changes(pulse_entry_id, created_at);
