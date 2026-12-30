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

const COMPANY_WIDE_ROLES = new Set(['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN', 'RESPONSIBLE_INDIVIDUAL']);

// P0 corrective plan (30 Dec 2026): the outcome/schedule endpoints enforced tenant + role only.
// A Team Leader is house-restricted everywhere else in the app (scope.middleware.ts) and a non-
// privileged user must be the assigned owner to act on an action (the same rule actions.controller
// .ts already applies to the generic Complete Action flow) -- neither check existed here, so any
// authenticated Team Leader in the tenant could record an outcome for an occurrence belonging to
// another house or assigned to someone else.
function assertCanActOnOccurrence(actingUser: ActingUser, occurrence: { house_id: string; assigned_to: string }) {
  if (COMPANY_WIDE_ROLES.has(normaliseRole(actingUser.role))) return;
  if (occurrence.house_id && !actingUser.houseIds.includes(occurrence.house_id))
    throw new Error('Not authorised for this service.');
  if (occurrence.assigned_to && occurrence.assigned_to !== actingUser.id)
    throw new Error('Only the assigned owner can record this outcome.');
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

export type ScheduleInput = {
  companyId: string; createdBy: string; activityType: string; scopeType: 'person' | 'service';
  houseId: string; subjectUserId?: string | null; title: string; frequencyDays: number;
  ownerUserId: string; startDate: string;
};

export const governanceRhythmService = {
  async createSchedule(input: ScheduleInput) {
    if (input.scopeType === 'person' && !input.subjectUserId)
      throw new Error('A person-scoped schedule requires a subject.');
    // P0: validate every referenced house/user genuinely belongs to this tenant before saving --
    // the route-level role check only confirms the caller's own role, not that the house/owner/
    // subject ids in the request body are real records of this company.
    await assertBelongsToCompany(input.companyId, 'houses', input.houseId, 'Service');
    await assertBelongsToCompany(input.companyId, 'users', input.subjectUserId, 'Subject');
    await assertBelongsToCompany(input.companyId, 'users', input.ownerUserId, 'Owner');
    const row = (await query(
      `INSERT INTO governance_schedules
         (id, company_id, activity_type, scope_type, house_id, subject_user_id, title,
          frequency_days, owner_user_id, start_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [uuidv4(), input.companyId, input.activityType, input.scopeType, input.houseId,
       input.subjectUserId || null, input.title, input.frequencyDays, input.ownerUserId,
       input.startDate, input.createdBy]
    )).rows[0];
    return row;
  },

  async pauseSchedule(companyId: string, scheduleId: string, reason: string) {
    if (!String(reason || '').trim()) throw new Error('A reason is required to pause a schedule.');
    const row = (await query(
      `UPDATE governance_schedules SET active=false, paused_reason=$1, paused_at=NOW()
       WHERE id=$2 AND company_id=$3 RETURNING *`,
      [reason.trim(), scheduleId, companyId]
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
        ? new Date(new Date(r.last_occurrence_period).getTime() + r.frequency_days * 86400000).toISOString().slice(0, 10)
        : r.start_date,
    }));
  },

  async resumeSchedule(companyId: string, scheduleId: string) {
    const row = (await query(
      `UPDATE governance_schedules SET active=true, paused_reason=NULL, paused_at=NULL
       WHERE id=$1 AND company_id=$2 RETURNING *`,
      [scheduleId, companyId]
    )).rows[0];
    if (!row) throw new Error('Schedule not found.');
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
      // AFTER the one just created, immediately, defeating "one occurrence per period".
      const leadDays = Math.min(7, s.frequency_days);
      const horizon = Date.now() + leadDays * 86400000;
      let nextPeriod = lastPeriod
        ? new Date(new Date(lastPeriod).getTime() + s.frequency_days * 86400000)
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

        nextPeriod = new Date(nextPeriod.getTime() + s.frequency_days * 86400000);
      }
    }
    return created;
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
        const row = (await client.query(
          `INSERT INTO governance_occurrence_followups
             (id, action_id, company_id, kind, theme, concern_text, next_step, owner_user_id, deadline,
              linked_action_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [uuidv4(), actionId, companyId, f.kind, f.theme.trim(), f.concern.trim(), f.nextStep || null,
           f.ownerUserId || null, f.deadline || null, linkedActionId, userId]
        )).rows[0];
        followUpRows.push({ row, materialConcern: f.kind === 'material_concern' ? f : null });
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }

    // Material concerns go through the existing controlled signal capture/triage path (real
    // governance theme + signal + severity, validated against the signal library), kept separate
    // from the DB transaction above since pulseService has its own side effects (queue, event bus)
    // that must not be rolled back with it. Each runs only once: the transaction above has already
    // durably committed one governance_occurrence_followups row per follow-up, so this never
    // repeats for the same submission.
    for (const { row, materialConcern } of followUpRows) {
      if (!materialConcern) continue;
      const pulse = await pulseService.createPulse(companyId, userId, {
        house_id: action.house_id, description: materialConcern.concern,
        governance_domain: materialConcern.domain, signal_label: materialConcern.signalLabel,
        severity: materialConcern.severity,
      } as any);
      if (pulse?.id) {
        await query(`UPDATE governance_occurrence_followups SET linked_signal_id=$1 WHERE id=$2`, [pulse.id, row.id]);
        row.linked_signal_id = pulse.id;
      }
    }

    return { action: updated, followUps: followUpRows.map(f => f.row) };
  },

  // Brief §8: role-based completion-rate reporting for a period.
  async reporting(companyId: string, houseId: string | null, periodStart: string, periodEnd: string) {
    const rows = (await query(
      `SELECT ra.id, ra.house_id, ra.schedule_id, ra.occurrence_period, ra.due_date, ra.supervision_outcome,
              ra.status, ra.completed_at, gs.activity_type, gs.title
         FROM risk_actions ra
         JOIN governance_schedules gs ON gs.id = ra.schedule_id
        WHERE ra.company_id=$1 AND ra.activity_type='recurring_governance'
          AND ra.due_date BETWEEN $2 AND $3
          AND ($4::uuid IS NULL OR ra.house_id=$4)
        ORDER BY ra.due_date ASC`,
      [companyId, periodStart, periodEnd, houseId]
    )).rows;
    const eligible = rows.length;
    const completed = rows.filter(r => r.status === 'Completed').length;
    const onTime = rows.filter(r => r.status === 'Completed' && r.completed_at && r.due_date && new Date(r.completed_at) <= new Date(r.due_date)).length;
    const outstanding = rows.filter(r => r.status !== 'Completed').length;
    return {
      period: { start: periodStart, end: periodEnd },
      eligible_due_occurrences: eligible,
      completed_due_occurrences: completed,
      completion_rate: eligible ? completed / eligible : null,
      completed_on_time: onTime,
      completed_late: completed - onTime,
      outstanding,
      occurrences: rows,
    };
  },
};
