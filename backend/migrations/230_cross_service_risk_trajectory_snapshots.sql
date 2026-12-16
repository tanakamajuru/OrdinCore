-- Read-only historical reporting projection; does not modify the risk register.
CREATE TABLE cross_service_risk_trajectory_snapshots (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  snapshot_date date NOT NULL,
  captured_at timestamptz NOT NULL,
  services jsonb NOT NULL CHECK (jsonb_typeof(services) = 'array'),
  PRIMARY KEY (company_id, snapshot_date)
);
