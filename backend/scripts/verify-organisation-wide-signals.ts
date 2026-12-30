// One-off acceptance-test verification for the Organisation-Wide Signal brief (merged as
// fcae1162, 30 Dec 2026). Run with:
//   npx ts-node scripts/verify-organisation-wide-signals.ts
// Creates its own throwaway pulses and cleans up at the end.
import '../src/config/env';
import { query } from '../src/config/database';
import { pulseService } from '../src/services/pulse.service';
import { pulsesRepo } from '../src/repositories/pulses.repo';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  const house = (await query(`SELECT id, sector FROM houses WHERE company_id=$1 LIMIT 1`, [companyId])).rows[0];
  const rm = (await query(`SELECT id FROM users WHERE company_id=$1 AND status='active' LIMIT 1`, [companyId])).rows[0];
  assert(house && rm, 'found a house and a user to test against');

  const marker = `TEST verify-org-signal ${Date.now()}`;

  const label = (await query(
    `SELECT sl.signal_label, sl.domain_name FROM signal_library sl
      WHERE sl.sector=$1 AND sl.is_active=true AND sl.domain_name ILIKE '%Safeguard%' LIMIT 1`,
    [house.sector]
  )).rows[0];
  assert(label?.signal_label, 'found a real signal-library entry to use for the test signal');

  // --- scope=ORGANISATION: no house, exactly one record, domain resolved without a specific house ---
  const orgPulse = await pulseService.createPulse(companyId, rm.id, {
    scope: 'ORGANISATION', description: marker, governance_domain: label.domain_name,
    signal_label: label.signal_label, signal_type: 'Safeguarding', severity: 'Low',
  } as any);
  assert(orgPulse?.id, 'organisation-wide signal created');
  assert(!orgPulse.house_id, 'organisation-wide signal has no house_id');
  assert(orgPulse.scope === 'ORGANISATION', 'scope stored as ORGANISATION');

  const dupCount = (await query(
    `SELECT COUNT(*)::int AS n FROM governance_pulses WHERE company_id=$1 AND description=$2`,
    [companyId, marker]
  )).rows[0].n;
  assert(dupCount === 1, `exactly one record exists for this organisation-wide signal (found ${dupCount})`);

  // --- scope=SERVICE still requires a house (constraint + app-level check both enforce it) ---
  let serviceRequiresHouse = false;
  try {
    await pulseService.createPulse(companyId, rm.id, {
      scope: 'SERVICE', description: `${marker} (should fail)`, governance_domain: label.domain_name,
      signal_label: label.signal_label,
    } as any);
  } catch (e: any) {
    serviceRequiresHouse = /service is required/i.test(e.message || '');
  }
  assert(serviceRequiresHouse, 'a SERVICE-scoped signal without a house is rejected');

  // --- the safeguarding-during-absence check does not apply to a house-less org-wide signal ---
  const absenceEvents = (await query(
    `SELECT COUNT(*)::int AS n FROM threshold_events WHERE pulse_id=$1 AND rule_name='Safeguarding During Absence'`,
    [orgPulse.id]
  )).rows[0].n;
  assert(absenceEvents === 0, "an organisation-wide safeguarding signal does not trigger the per-house RM-absence check (it has no house to check)");

  // --- findAll() left join: the organisation-wide signal is NOT dropped from the list ---
  const list = await pulsesRepo.findAll(companyId, {}, 200, 0);
  const rows = Array.isArray(list) ? list : (list as any)?.rows || [];
  const found = rows.find((r: any) => r.id === orgPulse.id);
  assert(!!found, 'organisation-wide signal appears in findAll() (left join, not dropped by an inner join to houses)');

  // --- cleanup ---
  await query(`DELETE FROM threshold_events WHERE pulse_id=$1`, [orgPulse.id]);
  await query(`DELETE FROM governance_pulses WHERE company_id=$1 AND description LIKE $2`, [companyId, `${marker}%`]);
  console.log('Cleaned up test data.');
  console.log('\nAll checks passed.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
