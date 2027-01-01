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
import { canonicalGovernanceActionService } from '../src/services/canonicalGovernanceAction.service';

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

  // A14/A15: an RM who is actually eligible() for the SAME house, distinct from rmOwner -- the
  // "different RM" used elsewhere isn't necessarily house-eligible, but Delegate Supporting
  // Action's target must pass the same eligible() house check as any other delegate/owner.
  const delegatePair = (await query(
    `SELECT u.id AS rm_id
       FROM houses h JOIN users u ON u.company_id=h.company_id AND u.role='REGISTERED_MANAGER' AND u.status='active'
      WHERE h.company_id=$1 AND h.id=$2 AND u.id<>$3
        AND (EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=h.id) OR h.manager_id=u.id OR u.can_view_all_houses)
      LIMIT 1`,
    [companyId, house!.id, rmOwner!.id],
  )).rows[0];

  // Clean up any leftovers from a previous failed/partial run. ri_findings.supporting_action_id
  // and risk_actions.ri_finding_id are a circular FK pair -- null one side before deleting either.
  const WEEK = '2099-01-04';
  await query(`UPDATE ri_findings SET supporting_action_id=NULL WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2)`, [companyId, WEEK]);
  await query(`DELETE FROM risk_actions WHERE ri_finding_id IN (SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2))`, [companyId, WEEK]);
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

    // A11 (31 Dec 2026 outstanding corrections): create TWO Request findings in the SAME sign-off,
    // same director AND same owner for both -- notifications must be sent per matter, not
    // deduplicated per recipient across the whole sign-off.
    const dueDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    await createFindings(
      client, companyId, director.id, sign,
      [{ house_id: house!.id, house: house!.name, review_id: null }],
      { items: [
        { kind: 'Request', house_id: house!.id, director_id: director.id, owner_id: rmOwner!.id, question: 'TEST verify-outstanding-assurance concern A', expected: 'TEST evidence A', due: dueDate },
        { kind: 'Request', house_id: house!.id, director_id: director.id, owner_id: rmOwner!.id, question: 'TEST verify-outstanding-assurance concern B', expected: 'TEST evidence B', due: dueDate },
      ] },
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

  const allFindings = (await query(
    `SELECT id FROM ri_findings WHERE signoff_id IN (SELECT id FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2) ORDER BY id`,
    [companyId, WEEK],
  )).rows;
  assert(allFindings.length === 2, `both findings created (found ${allFindings.length})`);
  const finding = allFindings[0];

  const directorNotifCount = (await query(
    `SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND data->>'finding_id' IN ($2,$3)`,
    [director.id, allFindings[0].id, allFindings[1].id],
  )).rows[0].n;
  assert(directorNotifCount === 2, `the director gets one notification PER MATTER, not deduplicated across the sign-off (found ${directorNotifCount}, A11)`);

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

  // --- A03/A04: a progress update is durably visible on the finding, and Acknowledge Update is
  // only offered (and only clears) when one is genuinely pending ---
  let current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  const ownerViewBefore: any = await listFindings(({ query } as any), ownerUser);
  let choicesBefore: any = ownerViewBefore.rows.find((r: any) => r.id === finding.id);
  assert(!choicesBefore.choices.includes('Acknowledge Update'), 'Acknowledge Update is NOT offered before any update is recorded (A04)');

  await changeFinding(({ query } as any), ownerUser, finding.id, { decision: 'Record Progress Update', note: 'TEST progress note', version: current.version });
  const afterUpdate = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterUpdate.pending_update_by === rmOwner!.id && afterUpdate.pending_update_note === 'TEST progress note', 'the pending update is durably persisted on the finding (A03)');

  const directorView: any = await listFindings(({ query } as any), { company_id: companyId, user_id: director.id, role: 'DIRECTOR', assigned_house_ids: [] });
  const directorRow: any = directorView.rows.find((r: any) => r.id === finding.id);
  assert(directorRow.choices.includes('Acknowledge Update'), 'Acknowledge Update IS offered once an update is genuinely pending (A04)');

  await changeFinding(({ query } as any), { company_id: companyId, user_id: director.id, role: 'DIRECTOR', assigned_house_ids: [] }, finding.id, { decision: 'Acknowledge Update', note: 'Noted', version: afterUpdate.version });
  const afterAck = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterAck.pending_update_at === null, 'acknowledging clears the pending flag');
  assert(afterAck.acknowledged_update_by === rmOwner!.id && afterAck.acknowledged_update_note === 'TEST progress note' && afterAck.acknowledged_update_recipient === director.id,
    'the acknowledgement persists exactly which update (who raised it, its note) and who acknowledged it (A04)');
  assert(afterAck.stage === 'Response', 'acknowledging receipt does not advance the stage');

  // --- A06: Approve/Decline Extension only offered once a real extension has been requested, and
  // approval uses the REQUESTED date, not an arbitrary one ---
  const beforeExtView: any = await listFindings(({ query } as any), { company_id: companyId, user_id: director.id, role: 'DIRECTOR', assigned_house_ids: [] });
  const beforeExt: any = beforeExtView.rows.find((r: any) => r.id === finding.id);
  assert(!beforeExt.choices.includes('Approve Extension') && !beforeExt.choices.includes('Decline Extension'), 'Approve/Decline Extension are NOT offered before any extension is requested (A06)');

  const requestedDue = new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10);
  await changeFinding(({ query } as any), ownerUser, finding.id, { decision: 'Request Deadline Extension', note: 'TEST need more time', due: requestedDue, version: afterAck.version });
  const afterExtReq = (await query(`SELECT *, pending_extension_requested_due::text AS pending_extension_requested_due FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterExtReq.pending_extension_requested_due === requestedDue, 'the requested date is durably persisted (A06)');

  const afterExtReqFullView: any = await listFindings(({ query } as any), { company_id: companyId, user_id: director.id, role: 'DIRECTOR', assigned_house_ids: [] });
  const afterExtReqView: any = afterExtReqFullView.rows.find((r: any) => r.id === finding.id);
  assert(afterExtReqView.choices.includes('Approve Extension') && afterExtReqView.choices.includes('Decline Extension'), 'Approve/Decline Extension ARE offered once a real extension is pending (A06)');

  // Attempt to "approve" with a DIFFERENT date than requested -- the backend must ignore it and use
  // the genuinely requested date, never whatever the client happens to send.
  const bogusDue = new Date(Date.now() + 999 * 86400000).toISOString().slice(0, 10);
  await changeFinding(({ query } as any), { company_id: companyId, user_id: director.id, role: 'DIRECTOR', assigned_house_ids: [] }, finding.id, { decision: 'Approve Extension', note: 'TEST approved', due: bogusDue, version: afterExtReq.version });
  const afterApprove = (await query(`SELECT *, due::text AS due FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterApprove.due === requestedDue, `approval used the genuinely requested date, not the client-sent one (A06; got ${afterApprove.due})`);
  assert(afterApprove.pending_extension_by === null, 'the pending extension is cleared after approval');

  // --- A12: Acknowledge Receipt is a one-time, explicit confirmation of the assignment itself ---
  const beforeReceiptView: any = await listFindings(({ query } as any), ownerUser);
  const beforeReceipt: any = beforeReceiptView.rows.find((r: any) => r.id === finding.id);
  assert(beforeReceipt.choices.includes('Acknowledge Receipt'), 'Acknowledge Receipt is offered before it has been acknowledged (A12)');
  current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  await changeFinding(({ query } as any), ownerUser, finding.id, { decision: 'Acknowledge Receipt', note: 'Received', version: current.version });
  const afterReceipt = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterReceipt.receipt_acknowledged_by === rmOwner!.id && !!afterReceipt.receipt_acknowledged_at, 'receipt acknowledgement is durably persisted with who and when (A12)');
  const afterReceiptView: any = await listFindings(({ query } as any), ownerUser);
  const afterReceiptRow: any = afterReceiptView.rows.find((r: any) => r.id === finding.id);
  assert(!afterReceiptRow.choices.includes('Acknowledge Receipt'), 'Acknowledge Receipt is no longer offered once already acknowledged (A12)');
  assert(afterReceipt.stage === 'Response', 'acknowledging receipt does not advance the stage');

  // --- A14/A15: Delegate Supporting Action spins off a linked task without transferring the
  // finding's own ownership, and completing that task reports back onto the finding ---
  assert(!!delegatePair, 'found a second RM actually eligible for the same house, to test delegation against');
  const beforeDelegateView: any = await listFindings(({ query } as any), ownerUser);
  const beforeDelegate: any = beforeDelegateView.rows.find((r: any) => r.id === finding.id);
  assert(beforeDelegate.choices.includes('Delegate Supporting Action'), 'Delegate Supporting Action is offered (A14)');
  const supportingDue = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  await changeFinding(({ query } as any), ownerUser, finding.id, {
    decision: 'Delegate Supporting Action', note: 'TEST gather the missing evidence',
    person: delegatePair.rm_id, due: supportingDue, version: current.version,
  });
  const afterDelegate = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(!!afterDelegate.supporting_action_id && afterDelegate.supporting_action_delegated_to === delegatePair.rm_id,
    'the supporting task and its delegate are durably persisted (A14)');
  assert(afterDelegate.owner_id === rmOwner!.id && afterDelegate.stage === 'Response',
    'delegating a supporting action does not transfer the finding itself (A14/A15, unlike Delegate)');
  const delegatedTask = (await query(`SELECT * FROM risk_actions WHERE id=$1`, [afterDelegate.supporting_action_id])).rows[0];
  assert(delegatedTask.assigned_to === delegatePair.rm_id && delegatedTask.ri_finding_id === finding.id,
    'the supporting task is a real risk_actions row linked back to the finding (A14)');
  const duringDelegateView: any = await listFindings(({ query } as any), ownerUser);
  const duringDelegate: any = duringDelegateView.rows.find((r: any) => r.id === finding.id);
  assert(!duringDelegate.choices.includes('Delegate Supporting Action'), 'Delegate Supporting Action is not offered again while one is still outstanding (A14)');

  // Completing the supporting task (the normal Action Tracker/My Work completion path) should
  // report back onto the finding -- the return flow, A15.
  await canonicalGovernanceActionService.complete({
    companyId, actionId: delegatedTask.id, completedBy: delegatePair.rm_id,
    completionNote: 'TEST evidence gathered', completionOutcome: 'No change',
    completionRationale: 'TEST evidence gathered',
  });
  const afterReturn = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(!!afterReturn.supporting_action_returned_at, 'completing the supporting task stamps the return onto the finding (A15)');
  const afterReturnView: any = await listFindings(({ query } as any), ownerUser);
  const afterReturnRow: any = afterReturnView.rows.find((r: any) => r.id === finding.id);
  assert(afterReturnRow.choices.includes('Delegate Supporting Action'), 'Delegate Supporting Action is offered again once the previous one has returned (A14)');

  // --- A05: Submit requires a factual outcome, evidence reference and explicit confirmation ---
  current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  let submitRejected = false;
  try {
    await changeFinding(({ query } as any), ownerUser, finding.id, { decision: 'Submit', note: 'TEST response evidence', version: current.version });
  } catch { submitRejected = true; }
  assert(submitRejected, 'Submit is rejected with no factual outcome/evidence reference/confirmation (A05)');

  // --- Submit transition, then verify history has no raw IDs and resolves names ---
  current = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  await changeFinding(({ query } as any), ownerUser, finding.id, {
    decision: 'Submit', note: 'TEST response evidence', version: current.version,
    outcome: 'TEST factual outcome', evidenceReference: 'TEST-EVIDENCE-REF', confirmed: true,
  });
  const afterSubmit = (await query(`SELECT * FROM ri_findings WHERE id=$1`, [finding.id])).rows[0];
  assert(afterSubmit.submission_outcome === 'TEST factual outcome' && afterSubmit.submission_evidence_reference === 'TEST-EVIDENCE-REF' && afterSubmit.submission_confirmed_by === rmOwner!.id,
    'the submitted outcome, evidence reference and confirming user are durably persisted (A05)');

  const after: any = await listFindings(({ query } as any), ownerUser);
  const row = after.rows.find((r: any) => r.id === finding.id);
  assert(row.stage === 'Director review', 'Submit moved the finding to Director review');
  assert(row.history.length >= 2, 'history retains both the Created and Submit events');
  const historyStr = JSON.stringify(row.history);
  assert(!new RegExp(director.id).test(historyStr) && !new RegExp(rmOwner!.id).test(historyStr), 'history contains no raw user IDs');
  assert(row.history.every((e: any) => typeof e.director === 'string' && e.director.trim().length > 0), 'every history entry resolves a real director name instead of a raw ID');

  // Cleanup
  await query(`UPDATE ri_findings SET supporting_action_id=NULL WHERE id IN ($1,$2)`, [allFindings[0].id, allFindings[1].id]);
  await query(`DELETE FROM risk_actions WHERE ri_finding_id IN ($1,$2)`, [allFindings[0].id, allFindings[1].id]);
  await query(`DELETE FROM notifications WHERE data->>'finding_id' IN ($1,$2)`, [allFindings[0].id, allFindings[1].id]);
  await query(`DELETE FROM ri_finding_events WHERE finding_id IN ($1,$2)`, [allFindings[0].id, allFindings[1].id]);
  await query(`DELETE FROM ri_findings WHERE id IN ($1,$2)`, [allFindings[0].id, allFindings[1].id]);
  await query(`DELETE FROM provider_review_signoffs WHERE company_id=$1 AND week_ending=$2`, [companyId, WEEK]);
  console.log('Cleaned up test data.\n\nAll checks passed.');
}

main().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
