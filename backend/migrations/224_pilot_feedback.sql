-- Pilot weekly feedback surveys (5 Dec 2026 brief: "OrdinCore Pilot Weekly Surveys — Review and
-- Revised 3-Minute Surveys"). A 6-week pilot asks each participant a ~3-minute survey once per
-- pilot week: 4 fixed core questions (same IDs every week, so the inbox can chart a 6-week trend),
-- 2-3 role-and-week questions, and one optional comment. Question wording lives in
-- backend/src/config/pilotSurveys.v1.json, not here.

-- Which pilot is running for a company, and therefore "which pilot week is it?".
CREATE TABLE IF NOT EXISTS pilot_programmes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL DEFAULT 'Pilot',
  start_date date NOT NULL,
  weeks int NOT NULL DEFAULT 6 CHECK (weeks BETWEEN 1 AND 52),
  survey_version text NOT NULL DEFAULT 'v1',
  active boolean NOT NULL DEFAULT true,
  -- Data protection (brief §8): responses are deleted after this date (default: 12 months after
  -- the pilot ends). Enforced by the purge in pilotFeedback.service (purgeExpired).
  delete_responses_after date,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- At most one active pilot per company.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_programmes_one_active
  ON pilot_programmes(company_id) WHERE active;

-- Only these users see the survey.
CREATE TABLE IF NOT EXISTS pilot_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  programme_id uuid NOT NULL REFERENCES pilot_programmes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text,  -- informational; the survey shown follows the user's ACTIVE role
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (programme_id, user_id)
);

-- One response per user, per role, per pilot week. The unique key is what stops a double tap or a
-- retried submission creating a second record (INSERT ... ON CONFLICT DO NOTHING).
CREATE TABLE IF NOT EXISTS pilot_feedback_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  programme_id uuid NOT NULL REFERENCES pilot_programmes(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL,
  pilot_week int NOT NULL,
  answers jsonb NOT NULL,
  survey_version text NOT NULL,
  -- Denormalised from answers.core_problems so the inbox can put serious faults at the top.
  flagged boolean NOT NULL DEFAULT false,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (programme_id, user_id, role, pilot_week)
);
CREATE INDEX IF NOT EXISTS idx_pilot_feedback_responses_inbox
  ON pilot_feedback_responses(programme_id, pilot_week, role);

-- Participation log (shown / remind_later / submitted) — response rate per role per week is itself
-- a launch signal, and remind_later count caps the pop-up at two.
CREATE TABLE IF NOT EXISTS pilot_feedback_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  programme_id uuid NOT NULL REFERENCES pilot_programmes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL,
  pilot_week int NOT NULL,
  event text NOT NULL CHECK (event IN ('shown','remind_later','submitted')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pilot_feedback_events_lookup
  ON pilot_feedback_events(programme_id, user_id, pilot_week, event);
