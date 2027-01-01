-- G06: recurrence was always "every N days" (frequency_days), which drifts for genuinely
-- calendar-based cycles -- "monthly" on the 31st, or "quarterly", do not land on a fixed day
-- count. Adds a provider-configured unit alongside the existing interval; every existing
-- schedule is backfilled as 'days' so its behaviour is unchanged.

ALTER TABLE governance_schedules
  ADD COLUMN IF NOT EXISTS recurrence_unit text NOT NULL DEFAULT 'days'
    CHECK (recurrence_unit IN ('days', 'weeks', 'months', 'quarters')),
  ADD COLUMN IF NOT EXISTS recurrence_interval integer;

UPDATE governance_schedules SET recurrence_interval = frequency_days WHERE recurrence_interval IS NULL;

ALTER TABLE governance_schedules ALTER COLUMN recurrence_interval SET NOT NULL;

-- A calendar-based schedule (weeks/months/quarters) has no fixed day count, so frequency_days is
-- left null for it going forward; recurrence_unit/recurrence_interval is now the authoritative pair.
ALTER TABLE governance_schedules ALTER COLUMN frequency_days DROP NOT NULL;
ALTER TABLE governance_schedules DROP CONSTRAINT IF EXISTS governance_schedules_frequency_days_check;
ALTER TABLE governance_schedules ADD CONSTRAINT governance_schedules_frequency_days_check
  CHECK (frequency_days IS NULL OR frequency_days > 0);
