-- P0 (pilot application corrections, Rev 2): the contact endpoint sent one internal email only,
-- ignored sent:false and returned success regardless. No durable record existed, so a failed send
-- (SMTP auth failure, credential rotation, etc.) silently lost the application. This creates a
-- durable record saved BEFORE any email is attempted, plus an outbox of notification attempts
-- (internal + applicant acknowledgement) tracked independently of each other and of the record.

CREATE TABLE IF NOT EXISTS pilot_applications (
  id uuid PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  organisation text,
  role text,
  number_of_services_sites text,
  type_of_service text,
  preferred_contact_method text,
  message text,
  current_governance_challenge text,
  what_ordin_core_can_help_with text,
  consent_to_be_contacted boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'received',
  submitted_at timestamptz NOT NULL DEFAULT NOW(),
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pilot_application_notifications (
  id uuid PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES pilot_applications(id),
  kind text NOT NULL CHECK (kind IN ('internal', 'applicant_ack')),
  to_email text NOT NULL,
  subject text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS pilot_application_notifications_application_id
  ON pilot_application_notifications(application_id);
CREATE INDEX IF NOT EXISTS pilot_application_notifications_status
  ON pilot_application_notifications(status);
