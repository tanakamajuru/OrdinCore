-- 10 Dec 2026, field report: a progress/update entry was logged against the wrong person's
-- escalation (BA's note recorded under Patryk's escalation). The fix must let staff correct the
-- entry while keeping the original row intact for audit/investigation — never destructive-edit a
-- governance diary entry. A correction is a NEW escalation_actions row; the original is flagged
-- superseded and excluded from PDF/report rendering, but stays fully visible in the on-screen
-- history for anyone who needs to see what was originally recorded.

ALTER TABLE escalation_actions
  ADD COLUMN IF NOT EXISTS superseded_by UUID NULL REFERENCES escalation_actions(id),
  ADD COLUMN IF NOT EXISTS supersedes_id UUID NULL REFERENCES escalation_actions(id),
  ADD COLUMN IF NOT EXISTS correction_reason TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_escalation_actions_supersedes ON escalation_actions(supersedes_id);
