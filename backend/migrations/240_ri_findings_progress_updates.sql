-- Outstanding developer corrections (31 Dec 2026), A03/A04: a "Record Progress Update" was only
-- ever visible as a generic notification -- nothing on the finding itself told a Director (or
-- anyone reloading the page later, past the notification) that a new, unreviewed update exists,
-- and "Acknowledge Update" cleared nothing, so it was impossible to tell which specific update (if
-- any) had actually been acknowledged.
ALTER TABLE ri_findings
  ADD COLUMN IF NOT EXISTS pending_update_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS pending_update_at timestamptz,
  ADD COLUMN IF NOT EXISTS pending_update_note text,
  ADD COLUMN IF NOT EXISTS acknowledged_update_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS acknowledged_update_at timestamptz,
  ADD COLUMN IF NOT EXISTS acknowledged_update_note text,
  ADD COLUMN IF NOT EXISTS acknowledged_update_recipient uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS acknowledged_update_recorded_at timestamptz;

-- A06: "Approve Extension"/"Decline Extension" were always offered once a Director had delegated,
-- with no check that an extension had actually been requested -- a Director could "approve" an
-- extension nobody asked for, silently moving the deadline with no real request behind it.
ALTER TABLE ri_findings
  ADD COLUMN IF NOT EXISTS pending_extension_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS pending_extension_requested_due date,
  ADD COLUMN IF NOT EXISTS pending_extension_note text;
