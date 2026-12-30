import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { canonicalGovernanceActionService } from './canonicalGovernanceAction.service';
import { pulseService } from './pulse.service';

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

  async resumeSchedule(companyId: string, scheduleId: string) {
    const row = (await query(
      `UPDATE governance_schedules SET active=true, paused_reason=NULL, paused_at=NULL
       WHERE id=$1 AND company_id=$2 RETURNING *`,
      [scheduleId, companyId]
    )).rows[0];
    if (!row) throw new Error('Schedule not found.');
    return row;
  },

  // Walks active schedules and creates the next unfilled occurrence for each. Idempotent: relies
  // on risk_actions' (company_id, schedule_id, occurrence_period) unique index plus the existing
  // idempotency_key uniqueness, so a duplicate call (cron re-run, retry) creates nothing new.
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
      const base = lastPeriod ? new Date(lastPeriod) : new Date(s.start_date);
      const nextPeriod = lastPeriod
        ? new Date(base.getTime() + s.frequency_days * 86400000)
        : base;
      // Generate up to a short lead time ahead of the due date (so staff can plan), never a whole
      // extra period ahead — a bug here previously let a second sweep call generate the period
      // AFTER the one just created, immediately, defeating "one occurrence per period".
      const leadDays = Math.min(7, s.frequency_days);
      if (nextPeriod.getTime() > Date.now() + leadDays * 86400000) continue; // not due yet
      const period = nextPeriod.toISOString().slice(0, 10);
      const dueDate = period;
      const idempotencyKey = `gov-rhythm:${s.id}:${period}`;
      const action = await canonicalGovernanceActionService.create({
        companyId, createdBy: s.created_by,
        title: s.title, assignedTo: s.owner_user_id, dueDate, houseId: s.house_id,
        reviewRequirement: 'COMPLETION_ONLY', idempotencyKey,
      } as any);
      if (action && !action.__replayed) {
        await query(
          `UPDATE risk_actions SET activity_type='recurring_governance', schedule_id=$1, occurrence_period=$2
           WHERE id=$3 AND company_id=$4`,
          [s.id, period, action.id, companyId]
        );
        created.push({ ...action, activity_type: 'recurring_governance', schedule_id: s.id, occurrence_period: period });
      }
    }
    return created;
  },

  // Brief §4/§5: records the supervision outcome on an existing recurring-governance occurrence.
  // Deliberately does NOT reuse canonicalGovernanceActionService.complete() — that method sets
  // status='Completed' unconditionally and uses the generic completion_outcome vocabulary; a
  // supervision occurrence must stay outstanding for Partially completed/Postponed/Not completed
  // and uses its own supervision_outcome column so the two forms never collide.
  async recordSupervisionOutcome(companyId: string, userId: string, actionId: string, payload: {
    outcome: 'Completed' | 'Partially completed' | 'Postponed' | 'Not completed';
    completedDate?: string; completedBy?: string; evidenceReference?: string; evidenceSummary?: string;
    incompleteReason?: string; outstandingWork?: string; recoveryOwnerId?: string; rearrangedDate?: string;
    followUps?: Array<{ kind: 'local_followup' | 'material_concern'; theme: string; concern: string;
      nextStep?: string; ownerUserId?: string; deadline?: string }>;
  }) {
    const action = (await query(
      `SELECT * FROM risk_actions WHERE id=$1 AND company_id=$2 AND activity_type='recurring_governance'`,
      [actionId, companyId]
    )).rows[0];
    if (!action) throw new Error('Recurring governance occurrence not found.');

    const isComplete = payload.outcome === 'Completed';
    if (isComplete) {
      if (!payload.completedDate || !payload.completedBy || !payload.evidenceReference || !payload.evidenceSummary)
        throw new Error('Completed requires a completion date, person, evidence reference and summary.');
    } else {
      if (!payload.incompleteReason || !payload.outstandingWork || !payload.recoveryOwnerId || !payload.rearrangedDate)
        throw new Error('Incomplete occurrences require a reason, outstanding work, recovery owner and rearranged date.');
    }

    const updated = (await query(
      `UPDATE risk_actions SET
         supervision_outcome=$1,
         status=$2,
         completed_at=$3,
         completed_by=$4,
         completion_evidence=$5,
         incomplete_reason=$6,
         rearranged_date=$7,
         recovery_owner_id=$8
       WHERE id=$9 AND company_id=$10 RETURNING *`,
      [
        payload.outcome,
        isComplete ? 'Completed' : action.status, // only a full completion closes the occurrence
        isComplete ? (payload.completedDate || new Date().toISOString()) : null,
        isComplete ? userId : null,
        isComplete ? payload.evidenceSummary : (payload.outstandingWork || null),
        isComplete ? null : payload.incompleteReason,
        isComplete ? null : payload.rearrangedDate,
        isComplete ? null : payload.recoveryOwnerId,
        actionId, companyId,
      ]
    )).rows[0];

    const followUpRows: any[] = [];
    for (const f of payload.followUps || []) {
      if (!String(f.theme || '').trim() || !String(f.concern || '').trim())
        throw new Error('Each follow-up requires a theme and a factual concern.');
      let linkedActionId: string | null = null;
      let linkedSignalId: string | null = null;
      if (f.kind === 'local_followup') {
        const linked = await canonicalGovernanceActionService.create({
          companyId, createdBy: userId, title: f.theme,
          description: f.concern, assignedTo: f.ownerUserId || null, dueDate: f.deadline || null,
          houseId: action.house_id, reviewRequirement: 'COMPLETION_ONLY',
        } as any);
        linkedActionId = linked?.id || null;
      } else {
        const pulse = await pulseService.createPulse(companyId, userId, {
          house_id: action.house_id, description: f.concern, signal_label: f.theme,
        } as any);
        linkedSignalId = pulse?.id || null;
      }
      const row = (await query(
        `INSERT INTO governance_occurrence_followups
           (id, action_id, company_id, kind, theme, concern_text, next_step, owner_user_id, deadline,
            linked_action_id, linked_signal_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [uuidv4(), actionId, companyId, f.kind, f.theme.trim(), f.concern.trim(), f.nextStep || null,
         f.ownerUserId || null, f.deadline || null, linkedActionId, linkedSignalId, userId]
      )).rows[0];
      followUpRows.push(row);
    }

    return { action: updated, followUps: followUpRows };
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
