import { query, getClient } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { canonicalGovernanceActionService } from './canonicalGovernanceAction.service';
import { pulseService } from './pulse.service';

export type ActingUser = { id: string; role: string; houseIds: string[] };

// Local copy of role.middleware.ts's normaliseRole: importing that module here would pull in its
// Express.Request augmentation, which standalone scripts compiled via ts-node (not tsc -p) don't
// resolve the same way the full project build does -- keeping this service independently
// compilable avoids that mismatch entirely.
const normaliseRole = (role?: string) => (role || '').toUpperCase().replace(/-/g, '_');

// Company-wide HOUSE scope (scope.middleware.ts's own authoritative rule: a Registered Manager
// oversees every house in the company, not one assigned house). This does NOT mean an RM may
// record another RM's personally assigned occurrence -- that is a separate, narrower check below.
const COMPANY_WIDE_ROLES = new Set(['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN', 'RESPONSIBLE_INDIVIDUAL']);

// Outstanding corrections (31 Dec 2026), G01: only true oversight/validation roles -- who never
// personally perform a recurring governance activity -- bypass the assigned-owner check. A
// Registered Manager previously bypassed it too (via COMPANY_WIDE_ROLES), which let ANY RM record
// another RM's assigned supervision/audit with no reassignment step at all. An RM must now either
// be the genuine assigned owner, or perform an explicit, audited takeoverOccurrence() first.
const OWNERSHIP_BYPASS_ROLES = new Set(['DIRECTOR', 'ADMIN', 'SUPER_ADMIN', 'RESPONSIBLE_INDIVIDUAL']);

// P0 corrective plan (30 Dec 2026): the outcome/schedule endpoints enforced tenant + role only.
// A Team Leader is house-restricted everywhere else in the app (scope.middleware.ts) and a non-
// privileged user must be the assigned owner to act on an action (the same rule actions.controller
// .ts already applies to the generic Complete Action flow) -- neither check existed here, so any
// authenticated Team Leader in the tenant could record an outcome for an occurrence belonging to
// another house or assigned to someone else.
function assertCanActOnOccurrence(actingUser: ActingUser, occurrence: { house_id: string; assigned_to: string }) {
  const role = normaliseRole(actingUser.role);
  if (!COMPANY_WIDE_ROLES.has(role) && occurrence.house_id && !actingUser.houseIds.includes(occurrence.house_id))
    throw new Error('Not authorised for this service.');
  if (!OWNERSHIP_BYPASS_ROLES.has(role) && occurrence.assigned_to && occurrence.assigned_to !== actingUser.id)
    throw new Error('Only the assigned owner can record this outcome. Use "Take over" to formally reassign it to yourself first.');
}

// G02: a schedule's subject/owner must actually be eligible for the named house -- belonging to
// the same tenant (assertBelongsToCompany, existing) is not enough; an arbitrary company member
// with no real connection to that house must not be assignable. Same eligibility rule riFindings.ts
// uses for Director/RM assignment: a direct user_houses link, managing the house, or explicit
// cross-house authorisation.
async function assertEligibleForHouse(companyId: string, userId: string | null | undefined, houseId: string, label: string) {
  if (!userId) return;
  const row = (await query(
    `SELECT 1 FROM users u WHERE u.id=$1 AND u.company_id=$2 AND (
       u.can_view_all_houses
       OR EXISTS(SELECT 1 FROM user_houses uh WHERE uh.user_id=u.id AND uh.house_id=$3)
       OR EXISTS(SELECT 1 FROM houses h WHERE h.id=$3 AND h.manager_id=u.id)
     )`,
    [userId, companyId, houseId]
  )).rows[0];
  if (!row) throw new Error(`${label} is not authorised for this service.`);
}

async function assertBelongsToCompany(companyId: string, table: 'houses' | 'users', id: string | null | undefined, label: string) {
  if (!id) return;
  const row = (await query(`SELECT id FROM ${table} WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0];
  if (!row) throw new Error(`${label} does not belong to this tenant.`);
}

// Governance Rhythm (30 Dec 2026 brief): recurring RM governance activities (routine supervision,
// team meetings, appraisals, file/medication/safety audits) as a scheduled workflow distinct from
// one-off corrective actions. Reuses risk_actions (via canonicalGovernanceActionService) as the
// one authoritative occurrence record, per the brief's "no parallel task engine" instruction.

export type RecurrenceUnit = 'days' | 'weeks' | 'months' | 'quarters';

export type ScheduleInput = {
  companyId: string; createdBy: string; activityType: string; scopeType: 'person' | 'service';
  houseId: string; subjectUserId?: string | null; title: string;
  // G06: a genuinely calendar-based cycle (monthly/quarterly) must not drift the way a fixed day
  // count does (e.g. "every 30 days" landing earlier each month). recurrenceUnit + interval is the
  // provider-configured cycle; frequencyDays stays as the legacy 'days' case for callers that only
  // ever dealt in days, and is now DERIVED from recurrenceInterval when recurrenceUnit='days'.
  recurrenceUnit?: RecurrenceUnit; recurrenceInterval?: number; frequencyDays?: number;
  ownerUserId: string; startDate: string;
};

// Adds `interval` of `unit` to `date`, landing on a real calendar date -- a month/quarter add that
// would overflow (31 Jan + 1 month) clamps to the target month's actual last day (28/29 Feb)
// instead of JS Date's default "roll into March".
export function addRecurrenceInterval(date: Date, unit: RecurrenceUnit, interval: number): Date {
  if (unit === 'days') return new Date(date.getTime() + interval * 86400000);
  if (unit === 'weeks') return new Date(date.getTime() + interval * 7 * 86400000);
  const monthsToAdd = unit === 'quarters' ? interval * 3 : interval;
  const targetMonthIndex = date.getMonth() + monthsToAdd;
  const lastDayOfTargetMonth = new Date(date.getFullYear(), targetMonthIndex + 1, 0).getDate();
  const day = Math.min(date.getDate(), lastDayOfTargetMonth);
  return new Date(date.getFullYear(), targetMonthIndex, day, date.getHours(), date.getMinutes(), date.getSeconds());
}

export const governanceRhythmService = {
  async createSchedule(input: ScheduleInput) {
    if (input.scopeType === 'person' && !input.subjectUserId)
      throw new Error('A person-scoped schedule requires a subject.');
    // G17: "service" scope generates ONE shared occurrence per period -- correct for a group
    // activity (team meeting/audit) but wrong for supervision/appraisal, which is inherently
    // per-individual. A service-scoped supervision schedule would silently credit a whole house's
    // supervision from one person's completion. Individual activities must bulk-create one
    // schedule per eligible staff member instead (see bulkCreatePersonSchedules below).
    if (input.scopeType === 'service' && ['supervision', 'appraisal'].includes(input.activityType))
      throw new Error('Supervision and appraisal are per-individual activities -- choose one person, or bulk-create a schedule for each eligible staff member.');
    // Organisation-wide schedule (brief, 2 Jan 2027): a "service" scope schedule with no house_id
    // covers the whole provider in one shared occurrence per period (e.g. an org-wide safety
    // audit), the same pattern already used for organisation-wide signals. Person-scoped activities
    // (supervision/appraisal) stay tied to a real house -- a person always belongs to a service.
    const isOrgWide = input.scopeType === 'service' && !input.houseId;
    if (input.scopeType === 'person' && !input.houseId)
      throw new Error('Choose a service for this person-scoped schedule.');
    // P0: validate every referenced house/user genuinely belongs to this tenant before saving --
    // the route-level role check only confirms the caller's own role, not that the house/owner/
    // subject ids in the request body are real records of this company.
    await assertBelongsToCompany(input.companyId, 'houses', input.houseId, 'Service');
    await assertBelongsToCompany(input.companyId, 'users', input.subjectUserId, 'Subject');
    await assertBelongsToCompany(input.companyId, 'users', input.ownerUserId, 'Owner');
    // G02: tenant membership alone is too broad a check -- the subject and owner must genuinely
    // be connected to the house this schedule runs against. Skipped for an organisation-wide
    // schedule, which has no single house to be eligible for.
    if (!isOrgWide) {
      await assertEligibleForHouse(input.companyId, input.subjectUserId, input.houseId, 'Subject');
      await assertEligibleForHouse(input.companyId, input.ownerUserId, input.houseId, 'Owner');
    }

    const recurrenceUnit: RecurrenceUnit = input.recurrenceUnit || 'days';
    const recurrenceInterval = Number(input.recurrenceInterval ?? input.frequencyDays);
    if (!recurrenceInterval || recurrenceInterval <= 0)
      throw new Error('Recurrence interval must be a positive number.');
    // frequency_days stays populated for 'days' schedules (old readers of that column still work
    // unchanged); for a calendar-based unit it has no fixed day count, so it is left null and every
    // date computation must go through recurrenceUnit/recurrenceInterval instead.
    const frequencyDays = recurrenceUnit === 'days' ? recurrenceInterval : null;

    const row = (await query(
      `INSERT INTO governance_schedules
         (id, company_id, activity_type, scope_type, house_id, subject_user_id, title,
          frequency_days, recurrence_unit, recurrence_interval, owner_user_id, start_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [uuidv4(), input.companyId, input.activityType, input.scopeType, input.houseId,
       input.subjectUserId || null, input.title, frequencyDays, recurrenceUnit, recurrenceInterval,
       input.ownerUserId, input.startDate, input.createdBy]
    )).rows[0];
    return row;
  },

  // G17: the correct way to cover "everyone" for an inherently per-individual activity --
  // one real schedule per subject, each producing its own occurrence and its own completion
  // record, rather than one shared occurrence that one person's completion would wrongly close
  // out for the whole house.
  async bulkCreatePersonSchedules(input: Omit<ScheduleInput, 'scopeType' | 'subjectUserId'> & { subjectUserIds: string[] }) {
    if (!Array.isArray(input.subjectUserIds) || !input.subjectUserIds.length)
      throw new Error('Choose at least one eligible staff member.');
    const created: any[] = [];
    const failed: { subjectUserId: string; message: string }[] = [];
    for (const subjectUserId of input.subjectUserIds) {
      try {
        const row = await this.createSchedule({ ...input, scopeType: 'person', subjectUserId });
        created.push(row);
      } catch (e: any) {
        failed.push({ subjectUserId, message: e.message });
      }
    }
    return { created, failed };
  },

  async pauseSchedule(companyId: string, scheduleId: string, actorId: string, reason: string) {
    if (!String(reason || '').trim()) throw new Error('A reason is required to pause a schedule.');
    const row = (await query(
      `UPDATE governance_schedules SET active=false, paused_reason=$1, paused_at=NOW(), paused_by=$4,
         resumed_at=NULL, resumed_by=NULL
       WHERE id=$2 AND company_id=$3 RETURNING *`,
      [reason.trim(), scheduleId, companyId, actorId]
    )).rows[0];
    if (!row) throw new Error('Schedule not found.');
    return row;
  },

  // P1: the schedule list was session-only on the frontend (lost on refresh/navigation) with no
  // GET route behind it at all. Includes next-scheduled-date and plain names, not raw ids.
  async listSchedules(companyId: string, houseId: string | null) {
    const rows = (await query(
      `SELECT gs.*,
              h.name AS house_name,
              COALESCE(NULLIF(TRIM(su.first_name||' '||su.last_name),''),'Unassigned') AS subject_name,
              COALESCE(NULLIF(TRIM(ou.first_name||' '||ou.last_name),''),'Unassigned') AS owner_name,
              (SELECT MAX(occurrence_period) FROM risk_actions ra WHERE ra.schedule_id=gs.id) AS last_occurrence_period
         FROM governance_schedules gs
         LEFT JOIN houses h ON h.id = gs.house_id
         LEFT JOIN users su ON su.id = gs.subject_user_id
         LEFT JOIN users ou ON ou.id = gs.owner_user_id
        WHERE gs.company_id=$1 AND ($2::uuid IS NULL OR gs.house_id=$2)
        ORDER BY gs.active DESC, gs.created_at DESC`,
      [companyId, houseId]
    )).rows;
    return rows.map(r => ({
      ...r,
      next_occurrence_date: r.last_occurrence_period
        ? addRecurrenceInterval(new Date(r.last_occurrence_period), r.recurrence_unit, r.recurrence_interval).toISOString().slice(0, 10)
        : r.start_date,
    }));
  },

  async resumeSchedule(companyId: string, scheduleId: string, actorId: string) {
    const row = (await query(
      `UPDATE governance_schedules SET active=true, paused_reason=NULL, paused_at=NULL, paused_by=NULL,
         resumed_at=NOW(), resumed_by=$3
       WHERE id=$1 AND company_id=$2 RETURNING *`,
      [scheduleId, companyId, actorId]
    )).rows[0];
    if (!row) throw new Error('Schedule not found.');
    return row;
  },

  // G07: reassigns a schedule's owner going forward (every future occurrence), distinct from
  // takeoverOccurrence (G01) which only reassigns one already-generated occurrence. Durably
  // audited -- an RM leaving or changing role otherwise left every future occurrence permanently
  // pointing at them with no way to fix it except one-by-one takeovers after the fact.
  async transferSchedule(companyId: string, scheduleId: string, actorId: string, newOwnerUserId: string, reason: string) {
    if (!String(reason || '').trim()) throw new Error('A reason is required to transfer a schedule.');
    const schedule = (await query(`SELECT * FROM governance_schedules WHERE id=$1 AND company_id=$2`, [scheduleId, companyId])).rows[0];
    if (!schedule) throw new Error('Schedule not found.');
    await assertEligibleForHouse(companyId, newOwnerUserId, schedule.house_id, 'Owner');
    const row = (await query(
      `UPDATE governance_schedules SET owner_user_id=$1 WHERE id=$2 AND company_id=$3 RETURNING *`,
      [newOwnerUserId, scheduleId, companyId]
    )).rows[0];
    await query(
      `INSERT INTO governance_schedule_transfers (id, schedule_id, company_id, previous_owner_id, new_owner_id, reason, actor_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [uuidv4(), scheduleId, companyId, schedule.owner_user_id, newOwnerUserId, reason.trim(), actorId]
    );
    return row;
  },

  // Walks active schedules and creates every unfilled occurrence for each, up to the lead-time
  // horizon -- not just the single next one. A schedule that missed several periods (sweep worker
  // down, schedule reactivated after a long pause) catches up on all of them in one call, each as
  // its own distinct occurrence, rather than silently skipping straight to "now". Idempotent:
  // relies on risk_actions' (company_id, schedule_id, occurrence_period) unique index plus the
  // existing idempotency_key uniqueness, so a duplicate call (cron re-run, retry) creates nothing
  // new.
  async generateOccurrences(companyId: string) {
    const schedules = (await query(
      `SELECT * FROM governance_schedules WHERE company_id=$1 AND active=true`, [companyId]
    )).rows;
    const created: any[] = [];
    for (const s of schedules) {
      const lastPeriod = (await query(
        `SELECT MAX(occurrence_period) AS last FROM risk_actions
          WHERE company_id=$1 AND schedule_id=$2`, [companyId, s.id]
      )).rows[0]?.last;
      // Generate up to a short lead time ahead of the due date (so staff can plan), never a whole
      // extra period ahead -- a bug here previously let a second sweep call generate the period
      // AFTER the one just created, immediately, defeating "one occurrence per period". The
      // approximate period length only needs to tell "shorter than a week" apart from "a week or
      // more" -- weeks/months/quarters are always >= 7 days, so only a 'days' unit can be shorter.
      const approxPeriodDays = s.recurrence_unit === 'days' ? s.recurrence_interval : 7;
      const leadDays = Math.min(7, approxPeriodDays);
      const horizon = Date.now() + leadDays * 86400000;
      let nextPeriod = lastPeriod
        ? addRecurrenceInterval(new Date(lastPeriod), s.recurrence_unit, s.recurrence_interval)
        : new Date(s.start_date);

      while (nextPeriod.getTime() <= horizon) {
        const period = nextPeriod.toISOString().slice(0, 10);
        const dueDate = period;
        const idempotencyKey = `gov-rhythm:${s.id}:${period}`;

        // Atomic: the generic create() and the Governance-Rhythm-specific tagging UPDATE run in
        // one transaction. A failure in either leaves nothing stranded -- not an untyped ordinary
        // action with no schedule_id/occurrence_period, and not a tagged row with no underlying
        // action (the P1 brief's "current create then UPDATE can strand untyped action on
        // failure").
        const client = await getClient();
        let action: any;
        try {
          await client.query('BEGIN');
          action = await canonicalGovernanceActionService.create({
            companyId, createdBy: s.created_by,
            title: s.title, assignedTo: s.owner_user_id, dueDate, houseId: s.house_id,
            reviewRequirement: 'COMPLETION_ONLY', idempotencyKey,
          } as any, client);
          if (action && !action.__replayed) {
            await client.query(
              `UPDATE risk_actions SET activity_type='recurring_governance', schedule_id=$1, occurrence_period=$2
               WHERE id=$3 AND company_id=$4`,
              [s.id, period, action.id, companyId]
            );
          }
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
        if (action && !action.__replayed)
          created.push({ ...action, activity_type: 'recurring_governance', schedule_id: s.id, occurrence_period: period });

        nextPeriod = addRecurrenceInterval(nextPeriod, s.recurrence_unit, s.recurrence_interval);
      }
    }
    return created;
  },

  // G01: formal reassignment / authorised takeover. Only a company-wide-scoped role (RM+) may take
  // over an occurrence, and only with a stated reason -- every takeover is audited in
  // governance_occurrence_takeovers. Locks the row (FOR UPDATE) so a takeover can't race a
  // concurrent completion of the same occurrence (G03).
  async takeoverOccurrence(companyId: string, actingUser: ActingUser, actionId: string, reason: string) {
    if (!String(reason || '').trim()) throw new Error('A reason is required to take over this occurrence.');
    if (!COMPANY_WIDE_ROLES.has(normaliseRole(actingUser.role)))
      throw new Error('Not authorised to take over occurrences.');
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const action = (await client.query(
        `SELECT * FROM risk_actions WHERE id=$1 AND company_id=$2 AND activity_type='recurring_governance' FOR UPDATE`,
        [actionId, companyId]
      )).rows[0];
      if (!action) throw new Error('Recurring governance occurrence not found.');
      if (action.status === 'Completed')
        throw new Error('This occurrence has already been completed and cannot be reassigned.');
      const updated = (await client.query(
        `UPDATE risk_actions SET assigned_to=$1 WHERE id=$2 AND company_id=$3 RETURNING *`,
        [actingUser.id, actionId, companyId]
      )).rows[0];
      await client.query(
        `INSERT INTO governance_occurrence_takeovers
           (id, action_id, company_id, previous_owner_id, new_owner_id, reason, actor_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uuidv4(), actionId, companyId, action.assigned_to || null, actingUser.id, reason.trim(), actingUser.id]
      );
      await client.query('COMMIT');
      return updated;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  },

  // G04: claims a pending/failed material-concern follow-up and (re)attempts creating its signal.
  // The UPDATE's WHERE clause is the claim -- only one concurrent caller can move a row out of
  // ('pending','failed') at a time, so a retry sweep and a fresh submission can never both create
  // the same signal twice. A creation failure is recorded (signal_status='failed') and swallowed
  // here, not thrown -- the supervision outcome itself must stay saved either way; retryPendingSignals
  // picks failed rows up again later.
  async claimAndCreateSignal(companyId: string, userId: string, houseId: string | null, followupId: string) {
    const claimed = (await query(
      `UPDATE governance_occurrence_followups
          SET signal_status='in_progress', signal_attempts=signal_attempts+1
        WHERE id=$1 AND company_id=$2 AND signal_status IN ('pending','failed')
        RETURNING *`,
      [followupId, companyId]
    )).rows[0];
    if (!claimed) return null;
    try {
      const pulse = await pulseService.createPulse(companyId, userId, {
        house_id: houseId, description: claimed.concern_text,
        governance_domain: claimed.signal_domain, signal_label: claimed.signal_label,
        severity: claimed.signal_severity,
      } as any);
      await query(
        `UPDATE governance_occurrence_followups SET signal_status='created', linked_signal_id=$1 WHERE id=$2`,
        [pulse?.id || null, followupId]
      );
      return pulse;
    } catch (e: any) {
      await query(
        `UPDATE governance_occurrence_followups SET signal_status='failed', signal_last_error=$1 WHERE id=$2`,
        [String(e?.message || e).slice(0, 500), followupId]
      );
      return null;
    }
  },

  // G04: sweep for material concerns whose signal never got created (the original attempt failed,
  // or the process crashed between committing the occurrence and attempting the signal). Intended
  // to run from the existing daily Governance Rhythm worker sweep.
  async retryPendingSignals(companyId: string) {
    const rows = (await query(
      `SELECT f.id, f.action_id, a.house_id, a.created_by
         FROM governance_occurrence_followups f
         JOIN risk_actions a ON a.id = f.action_id
        WHERE f.company_id=$1 AND f.kind='material_concern' AND f.signal_status IN ('pending','failed')
        LIMIT 50`,
      [companyId]
    )).rows;
    let created = 0;
    for (const r of rows) {
      const pulse = await this.claimAndCreateSignal(companyId, r.created_by, r.house_id, r.id);
      if (pulse?.id) created += 1;
    }
    return { attempted: rows.length, created };
  },

  // Brief §4/§5: records the supervision outcome on an existing recurring-governance occurrence.
  // Deliberately does NOT reuse canonicalGovernanceActionService.complete() — that method sets
  // status='Completed' unconditionally and uses the generic completion_outcome vocabulary; a
  // supervision occurrence must stay outstanding for Partially completed/Postponed/Not completed
  // and uses its own supervision_outcome column so the two forms never collide.
  async recordSupervisionOutcome(companyId: string, actingUser: ActingUser, actionId: string, payload: {
    outcome: 'Completed' | 'Partially completed' | 'Postponed' | 'Not completed';
    completedDate?: string; completedBy?: string; evidenceReference?: string; evidenceSummary?: string;
    incompleteReason?: string; outstandingWork?: string; recoveryOwnerId?: string; rearrangedDate?: string;
    followUps?: Array<{ kind: 'local_followup' | 'material_concern'; theme: string; concern: string;
      nextStep?: string; ownerUserId?: string; deadline?: string;
      domain?: string; signalLabel?: string; severity?: string }>;
  }) {
    const userId = actingUser.id;
    const action = (await query(
      `SELECT * FROM risk_actions WHERE id=$1 AND company_id=$2 AND activity_type='recurring_governance'`,
      [actionId, companyId]
    )).rows[0];
    if (!action) throw new Error('Recurring governance occurrence not found.');

    assertCanActOnOccurrence(actingUser, action);

    // P0: reject editing an occurrence that is already completed -- this is also what makes a
    // retried/double-clicked submission of the SAME completion safe: the first call closes the
    // occurrence, so a retry always hits this guard before writing anything, rather than creating
    // a second completion, a second local follow-up action or a second material-concern signal.
    if (action.status === 'Completed')
      throw new Error('This occurrence has already been completed and cannot be edited.');

    const isComplete = payload.outcome === 'Completed';
    if (isComplete) {
      if (!payload.completedDate || !payload.completedBy || !payload.evidenceReference || !payload.evidenceSummary)
        throw new Error('Completed requires a completion date, person, evidence reference and summary.');
    } else {
      if (!payload.incompleteReason || !payload.outstandingWork || !payload.recoveryOwnerId || !payload.rearrangedDate)
        throw new Error('Incomplete occurrences require a reason, outstanding work, recovery owner and rearranged date.');
      await assertBelongsToCompany(companyId, 'users', payload.recoveryOwnerId, 'Recovery owner');
    }

    // Validate every follow-up BEFORE any write -- one invalid follow-up must not leave the
    // occurrence update (or an earlier follow-up in the same submission) partially saved.
    const followUps = payload.followUps || [];
    for (const f of followUps) {
      if (!String(f.theme || '').trim() || !String(f.concern || '').trim())
        throw new Error('Each follow-up requires a theme and a factual concern.');
      if (f.ownerUserId) await assertBelongsToCompany(companyId, 'users', f.ownerUserId, 'Follow-up owner');
      if (!f.ownerUserId || !f.deadline)
        throw new Error('Each follow-up requires an accountable owner and a deadline.');
      if (f.kind === 'material_concern' && (!f.domain || !f.signalLabel || !f.severity))
        throw new Error('A material concern requires a real governance theme, signal and severity from the signal library.');
    }

    const client = await getClient();
    let updated: any;
    const followUpRows: any[] = [];
    try {
      await client.query('BEGIN');

      // G03: the earlier read of `action` (above, before this transaction) is NOT locked, so two
      // concurrent submissions for the same occurrence could both pass the "already completed"
      // guard before either commits. Re-fetch and re-check under FOR UPDATE -- the loser of the
      // race now blocks on the winner's row lock, then sees status='Completed' once it proceeds,
      // and aborts cleanly instead of creating a duplicate completion/follow-up/signal.
      const locked = (await client.query(
        `SELECT status FROM risk_actions WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [actionId, companyId]
      )).rows[0];
      if (!locked) throw new Error('Recurring governance occurrence not found.');
      if (locked.status === 'Completed')
        throw new Error('This occurrence has already been completed and cannot be edited.');

      updated = (await client.query(
        `UPDATE risk_actions SET
           supervision_outcome=$1,
           status=$2,
           completed_at=$3,
           completed_by=$4,
           performed_by_name=$5,
           evidence_reference=$6,
           completion_evidence=$7,
           incomplete_reason=$8,
           rearranged_date=$9,
           recovery_owner_id=$10
         WHERE id=$11 AND company_id=$12 RETURNING *`,
        [
          payload.outcome,
          isComplete ? 'Completed' : action.status, // only a full completion closes the occurrence
          isComplete ? (payload.completedDate || new Date().toISOString()) : null,
          isComplete ? userId : null, // recorder: who submitted this record
          isComplete ? payload.completedBy : null, // performer: who actually carried out the activity
          isComplete ? payload.evidenceReference : null,
          isComplete ? payload.evidenceSummary : (payload.outstandingWork || null),
          isComplete ? null : payload.incompleteReason,
          isComplete ? null : payload.rearrangedDate,
          isComplete ? null : payload.recoveryOwnerId,
          actionId, companyId,
        ]
      )).rows[0];

      for (const f of followUps) {
        let linkedActionId: string | null = null;
        if (f.kind === 'local_followup') {
          const linked = await canonicalGovernanceActionService.create({
            companyId, createdBy: userId, title: f.theme,
            description: f.concern, assignedTo: f.ownerUserId || null, dueDate: f.deadline || null,
            houseId: action.house_id, reviewRequirement: 'COMPLETION_ONLY',
          } as any, client);
          linkedActionId = linked?.id || null;
        }
        const isMaterialConcern = f.kind === 'material_concern';
        const row = (await client.query(
          `INSERT INTO governance_occurrence_followups
             (id, action_id, company_id, kind, theme, concern_text, next_step, owner_user_id, deadline,
              linked_action_id, created_by, signal_status, signal_domain, signal_label, signal_severity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [uuidv4(), actionId, companyId, f.kind, f.theme.trim(), f.concern.trim(), f.nextStep || null,
           f.ownerUserId || null, f.deadline || null, linkedActionId, userId,
           isMaterialConcern ? 'pending' : 'not_applicable',
           isMaterialConcern ? f.domain : null, isMaterialConcern ? f.signalLabel : null,
           isMaterialConcern ? f.severity : null]
        )).rows[0];
        followUpRows.push({ row, materialConcern: isMaterialConcern ? f : null });
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }

    // G04: material concerns go through the existing controlled signal capture/triage path (real
    // governance theme + signal + severity, validated against the signal library), kept separate
    // from the DB transaction above since pulseService has its own side effects (queue, event bus)
    // that must not be rolled back with it. The occurrence and its follow-up rows are ALREADY
    // durably committed at this point (signal_status='pending'), so if createPulse fails here --
    // or the process dies before this loop runs at all -- the concern is not lost: it stays
    // 'pending'/'failed' and retryPendingSignals() (run from the daily worker sweep) picks it up
    // and tries again, claiming it atomically so it is never created twice.
    for (const { row, materialConcern } of followUpRows) {
      if (!materialConcern) continue;
      const pulse = await this.claimAndCreateSignal(companyId, userId, action.house_id, row.id);
      if (pulse?.id) row.linked_signal_id = pulse.id;
    }

    // G10: the caller previously got back only the bare follow-up rows -- resolve real owner
    // names and linked-action titles so the UI can show exactly what was created and where, with
    // a direct navigation target, instead of a generic "recorded" toast.
    const followUpsWithNames = await Promise.all(followUpRows.map(async ({ row }) => {
      const ownerName = row.owner_user_id
        ? (await query(`SELECT concat_ws(' ', first_name, last_name) AS name FROM users WHERE id=$1`, [row.owner_user_id])).rows[0]?.name
        : null;
      const linkedActionTitle = row.linked_action_id
        ? (await query(`SELECT title FROM risk_actions WHERE id=$1`, [row.linked_action_id])).rows[0]?.title
        : null;
      return { ...row, owner_name: ownerName || null, linked_action_title: linkedActionTitle || null };
    }));

    return { action: updated, followUps: followUpsWithNames };
  },

  // Brief §8/G12/G13/G16: role-based completion-rate reporting for a period, with each outcome
  // presented separately (not lumped into one "outstanding" bucket), approved exclusions (paused
  // schedules) identified rather than silently shrinking the denominator, organisational themes
  // aggregated across linked follow-ups, and explicit period/service/activity-type/outcome filters
  // with a clear as-of date (none of this is a live recalculation of anything already signed off).
  async reporting(companyId: string, houseId: string | null, periodStart: string, periodEnd: string,
    filters: { activityType?: string | null; outcome?: string | null } = {}) {
    const rows = (await query(
      `SELECT ra.id, ra.house_id, ra.schedule_id, ra.occurrence_period, ra.due_date::text AS due_date,
              ra.supervision_outcome, ra.status, ra.completed_at, gs.activity_type, gs.title,
              h.name AS house_name
         FROM risk_actions ra
         JOIN governance_schedules gs ON gs.id = ra.schedule_id
         LEFT JOIN houses h ON h.id = ra.house_id
        WHERE ra.company_id=$1 AND ra.activity_type='recurring_governance'
          AND ra.due_date BETWEEN $2 AND $3
          AND ($4::uuid IS NULL OR ra.house_id=$4)
          AND ($5::text IS NULL OR gs.activity_type=$5)
          AND ($6::text IS NULL OR COALESCE(ra.supervision_outcome, CASE WHEN ra.status='Completed' THEN 'Completed' END)=$6)
        ORDER BY ra.due_date ASC`,
      [companyId, periodStart, periodEnd, houseId, filters.activityType || null, filters.outcome || null]
    )).rows;
    const eligible = rows.length;
    const completed = rows.filter(r => r.status === 'Completed');
    // G11: completed_at is a timestamp, due_date is a date -- comparing them directly counted
    // anything completed on the due date itself (necessarily after midnight) as late. Compare
    // calendar dates only, on the provider's local (UK) day, never an instant-vs-instant check.
    const onTime = completed.filter(r => r.completed_at && r.due_date &&
      new Date(r.completed_at).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }) <=
      new Date(r.due_date).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }));
    // G12: every non-completed occurrence carries its own supervision_outcome once acted on
    // (Partially completed/Postponed/Not completed); one with none recorded AND already overdue
    // is genuinely "missed", never silently folded into the same bucket as a postponement someone
    // actually recorded, nor into one not yet due.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    const byOutcome = {
      completed: completed.length,
      partially_completed: rows.filter(r => r.supervision_outcome === 'Partially completed').length,
      postponed: rows.filter(r => r.supervision_outcome === 'Postponed').length,
      not_completed: rows.filter(r => r.supervision_outcome === 'Not completed').length,
      missed: rows.filter(r => r.status !== 'Completed' && !r.supervision_outcome &&
        r.due_date && r.due_date < today).length,
      not_yet_due: rows.filter(r => r.status !== 'Completed' && !r.supervision_outcome &&
        r.due_date && r.due_date >= today).length,
    };

    // G12: approved exclusions -- schedules paused for (part of) this period, with who/why, so a
    // low completion rate is never confused with an unexplained gap in the denominator.
    const exclusions = (await query(
      `SELECT gs.id AS schedule_id, gs.title, gs.activity_type, gs.house_id, h.name AS house_name,
              gs.paused_reason, gs.paused_at, gs.paused_by,
              COALESCE(NULLIF(TRIM(u.first_name||' '||u.last_name),''),'Unknown') AS paused_by_name
         FROM governance_schedules gs
         LEFT JOIN houses h ON h.id = gs.house_id
         LEFT JOIN users u ON u.id = gs.paused_by
        WHERE gs.company_id=$1 AND gs.active=false AND gs.paused_at IS NOT NULL
          AND gs.paused_at::date <= $2::date
          AND ($3::uuid IS NULL OR gs.house_id=$3)
          AND ($4::text IS NULL OR gs.activity_type=$4)`,
      [companyId, periodEnd, houseId, filters.activityType || null]
    )).rows;

    // G13: organisational challenges -- linked findings grouped by theme and service, so a
    // recurring concern shows up as one aggregated pattern rather than scattered individual rows.
    // Confidential concern/next-step text is deliberately excluded here (theme only).
    const themes = (await query(
      `SELECT f.theme, ra.house_id, h.name AS house_name, COUNT(*)::int AS occurrences
         FROM governance_occurrence_followups f
         JOIN risk_actions ra ON ra.id = f.action_id
         LEFT JOIN houses h ON h.id = ra.house_id
        WHERE f.company_id=$1 AND ra.due_date BETWEEN $2 AND $3
          AND ($4::uuid IS NULL OR ra.house_id=$4)
        GROUP BY f.theme, ra.house_id, h.name
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC`,
      [companyId, periodStart, periodEnd, houseId]
    )).rows;

    return {
      period: { start: periodStart, end: periodEnd },
      as_of: new Date().toISOString(),
      filters: { house_id: houseId || null, activity_type: filters.activityType || null, outcome: filters.outcome || null },
      eligible_due_occurrences: eligible,
      completed_due_occurrences: completed.length,
      completion_rate: eligible ? completed.length / eligible : null,
      completed_on_time: onTime.length,
      completed_late: completed.length - onTime.length,
      by_outcome: byOutcome,
      approved_exclusions: exclusions,
      recurring_themes: themes,
      occurrences: rows,
    };
  },

  // G07: a complete, dedicated read-only history of occurrences (not just the aggregate
  // reporting() summary) -- every completed/missed/postponed/partial occurrence for a schedule or
  // service, its evidence, and its follow-ups, newest first. No date range required (the brief
  // asks for "a complete historical occurrence view", not a period-bounded report); an optional
  // range narrows it for a long-lived schedule.
  async occurrenceHistory(companyId: string, filters: {
    houseId?: string | null; scheduleId?: string | null; activityType?: string | null;
    outcome?: string | null; periodStart?: string | null; periodEnd?: string | null;
  } = {}) {
    const rows = (await query(
      `SELECT ra.id, ra.house_id, ra.schedule_id, ra.occurrence_period, ra.due_date::text AS due_date,
              ra.supervision_outcome, ra.status, ra.completed_at, ra.completed_by, ra.performed_by_name,
              ra.evidence_reference, ra.completion_evidence, ra.incomplete_reason, ra.rearranged_date,
              ra.recovery_owner_id,
              gs.activity_type, gs.title, gs.scope_type,
              h.name AS house_name,
              COALESCE(NULLIF(TRIM(su.first_name||' '||su.last_name),''),NULL) AS subject_name,
              COALESCE(NULLIF(TRIM(ro.first_name||' '||ro.last_name),''),NULL) AS recovery_owner_name,
              COALESCE(
                (SELECT json_agg(json_build_object(
                   'id', f.id, 'kind', f.kind, 'theme', f.theme, 'concern_text', f.concern_text,
                   'next_step', f.next_step, 'deadline', f.deadline, 'linked_action_id', f.linked_action_id,
                   'owner_name', COALESCE(NULLIF(TRIM(fu.first_name||' '||fu.last_name),''),'Unassigned')
                 ) ORDER BY f.created_at)
                 FROM governance_occurrence_followups f
                 LEFT JOIN users fu ON fu.id = f.owner_user_id
                 WHERE f.action_id = ra.id),
                '[]'
              ) AS follow_ups
         FROM risk_actions ra
         JOIN governance_schedules gs ON gs.id = ra.schedule_id
         LEFT JOIN houses h ON h.id = ra.house_id
         LEFT JOIN users su ON su.id = gs.subject_user_id
         LEFT JOIN users ro ON ro.id = ra.recovery_owner_id
        WHERE ra.company_id=$1 AND ra.activity_type='recurring_governance'
          AND ($2::uuid IS NULL OR ra.house_id=$2)
          AND ($3::uuid IS NULL OR ra.schedule_id=$3)
          AND ($4::text IS NULL OR gs.activity_type=$4)
          AND ($5::text IS NULL OR COALESCE(ra.supervision_outcome, CASE WHEN ra.status='Completed' THEN 'Completed' END)=$5)
          AND ($6::date IS NULL OR ra.due_date >= $6::date)
          AND ($7::date IS NULL OR ra.due_date <= $7::date)
        ORDER BY ra.due_date DESC`,
      [companyId, filters.houseId || null, filters.scheduleId || null, filters.activityType || null,
       filters.outcome || null, filters.periodStart || null, filters.periodEnd || null]
    )).rows;
    return rows;
  },
};
