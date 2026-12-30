-- Organisation-wide signals (29 Dec 2026 brief): a concern affecting the whole provider currently
-- has to be forced into one service, or recorded once per service (duplicates). Adds an explicit
-- scope to governance_pulses -- SERVICE (today's behaviour, unchanged) or ORGANISATION (no house,
-- no mandatory client, one record only). Existing rows are preserved as service-scoped.
ALTER TABLE governance_pulses
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'SERVICE';

ALTER TABLE governance_pulses
  DROP CONSTRAINT IF EXISTS governance_pulses_scope_check;
ALTER TABLE governance_pulses
  ADD CONSTRAINT governance_pulses_scope_check CHECK (scope IN ('SERVICE', 'ORGANISATION'));

-- house_id must stay required for a SERVICE signal (today's rule, unchanged) and absent for an
-- ORGANISATION signal (brief §4: "allow no service ID for ORGANISATION" -- an organisation-wide
-- signal is not a physical service or client record).
ALTER TABLE governance_pulses ALTER COLUMN house_id DROP NOT NULL;
ALTER TABLE governance_pulses
  DROP CONSTRAINT IF EXISTS governance_pulses_scope_house_check;
ALTER TABLE governance_pulses
  ADD CONSTRAINT governance_pulses_scope_house_check CHECK (
    (scope = 'SERVICE' AND house_id IS NOT NULL) OR
    (scope = 'ORGANISATION' AND house_id IS NULL)
  );

CREATE INDEX IF NOT EXISTS governance_pulses_org_scope_idx ON governance_pulses (company_id, scope) WHERE scope = 'ORGANISATION';
