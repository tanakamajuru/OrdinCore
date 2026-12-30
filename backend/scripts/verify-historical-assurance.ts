// One-off acceptance-test verification for the P2 "Historical assurance exports" brief
// (30 Dec 2026): carried-forward matters from before the requested period, missing/unsigned
// week labelling, and the new period-preview data shape.
// Run with: npx ts-node scripts/verify-historical-assurance.ts
import '../src/config/env';
import { query, getClient } from '../src/config/database';
import { weeklyReviewsService } from '../src/services/weeklyReviews.service';
import { createFindings } from '../src/services/riFindings';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

const PRIOR_WEEK = '2099-01-04';
const MISSING_WEEK = '2099-01-18';
const SIGNED_WEEK = '2099-01-25';

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  const director = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='DIRECTOR' AND status='active' LIMIT 1`, [companyId])).rows[0];
  const pair = (await query(
    `SELECT h.id AS house_id, h.name AS house_name, u.id AS rm_id
       FROM houses h JOIN users u ON u.company_id=h.company_id AND u.role='REGISTERED_MANAGER' AND u.status='active'
      WHERE h.company_id=$1
        AND (EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=h.id) OR h.manager_id=u.id OR u.can_view_all_houses)
      LIMIT 1`,
    [companyId],
  )).rows[0];
  assert(director && pair, 'found a director and an RM eligible for a house to test against');
  const house = { id: pair.house_id, name: pair.house_name };

  // Clean up any leftovers from a previous failed/partial run.
  for (const wk of [PRIOR_WEEK, MISSING_WEEK, SIGNED_WEEK]) {
    await query(`DELETE FROM ri_finding_events WHERE finding_id IN (SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2))`, [companyId, wk]);
    await query(`DELETE FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2)`, [companyId, wk]);
    await query(`DELETE FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2`, [companyId, wk]);
  }

  const dueDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  async function makeSignedWeek(week: string, questionTag: string) {
    const client = await getClient();
    let signoffId: string;
    try {
      await client.query('BEGIN');
      const sign = (await client.query(
        `INSERT INTO provider_review_signoffs(company_id, week_ending, position, acknowledged_by)
         VALUES ($1, $2, 'Assured with actions', $3) RETURNING *`,
        [companyId, week, director.id],
      )).rows[0];
      signoffId = sign.id;
      await createFindings(
        client, companyId, director.id, sign,
        [{ house_id: house.id, house: house.name, review_id: null }],
        { items: [{ kind: 'Request', house_id: house.id, director_id: director.id, owner_id: pair.rm_id, question: questionTag, expected: 'TEST evidence', due: dueDate }] },
        'Assured',
        'DIRECTOR',
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return signoffId!;
  }

  // Prior week: signed and has an OPEN finding, but lies BEFORE the requested export range.
  await makeSignedWeek(PRIOR_WEEK, 'TEST carried-forward concern (prior week)');
  // Signed week inside the requested range, with its own finding.
  await makeSignedWeek(SIGNED_WEEK, 'TEST in-range concern');
  // MISSING_WEEK deliberately has no signoff at all.

  const result = await weeklyReviewsService.getConsolidatedSignoffs(companyId, SIGNED_WEEK, 2);
  assert(result.weeks.length === 2, 'returned exactly the requested number of weeks');
  const missing = result.weeks.find((w: any) => w.week_ending === MISSING_WEEK);
  const signed = result.weeks.find((w: any) => w.week_ending === SIGNED_WEEK);
  assert(missing && missing.signed === false, 'the week with no signoff is labelled unsigned/missing, not silently skipped');
  assert(signed && signed.signed === true, 'the week with a real signoff is labelled signed');
  assert(signed.related_matters?.some((m: any) => m.question === 'TEST in-range concern'), 'the in-range week carries its own matter');
  assert(!signed.related_matters?.some((m: any) => m.question?.includes('prior week')), 'the in-range week does NOT also list the prior week\'s matter (no duplication)');

  assert(result.carried_forward?.some((m: any) => m.question === 'TEST carried-forward concern (prior week)' && m.origin_week_ending === PRIOR_WEEK),
    'the still-open matter raised BEFORE the requested period is surfaced once as carried-forward, labelled with its real origin week');
  assert(!!result.carried_forward_as_of, 'carried-forward matters carry an as-of generation timestamp, not a recalculated rating');

  // Cleanup
  for (const wk of [PRIOR_WEEK, MISSING_WEEK, SIGNED_WEEK]) {
    await query(`DELETE FROM ri_finding_events WHERE finding_id IN (SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2))`, [companyId, wk]);
    await query(`DELETE FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2)`, [companyId, wk]);
    await query(`DELETE FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2`, [companyId, wk]);
  }
  console.log('Cleaned up test data.\n\nAll checks passed.');
}

main().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
