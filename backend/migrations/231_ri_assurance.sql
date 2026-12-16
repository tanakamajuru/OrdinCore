CREATE TABLE ri_findings (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES companies(id),
 signoff_id uuid NOT NULL REFERENCES provider_review_signoffs(id),
 house_id uuid REFERENCES houses(id),
 review_id uuid REFERENCES weekly_reviews(id),
 director_id uuid NOT NULL REFERENCES users(id),
 owner_id uuid REFERENCES users(id),
 kind text NOT NULL CHECK(kind IN ('Request','Recognition','Learning')),
 question text NOT NULL,
 expected text NOT NULL,
 due date,
 escalation_id uuid REFERENCES escalations(id),
 action_id uuid REFERENCES risk_actions(id),
 learning_id uuid REFERENCES learning_records(id),
 stage text NOT NULL CHECK(stage IN ('Response','Director review','RI review','Accepted','Brief review','Published','Withheld')),
 published_text text,
 version integer NOT NULL DEFAULT 0,
 CHECK ((kind='Request' AND due IS NOT NULL) OR (kind<>'Request' AND house_id IS NOT NULL)),
 CHECK ((stage='Published')=(published_text IS NOT NULL))
);
CREATE INDEX ri_findings_scope ON ri_findings(company_id,house_id,stage);
CREATE TABLE ri_finding_events (
 finding_id uuid NOT NULL REFERENCES ri_findings(id),
 version integer NOT NULL,
 actor uuid NOT NULL REFERENCES users(id),
 capacity text NOT NULL,
 decision text NOT NULL,
 note text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 snapshot jsonb NOT NULL,
 PRIMARY KEY(finding_id,version)
);
