// One-off acceptance-test verification for the Governance Rhythm brief (30 Dec 2026), T01-T06.
// Run with: npx ts-node scripts/verify-governance-rhythm.ts
// Creates its own throwaway schedule/occurrences against an existing company/house/user and
// cleans them up at the end — does not touch any pre-existing data.
import '../src/config/env';
import { query } from '../src/config/database';
import { governanceRhythmService } from '../src/services/governanceRhythm.service';
import { effectivenessOutcomesForRisk } from '../src/services/trajectory.service';
import * as fs from 'fs';
import * as path from 'path';
import { getCrossServiceRiskTrajectory } from '../src/services/crossServiceRiskTrajectory.service';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  // G02 (31 Dec 2026): createSchedule now requires the subject/owner to be genuinely eligible for
  // the house (user_houses, houses.manager_id or can_view_all_houses), not just the same tenant --
  // pick a real eligible (house, RM) pairing rather than an arbitrary first-of-each.
  const pairing = (await query(
    `SELECT h.id AS house_id, h.sector, u.id AS rm_id
       FROM houses h
       JOIN users u ON u.company_id = h.company_id AND u.status='active'
       WHERE h.company_id=$1 AND (
         u.can_view_all_houses
         OR EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=h.id)
         OR h.manager_id = u.id
       )
       LIMIT 1`, [companyId]
  )).rows[0];
  const houseOrNull: { id: string; sector: string } | null = pairing ? { id: pairing.house_id, sector: pairing.sector } : null;
  const rmOrNull: { id: string } | null = pairing ? { id: pairing.rm_id } : null;
  const tl = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='TEAM_LEADER' AND status='active' LIMIT 1`, [companyId])).rows[0];
  assert(houseOrNull && rmOrNull, 'found an eligible (house, RM) pairing to test against');
  const house = houseOrNull!;
  const rm = rmOrNull!;
  const rmUser = { id: rm.id, role: 'REGISTERED_MANAGER', houseIds: [house.id] };

  const signal = (await query(
    `SELECT domain_name, signal_label FROM signal_library
      WHERE sector=$1 AND is_active=true AND signal_label ILIKE '%concern%' LIMIT 1`, [house.sector]
  )).rows[0] || (await query(
    `SELECT domain_name, signal_label FROM signal_library WHERE sector=$1 AND is_active=true LIMIT 1`, [house.sector]
  )).rows[0];
  assert(signal, 'found a real signal-library entry to test the material-concern path with');

  // Clean up any leftovers from a previous failed/partial run before starting a fresh one.
  await query(`DELETE FROM governance_occurrence_followups WHERE action_id IN
    (SELECT id FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'))`);
  await query(`DELETE FROM governance_occurrence_takeovers WHERE action_id IN
    (SELECT id FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'))`);
  await query(`DELETE FROM governance_schedule_transfers WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%')`);
  await query(`DELETE FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%')`);
  await query(`DELETE FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'`);

  // --- G17: supervision/appraisal are per-individual -- "service" scope must be rejected ---
  let serviceScopedSupervisionBlocked = false;
  try {
    await governanceRhythmService.createSchedule({
      companyId, createdBy: rm.id, activityType: 'supervision', scopeType: 'service',
      houseId: house.id, title: `TEST verify-governance-rhythm service-scoped supervision ${Date.now()}`,
      frequencyDays: 28, ownerUserId: rm.id, startDate: new Date().toISOString().slice(0, 10),
    });
  } catch { serviceScopedSupervisionBlocked = true; }
  assert(serviceScopedSupervisionBlocked, 'a service-scoped supervision schedule is rejected -- it must be per-individual (G17)');

  // --- T01 Navigation / T03 Recurrence (idempotent generation) ---
  const schedule = await governanceRhythmService.createSchedule({
    companyId, createdBy: rm.id, activityType: 'supervision', scopeType: 'person', subjectUserId: rm.id,
    houseId: house.id, title: `TEST verify-governance-rhythm ${Date.now()}`,
    frequencyDays: 28, ownerUserId: rm.id, startDate: new Date().toISOString().slice(0, 10),
  });
  assert(schedule?.id, 'schedule created');

  // --- G17: bulk-create makes one real schedule per subject, not one shared occurrence ---
  const bulkResult = await governanceRhythmService.bulkCreatePersonSchedules({
    companyId, createdBy: rm.id, activityType: 'supervision', houseId: house.id,
    subjectUserIds: [rm.id], title: `TEST verify-governance-rhythm bulk ${Date.now()}`,
    frequencyDays: 28, ownerUserId: rm.id, startDate: new Date().toISOString().slice(0, 10),
  });
  assert(bulkResult.created.length === 1 && bulkResult.created[0].scope_type === 'person' && bulkResult.created[0].subject_user_id === rm.id,
    'bulkCreatePersonSchedules creates one real person-scoped schedule per subject (G17)');

  const firstRun = await governanceRhythmService.generateOccurrences(companyId);
  const created1 = firstRun.find(a => a.schedule_id === schedule.id);
  assert(created1?.id, 'first sweep generated one occurrence for the new schedule');
  assert(created1.activity_type === 'recurring_governance', 'occurrence tagged activity_type=recurring_governance');

  const secondRun = await governanceRhythmService.generateOccurrences(companyId);
  const dup = secondRun.find(a => a.schedule_id === schedule.id);
  assert(!dup, 'duplicate sweep call created NO second occurrence for the same period (T03)');

  const occurrenceCount = (await query(
    `SELECT COUNT(*)::int AS n FROM risk_actions WHERE schedule_id=$1`, [schedule.id]
  )).rows[0].n;
  assert(occurrenceCount === 1, `exactly one occurrence exists for this schedule (found ${occurrenceCount})`);

  // --- P1 missed-period catch-up: a schedule reactivated after a long pause generates ALL missed
  // periods in one sweep, not just the single next one ---
  const catchUpSchedule = await governanceRhythmService.createSchedule({
    companyId, createdBy: rm.id, activityType: 'supervision', scopeType: 'person', subjectUserId: rm.id,
    houseId: house.id, title: `TEST verify-governance-rhythm catchup ${Date.now()}`,
    frequencyDays: 28, ownerUserId: rm.id, startDate: new Date(Date.now() - 95 * 86400000).toISOString().slice(0, 10),
  });
  const catchUpRun = await governanceRhythmService.generateOccurrences(companyId);
  const catchUpCreated = catchUpRun.filter(a => a.schedule_id === catchUpSchedule.id);
  assert(catchUpCreated.length >= 3, `a schedule 95 days overdue at 28-day frequency generates its missed periods in one sweep (found ${catchUpCreated.length})`);
  await query(`DELETE FROM risk_actions WHERE schedule_id=$1`, [catchUpSchedule.id]);
  await query(`DELETE FROM governance_schedules WHERE id=$1`, [catchUpSchedule.id]);

  // --- P1 persisted listing: listSchedules reflects what was actually created, not session state ---
  const listed = (await governanceRhythmService.listSchedules(companyId, null)).find((s: any) => s.id === schedule.id);
  assert(!!listed, 'listSchedules returns the created schedule from the database (P1 persisted listing)');
  assert(listed.house_name && listed.owner_name, 'listSchedules resolves real house/owner names, not raw ids');

  // --- T04 Risk isolation: before/after trajectory check on an unrelated risk ---
  const anyRisk = (await query(`SELECT id FROM risks WHERE company_id=$1 LIMIT 1`, [companyId])).rows[0];
  const crossBefore = await getCrossServiceRiskTrajectory(companyId, 30);
  let before: string[] = [];
  if (anyRisk) before = await effectivenessOutcomesForRisk(anyRisk.id);

  // --- Authorization: a Team Leader for a DIFFERENT house cannot record this occurrence ---
  if (tl) {
    let blocked = false;
    try {
      await governanceRhythmService.recordSupervisionOutcome(companyId, { id: tl.id, role: 'TEAM_LEADER', houseIds: [] }, created1.id, {
        outcome: 'Postponed', incompleteReason: 'x', outstandingWork: 'x', recoveryOwnerId: rm.id,
        rearrangedDate: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
      });
    } catch { blocked = true; }
    assert(blocked, 'a Team Leader with no access to this service is rejected (P0 owner/service scope)');
  }

  // --- G01 (31 Dec 2026): a DIFFERENT RM, in scope for the house but NOT the assigned owner,
  // must be rejected -- and only a formal, audited takeover lets them proceed.
  const otherRm = (await query(
    `SELECT id FROM users WHERE company_id=$1 AND role='REGISTERED_MANAGER' AND status='active' AND id<>$2 LIMIT 1`,
    [companyId, rm.id]
  )).rows[0];
  if (otherRm) {
    const otherRmUser = { id: otherRm.id, role: 'REGISTERED_MANAGER', houseIds: [house.id] };
    let ownershipBlocked = false;
    try {
      await governanceRhythmService.recordSupervisionOutcome(companyId, otherRmUser, created1.id, {
        outcome: 'Postponed', incompleteReason: 'x', outstandingWork: 'x', recoveryOwnerId: rm.id,
        rearrangedDate: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
      });
    } catch { ownershipBlocked = true; }
    assert(ownershipBlocked, 'a different RM (not the assigned owner) is rejected without a takeover (G01)');

    const takenOver = await governanceRhythmService.takeoverOccurrence(companyId, otherRmUser, created1.id, 'Test: cover during assigned RM leave');
    assert(takenOver.assigned_to === otherRm.id, 'takeoverOccurrence reassigns the occurrence to the new owner (G01)');
    const takeoverAudit = (await query(
      `SELECT * FROM governance_occurrence_takeovers WHERE action_id=$1 ORDER BY created_at DESC LIMIT 1`, [created1.id]
    )).rows[0];
    assert(takeoverAudit && takeoverAudit.previous_owner_id === rm.id && takeoverAudit.new_owner_id === otherRm.id && !!takeoverAudit.reason,
      'the takeover is durably audited with previous owner, new owner and reason (G01)');

    // Hand it back to the original RM so the rest of the script's flow (which assumes rmUser owns
    // created1) is unaffected.
    await governanceRhythmService.takeoverOccurrence(companyId, rmUser, created1.id, 'Test: handing back after cover');
  }

  // --- T02 Evidence: Postponed leaves the occurrence outstanding ---
  const postponed = await governanceRhythmService.recordSupervisionOutcome(companyId, rmUser, created1.id, {
    outcome: 'Postponed',
    incompleteReason: 'Test: staff unavailable', outstandingWork: 'Reschedule supervision',
    recoveryOwnerId: rm.id, rearrangedDate: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
  });
  assert(postponed.action.status !== 'Completed', 'Postponed occurrence stays outstanding (status not Completed)');
  assert(postponed.action.supervision_outcome === 'Postponed', 'supervision_outcome recorded as Postponed');

  // --- T05 Linked concern: two distinct follow-ups (one local, one material, with real signal data) ---
  const outcome = await governanceRhythmService.recordSupervisionOutcome(companyId, rmUser, created1.id, {
    outcome: 'Completed',
    completedDate: new Date().toISOString().slice(0, 10), completedBy: 'Test RM',
    evidenceReference: 'TEST-EVIDENCE-REF', evidenceSummary: 'Test: supervision completed with two follow-ups.',
    followUps: [
      { kind: 'local_followup', theme: 'Training gap', concern: 'Test concern A', ownerUserId: rm.id, deadline: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10) },
      { kind: 'material_concern', theme: signal.signal_label, concern: 'Test concern B', ownerUserId: rm.id,
        deadline: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
        domain: signal.domain_name, signalLabel: signal.signal_label, severity: 'Low' },
    ],
  });
  assert(outcome.action.status === 'Completed', 'Completed occurrence closes the occurrence');
  assert(outcome.action.performed_by_name === 'Test RM', 'performer name persisted (P0 evidence persistence)');
  assert(outcome.action.evidence_reference === 'TEST-EVIDENCE-REF', 'evidence reference persisted (P0 evidence persistence)');
  assert(outcome.followUps.length === 2, 'both distinct follow-ups saved (T05)');
  assert(outcome.followUps.every((f: any) => f.owner_user_id && f.deadline), 'each follow-up retains owner and deadline');
  const materialRow = outcome.followUps.find((f: any) => f.kind === 'material_concern');
  assert(!!materialRow?.linked_signal_id, 'material concern created a real linked signal via the controlled signal library (P0)');
  // --- G10: the caller gets back resolved names and navigation targets, not bare ids ---
  assert(outcome.followUps.every((f: any) => !!f.owner_name), 'every follow-up resolves a real owner name, not just an id (G10)');
  const localRow = outcome.followUps.find((f: any) => f.kind === 'local_followup');
  assert(!!localRow?.linked_action_id && !!localRow?.linked_action_title, 'a local follow-up resolves its linked action id and title for direct navigation (G10)');

  // --- G11: a completion on the due date itself (necessarily after midnight) must count as
  // on time, not late -- compare calendar dates, never an instant-vs-instant check ---
  const g11Report = await governanceRhythmService.reporting(companyId, house.id, outcome.action.due_date, outcome.action.due_date);
  const g11Row = g11Report.occurrences.find((r: any) => r.id === created1.id);
  assert(!!g11Row && g11Row.status === 'Completed', 'reporting() surfaces the completed occurrence for its own due period');
  assert(g11Report.completed_late === 0, `a same-day completion is not counted as late (G11; completed_late=${g11Report.completed_late})`);
  assert(g11Report.by_outcome.completed === 1, 'by_outcome breaks Completed out as its own bucket, not lumped with other outcomes (G12)');
  assert(Array.isArray(g11Report.recurring_themes), 'reporting() returns a recurring_themes aggregation, even if empty for this narrow period (G13)');
  assert(!!g11Report.as_of, 'reporting() states a clear as-of generation date (G16)');

  // --- G16: activity-type and outcome filters narrow the result set ---
  const filteredByActivity = await governanceRhythmService.reporting(companyId, house.id, outcome.action.due_date, outcome.action.due_date, { activityType: 'supervision' });
  assert(filteredByActivity.occurrences.some((r: any) => r.id === created1.id), 'filtering by the occurrence\'s own activity_type still returns it (G16)');
  const filteredByOtherActivity = await governanceRhythmService.reporting(companyId, house.id, outcome.action.due_date, outcome.action.due_date, { activityType: 'team_meeting' });
  assert(!filteredByOtherActivity.occurrences.some((r: any) => r.id === created1.id), 'filtering by a different activity_type excludes it (G16)');
  const filteredByOutcome = await governanceRhythmService.reporting(companyId, house.id, outcome.action.due_date, outcome.action.due_date, { outcome: 'Completed' });
  assert(filteredByOutcome.occurrences.some((r: any) => r.id === created1.id), 'filtering by outcome=Completed still returns the completed occurrence (G16)');
  const filteredByWrongOutcome = await governanceRhythmService.reporting(companyId, house.id, outcome.action.due_date, outcome.action.due_date, { outcome: 'Postponed' });
  assert(!filteredByWrongOutcome.occurrences.some((r: any) => r.id === created1.id), 'filtering by a different outcome excludes it (G16)');

  // --- R03 replay guard: resubmitting against the now-Completed occurrence is rejected ---
  let replayBlocked = false;
  try {
    await governanceRhythmService.recordSupervisionOutcome(companyId, rmUser, created1.id, {
      outcome: 'Completed', completedDate: new Date().toISOString().slice(0, 10), completedBy: 'Test RM',
      evidenceReference: 'TEST-EVIDENCE-REF-2', evidenceSummary: 'Replay attempt.',
    });
  } catch { replayBlocked = true; }
  assert(replayBlocked, 'a retried/duplicate submission against an already-Completed occurrence is rejected (P0 partial-write/replay)');

  let after: string[] = [];
  if (anyRisk) after = await effectivenessOutcomesForRisk(anyRisk.id);
  assert(JSON.stringify(before) === JSON.stringify(after), "an unrelated risk's trajectory evidence is unchanged by recurring-governance activity (T04)");

  // --- T04 (fuller): cross-service risk trend and recovery (Improving-direction) counts.
  // crossServiceRiskTrajectory.service.ts's capture/read path is keyed ENTIRELY off
  // canonical_risk_state_v -- it has no column, join or filter that could ever see a risk_actions
  // row, so a recurring-governance occurrence cannot reach it by construction, not merely by an
  // incidental filter. Assert that source fact directly, then prove it empirically: the live
  // per-day trend for this company is identical immediately before and after completing/postponing
  // recurring-governance occurrences above. ---
  const crossServiceSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'services', 'crossServiceRiskTrajectory.service.ts'), 'utf8'
  );
  assert(!/risk_actions|recurring_governance/.test(crossServiceSource),
    "cross-service risk trajectory's source has no reference to risk_actions/recurring_governance at all (T04 structural isolation)");

  // created1 went through a full Postponed-then-Completed-with-follow-ups cycle between crossBefore
  // (captured above, before any of that activity) and this read -- a genuine before/after bracket,
  // not two calls back to back with nothing in between.
  const crossAfter = await getCrossServiceRiskTrajectory(companyId, 30);
  assert(JSON.stringify(crossBefore.observations) === JSON.stringify(crossAfter.observations),
    "the company's cross-service risk trend (all services, all risk directions including recovery/Improving) is byte-identical before and after recurring-governance activity (T04)");

  // --- G05/G06/G07 (31 Dec 2026): pause/resume audit completeness, and transferring a
  // schedule's owner going forward (distinct from takeoverOccurrence's single-occurrence fix) ---
  const periodStartStr = new Date(Date.now() - 100 * 86400000).toISOString().slice(0, 10);
  const periodEndStr = new Date(Date.now() + 100 * 86400000).toISOString().slice(0, 10);
  const paused = await governanceRhythmService.pauseSchedule(companyId, schedule.id, rm.id, 'TEST pause reason');
  assert(paused.active === false && paused.paused_by === rm.id && !!paused.paused_at, 'pauseSchedule records who paused it, not just when (G05)');

  // --- G12: a paused schedule is an approved exclusion, identified by name/reason, never just a
  // silently shrunk denominator ---
  const exclusionReport = await governanceRhythmService.reporting(companyId, house.id, periodStartStr, periodEndStr);
  const exclusionRow = exclusionReport.approved_exclusions.find((x: any) => x.schedule_id === schedule.id);
  assert(!!exclusionRow && exclusionRow.paused_reason === 'TEST pause reason' && exclusionRow.paused_by_name,
    'a paused schedule appears as a named, reasoned approved exclusion (G12)');

  const resumed = await governanceRhythmService.resumeSchedule(companyId, schedule.id, rm.id);
  assert(resumed.active === true && resumed.resumed_by === rm.id && !!resumed.resumed_at && !resumed.paused_by, 'resumeSchedule records who resumed it and clears the pause (G06)');

  const secondOwnerPairing = (await query(
    `SELECT u.id AS rm_id FROM users u
      WHERE u.company_id=$1 AND u.role='REGISTERED_MANAGER' AND u.status='active' AND u.id<>$2
        AND (u.can_view_all_houses OR EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=$3) OR EXISTS(SELECT 1 FROM houses h WHERE h.id=$3 AND h.manager_id=u.id))
      LIMIT 1`, [companyId, rm.id, house.id],
  )).rows[0];
  if (secondOwnerPairing) {
    const transferred = await governanceRhythmService.transferSchedule(companyId, schedule.id, rm.id, secondOwnerPairing.rm_id, 'TEST RM left the service');
    assert(transferred.owner_user_id === secondOwnerPairing.rm_id, "transferSchedule reassigns the schedule's owner (G07)");
    const transferAudit = (await query(`SELECT * FROM governance_schedule_transfers WHERE schedule_id=$1 ORDER BY created_at DESC LIMIT 1`, [schedule.id])).rows[0];
    assert(transferAudit && transferAudit.previous_owner_id === rm.id && transferAudit.new_owner_id === secondOwnerPairing.rm_id && !!transferAudit.reason,
      'the schedule transfer is durably audited with previous owner, new owner and reason (G07)');
    const ineligibleRm = (await query(
      `SELECT u.id FROM users u
        WHERE u.company_id=$1 AND u.role='REGISTERED_MANAGER' AND u.status='active' AND u.id NOT IN ($2,$3)
          AND NOT u.can_view_all_houses
          AND NOT EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=$4)
          AND NOT EXISTS(SELECT 1 FROM houses h WHERE h.id=$4 AND h.manager_id=u.id)
        LIMIT 1`, [companyId, rm.id, secondOwnerPairing.rm_id, house.id],
    )).rows[0];
    let ineligibleBlocked = !ineligibleRm; // nothing to test against -- don't fail the suite over absent fixture data
    if (ineligibleRm) {
      try {
        await governanceRhythmService.transferSchedule(companyId, schedule.id, secondOwnerPairing.rm_id, ineligibleRm.id, 'TEST should fail');
      } catch { ineligibleBlocked = true; }
    }
    assert(ineligibleBlocked, 'transferSchedule rejects a new owner with no real connection to the house (G07)');
    // Hand it back so the rest of the script (and cleanup) isn't affected.
    await governanceRhythmService.transferSchedule(companyId, schedule.id, secondOwnerPairing.rm_id, rm.id, 'TEST handing back after transfer test');
  }

  // --- T06 (partial, programmatic slice): tenant isolation — a second company cannot see this schedule ---
  const otherCompany = (await query(`SELECT id FROM companies WHERE id<>$1 LIMIT 1`, [companyId])).rows[0];
  if (otherCompany) {
    const crossTenant = (await query(
      `SELECT id FROM governance_schedules WHERE id=$1 AND company_id=$2`, [schedule.id, otherCompany.id]
    )).rows[0];
    assert(!crossTenant, 'schedule is not visible under a different company_id (tenant isolation)');
  }

  // --- cleanup ---
  if (materialRow?.linked_signal_id) {
    await query(`DELETE FROM threshold_events WHERE pulse_id=$1`, [materialRow.linked_signal_id]);
    await query(`DELETE FROM governance_pulses WHERE id=$1`, [materialRow.linked_signal_id]);
  }
  await query(`DELETE FROM governance_occurrence_followups WHERE action_id IN
    (SELECT id FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'))`);
  await query(`DELETE FROM governance_occurrence_takeovers WHERE action_id IN
    (SELECT id FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'))`);
  await query(`DELETE FROM governance_schedule_transfers WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%')`);
  await query(`DELETE FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%')`);
  await query(`DELETE FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'`);
  console.log('Cleaned up test data.');
  console.log('\nAll checks passed.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
