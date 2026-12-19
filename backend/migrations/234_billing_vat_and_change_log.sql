-- Billing developer handoff v1, 16 Dec 2026: adds the VAT rate to the pricing config (shown as
-- its own invoice line) and an append-only audit trail of price-affecting changes ("Changes that
-- affected your price" on the Plan and billing screen). Carries forward the existing bands/terms
-- from version 2 (migration 227) unchanged -- this is additive, not a rate change.

INSERT INTO billing_pricing_config (version, effective_from, config)
SELECT 3, CURRENT_DATE,
  jsonb_set(config, '{terms,vatRatePct}', '20'::jsonb, true)
FROM billing_pricing_config WHERE version = 2
ON CONFLICT (version) DO NOTHING;

CREATE TABLE IF NOT EXISTS billing_change_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  entity_type VARCHAR(20) NOT NULL,   -- 'address' | 'branch' | 'grouping' | 'quote'
  entity_id UUID,
  field VARCHAR(60) NOT NULL,
  old_value TEXT,
  new_value TEXT,
  old_band VARCHAR(10),
  new_band VARCHAR(10),
  monthly_effect_pence INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','pending','approved','rejected')),
  requested_by UUID REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  effective_from DATE,
  config_version INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_billing_change_log_company ON billing_change_log(company_id, created_at DESC);
