-- Admin redesign (Dec 2026): job titles, staff site-assignment history, archive/reactivate for
-- staff and service users, and an organisation retention policy.
-- Records are never removed by this migration; history is kept when people move or leave.

-- 1. Staff accounts can be archived (left the organisation) as well as deactivated.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check
  CHECK (status IN ('active', 'inactive', 'pending', 'archived'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS archived_by uuid REFERENCES users(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS archive_reason text;

-- 2. Dated staff ↔ site assignments. user_houses stays the "current" table the rest of the
--    platform reads; this table keeps every assignment, including ended ones.
CREATE TABLE IF NOT EXISTS user_house_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  user_id uuid NOT NULL REFERENCES users(id),
  house_id uuid NOT NULL REFERENCES houses(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text,
  started_by uuid REFERENCES users(id),
  ended_by uuid REFERENCES users(id),
  CONSTRAINT user_house_assignments_dates_check CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX IF NOT EXISTS idx_uha_user ON user_house_assignments(user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_uha_house ON user_house_assignments(house_id, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_uha_open ON user_house_assignments(user_id, house_id) WHERE ended_at IS NULL;

-- Backfill an open assignment for every current allocation.
INSERT INTO user_house_assignments (company_id, user_id, house_id, started_at)
SELECT COALESCE(uh.company_id, h.company_id), uh.user_id, uh.house_id, COALESCE(uh.assigned_at, now())
  FROM user_houses uh
  JOIN houses h ON h.id = uh.house_id
 WHERE NOT EXISTS (
   SELECT 1 FROM user_house_assignments a
    WHERE a.user_id = uh.user_id AND a.house_id = uh.house_id AND a.ended_at IS NULL);

-- 3. Service users: who deactivated them, when and why.
ALTER TABLE service_users ADD COLUMN IF NOT EXISTS deactivated_at timestamptz;
ALTER TABLE service_users ADD COLUMN IF NOT EXISTS deactivated_by uuid REFERENCES users(id);
ALTER TABLE service_users ADD COLUMN IF NOT EXISTS deactivation_reason text;

-- 4. Organisation retention policy (default 5 years; the organisation picks the start point).
ALTER TABLE companies ADD COLUMN IF NOT EXISTS retention_years int NOT NULL DEFAULT 5;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS retention_start text NOT NULL DEFAULT 'archived_date';
ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_retention_check;
ALTER TABLE companies ADD CONSTRAINT companies_retention_check
  CHECK (retention_years BETWEEN 1 AND 50
     AND retention_start IN ('archived_date', 'last_activity', 'end_of_service'));
