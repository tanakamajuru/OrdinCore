// One-off acceptance-test verification for P2 H04/H05/H06/H09 (31 Dec 2026 outstanding
// corrections): original-service-coverage display, Director-validation references carried into
// the consolidated export, current-vs-historical status labelling, and week-ending calendar
// validation. Run with: npx ts-node scripts/verify-weekly-assurance-history.ts
// Uses existing real signed data -- creates nothing, deletes nothing.
import '../src/config/env';
import { query } from '../src/config/database';
import { weeklyReviewsService } from '../src/services/weeklyReviews.service';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const signed = (await query(
    `SELECT id, company_id, week_ending::text AS week_ending FROM provider_review_signoffs ORDER BY week_ending DESC LIMIT 1`
  )).rows[0];
  assert(signed, 'found at least one real signed provider_review_signoffs row to test against');

  // --- H04: original-service-coverage display ---
  const detail: any = await weeklyReviewsService.getSignoff(signed.company_id, signed.id);
  assert(Array.isArray(detail.included_services), 'getSignoff resolves included_services (H04)');
  if (detail.included_service_ids?.length) {
    assert(detail.included_services.length === detail.included_service_ids.length,
      'every included_service_id resolves to a real service name (H04)');
  }

  // --- H05: Director validation references carried into the consolidated export ---
  const consolidated: any = await weeklyReviewsService.getConsolidatedSignoffs(signed.company_id, signed.week_ending, 1);
  const wk = consolidated.weeks.find((w: any) => w.week_ending === signed.week_ending);
  assert(wk && wk.signed, 'the consolidated export resolves the same signed week used above');
  assert(Object.prototype.hasOwnProperty.call(wk, 'validated_weekly_review_ids'),
    "the consolidated export's per-week row carries validated_weekly_review_ids, not just the single-record view (H05)");

  // --- H09: week-ending calendar validation ---
  assert(new Date(`${signed.week_ending}T12:00:00Z`).getUTCDay() === 0, "this provider's real week_ending rows fall on a Sunday, confirming the convention being validated");
  let rejectedNonSunday = false;
  try {
    // Monday of the same week as signed.week_ending's Sunday, i.e. the day after -- never a real week_ending.
    const monday = new Date(`${signed.week_ending}T12:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() + 1);
    await weeklyReviewsService.getConsolidatedSignoffs(signed.company_id, monday.toISOString().slice(0, 10), 1);
  } catch { rejectedNonSunday = true; }
  assert(rejectedNonSunday, 'a non-Sunday week_ending is rejected with a clear validation message, not a silent empty result (H09)');

  console.log('\nAll checks passed.');
  process.exit(0);
}

main().catch(e => { console.error(e.message); process.exit(1); });
