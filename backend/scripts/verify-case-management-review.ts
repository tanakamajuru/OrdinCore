// One-off acceptance-test verification for the Case Management Review directive (Stage A backend
// P0 fixes, merged 18 Dec 2026, re-verified this session). Run with:
//   npx ts-node scripts/verify-case-management-review.ts
// Creates its own throwaway incident and cleans it up at the end.
import '../src/config/env';
import { query } from '../src/config/database';
import { incidentsService } from '../src/services/incidents.service';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  const house = (await query(`SELECT id FROM houses WHERE company_id=$1 LIMIT 1`, [companyId])).rows[0];
  const rm = (await query(`SELECT id FROM users WHERE company_id=$1 AND status='active' LIMIT 1`, [companyId])).rows[0];
  assert(house && rm, 'found a house and a user to test against');

  // Clean up any leftovers from a previous partial run.
  await query(`DELETE FROM incident_events WHERE incident_id IN (SELECT id FROM incidents WHERE title='TEST verify-case-management-review')`);
  await query(`DELETE FROM incidents WHERE title='TEST verify-case-management-review'`);

  const incident = await incidentsService.create(companyId, rm.id, {
    house_id: house.id, title: 'TEST verify-case-management-review',
    description: 'Throwaway incident for acceptance verification.', severity: 'Low',
    occurred_at: new Date(),
  });
  assert(incident?.id, 'incident created');
  assert(incident.status !== 'Resolved', 'new incident does not start resolved');

  // --- defect #2: generic PATCH may never set status=Resolved ---
  let blockedGenericResolve = false;
  try {
    await incidentsService.update(incident.id, companyId, { status: 'Resolved' });
  } catch (e: any) {
    blockedGenericResolve = /case review.*Decision step|resolution requires a signed review/i.test(e.message || '');
  }
  assert(blockedGenericResolve, 'generic PATCH cannot resolve a case directly (defect #2)');

  // --- defect #2/#3: resolveIncident() is gated by resolutionEligibility() ---
  const eligibility = await incidentsService.getResolutionEligibility(incident.id, companyId);
  assert(eligibility && Array.isArray(eligibility.blockers), 'resolution eligibility check returns a blocker list');
  assert(!eligibility.eligible, 'a brand-new incident with no signed review is NOT resolution-eligible');

  let blockedDirectResolve = false;
  try {
    await incidentsService.resolveIncident(incident.id, companyId, rm.id, 'Test: attempted resolve with no review');
  } catch (e: any) {
    blockedDirectResolve = /not ready for resolution/i.test(e.message || '');
  }
  assert(blockedDirectResolve, 'resolveIncident() refuses to terminate a case with no signed review (defect #2/#3)');

  // Re-fetch to confirm it genuinely was not resolved despite the attempt.
  const stillOpen = await incidentsService.findById(incident.id, companyId);
  assert(stillOpen.status !== 'Resolved', 'incident status unchanged after the blocked resolve attempt');

  // --- defect #4: detectPatterns() should not flip "recurring" on unrelated company-wide noise,
  // and must report patterns_unavailable (not a silent false-empty) if the lookup itself fails ---
  const patterns = await incidentsService.detectPatterns(companyId, {
    house_id: house.id, persons_involved: [{ name: 'TEST Nonexistent Person', type: 'client' }],
    occurred_at: new Date().toISOString(),
  });
  assert(patterns && typeof patterns === 'object', 'detectPatterns() returns a result object');
  assert(patterns.patterns_unavailable !== true, 'pattern lookup for a normal case does not report itself unavailable');
  assert(patterns.recurring !== true, 'a person with no prior history is not flagged recurring off unrelated company-wide signals (defect #4)');

  // --- cleanup ---
  await query(`DELETE FROM incident_events WHERE incident_id=$1`, [incident.id]);
  await query(`DELETE FROM incidents WHERE id=$1`, [incident.id]);
  console.log('Cleaned up test data.');
  console.log('\nAll checks passed.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
