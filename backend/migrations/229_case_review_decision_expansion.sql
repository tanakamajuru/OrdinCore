-- Governance Timeline / Case Review Forms developer plans (15 Dec 2026), Stage 06 "New fields
-- and decision rules". Both vendor handover packages (Case Review Timeline v2, RI Assurance)
-- independently claimed migration number 229 with different filenames -- this repo had never
-- actually applied either one, so 229 was still free; this migration takes that number and the
-- RI Assurance package (not yet started) will need to take 230 or later when its turn comes.
--
-- EXPANSION ONLY, not activation, per the plan's own explicit caution: "Keep the four existing
-- decisions until server, UI and PDF readers handle the new fields." This migration widens the
-- schema and adds the concurrency column the plan calls for, but IncidentReview.tsx's decision
-- picker still only offers the original four outcomes, and nothing enforces draft_revision yet --
-- both are deliberately left for a later, separately-tested activation pass.

-- Three additional decision outcomes from the Review Forms design appendix (page 5 of 11):
-- Continue monitoring, Awaiting external outcome, Awaiting effectiveness review. Historical rows
-- keep their existing four values; this only widens what's allowed going forward.
ALTER TABLE incident_reviews DROP CONSTRAINT IF EXISTS incident_reviews_decision_outcome_check;
ALTER TABLE incident_reviews ADD CONSTRAINT incident_reviews_decision_outcome_check
  CHECK (decision_outcome IS NULL OR decision_outcome IN (
    'Further investigation required',
    'Actions or checks outstanding',
    'Ready for resolution',
    'Refer for leadership oversight',
    'Continue monitoring',
    'Awaiting external outcome',
    'Awaiting effectiveness review'
  ));

-- "No material change" progress direction, from the same appendix's Round 2+ progress question.
ALTER TABLE incident_reviews DROP CONSTRAINT IF EXISTS incident_reviews_progress_direction_check;
ALTER TABLE incident_reviews ADD CONSTRAINT incident_reviews_progress_direction_check
  CHECK (progress_direction IS NULL OR progress_direction IN (
    'Improving', 'Stable', 'Deteriorating', 'No material change', 'Unclear'
  ));

-- Concurrency token for the "stale tab" acceptance test (Design Appendix 06, Acceptance B):
-- detecting that a draft was saved elsewhere since this client last loaded it. Added now so
-- every client can start sending it back; the server does not yet reject a stale value -- that
-- enforcement is explicitly deferred ("Coordinate draft_revision support on all clients before
-- enforcing it") until all callers are confirmed to round-trip it correctly.
ALTER TABLE incident_reviews ADD COLUMN IF NOT EXISTS draft_revision INTEGER NOT NULL DEFAULT 1;
