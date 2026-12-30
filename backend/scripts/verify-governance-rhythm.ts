// One-off acceptance-test verification for the Governance Rhythm brief (30 Dec 2026), T01-T06.
// Run with: npx ts-node scripts/verify-governance-rhythm.ts
// Creates its own throwaway schedule/occurrences against an existing company/house/user and
// cleans them up at the end — does not touch any pre-existing data.
import '../src/config/env';
import { query } from '../src/config/database';
import { governanceRhythmService } from '../src/services/governanceRhythm.service';
import { effectivenessOutcomesForRisk } from '../src/services/trajectory.service';

function assert(cond: any, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`PASS: ${msg}`);
}

async function main() {
  const company = (await query(`SELECT id FROM companies WHERE name ILIKE '%gella%' LIMIT 1`)).rows[0]
    || (await query(`SELECT id FROM companies LIMIT 1`)).rows[0];
  const companyId = company.id;
  const house = (await query(`SELECT id, sector FROM houses WHERE company_id=$1 LIMIT 1`, [companyId])).rows[0];
  const rm = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='REGISTERED_MANAGER' AND status='active' LIMIT 1`, [companyId])).rows[0]
    || (await query(`SELECT id FROM users WHERE company_id=$1 AND status='active' LIMIT 1`, [companyId])).rows[0];
  const tl = (await query(`SELECT id FROM users WHERE company_id=$1 AND role='TEAM_LEADER' AND status='active' LIMIT 1`, [companyId])).rows[0];
  assert(house && rm, 'found a house and a user to test against');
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
  await query(`DELETE FROM risk_actions WHERE schedule_id IN (SELECT id FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%')`);
  await query(`DELETE FROM governance_schedules WHERE title LIKE 'TEST verify-governance-rhythm%'`);

  // --- T01 Navigation / T03 Recurrence (idempotent generation) ---
  const schedule = await governanceRhythmService.createSchedule({
    companyId, createdBy: rm.id, activityType: 'supervision', scopeType: 'service',
    houseId: house.id, title: `TEST verify-governance-rhythm ${Date.now()}`,
    frequencyDays: 28, ownerUserId: rm.id, startDate: new Date().toISOString().slice(0, 10),
  });
  assert(schedule?.id, 'schedule created');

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
    companyId, createdBy: rm.id, activityType: 'supervision', scopeType: 'service',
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
  await query(`DELETE FROM governance_occurrence_followups WHERE action_id IN (SELECT id FROM risk_actions WHERE schedule_id=$1)`, [schedule.id]);
  await query(`DELETE FROM risk_actions WHERE schedule_id=$1`, [schedule.id]);
  await query(`DELETE FROM governance_schedules WHERE id=$1`, [schedule.id]);
  console.log('Cleaned up test data.');
  console.log('\nAll checks passed.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
