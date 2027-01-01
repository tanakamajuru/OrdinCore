-- Outstanding developer corrections (31 Dec 2026), A05: "Submit" (RM or Director, moving a
-- finding from Response into Director/RI review) accepted a free-text note only -- no factual
-- outcome, no evidence reference, and no explicit confirmation that the response was complete
-- before leaving the responding party's hands.
ALTER TABLE ri_findings
  ADD COLUMN IF NOT EXISTS submission_outcome text,
  ADD COLUMN IF NOT EXISTS submission_evidence_reference text,
  ADD COLUMN IF NOT EXISTS submission_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS submission_confirmed_by uuid REFERENCES users(id);

-- A12: an assigned RM (or the Director, once delegated) had no decision to confirm they had
-- actually RECEIVED a newly assigned request -- only "Acknowledge Update", which exists for
-- interim progress updates, not the initial assignment itself.
ALTER TABLE ri_findings
  ADD COLUMN IF NOT EXISTS receipt_acknowledged_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS receipt_acknowledged_at timestamptz;
