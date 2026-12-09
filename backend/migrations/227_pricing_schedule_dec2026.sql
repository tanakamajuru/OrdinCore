-- Pricing Schedule revision, 8 Dec 2026 (OrdinCore Pricing Schedule — Proposed Revision).
-- Homecare is unchanged from the 22 Oct 2026 schedule (migration 199). Supported living moves
-- to six simple capacity bands (new lower Band A/B for 1-2 and 3-4 people) and drops the
-- per-site activation-order discount entirely -- "every address pays its band price, however
-- many addresses a provider has." Adds the new cross-cutting terms (combined-service discount,
-- founding-customer rate) as data the pricing engine reads, not hard-coded.

INSERT INTO billing_pricing_config (version, effective_from, config)
VALUES (2, CURRENT_DATE, '{
  "supportedLiving": {
    "capacityBands": [
      {"maxCapacity": 2,  "monthlyPrice": 50},
      {"maxCapacity": 4,  "monthlyPrice": 75},
      {"maxCapacity": 6,  "monthlyPrice": 100},
      {"maxCapacity": 10, "monthlyPrice": 125},
      {"maxCapacity": 15, "monthlyPrice": 150}
    ],
    "siteDiscountTiers": [
      {"maxPosition": 999999, "discount": 0.00}
    ]
  },
  "homecare": {
    "minimumCharge": 100,
    "firstBandLimit": 25,
    "marginalRates": [
      {"fromClient": 26,  "toClient": 50,  "rate": 2.00},
      {"fromClient": 51,  "toClient": 200, "rate": 1.50},
      {"fromClient": 201, "toClient": 300, "rate": 1.25}
    ],
    "additionalBranchFee": 25,
    "quotationAboveClients": 300
  },
  "terms": {
    "combinedServiceDiscount": 0.10,
    "pilotDiscount": 0.50,
    "foundingCustomerDiscount": 0.15,
    "foundingCustomerMonths": 3,
    "annualPrepaymentMonths": 10
  }
}'::jsonb)
ON CONFLICT (version) DO NOTHING;

-- Tracks the 3-month founding-customer window after a pilot provider converts to paid
-- (set alongside is_pilot being switched off). NULL means no founding-customer rate applies.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS founding_rate_expires_at DATE;

-- Lets a provider choose to prepay 12 months at the price of 10, instead of paying monthly.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(10) NOT NULL DEFAULT 'month'
  CHECK (billing_interval IN ('month', 'year'));
