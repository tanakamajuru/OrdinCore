// One-off acceptance-test verification for the P1 "Outstanding Assurance Matters" brief
// (30 Dec 2026): Robert's RM visibility (read-only service oversight, no owner-only "all
// clear"), event-linked notifications with exact-record navigation, and a history trail
// with no raw IDs.
// Run with: npx ts-node scripts/verify-outstanding-assurance.ts
// Creates a throwaway provider_review_signoffs row + ri_findings against an existing
// company/house/users and cleans them up at the end.
import '../src/config/env';
import { query, getClient } from '../src/config/database';
import { createFindings, listFindings, changeFinding } from '../src/services/riFindings';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  const director = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='DIRECTOR' AND status='active' LIMIT 1`, [companyId])).rows[0];
  // riFindings.ts's eligible() requires the RM to actually manage/be assigned to the house
  // (via user_houses or houses.manager_id) -- pick a real such pairing, not an arbitrary house.
  const pair = (await query(
    `SELECT h.id AS house_id, h.name AS house_name, u.id AS rm_id
       FROM houses h JOIN users u ON u.company_id=h.company_id AND u.role='REGISTERED_MANAGER' AND u.status='active'
      WHERE h.company_id=$1
        AND (EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=h.id) OR h.manager_id=u.id OR u.can_view_all_houses)
      LIMIT 1`,
    [companyId],
  )).rows[0];
  const house = pair ? { id: pair.house_id, name: pair.house_name } : null;
  const rmOwner = pair ? { id: pair.rm_id } : null;
  const rmOther = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='REGISTERED_MANAGER' AND status='active' AND id<>$2 LIMIT 1`, [companyId, rmOwner?.id || null])).rows[0];
  assert(house && director && rmOwner && rmOther, 'found a house, a director, an RM eligible for that house (Robert) and another RM (Robert + another owner)');
  const ownerUser = { company_id: companyId, user_id: rmOwner!.id, role: 'REGISTERED_MANAGER', assigned_house_ids: [house!.id] };
  const otherUser = { company_id: companyId, user_id: rmOther.id, role: 'REGISTERED_MANAGER', assigned_house_ids: [house!.id] };

  // Clean up any leftovers from a previous failed/partial run.
  const WEEK = '2099-01-04';
  await query(`DELETE FROM notifications WHERE data->>'finding_id' IN (SELECT id::text FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2))`, [companyId, WEEK]);
  await query(`DELETE FROM ri_finding_events WHERE finding_id IN (SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2))`, [companyId, WEEK]);
  await query(`DELETE FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2)`, [companyId, WEEK]);
  await query(`DELETE FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2`, [companyId, WEEK]);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const sign = (await client.query(
      `INSERT INTO provider_review_signoffs(company_id, week_ending, position, acknowledged_by)
       VALUES ($1, $2, 'Assured', $3) RETURNING *`,
      [companyId, WEEK, director.id],
    )).rows[0];

    // Create one Request finding owned by rmOwner, with a far-future due date (not overdue).
    const dueDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    await createFindings(
      client, companyId, director.id, sign,
      [{ house_id: house!.id, house: house!.name, review_id: null }],
      { items: [{ kind: 'Request', house_id: house!.id, director_id: director.id, owner_id: rmOwner!.id, question: 'TEST verify-outstanding-assurance concern', expected: 'TEST evidence', due: dueDate }] },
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

  const finding = (await query(
    `SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2) LIMIT 1`,
    [companyId, WEEK],
  )).rows[0];
  assert(finding?.id, 'finding created');

  // --- Robert's RM visibility: owner sees it in their own list; a different RM in the same
  // service sees it only in the read-only oversight list, never in their own actionable rows ---
  const ownerView: any = await listFindings(({ query } as any), ownerUser);
  assert(ownerView.rows.some((r: any) => r.id === finding.id), 'the assigned owner sees the finding in their own actionable list');

  const otherView: any = await listFindings(({ query } as any), otherUser);
  assert(!otherView.rows.some((r: any) => r.id === finding.id), 'a different RM in the same service does NOT see it in their own actionable list (not their owner_id)');
  assert(otherView.oversight?.some((o: any) => o.id === finding.id), 'a different RM in the same service DOES see it in the read-only oversight list (no owner-only all-clear)');
  const oversightEntry = otherView.oversight.find((o: any) => o.id === finding.id);
  assert(!('question' in oversightEntry) && !('expected' in oversightEntry) && !('history' in oversightEntry), 'the read-only oversight entry excludes confidential question/expected/history content');

  // --- Event-linked notifications: exact-record navigation, type reflects overdue vs update ---
  const notif = (await query(
    `SELECT * FROM notifications WHERE user_id=$1 AND data->>'finding_id'=$2 ORDER BY created_at DESC LIMIT 1`,
    [rmOwner!.id, finding.id],
  )).rows[0];
  assert(notif?.link === `/my-work?assuranceFocus=${finding.id}`, 'the notification links to the exact record, not a generic inbox');
  assert(notif.type === 'ri_assurance_update', 'a non-overdue creation notifies as a routine update, not an overdue alert');

  // --- Submit transition, then verify history has no raw IDs and resolves names ---
  const current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  await changeFinding(({ query } as any), ownerUser, finding.id, { decision: 'Submit', note: 'TEST response evidence', version: current.version });

  const after: any = await listFindings(({ query } as any), ownerUser);
  const row = after.rows.find((r: any) => r.id === finding.id);
  assert(row.stage === 'Director review', 'Submit moved the finding to Director review');
  assert(row.history.length >= 2, 'history retains both the Created and Submit events');
  const historyStr = JSON.stringify(row.history);
  assert(!new RegExp(director.id).test(historyStr) && !new RegExp(rmOwner!.id).test(historyStr), 'history contains no raw user IDs');
  assert(row.history.every((e: any) => typeof e.director === 'string' && e.director.trim().length > 0), 'every history entry resolves a real director name instead of a raw ID');

  // Cleanup
  await query(`DELETE FROM notifications WHERE data->>'finding_id'=$1`, [finding.id]);
  await query(`DELETE FROM ri_finding_events WHERE finding_id=$1`, [finding.id]);
  await query(`DELETE FROM ri_findings WHERE id=$1`, [finding.id]);
  await query(`DELETE FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2`, [companyId, WEEK]);
  console.log('Cleaned up test data.\n\nAll checks passed.');
}

main().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
