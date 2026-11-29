-- Governance Case Management (29 Nov 2026 brief, "Open Case" / "Case Review" / pathways PDFs).
-- Extends the EXISTING incidents + incident_reviews tables rather than creating a parallel case
-- table — the brief explicitly says to "use the current routes for existing incident records"
-- and the existing incident_reviews mechanism (migration 216) already implements versioned,
-- immutable review rounds with an actions_snapshot, assignment history and a decision/outcome —
-- exactly what the Case Review PDF specifies. incidents.* is now also used as "the case" record;
-- `reference` (SI-YYYY-NNNN) is reused as the case reference.

-- Case framing: which path this case started on, and whether it is a Serious Incident or a
-- Complex Ongoing Concern (the Case Management pathway PDFs call this the "second door" into the
-- same workflow — a long-running concern that needed coordinated case management without a
-- single triggering incident).
ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS case_type TEXT NOT NULL DEFAULT 'Serious Incident'
    CHECK (case_type IN ('Serious Incident', 'Complex Ongoing Concern')),
  ADD COLUMN IF NOT EXISTS initial_route TEXT
    CHECK (initial_route IS NULL OR initial_route IN ('Internal investigation', 'Professionals'' discussion', 'Safeguarding referral', 'Other')),
  -- Case scope: Person vs Service, per "Open Case" §2 / "Case Detail" brief. Witnesses/reporters
  -- (persons_involved roles, already on this table) must never widen this default scope — the
  -- acceptance check "a witness from the same house does not add their unrelated records" reads
  -- affected_person_ids specifically, not persons_involved generally.
  ADD COLUMN IF NOT EXISTS case_scope TEXT NOT NULL DEFAULT 'Person'
    CHECK (case_scope IN ('Person', 'Service')),
  ADD COLUMN IF NOT EXISTS affected_person_ids UUID[] NOT NULL DEFAULT '{}',
  -- Older incidents predate explicit scope confirmation; false means "scope unconfirmed" per the
  -- brief ("For older records with unclear scope, show scope unconfirmed ... until reviewed").
  ADD COLUMN IF NOT EXISTS scope_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  -- Case lead: distinct concept from `assigned_to` (incident case ownership) in the brief, but
  -- reusing a second owner column would fork a single "who owns this" fact in two places with no
  -- way to keep them consistent. assigned_to already serves exactly the role the brief calls
  -- "case lead" (shown in Case Detail's "at a glance", set on Open Case, changed via Reassign) —
  -- case_lead_id is therefore kept only as an explicit alias column the Open Case form writes to,
  -- always kept equal to assigned_to by the service layer, so existing code that reads
  -- assigned_to keeps working unchanged.
  ADD COLUMN IF NOT EXISTS case_lead_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS first_review_date DATE,
  -- Complex Ongoing Concern fields (Open Case §4).
  ADD COLUMN IF NOT EXISTS when_first_known_date DATE,
  ADD COLUMN IF NOT EXISTS case_management_reason TEXT,
  ADD COLUMN IF NOT EXISTS current_risks_text TEXT,
  ADD COLUMN IF NOT EXISTS what_tried_text TEXT,
  -- External follow-up (professionals' discussion / referral), tracked on the case, separate
  -- from the review's own internal due date per the brief: "the next external contact date
  -- separately from the next internal review date".
  ADD COLUMN IF NOT EXISTS external_outcome_status TEXT,
  ADD COLUMN IF NOT EXISTS external_contact_date DATE,
  ADD COLUMN IF NOT EXISTS follow_up_owner_id UUID REFERENCES users(id);

-- Case Review (incident_reviews, migration 216) additions: the Case Review PDF's sections that
-- the existing review draft fields (facts/impact/warning_signs/contributing_factors/
-- evidence_gaps/timeliness_notes/response_evaluation/effectiveness_*) do not already cover —
-- internal-investigation-specific fields, progress-since-previous-review, and the
-- professionals'-discussion/meeting-referral details that belong to one specific review round
-- (as opposed to the case-level external_contact_date/follow_up_owner_id above, which persist
-- across rounds).
ALTER TABLE incident_reviews
  ADD COLUMN IF NOT EXISTS investigation_remit TEXT,
  ADD COLUMN IF NOT EXISTS checks_undertaken TEXT,
  ADD COLUMN IF NOT EXISTS investigation_findings TEXT,
  ADD COLUMN IF NOT EXISTS progress_direction TEXT
    CHECK (progress_direction IS NULL OR progress_direction IN ('Improving', 'Stable', 'Deteriorating', 'Unclear')),
  ADD COLUMN IF NOT EXISTS person_views TEXT,
  ADD COLUMN IF NOT EXISTS meeting_referral_details TEXT,
  ADD COLUMN IF NOT EXISTS latest_instructions TEXT;

-- incidents is a real table, not a view (unlike escalations/canonical_escalation_state_v), so no
-- dependent-view-chain rebuild is required for the columns added above — confirmed by grepping
-- for "FROM incidents" / "i.*" across migrations; no canonical_*_v view selects i.* from it.
