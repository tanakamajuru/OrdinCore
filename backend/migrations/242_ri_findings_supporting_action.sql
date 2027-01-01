-- A14/A15: Delegate Supporting Action -- lets the current owner/Director spin off a linked
-- operational task to another service manager WITHOUT transferring ownership of the assurance
-- matter itself (distinct from the existing "Delegate", which reassigns the whole matter).
-- The return flow: completing the linked risk_actions row stamps supporting_action_returned_at
-- on the finding so the owner knows the supporting work is back, without auto-advancing stage.

ALTER TABLE risk_actions
  ADD COLUMN IF NOT EXISTS ri_finding_id uuid REFERENCES ri_findings(id);

ALTER TABLE ri_findings
  ADD COLUMN IF NOT EXISTS supporting_action_id uuid REFERENCES risk_actions(id),
  ADD COLUMN IF NOT EXISTS supporting_action_delegated_to uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS supporting_action_delegated_at timestamptz,
  ADD COLUMN IF NOT EXISTS supporting_action_returned_at timestamptz,
  ADD COLUMN IF NOT EXISTS supporting_action_return_note text;

CREATE INDEX IF NOT EXISTS risk_actions_ri_finding_id ON risk_actions(ri_finding_id) WHERE ri_finding_id IS NOT NULL;
