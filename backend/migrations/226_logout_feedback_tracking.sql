-- Logout feedback prompt ("Got a minute?") -- user-reported (7 Dec 2026): it kept reappearing
-- after the account had already submitted, because suppression was only ever tracked in
-- localStorage (per browser, not per account). Also: Skip could be used every single logout --
-- the user wants it mandatory once a Skip has already been used once (one free skip, then the
-- next logout requires an actual submission).
ALTER TABLE users ADD COLUMN IF NOT EXISTS logout_feedback_submitted_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS logout_feedback_skipped_at timestamptz;
