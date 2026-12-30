import { query } from '../config/database';
import { weeklyReviewsService } from './weeklyReviews.service';

// Human-readable role label for "who flagged/raised this" text (user-reported, 7 Dec 2026: "any
// escalation from RI should indicate that its from RI").
const roleLabel = (r?: string | null): string => {
  const v = String(r || '').toUpperCase().replace(/-/g, '_');
  if (v === 'RESPONSIBLE_INDIVIDUAL' || v === 'RI') return 'Responsible Individual';
  if (v === 'REGISTERED_MANAGER') return 'Registered Manager';
  if (v === 'TEAM_LEADER') return 'Team Leader';
  if (v === 'SUPPORT_WORKER') return 'Support Worker';
  if (v === 'DIRECTOR') return 'Director';
  return v ? v.charAt(0) + v.slice(1).toLowerCase().replace(/_/g, ' ') : 'a colleague';
};

type GuidedRole = 'TEAM_LEADER'|'REGISTERED_MANAGER'|'DIRECTOR'|'RESPONSIBLE_INDIVIDUAL'|'ADMIN'|'SUPER_ADMIN';
type GuidedPriority = 'URGENT'|'DUE'|'NORMAL';
type GuidedState = 'NEEDS_YOU'|'WAITING'|'COMPLETE';
type EntityType = 'signal'|'action'|'escalation'|'pattern'|'risk'|'effectiveness_review'|'weekly_governance'|'provider_assurance'|'learning'|'query'|'incident';

export type GuidedWorkItem = {
  id: string;
  role: GuidedRole;
  state: GuidedState;
  priority: GuidedPriority;
  taskType: string;
  title: string;
  summary: string;
  reason: string;
  dueAt?: string | null;
  // Distinct from dueAt so a completed item can render "Completed: <time>" instead of being
  // mistaken for a still-outstanding due/review date (the two were conflated by reusing dueAt).
  completedAt?: string | null;
  completedByName?: string | null;
  ownerName?: string | null;
  // Allocated-work follow-up (5 Dec 2026 request): when the RM's decision returns at its review
  // date, show whether the person the work was allocated to has done their part — e.g.
  // "Awaiting Kuda Moyo — no monitoring update recorded yet" vs "Completed by Kuda Moyo".
  followUp?: { status: 'DONE' | 'PENDING'; label: string } | null;
  serviceName?: string | null;
  canonicalEntityType: EntityType;
  canonicalEntityId: string;
  obligationId?: string | null;
  // Simplified Work Model (per approved mockup): every needsYou item is either personally
  // ASSIGNED work ("My Work") or a role DECISION that is due ("Decisions Due"). Data-only —
  // the current UI ignores this field, so behaviour is unchanged until the UI chooses to use it.
  category?: 'ASSIGNED' | 'DECISION';
  // When an item resolves to an underlying risk (a promoted pattern, or a risk with due
  // obligations), this is that risk id so the item can be collapsed to a single concern.
  concernRiskId?: string | null;
  requiredAction?: string;
  completionCondition?: string;
  route: string;
  actionLabel: string;
  whyAmISeeingThis: string;
};

const normalizeRole = (role: string): GuidedRole => {
  const r = String(role || '').toUpperCase().replace(/-/g, '_');
  if (r === 'RI' || r === 'RESPONSIBLE_INDIVIDUAL') return 'RESPONSIBLE_INDIVIDUAL';
  if (['TEAM_LEADER','REGISTERED_MANAGER','DIRECTOR','ADMIN','SUPER_ADMIN'].includes(r)) return r as GuidedRole;
  return 'TEAM_LEADER';
};

// A week-ending value can arrive from pg as a Date (raw `.toString()` → "Sun Sep 20 2026 00:00:00
// GMT+0100 (British Summer Time)") or a 'YYYY-MM-DD' string. Present it the one way every role sees
// it — "20 Sep 2026" — so RM, Director and RI cards read identically.
const fmtWeek = (v: string | Date | null | undefined): string => {
  if (!v) return '—';
  const d = v instanceof Date ? v : new Date(`${String(v).slice(0, 10)}T00:00:00`);
  if (isNaN(d.getTime())) return String(v);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

// URL/id-safe week key ('YYYY-MM-DD'). pg may hand back a Date; a raw `${date}` embeds spaces and
// colons that mangle the guided `gw`/`current` round-trip and the `weekEnding=` preview query — so
// the current weekly task stops matching and Continue lands on the wrong record. Use local parts
// (not toISOString, which can shift a local-midnight date back a day).
const weekKey = (v: string | Date | null | undefined): string => {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
};

const priorityFor = (dueAt?: string | Date | null, critical = false): GuidedPriority => {
  if (critical) return 'URGENT';
  if (!dueAt) return 'NORMAL';
  const due = new Date(dueAt).getTime();
  return due <= Date.now() ? 'DUE' : 'NORMAL';
};

// Bug fix (confirmed live, 22 Oct 2026, user-reported): "Decisions Due" was showing open
// escalations and assigned actions/monitoring due on a FUTURE day (e.g. a Create Action due
// 24/10 appeared under Decisions Due on 22/10) — the governance-pulses/monitoring/obligation
// queries already correctly filtered to "due now" with SQL, but escalations and assigned actions
// never did, so they sat in needsYou from the moment they were created regardless of due date.
// This compares calendar days in the organisation's governance timezone (Europe/London, same as
// periodService) rather than a raw millisecond cutoff, so "due today" means the whole UK day, not
// just up to the current instant.
const londonDay = (d: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const isDueByToday = (dueAt?: string | Date | null): boolean => {
  if (!dueAt) return true; // no due date at all = untriaged, needs a decision now
  const due = new Date(dueAt);
  if (isNaN(due.getTime())) return true;
  return londonDay(due) <= londonDay(new Date());
};
const dueDateLabel = (dueAt: string | Date): string => new Date(dueAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

async function houseScope(companyId: string, userId: string, role: GuidedRole): Promise<string[]> {
  if (['REGISTERED_MANAGER','DIRECTOR','RESPONSIBLE_INDIVIDUAL','ADMIN','SUPER_ADMIN'].includes(role)) {
    const res = await query(`SELECT id FROM canonical_house_state_v WHERE company_id=$1 AND is_active`, [companyId]);
    return res.rows.map((r: any) => r.id);
  }
  const res = await query(`SELECT house_id FROM user_houses WHERE user_id=$1`, [userId]);
  return res.rows.map((r: any) => r.house_id);
}

const byPriority = (a: GuidedWorkItem, b: GuidedWorkItem) => {
  const rank = { URGENT: 0, DUE: 1, NORMAL: 2 } as const;
  const x = rank[a.priority] - rank[b.priority];
  if (x !== 0) return x;
  const ad = a.dueAt ? new Date(a.dueAt).getTime() : Number.MAX_SAFE_INTEGER;
  const bd = b.dueAt ? new Date(b.dueAt).getTime() : Number.MAX_SAFE_INTEGER;
  return ad - bd;
};

export const guidedWorkService = {
  async getForUser(companyId: string, userId: string, rawRole: string) {
    const role = normalizeRole(rawRole);
    // Read-side housekeeping only: resolves stale scheduler rows against canonical subject state.
    try { await query('SELECT * FROM reconcile_canonical_read_side($1::uuid)', [companyId]); } catch { /* migration-safe */ }
    const houses = await houseScope(companyId, userId, role);
    const needsYou: GuidedWorkItem[] = [];
    const waiting: GuidedWorkItem[] = [];
    const completedToday: GuidedWorkItem[] = [];

    // No silent success (doctrine §4.2.8): a failed source must NOT read as an empty
    // (reassuring) queue. Record which source failed so the response can declare the
    // work list incomplete instead of showing a green "nothing due" state.
    const degraded: string[] = [];
    const safeRows = async (sql: string, params: any[] = []) => {
      try { return (await query(sql, params)).rows; }
      catch (e: any) {
        const m = /FROM\s+([a-z_][\w.]*)/i.exec(sql);
        const src = m ? m[1] : 'source';
        if (!degraded.includes(src)) degraded.push(src);
        try { require('../utils/logger').default.error(`guided-work source failed (${src}): ${e?.message || e}`); } catch { /* logging best-effort */ }
        return [];
      }
    };

    // Escalation-update acknowledgement (Developer Brief, 16 Dec 2026): named, per-recipient
    // pending acknowledgements (escalation_update_acknowledgements, migration 232) replace the old
    // binary metadata flag that could only ever reach one of the four oversight roles and was only
    // ever read from the Registered Manager's own branch below. This runs for ALL FOUR roles
    // (Team Leader/RM/Director/RI) equally, because routing already picked the exact recipients at
    // write time (escalations.service.ts's resolveUpdateRecipients) -- there is nothing role-gated
    // left to decide here.
    const pendingAcks = await safeRows(`
      SELECT a.id AS ack_id, a.escalation_id, e.reason, e.priority, h.name AS service_name,
             (au.first_name || ' ' || au.last_name) AS author_name, a.created_at
        FROM escalation_update_acknowledgements a
        JOIN canonical_escalation_state_v e ON e.id = a.escalation_id
        LEFT JOIN houses h ON h.id = COALESCE(e.house_id, (SELECT r.house_id FROM risks r WHERE r.id = e.risk_id))
        LEFT JOIN users au ON au.id = a.author_id
       WHERE a.company_id = $1 AND a.recipient_id = $2 AND a.acknowledged_at IS NULL
       ORDER BY a.created_at`, [companyId, userId]);
    const ackedEscalations = new Set<string>();
    for (const a of pendingAcks) {
      if (ackedEscalations.has(a.escalation_id)) continue; // one My Work item per escalation, not per update
      ackedEscalations.add(a.escalation_id);
      needsYou.push({
        id: `escalation_ack:${a.escalation_id}`, role, state: 'NEEDS_YOU', priority: ['Urgent', 'Critical'].includes(a.priority) ? 'URGENT' : 'NORMAL',
        taskType: 'ESCALATION_UPDATE_ACK', category: 'ASSIGNED',
        title: 'Update to acknowledge', summary: a.reason || 'An escalation update needs your acknowledgement.',
        reason: `${a.author_name || 'Someone'} added an update that needs your acknowledgement.`,
        dueAt: a.created_at, serviceName: a.service_name,
        canonicalEntityType: 'escalation', canonicalEntityId: a.escalation_id, requiredAction: 'ACKNOWLEDGE_ESCALATION_UPDATE',
        completionCondition: 'The update is acknowledged through the escalation\'s acknowledge-update action.',
        route: `/escalation-log?focus=${a.escalation_id}&guided=1&gw=escalation_ack:${a.escalation_id}`,
        actionLabel: 'Review update and acknowledge', whyAmISeeingThis: 'You are a named recipient of this escalation update.',
      });
    }

    // 22 Nov 2026 brief -> Serious Incident workflow, Step 3: a genuinely assignable serious
    // incident review (incident_reviews, migration 216), replacing the purely status-derived
    // "Review Incident" item this used to be (migration 215's investigation_started_at anchor
    // is now only used as the DEFAULT due date suggested on the assign screen, not to derive
    // this item). Filtered by assigned_to = userId directly -- a named owner, not a role/house
    // scope -- so reassigning moves the item to the new owner and away from the old one in the
    // same request. A reviewer-declared Waiting review surfaces in WAITING, never NEEDS_YOU,
    // until the reviewer themself clears it.
    if (['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'].includes(role)) {
      const myReviews = await safeRows(`
        SELECT ir.id, ir.incident_id, ir.due_at, ir.is_waiting, ir.waiting_reason, ir.version,
               i.title, i.severity, i.reference, h.name AS service_name
          FROM incident_reviews ir
          JOIN incidents i ON i.id = ir.incident_id
          LEFT JOIN houses h ON h.id = i.house_id
         WHERE ir.company_id=$1 AND ir.assigned_to=$2 AND ir.status <> 'Completed'
         ORDER BY ir.due_at NULLS LAST`, [companyId, userId]);
      for (const rv of myReviews) {
        const dueNow = isDueByToday(rv.due_at);
        const item: GuidedWorkItem = {
          id:`incident_review:${rv.id}`, role, state: rv.is_waiting ? 'WAITING' : 'NEEDS_YOU',
          priority:priorityFor(rv.due_at, rv.severity === 'Critical'), taskType:'INCIDENT_REVIEW',
          title:`Review Case — ${rv.reference ? `${rv.reference} · ` : ''}${rv.title}${rv.version > 1 ? ` (round ${rv.version})` : ''}`,
          summary: rv.is_waiting ? `Waiting on: ${rv.waiting_reason || 'evidence'}` : `Serious incident review assigned to you for a ${rv.severity} incident.`,
          reason: rv.is_waiting ? `This review is waiting on evidence: ${rv.waiting_reason || 'not specified'}.`
            : (dueNow ? 'This serious incident review is assigned to you and needs your findings and decision.' : `Upcoming — review due ${rv.due_at ? dueDateLabel(rv.due_at) : 'soon'}. You can start now.`),
          dueAt: rv.due_at, serviceName: rv.service_name,
          canonicalEntityType:'incident', canonicalEntityId: rv.incident_id, requiredAction:'COMPLETE_INCIDENT_REVIEW',
          completionCondition:'The serious incident review is completed with a recorded outcome and rationale.',
          route:`/incidents/${rv.incident_id}/review?guided=1&gw=incident_review:${rv.id}`,
          actionLabel: rv.is_waiting ? 'View Review' : 'Review Case',
          whyAmISeeingThis: rv.is_waiting ? 'You marked this review as waiting on evidence.' : 'A manager assigned this serious incident review to you.',
        };
        (rv.is_waiting ? waiting : needsYou).push(item);
      }
    }

    // TEAM LEADER: assigned actions + published weekly review acknowledgement.
    if (role === 'TEAM_LEADER') {
      const actions = await safeRows(`
        SELECT ra.id, ra.title, ra.due_date, ra.activity_type, h.name AS service_name
          FROM canonical_action_state_v ra
          LEFT JOIN risks r ON r.id=ra.risk_id AND r.company_id=ra.company_id
          LEFT JOIN houses h ON h.id=r.house_id
         WHERE ra.company_id=$1 AND ra.assigned_to=$2
           AND ra.is_open
         ORDER BY ra.due_date NULLS LAST, ra.created_at`, [companyId, userId]);
      // Nov 2026 brief ("Task visibility, advance reminders and monitoring"): an assigned action
      // is actionable work from the moment it's allocated — a future deadline alone must not move
      // it into Waiting, which reads as "no work needed until the deadline". Waiting is reserved
      // for a genuine dependency or future review point where there is nothing to do yet (e.g. the
      // monitoring/escalation review-point items below, which genuinely do wait). An assigned
      // action always needs you; only its priority/label distinguishes Upcoming from Due today.
      for (const a of actions) {
        const dueNow = isDueByToday(a.due_date);
        // Governance Rhythm brief (30 Dec 2026): a scheduled recurring governance occurrence
        // (routine supervision, team meeting, appraisal, file/medication/safety audit) opens
        // directly into its own context-specific form, not the generic Complete Action modal.
        const recurring = a.activity_type === 'recurring_governance';
        const item: GuidedWorkItem = {
          id:`action:${a.id}`, role, state:'NEEDS_YOU', priority:priorityFor(a.due_date), taskType:'ASSIGNED_ACTION',
          title:a.title || (recurring ? 'Record supervision outcome' : 'Complete assigned action'), summary:'Complete the assigned intervention and record factual completion evidence.',
          reason: dueNow ? 'Management has assigned this action to you.' : `Upcoming — due ${dueDateLabel(a.due_date)}. You can start now.`,
          dueAt:a.due_date, serviceName:a.service_name,
          canonicalEntityType:'action', canonicalEntityId:a.id, requiredAction:'COMPLETE_ASSIGNED_ACTION',
          completionCondition:'The assigned action is completed through the canonical completion service with factual completion evidence.',
          route: recurring ? `/supervision-outcome?focus=${a.id}&guided=1&gw=action:${a.id}` : `/my-actions?view=mine&focus=${a.id}&guided=1&gw=action:${a.id}`,
          actionLabel: recurring ? 'Record Outcome' : 'Complete Action', whyAmISeeingThis: dueNow ? 'This action is assigned to you and remains open.' : `This action is assigned to you, due ${dueDateLabel(a.due_date)} — you can begin it any time before then.`
        };
        needsYou.push(item);
      }

      const weekly = await safeRows(`
        SELECT wr.id, wr.week_ending, h.name AS service_name
          FROM weekly_reviews wr JOIN houses h ON h.id=wr.house_id
         WHERE wr.company_id=$1 AND wr.status='published' AND wr.house_id = ANY($3::uuid[])
           AND NOT EXISTS (SELECT 1 FROM weekly_review_acknowledgements a WHERE a.review_id=wr.id AND a.user_id=$2)
         ORDER BY wr.week_ending DESC`, [companyId, userId, houses]);
      for (const w of weekly) needsYou.push({
        id:`weekly_ack:${w.id}`, role, state:'NEEDS_YOU', priority:'NORMAL', taskType:'WEEKLY_ACK',
        title:'Read published weekly governance review', summary:`Week ending ${fmtWeek(w.week_ending)}`,
        reason:'A published weekly governance review is awaiting your acknowledgement.', serviceName:w.service_name,
        canonicalEntityType:'weekly_governance', canonicalEntityId:w.id, requiredAction:'ACKNOWLEDGE_WEEKLY_GOVERNANCE',
        completionCondition:'Your acknowledgement of this exact published weekly review is persisted.',
        route:`/weekly-review/${w.id}?guided=1&gw=weekly_ack:${w.id}`,
        actionLabel:'Read & Acknowledge', whyAmISeeingThis:'This weekly review has been published for your service and has not yet been acknowledged by you.'
      });

      // Signal monitoring assigned to this TL (Signal Monitoring correction, 14 Oct 2026): appear the
      // moment the RM saves the Monitor decision — not gated on due_at, which only governs when the
      // decision RETURNS to the RM. The signal stays under RM governance throughout.
      // Join the ORIGINAL signal (governance_pulses) as well as the monitoring decision: the field
      // report (16 Oct 2026) was that the item showed only the monitoring instruction with no way
      // to tell what the original concern was, and the button landed on the dashboard instead of
      // the exact signal.
      // Defence in depth (TL closed-signal fix, 19 Oct 2026): decision_status='Monitoring' alone is
      // not sufficient — a signal can be closed through a path that predates the retirement logic in
      // governanceDecisions.service.ts, leaving a stale active Monitor row. Never surface monitoring
      // work for a signal whose source is already closed/linked, regardless of how that happened.
      const monitoredSignals = await safeRows(`
        SELECT gr.id, gr.pulse_entry_id, gr.service_id, gr.what_is_happening, gr.monitoring_trigger, gr.due_at,
               h.name AS service_name, gp.description AS original_description, gp.related_person
          FROM governance_reviews gr
          LEFT JOIN houses h ON h.id=gr.service_id
          LEFT JOIN governance_pulses gp ON gp.id=gr.pulse_entry_id
         WHERE gr.company_id=$1 AND gr.decision='Monitor' AND gr.decision_status='Monitoring'
           AND gr.decision_owner_id=$2
           AND (gp.id IS NULL OR gp.review_status NOT IN ('Closed','Linked'))`, [companyId, userId]);
      // Bug fix (confirmed live, 23 Oct 2026, user-reported): a TL's "Monitor signal" items were
      // pushed to My Work from the moment the RM set them up, regardless of due_at -- a monitoring
      // instruction due 24/27/30 Oct sat in Needs You today (23 Oct) exactly like the escalation/
      // action due-date bug fixed yesterday. Same isDueByToday() gate applied here.
      for (const m of monitoredSignals) {
        const dueNow = isDueByToday(m.due_at);
        const item: GuidedWorkItem = {
          id:`signal_monitor:${m.id}`, role, state: dueNow ? 'NEEDS_YOU' : 'WAITING', priority:'NORMAL', taskType:'SIGNAL_MONITORING',
          title:`Monitor signal${m.related_person ? ` · ${m.related_person}` : ''}`,
          summary:`Original concern: ${m.original_description || 'see signal'}. What to watch: ${m.what_is_happening || 'see signal'}.`,
          reason: dueNow
            ? (m.monitoring_trigger ? `Watch for: ${m.monitoring_trigger}` : 'The Registered Manager asked you to monitor this signal.')
            : `Due ${dueDateLabel(m.due_at)} — not yet due.`,
          dueAt:m.due_at, serviceName:m.service_name,
          canonicalEntityType:'signal', canonicalEntityId:m.pulse_entry_id || m.id, requiredAction:'SIGNAL_MONITORING_UPDATE',
          completionCondition:'Factual monitoring evidence is recorded, or urgent RM attention is flagged. The Registered Manager retains the next governance decision.',
          route:m.pulse_entry_id ? `/signals/${m.pulse_entry_id}?guided=1&gw=signal_monitor:${m.id}` : `/governance-dashboard?guided=1&gw=signal_monitor:${m.id}`,
          actionLabel:'Record Monitoring Update', whyAmISeeingThis: dueNow ? 'The Registered Manager named you as the monitoring owner for this signal.' : `You're the monitoring owner for this signal, but it's not due for review until ${dueDateLabel(m.due_at)}.`
        };
        (dueNow ? needsYou : waiting).push(item);
      }

      // Escalation monitoring assigned to this TL (Escalation Monitoring correction, 14 Oct 2026):
      // derived from the escalation itself the moment the RM names them as monitoring owner — not a
      // second canonical action, and not gated on the review date (the TL needs to see it immediately).
      const monitoredEscalations = await safeRows(`
        SELECT e.id, e.reason, e.next_review_at, e.metadata, h.name AS service_name
          FROM canonical_escalation_state_v e LEFT JOIN houses h ON h.id=e.house_id
         WHERE e.company_id=$1 AND e.is_open
           AND (e.metadata->>'monitoring_owner_id') = $2::text`, [companyId, userId]);
      // Bug fix (user-reported, 17 Dec 2026): unlike the signal-monitoring block just above, this
      // never gated on the review date at all -- a TL's escalation monitoring item due next week
      // (next_review_at) showed as NEEDS_YOU today regardless, and with no `category` tag it fell
      // into the frontend's "Decisions Due" lane by default (MyWork.tsx: anything that isn't
      // explicitly category 'ASSIGNED' is treated as a decision) instead of "My Work"/Waiting. Same
      // isDueByToday() gate and 'ASSIGNED' category as the signal-monitoring item above.
      for (const e of monitoredEscalations) {
        const dueNow = !e.next_review_at || isDueByToday(e.next_review_at);
        const item: GuidedWorkItem = {
          id:`escalation_monitor:${e.id}`, role, state: dueNow ? 'NEEDS_YOU' : 'WAITING', priority:'NORMAL', taskType:'ESCALATION_MONITORING', category:'ASSIGNED',
          title:'Monitor escalation', summary:e.metadata?.evidence_to_observe || e.reason || 'Record monitoring evidence for this escalation',
          reason: dueNow
            ? (e.metadata?.monitoring_trigger ? `Watch for: ${e.metadata.monitoring_trigger}` : 'The Registered Manager asked you to monitor this escalation.')
            : `Due ${dueDateLabel(e.next_review_at)} — not yet due.`,
          dueAt:e.next_review_at, serviceName:e.service_name,
          canonicalEntityType:'escalation', canonicalEntityId:e.id, requiredAction:'ESCALATION_MONITORING_UPDATE',
          completionCondition:'Factual monitoring evidence is recorded on this escalation, or urgent RM attention is flagged. The Registered Manager retains the governance decision.',
          route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation_monitor:${e.id}`,
          actionLabel:'Record Monitoring Update', whyAmISeeingThis: dueNow ? 'The Registered Manager named you as the monitoring owner for this escalation.' : `You're the monitoring owner for this escalation, but it's not due for review until ${dueDateLabel(e.next_review_at)}.`
        };
        (dueNow ? needsYou : waiting).push(item);
      }
    }

    // RM: signal decisions, monitoring reviews, effectiveness, escalation/risk/pattern reviews, weekly governance.
    if (['REGISTERED_MANAGER','ADMIN','SUPER_ADMIN'].includes(role)) {
      const signals = await safeRows(`
        SELECT gp.id, gp.house_id, gp.description, gp.related_person, gp.created_at, gp.severity::text, h.name AS service_name
          FROM governance_pulses gp JOIN houses h ON h.id=gp.house_id
         WHERE gp.company_id=$1 AND gp.house_id=ANY($2::uuid[]) AND COALESCE(gp.review_status::text,'New')='New'
           -- Only signals actually due now: today's and any overdue. Signals dated for future days
           -- (a generator seeding the week ahead) become due on their own day, not before.
           AND COALESCE(gp.entry_date, gp.created_at::date) <= CURRENT_DATE
           -- Exclude auto-generated scheduled-pulse placeholders — they are reminders, not recorded
           -- observations, and must not appear as signals needing an RM decision.
           AND COALESCE(gp.description,'') <> 'Scheduled Governance Pulse'
         ORDER BY CASE gp.severity::text WHEN 'Critical' THEN 1 WHEN 'High' THEN 2 ELSE 3 END, gp.created_at`, [companyId, houses]);
      for (const s of signals) needsYou.push({
        id:`signal:${s.id}`, role, state:'NEEDS_YOU', priority:priorityFor(null, ['Critical','High'].includes(s.severity)), taskType:'SIGNAL_DECISION',
        title:`Review ${s.related_person ? `${s.related_person} · ` : ''}signal`, summary:s.description || 'New governance signal',
        reason:'A new signal is awaiting an RM Daily Governance decision.', serviceName:s.service_name,
        canonicalEntityType:'signal', canonicalEntityId:s.id, requiredAction:'RM_SIGNAL_DECISION', completionCondition:'A canonical RM Daily Governance decision is persisted for this signal.', route:`/governance-dashboard?guided=1&gw=signal:${s.id}&pulseId=${s.id}&houseId=${s.house_id}`,
        actionLabel:'Review Signal', whyAmISeeingThis:'This signal has not yet received an RM governance decision.'
      });

      // RM's own allocated governance actions (29 Dec 2026 corrective plan: "RM allocated actions:
      // workflow defect") -- these were queried for Team Leader and Director above but never for the
      // RM branch, so an action personally assigned to the RM (including a direct signal-linked
      // action with no risk_id) never surfaced here. Mirrors the Team Leader/Director blocks exactly.
      const rmActions = await safeRows(`
        SELECT ra.id, ra.title, ra.due_date, ra.source_pulse_id, ra.activity_type, h.name AS service_name
          FROM canonical_action_state_v ra
          LEFT JOIN risks r ON r.id=ra.risk_id AND r.company_id=ra.company_id
          LEFT JOIN houses h ON h.id=COALESCE(ra.house_id, r.house_id)
         WHERE ra.company_id=$1 AND ra.assigned_to=$2
           AND ra.is_open
         ORDER BY ra.due_date NULLS LAST, ra.created_at`, [companyId, userId]);
      for (const a of rmActions) {
        const dueNow = isDueByToday(a.due_date);
        const recurring = a.activity_type === 'recurring_governance';
        needsYou.push({
          id:`action:${a.id}`, role, state:'NEEDS_YOU', priority:priorityFor(a.due_date), taskType:'ASSIGNED_ACTION',
          title:a.title || (recurring ? 'Record supervision outcome' : 'Complete assigned action'), summary:'Complete the assigned governance action and record factual completion evidence.',
          reason: dueNow ? 'This governance action is personally assigned to you.' : `Upcoming — due ${dueDateLabel(a.due_date)}. You can start now.`,
          dueAt:a.due_date, serviceName:a.service_name,
          canonicalEntityType:'action', canonicalEntityId:a.id, requiredAction:'COMPLETE_ASSIGNED_ACTION',
          completionCondition:'The assigned action is completed through the canonical completion service with factual completion evidence.',
          route: recurring ? `/supervision-outcome?focus=${a.id}&guided=1&gw=action:${a.id}` : `/my-actions?view=mine&focus=${a.id}&guided=1&gw=action:${a.id}`,
          actionLabel: recurring ? 'Record Outcome' : 'Complete Action', whyAmISeeingThis: dueNow ? 'This action is assigned to you and remains open.' : `This action is assigned to you, due ${dueDateLabel(a.due_date)} — you can begin it any time before then.`
        });
      }

      // Candidate risks awaiting their first promote/dismiss decision (Nov 2026 brief:
      // "Governance Overview: prompts in Decisions Due"). Previously these only ever appeared on
      // the Governance Overview page itself — never in Decisions Due — so an RM who worked
      // entirely from their queue could be unaware a candidate was waiting; viewing the Governance
      // Overview page is not proof its concerns were reviewed. Same dedup rule as
      // governance.service.ts getRiskCandidates (a person-level candidate suppresses the redundant
      // system-level one for the same house+domain+status) so this never double-counts against
      // that page's own list.
      const candidates = await safeRows(`
        SELECT rc.id, rc.house_id, rc.risk_domain, rc.linked_person, rc.candidate_type, rc.created_at, h.name AS service_name
          FROM risk_candidates rc JOIN houses h ON h.id=rc.house_id
         WHERE rc.company_id=$1 AND rc.house_id=ANY($2::uuid[]) AND rc.status='New'
           AND NOT (
             rc.linked_person IS NULL AND EXISTS (
               SELECT 1 FROM risk_candidates rc2
                WHERE rc2.company_id=rc.company_id AND rc2.house_id=rc.house_id
                  AND rc2.risk_domain=rc.risk_domain AND rc2.linked_person IS NOT NULL AND rc2.status=rc.status
             )
           )
         ORDER BY rc.created_at`, [companyId, houses]);
      for (const c of candidates) {
        const domain = Array.isArray(c.risk_domain) ? c.risk_domain[0] : c.risk_domain;
        needsYou.push({
          id:`candidate:${c.id}`, role, state:'NEEDS_YOU', priority:priorityFor(null, c.candidate_type === 'Immediate Risk'), taskType:'CANDIDATE_REVIEW',
          title:`Review candidate risk — ${domain || 'concern'}${c.linked_person ? ` · ${c.linked_person}` : ''}`,
          summary:`${c.candidate_type || 'Pattern'} candidate${c.linked_person ? ` for ${c.linked_person}` : ''} has not yet been promoted or dismissed.`,
          // No response-deadline on a candidate's first decision — show how long it has waited
          // rather than inventing an overdue date (brief §3: "Awaiting first decision ... age").
          reason:'This candidate risk has not yet received a promote/dismiss decision.',
          dueAt:null, serviceName:c.service_name,
          canonicalEntityType:'risk', canonicalEntityId:c.id, requiredAction:'CANDIDATE_PROMOTE_OR_DISMISS',
          completionCondition:'The candidate is promoted to a formal risk or dismissed with a recorded reason through the existing candidate-review form.',
          route:`/risks/promote?candidate_id=${c.id}&guided=1&gw=candidate:${c.id}`,
          actionLabel:'Review Candidate', whyAmISeeingThis:`Identified ${new Date(c.created_at).toLocaleDateString('en-GB')} — awaiting your first decision.`
        });
      }

      // Evaluation recovery (17 Oct v3 findings, decision confirmed 21 Oct 2026): a signal whose
      // pattern/immediate-detection evaluation has exhausted its auto-retry budget must never sit
      // silently indistinguishable from "evaluated, no concern found" — surface it to the RM as its
      // own work item so a human knows pattern detection genuinely has not run for this signal.
      // Bug fix (confirmed live, 22 Oct 2026, user-reported): this query never checked whether the
      // signal had already been reviewed -- once a signal's evaluation failed 5 times it showed as
      // "Pattern evaluation failed" FOREVER, even after the RM recorded a real governance decision
      // (Close/Monitor/etc.) on it, because closing a signal doesn't touch evaluation_status/
      // evaluation_attempts. Added the same open-queue condition used everywhere else a signal's
      // "still needs a decision" state is checked (risks.service.ts, rm5.service.ts,
      // governanceWorkflow.service.ts): review_status IS NULL OR = 'New'.
      const failedEvaluations = await safeRows(`
        SELECT gp.id, gp.house_id, gp.description, gp.related_person, gp.evaluation_attempts, h.name AS service_name,
               COALESCE(gp.entry_date::timestamptz, gp.created_at) AS raised_at
          FROM governance_pulses gp JOIN houses h ON h.id=gp.house_id
         WHERE gp.company_id=$1 AND gp.house_id=ANY($2::uuid[])
           AND gp.evaluation_status='FAILED' AND gp.evaluation_attempts>=5
           AND (gp.review_status IS NULL OR gp.review_status = 'New')
         ORDER BY gp.created_at`, [companyId, houses]);
      for (const f of failedEvaluations) needsYou.push({
        id:`eval_failed:${f.id}`, role, state:'NEEDS_YOU', priority:'URGENT', taskType:'EVALUATION_FAILED',
        title:`Pattern evaluation failed${f.related_person ? ` · ${f.related_person}` : ''}`,
        summary:f.description || 'A signal failed automated pattern/safeguarding evaluation after repeated retries.',
        reason:`Automated evaluation has failed ${f.evaluation_attempts} times and will not retry further — this signal has not been checked for a pattern or immediate safeguarding concern.`,
        // Bug fix (confirmed live, 22 Oct 2026, user-reported): this card never carried a date at
        // all -- "Due/review" only renders when dueAt is set -- so there was no way to tell how
        // long a failed evaluation had been sitting unreviewed. It needed review from the moment
        // it was raised (there is no future "due" point to wait for), so dueAt is the signal's own
        // raised date/time, which both fills in the date and correctly conveys it's been
        // outstanding since then, not newly appeared.
        dueAt:f.raised_at, serviceName:f.service_name, canonicalEntityType:'signal', canonicalEntityId:f.id, requiredAction:'MANUAL_SIGNAL_REVIEW',
        completionCondition:'An RM Daily Governance decision is persisted for this signal (manual review substitutes for the failed automated check).',
        route:`/governance-dashboard?guided=1&gw=eval_failed:${f.id}&pulseId=${f.id}&houseId=${f.house_id}`,
        actionLabel:'Review Signal', whyAmISeeingThis:'Automated pattern/safeguarding evaluation could not complete for this signal after repeated attempts.'
      });

      // Scoped to the RM's houses, not just signals the RM personally nominated themselves to
      // monitor: a signal a TEAM LEADER is monitoring must still return to RM Daily Oversight /
      // Decisions Due at the review point — or immediately if the TL flags urgent attention
      // (Signal Monitoring correction, 16 Oct 2026 field report).
      // Same closed-signal guard as the TL queue above (RM Decisions Due fix, 19 Oct 2026): a closed
      // or linked signal must never resurface as a monitoring review due, even if a stale Monitor
      // row's decision_status still reads Monitoring.
      // 5 Dec 2026 request: when a Monitor decision allocated to a Team Leader returns at its
      // review date, the RM must see whether that person actually did the work — "awaiting Kuda
      // to complete" vs "completed by Kuda" — instead of a bare "Review monitored concern".
      // "Done" = the named owner recorded at least one monitoring update in THIS cycle
      // (signal_monitoring_updates is keyed to the governance_reviews row, so a previous cycle's
      // updates never count). Not-yet-due cycles are fetched too so they can sit in Waiting with
      // the owner's name, rather than being invisible to the RM until the review date.
      const monitoringAll = await safeRows(`
        SELECT gr.id, gr.pulse_entry_id, gr.service_id, gr.what_is_happening, gr.due_at, gr.rm_attention,
               gr.decision_owner_id, h.name AS service_name,
               NULLIF(TRIM(COALESCE(ou.first_name,'') || ' ' || COALESCE(ou.last_name,'')),'') AS owner_name,
               upd.owner_updates, upd.last_owner_update_at, upd.any_updates,
               NULLIF(TRIM(COALESCE(lu.first_name,'') || ' ' || COALESCE(lu.last_name,'')),'') AS last_author_name
          FROM governance_reviews gr
          LEFT JOIN houses h ON h.id=gr.service_id
          LEFT JOIN governance_pulses gp ON gp.id=gr.pulse_entry_id
          LEFT JOIN users ou ON ou.id=gr.decision_owner_id
          LEFT JOIN LATERAL (
            SELECT COUNT(*) FILTER (WHERE smu.author_id = gr.decision_owner_id)::int AS owner_updates,
                   MAX(smu.created_at) FILTER (WHERE smu.author_id = gr.decision_owner_id) AS last_owner_update_at,
                   COUNT(*)::int AS any_updates,
                   (ARRAY_AGG(smu.author_id ORDER BY smu.created_at DESC))[1] AS last_author_id
              FROM signal_monitoring_updates smu
             WHERE smu.company_id=gr.company_id AND smu.governance_review_id=gr.id
          ) upd ON TRUE
          LEFT JOIN users lu ON lu.id=upd.last_author_id
         WHERE gr.company_id=$1 AND gr.decision='Monitor' AND gr.decision_status='Monitoring'
           AND gr.service_id=ANY($2::uuid[])
           AND (gp.id IS NULL OR gp.review_status NOT IN ('Closed','Linked'))
         ORDER BY gr.rm_attention DESC, gr.due_at`, [companyId, houses]);
      const monitoringFollowUp = (m: any): GuidedWorkItem['followUp'] => {
        const owner = m.owner_name || 'the monitoring owner';
        if ((m.owner_updates || 0) > 0) {
          return { status: 'DONE', label: `Completed by ${owner} — monitoring update recorded ${dueDateLabel(m.last_owner_update_at)}` };
        }
        if ((m.any_updates || 0) > 0) {
          // Someone else covered it (e.g. the owner was off) — still evidence, but name who.
          return { status: 'DONE', label: `Monitoring update recorded by ${m.last_author_name || 'another colleague'} (owner: ${owner})` };
        }
        return { status: 'PENDING', label: `Task not yet completed — awaiting ${owner} to record a monitoring update` };
      };
      const monitoring = monitoringAll.filter((m: any) => m.rm_attention || (m.due_at && new Date(m.due_at).getTime() <= Date.now()));
      for (const m of monitoringAll) {
        if (monitoring.includes(m)) continue;
        // Not yet due and no urgent flag: being managed by the named owner.
        if (String(m.decision_owner_id) === String(userId)) continue; // RM's own monitoring: nothing to wait on
        const followUp = monitoringFollowUp(m);
        waiting.push({ id:`monitor:${m.id}`, role, state:'WAITING', priority:'NORMAL', taskType:'MONITORING_WAIT',
          title:`Being monitored${m.owner_name ? ` by ${m.owner_name}` : ''}`, summary:m.what_is_happening || 'Signal under monitoring',
          reason:`Allocated to ${m.owner_name || 'a monitoring owner'}; returns to you for review on ${dueDateLabel(m.due_at)}.`,
          dueAt:m.due_at, serviceName:m.service_name, ownerName:m.owner_name, followUp,
          canonicalEntityType:'signal', canonicalEntityId:m.pulse_entry_id || m.id,
          route:m.pulse_entry_id ? `/signals/${m.pulse_entry_id}` : `/governance-dashboard`,
          actionLabel:'View', whyAmISeeingThis:`You allocated monitoring of this signal to ${m.owner_name || 'a Team Leader'}. It moves to Decisions Due on its review date.` });
      }
      for (const m of monitoring) needsYou.push({
        id:`monitor:${m.id}`, role, state:'NEEDS_YOU', priority: m.rm_attention ? 'URGENT' : 'DUE', taskType:'MONITORING_REVIEW',
        title: m.rm_attention ? 'Urgent: monitored signal needs you' : 'Review monitored concern',
        summary:m.what_is_happening || 'Monitoring review due',
        reason: m.rm_attention ? 'The monitoring owner flagged this signal for your immediate attention.' : 'The monitoring review point has been reached.',
        // Field report (26 Nov 2026): a Team Leader's "needs the RM's attention now" flag never
        // appeared on the RM's My Work -- MyWork.tsx actually DOES split needsYou by this category
        // field (myWork = category==='ASSIGNED', decisions = everything else), contrary to the
        // stale comment on GuidedWorkItem.category claiming the UI ignores it. Every item here was
        // left uncategorised, so it silently always fell into "Decisions Due". A TL-flagged urgent
        // item is personally directed at the RM right now, not a routine due-date decision, so it
        // belongs in My Work; the ordinary due-date review stays a Decision.
        category: m.rm_attention ? 'ASSIGNED' : 'DECISION',
        dueAt:m.due_at, serviceName:m.service_name,
        ownerName:m.owner_name, followUp: monitoringFollowUp(m),
        canonicalEntityType:'signal', canonicalEntityId:m.pulse_entry_id || m.id, requiredAction:'RM_MONITORING_REVIEW',
        completionCondition:'A new canonical RM decision is persisted for the monitored signal at its due review point.',
        route:m.pulse_entry_id ? `/governance-dashboard?pulseId=${m.pulse_entry_id}&houseId=${m.service_id}&guided=1&gw=monitor:${m.id}` : `/governance-dashboard?guided=1&gw=monitor:${m.id}`,
        actionLabel:'Review Monitoring', whyAmISeeingThis: m.rm_attention ? 'The Team Leader monitoring this signal flagged it as urgent.' : 'The review date for this monitored signal has been reached.'
      });

      const obligations = await safeRows(`
        SELECT o.id,o.obligation_type,o.subject_type,o.subject_id,o.due_at,o.reason,o.source_action_id,o.source_risk_id,o.source_escalation_id,o.source_cluster_id,
               COALESCE(r.title,ra.title,sc.cluster_label,e.reason) AS subject_title, h.name AS service_name,
               r.severity::text AS risk_severity, sc.linked_risk_id AS pattern_linked_risk_id
          FROM canonical_review_obligation_state_v o
          LEFT JOIN risks r ON r.id=COALESCE(o.source_risk_id, CASE WHEN o.subject_type='RISK' THEN o.subject_id END) AND r.company_id=o.company_id
          LEFT JOIN risk_actions ra ON ra.id=COALESCE(o.source_action_id, CASE WHEN o.subject_type='ACTION' THEN o.subject_id END) AND ra.company_id=o.company_id
          LEFT JOIN signal_clusters sc ON sc.id=COALESCE(o.source_cluster_id, CASE WHEN o.subject_type='PATTERN' THEN o.subject_id END) AND sc.company_id=o.company_id
          LEFT JOIN escalations e ON e.id=COALESCE(o.source_escalation_id, CASE WHEN o.subject_type='ESCALATION' THEN o.subject_id END) AND e.company_id=o.company_id
          LEFT JOIN houses h ON h.id=COALESCE(r.house_id,sc.house_id,e.house_id)
         WHERE o.company_id=$1 AND o.is_actionable AND o.is_due
           AND (o.owner_id IS NULL OR o.owner_id=$2 OR o.owner_role IN ('REGISTERED_MANAGER','ADMIN','SUPER_ADMIN'))
         ORDER BY o.due_at`, [companyId, userId]);
      for (const o of obligations) {
        const kind = String(o.obligation_type);
        let entity: EntityType='risk', label='Review', requiredAction=kind, canonicalId=o.subject_id, deepRoute='';
        const critical = o.risk_severity==='Critical';
        const riskId = o.source_risk_id || (o.subject_type === 'RISK' ? o.subject_id : null);
        const actionId = o.source_action_id || (o.subject_type === 'ACTION' ? o.subject_id : null);
        const escalationId = o.source_escalation_id || (o.subject_type === 'ESCALATION' ? o.subject_id : null);
        const patternId = o.source_cluster_id || (o.subject_type === 'PATTERN' ? o.subject_id : null);
        const patternRiskId = kind === 'PATTERN_REVIEW' ? o.pattern_linked_risk_id : null;

        if (kind==='ACTION_EFFECTIVENESS') {
          entity='effectiveness_review'; label='Review Effectiveness'; requiredAction='FINAL_EFFECTIVENESS_REVIEW';
          canonicalId=actionId || o.subject_id;
          deepRoute=`/effectiveness?focus=${canonicalId}&guided=1&gw=obligation:${o.id}`;
        } else if (kind==='PATTERN_REVIEW') {
          entity='pattern'; label='Review Pattern'; requiredAction='PATTERN_GOVERNANCE_REVIEW';
          canonicalId=patternId || o.subject_id;
          deepRoute=patternRiskId
            ? `/risk-register/${patternRiskId}?guided=1&gw=obligation:${o.id}`
            : `/systemic-patterns?focus=${canonicalId}&guided=1&gw=obligation:${o.id}`;
        } else if (!riskId && escalationId) {
          // An escalation-derived obligation (e.g. POST_ESCALATION_RISK) with NO linked risk is a
          // review of the ESCALATION itself — open the escalation, not a random risk. Previously
          // these fell through to the risk branch and landed on the wrong/awaiting risk.
          entity='escalation'; label='Review Escalation'; requiredAction='ESCALATION_REVIEW';
          canonicalId=escalationId;
          deepRoute=`/escalation-log?focus=${escalationId}&guided=1&gw=obligation:${o.id}`;
        } else {
          entity='risk'; label='Review Risk'; requiredAction='RM_RISK_REVIEW';
          canonicalId=riskId || o.subject_id;
          deepRoute=riskId
            ? `/risk-register/${riskId}?review=1&guided=1&gw=obligation:${o.id}`
            : `/risk-register?review=awaiting&guided=1&gw=obligation:${o.id}`;
        }
        needsYou.push({ id:`obligation:${o.id}`, role, state:'NEEDS_YOU', priority:priorityFor(o.due_at,critical), taskType:kind,
          title:o.subject_title || o.reason || 'Governance review due', summary:o.reason || 'A governance review obligation is due.', reason:o.reason || 'Review due.', dueAt:o.due_at, serviceName:o.service_name,
          canonicalEntityType:entity, canonicalEntityId:canonicalId, obligationId:o.id,
          concernRiskId: kind==='PATTERN_REVIEW' ? (patternRiskId || null) : (riskId || null), requiredAction,
          completionCondition: kind==='ACTION_EFFECTIVENESS' ? 'A FINAL effectiveness review is persisted for this action.'
            : kind==='PATTERN_REVIEW' ? 'A canonical pattern governance review is persisted and the review obligation is completed.'
            : 'An RM risk-review decision is persisted and all due obligations for this risk are completed.',
          route:deepRoute, actionLabel:label, whyAmISeeingThis:o.reason || 'This governance review obligation is due.' });
      }


      const escalations = await safeRows(`
        SELECT e.id,e.reason,e.priority,e.due_by,e.next_review_at,e.metadata,e.trigger_type,e.escalated_by,h.name AS service_name,
               da.due_date AS delegated_due_date, (au.first_name || ' ' || au.last_name) AS delegated_to_name,
               (eb.first_name || ' ' || eb.last_name) AS escalated_by_name, eb.role AS escalated_by_role
          FROM canonical_escalation_state_v e LEFT JOIN houses h ON h.id=e.house_id
          LEFT JOIN users eb ON eb.id = e.escalated_by
          LEFT JOIN LATERAL (
            SELECT ra.due_date, ra.assigned_to
              FROM canonical_action_state_v ra
             WHERE ra.company_id=e.company_id AND ra.escalation_id=e.id AND ra.is_open
             ORDER BY ra.due_date NULLS LAST LIMIT 1
          ) da ON TRUE
          LEFT JOIN users au ON au.id = da.assigned_to
          -- Current owner's role (Escalation handover brief, Nov 2026): once "Escalate further"
          -- moves an escalation up to a Director/RI, it stays e.is_open=true (not closed) for the
          -- rest of its life, so without this filter it kept showing in the RM's own Decisions Due
          -- forever -- it never left the RM's queue the way the acceptance test requires. Only show
          -- it here while the current owner is still at RM tier (or legacy records with no owner set).
          LEFT JOIN users eo ON eo.id = e.escalated_to
         WHERE e.company_id=$1 AND e.house_id=ANY($2::uuid[])
           AND e.is_open
           AND (eo.id IS NULL OR eo.role IN ('REGISTERED_MANAGER','RM','ADMIN','SUPER_ADMIN'))
         ORDER BY e.due_by NULLS FIRST`, [companyId, houses]);
      for (const e of escalations) {
        // 27 Oct field report: an escalation the RM had just reviewed and delegated (a genuinely
        // open action assigned to a TL, due in the future) still showed as URGENT/Needs You on
        // the RM side while the TL correctly saw it waiting in their own queue -- nothing told
        // the escalation item to step aside once a delegated decision existed, the way the
        // Monitor decision already does below. A delegated action due in the future moves this
        // to Waiting; it returns to Needs You once that action's own due date is reached (the
        // action itself then separately appears in the TL's Needs You), or sooner via
        // rmAttention/an urgent flag -- the same override signals used elsewhere here.
        // User-reported (15 Dec 2026): a Team Leader's progress update left "Update to acknowledge"
        // (EscalationLog.tsx's update_pending_ack, 7 Dec 2026) only ever surfaced if the RM happened
        // to browse into Escalation Log directly — a monitored/delegated escalation sat in Waiting
        // here (the branches below `continue` before the dueNow calculation runs at all), so the
        // risk of missing an important update to acknowledge was real.
        // Corrective plan (18 Dec 2026, item 5): the legacy binary metadata.update_pending_ack flag
        // is retired here — it could only ever mean "the RM", never named a specific recipient, and
        // could go stale once a new, correctly-routed acknowledgement row existed for the same
        // escalation. ackedEscalations (built above from escalation_update_acknowledgements, the
        // canonical migration-232 table) is the single source of truth for "does THIS user have a
        // pending update on this escalation" — reused here instead of re-deriving it.
        const pendingAckForMe = ackedEscalations.has(e.id);
        const delegatedDueFuture = !!e.delegated_due_date && new Date(e.delegated_due_date).getTime() > Date.now();
        const rmAttentionFlag = e.metadata?.rm_attention === true || e.metadata?.rm_attention === 'true';
        if (delegatedDueFuture && !rmAttentionFlag && !pendingAckForMe) {
          waiting.push({ id:`escalation:${e.id}`, role, state:'WAITING', priority:'NORMAL', taskType:'ESCALATION_DELEGATED_WAIT',
            title:'Being managed', summary:e.reason || 'Escalation delegated to a Team Leader',
            reason:`Delegated to ${e.delegated_to_name || 'a Team Leader'}, due ${new Date(e.delegated_due_date).toLocaleDateString('en-GB')}.`,
            dueAt:e.delegated_due_date, serviceName:e.service_name,
            canonicalEntityType:'escalation', canonicalEntityId:e.id,
            route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation:${e.id}`,
            actionLabel:'View', whyAmISeeingThis:'You delegated this escalation and the assigned action is not yet due.' });
          continue;
        }
        // Escalation Monitoring correction (14 Oct 2026): a valid Continue-monitoring decision (named
        // owner + future next_review_at) is a governance decision, not an unfinished review. Respect it
        // — sit the escalation in Waiting/Being managed — until the review point is reached, an urgent
        // TL update is flagged, or the monitoring owner becomes invalid. due_by (the original SLA) is
        // never used to manufacture a second routine decision while monitoring is active.
        const monitoringOwnerId = e.metadata?.monitoring_owner_id || null;
        const rmAttention = e.metadata?.rm_attention === true || e.metadata?.rm_attention === 'true';
        // UK day boundary (Nov 2026 brief follow-up #11): next_review_at is a date-only value
        // (<input type="date"> in EscalationLog.tsx) and was compared as an exact UTC instant —
        // `new Date("2026-07-25")` parses as UTC midnight, which is UK 01:00 during BST, so the
        // review briefly looked "not yet due" for the first hour of its UK due date in summer.
        // isDueByToday() already compares UK calendar days correctly (used for actions/signals
        // elsewhere in this file) — reused here for the same date-only semantics.
        const reviewDue = isDueByToday(e.next_review_at);
        const validMonitoring = !!monitoringOwnerId && !reviewDue && !rmAttention && !pendingAckForMe;

        if (validMonitoring) {
          waiting.push({ id:`escalation:${e.id}`, role, state:'WAITING', priority:'NORMAL', taskType:'ESCALATION_MONITORING_WAIT',
            title:'Being managed', summary:e.reason || 'Escalation under active monitoring',
            reason:`Monitoring continues until ${new Date(e.next_review_at as string).toLocaleDateString('en-GB')} or an urgent update.`,
            dueAt:e.next_review_at, serviceName:e.service_name,
            canonicalEntityType:'escalation', canonicalEntityId:e.id,
            route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation:${e.id}`,
            actionLabel:'View', whyAmISeeingThis:'You decided to continue monitoring this escalation; it returns to you at the scheduled review or sooner if the Team Leader flags something urgent.' });
          continue;
        }

        // Bug fix (confirmed live, 22 Oct 2026, user-reported): an escalation that has never been
        // triaged (no next_review_at) but has a future due_by was showing in Decisions Due
        // immediately on creation, labelled URGENT regardless of how far off its response date
        // was -- because escalations default to priority='Urgent' at creation (pulse.service.ts,
        // governanceDecisions.service.ts), the computed URGENT badge here was not a genuine
        // override signal, just the default. Only a real override (rmAttention, or a next_review_at
        // that has actually arrived -- handled above) now keeps an escalation in Decisions Due
        // ahead of its own due_by; otherwise it waits until its response date.
        // Bug fix (27 Oct, field report): this checked only whether next_review_at was SET, not
        // whether that review date had actually arrived -- so an escalation the RM had just
        // reviewed and allocated to a TL with a genuine future review date (e.g. 29 Oct) showed
        // as URGENT/Needs You immediately, contradicting the comment directly above this line
        // and the TL's own correctly-waiting view of the same escalation. Only a review point
        // that has actually been reached pulls it back into Decisions Due early.
        // Same UK day-boundary fix as `reviewDue` above.
        const nextReviewDue = !!e.next_review_at && isDueByToday(e.next_review_at);
        // Bug fix (6 Nov 2026, user-reported: "urgent open escalations are sitting on escalations
        // tab not showing on my work"): the 22/27 Oct fix above correctly stopped every escalation
        // showing as URGENT/Needs You immediately, because the RM's manual "Escalate" governance
        // decision ALWAYS hardcodes priority='Urgent' regardless of real severity
        // (governanceDecisions.service.ts) -- so that badge alone was never a genuine signal there.
        // But the SAFETY-NET path (pulse.service.ts, trigger_type='SIGNAL_FLAG') sets priority
        // genuinely from the signal's own severity (Critical/High→Urgent/Normal) -- that IS a real
        // signal, and a never-yet-reviewed Urgent/Critical safety-net escalation waiting up to 48
        // hours (its default due_by) for a response is exactly the gap reported (confirmed live: a
        // High-severity "emergency hospital admission" escalation, priority Urgent, sitting in
        // Waiting). Only the genuinely-scored path gets this override, not the Escalate default.
        const genuinelyUrgent = e.trigger_type !== 'GOVERNANCE_DECISION' && ['Urgent', 'Critical'].includes(e.priority);
        // User-reported (17 Nov 2026): "if I work on something from daily oversight it goes
        // automatically to escalations, which is okay, but I also want to see it here on my work
        // as well." An RM's own "Escalate" decision (trigger_type='GOVERNANCE_DECISION') creates
        // the escalation with escalated_by = that RM, but had to wait out its 48h due_by (or a
        // later-set next_review_at) before resurfacing in Needs You — so the escalation the RM
        // just acted on vanished from My Work into only the Escalations tab until then. The RM who
        // raised it, before it has even had its first triage (no next_review_at yet, not
        // delegated), should keep seeing it as active work, not wait on the SLA clock.
        const ownUntriagedEscalation = e.trigger_type === 'GOVERNANCE_DECISION' && String(e.escalated_by) === String(userId) && !e.next_review_at;
        const dueNow = rmAttention || nextReviewDue || genuinelyUrgent || ownUntriagedEscalation || pendingAckForMe || isDueByToday(e.due_by);
        // User-reported (7 Dec 2026): "any escalation from RI should indicate that its from RI" --
        // name who flagged the urgent update (rm_attention_by_name/role, set by addProgress) and,
        // failing that, who originally raised the escalation (escalated_by_name/role).
        const flaggedByLabel = e.metadata?.rm_attention_by_name
          ? ` (flagged by ${e.metadata.rm_attention_by_name}${e.metadata.rm_attention_by_role ? `, ${roleLabel(e.metadata.rm_attention_by_role)}` : ''})`
          : '';
        const raisedByLabel = e.escalated_by_name ? ` Raised by ${e.escalated_by_name} (${roleLabel(e.escalated_by_role)}).` : '';
        const reason = rmAttention ? `The monitoring owner flagged this escalation for your immediate attention${flaggedByLabel}.`
          : (pendingAckForMe ? `${e.metadata?.update_pending_ack_by_name || 'The Team Leader'} added a progress update that needs your acknowledgement.`
          : (nextReviewDue ? 'The monitoring review point has been reached.'
          : (genuinelyUrgent ? `This escalation was raised from a ${e.priority}-priority signal and needs immediate review.${raisedByLabel}`
          : (ownUntriagedEscalation ? 'You escalated this from Daily Oversight and it still needs its first triage.'
          : (e.due_by && new Date(e.due_by).getTime() <= Date.now() ? `The escalation response date has been reached.${raisedByLabel}`
          : dueNow ? `An open escalation needs active follow-up.${raisedByLabel}` : `Due ${dueDateLabel(e.due_by)} — not yet due.`)))));
        // Once a review decision has set a next_review_at, THAT is the live due/review date to
        // display — e.due_by is the original SLA and goes stale the moment a later review point
        // is agreed (the exact staleness the field report caught).
        const item: GuidedWorkItem = { id:`escalation:${e.id}`, role, state: dueNow ? 'NEEDS_YOU' : 'WAITING', priority: (rmAttention || pendingAckForMe) ? 'URGENT' : priorityFor(e.due_by,['Urgent','Critical'].includes(e.priority)), taskType:'ESCALATION_REVIEW',
          title: rmAttention ? 'Urgent: monitored escalation needs you' : (pendingAckForMe ? 'Update to acknowledge' : 'Review open escalation'), summary:e.reason || 'Open escalation needs review', reason, dueAt: e.next_review_at || e.due_by, serviceName:e.service_name,
          // Same My Work/Decisions Due split fix as the signal monitoring item above: a TL's urgent
          // flag, or a progress update awaiting the RM's acknowledgement, is personally directed at
          // the RM, not a routine decision.
          category: (rmAttention || pendingAckForMe) ? 'ASSIGNED' : 'DECISION',
          canonicalEntityType:'escalation', canonicalEntityId:e.id, requiredAction:'ESCALATION_REVIEW',
          completionCondition:'Review the escalation and record its canonical next step, or close it through the existing escalation workflow.',
          route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation:${e.id}`,
          actionLabel:'Review Escalation', whyAmISeeingThis: rmAttention ? `The ${e.metadata?.rm_attention_by_role ? roleLabel(e.metadata.rm_attention_by_role) : 'Team Leader'} monitoring this escalation flagged it as urgent${flaggedByLabel}.` : (e.due_by && new Date(e.due_by).getTime() <= Date.now() ? `This escalation is open and its response date has arrived.${raisedByLabel}` : dueNow ? `This escalation is open and needs review.${raisedByLabel}` : `This escalation is open but its response date is not until ${dueDateLabel(e.due_by)}.`) };
        (dueNow ? needsYou : waiting).push(item);
      }

      // Deferred learning ("Not yet assessed") returns to the queue when the review date the RM set
      // has arrived — so a lesson that was parked for later cannot drift unassessed. Scoped to the
      // user's houses, plus any deferral they personally own.
      const dueLearning = await safeRows(`
        SELECT lr.id, lr.review_date, lr.house_id, h.name AS service_name,
               sa.title AS source_action_title
          FROM learning_records lr
          LEFT JOIN houses h ON h.id=lr.house_id
          LEFT JOIN risk_actions sa ON sa.id=lr.source_id AND lr.source_type='EFFECTIVENESS'
         WHERE lr.company_id=$1 AND lr.state='NOT_YET_ASSESSED'
           AND lr.review_date IS NOT NULL AND lr.review_date <= CURRENT_DATE
           AND (lr.house_id=ANY($2::uuid[]) OR lr.house_id IS NULL OR lr.owner_id=$3)
         ORDER BY lr.review_date`, [companyId, houses, userId]);
      for (const l of dueLearning) needsYou.push({ id:`learning:${l.id}`, role, state:'NEEDS_YOU', priority:priorityFor(l.review_date), taskType:'LEARNING_REVIEW',
        title:'Complete learning assessment', summary:l.source_action_title ? `Deferred lesson from: ${l.source_action_title}` : 'A deferred learning assessment is due', reason:'The learning assessment date you set has been reached.', dueAt:l.review_date, serviceName:l.service_name,
        canonicalEntityType:'learning', canonicalEntityId:l.id, requiredAction:'ASSESS_LEARNING',
        completionCondition:'Record the lesson (or that no learning was identified) for this deferred assessment.',
        route:`/learning?focus=${l.id}&gw=learning:${l.id}`,
        actionLabel:'Complete Assessment', whyAmISeeingThis:'You scheduled this learning assessment and its date has arrived.' });

      // A lesson identified but never implemented, and a change implemented but never verified,
      // are the two gaps the 24 Oct Learning Workflow brief found: the register could sit at
      // "Recorded" or "Change implemented" indefinitely with nothing pushing it forward.
      // 30 Oct 2026 developer correction brief ("Learning assignment and review queue
      // routing") — code confirmed, but NOT the brief's own stated cause: these queries were
      // already inside the TEAM_LEADER branch (not an "RM/Admin branch" as the brief claimed —
      // verified false against this live code in an earlier session). The REAL gap: when an RM
      // records learning with a change needed, LearningCapture.tsx DOES collect and save an
      // accountable owner_id (needsOwner = state IDENTIFIED && change_needed set) — but this
      // query ignored it entirely and surfaced the item to every Team Leader with house access,
      // not the one named owner. Restrict to the assigned owner when one is set; records with no
      // owner (legacy, or genuinely unassigned) keep the existing house-wide broadcast so nothing
      // already-working stops being visible.
      const pendingImplementation = await safeRows(`
        SELECT lr.id, lr.house_id, h.name AS service_name, sa.title AS source_action_title
          FROM learning_records lr
          LEFT JOIN houses h ON h.id=lr.house_id
          LEFT JOIN risk_actions sa ON sa.id=lr.source_id AND lr.source_type='EFFECTIVENESS'
         WHERE lr.company_id=$1 AND lr.state='IDENTIFIED' AND lr.progress='RECORDED'
           AND (lr.house_id=ANY($2::uuid[]) OR lr.house_id IS NULL)
           AND (lr.owner_id IS NULL OR lr.owner_id=$3)
         ORDER BY lr.created_at`, [companyId, houses, userId]);
      for (const l of pendingImplementation) needsYou.push({ id:`learning-implement:${l.id}`, role, state:'NEEDS_YOU', priority:'NORMAL', taskType:'LEARNING_REVIEW',
        title:'Record learning implementation', summary:l.source_action_title ? `Lesson from: ${l.source_action_title}` : 'A recorded lesson needs its change implemented', reason:'This learning has been identified but no implementation has been recorded.', serviceName:l.service_name,
        canonicalEntityType:'learning', canonicalEntityId:l.id, requiredAction:'IMPLEMENT_LEARNING',
        completionCondition:'Record the change that was made as a result of this learning.',
        route:`/learning?focus=${l.id}&gw=learning-implement:${l.id}`,
        actionLabel:'Record Implementation', whyAmISeeingThis:'A lesson was identified here and the change it calls for has not yet been recorded.' });

      // 27 Oct developer review, P1: a non-Effective verification now stays at CHANGE_IMPLEMENTED
      // (it is genuinely not yet confirmed) with a review_due_at follow-up date rather than falsely
      // advancing to IMPROVEMENT_VERIFIED. A record with a FUTURE follow-up date must not re-appear
      // here as an ordinary "needs verifying now" item -- it belongs in Waiting until that date,
      // per the owner's own instruction (27 Oct): "if outcome is not effective we need a review
      // date which will go on waiting and then on decision due on the day".
      const pendingVerification = await safeRows(`
        SELECT lr.id, lr.house_id, h.name AS service_name, sa.title AS source_action_title
          FROM learning_records lr
          LEFT JOIN houses h ON h.id=lr.house_id
          LEFT JOIN risk_actions sa ON sa.id=lr.source_id AND lr.source_type='EFFECTIVENESS'
         WHERE lr.company_id=$1 AND lr.progress='CHANGE_IMPLEMENTED'
           AND (lr.verification_review_due_at IS NULL OR lr.verification_review_due_at <= CURRENT_DATE)
           AND (lr.house_id=ANY($2::uuid[]) OR lr.house_id IS NULL)
         ORDER BY lr.implemented_at`, [companyId, houses]);
      for (const l of pendingVerification) needsYou.push({ id:`learning-verify:${l.id}`, role, state:'NEEDS_YOU', priority:'NORMAL', taskType:'LEARNING_REVIEW',
        title:'Verify learning improvement', summary:l.source_action_title ? `Lesson from: ${l.source_action_title}` : 'An implemented change needs its effect verified', reason:'The change was implemented but its effect has not been formally verified.', serviceName:l.service_name,
        canonicalEntityType:'learning', canonicalEntityId:l.id, requiredAction:'VERIFY_LEARNING',
        completionCondition:'Verify whether the implemented change actually improved the position, with evidence.',
        route:`/learning?focus=${l.id}&gw=learning-verify:${l.id}`,
        actionLabel:'Verify Improvement', whyAmISeeingThis:'A change was implemented from this lesson and its effect is due a formal verification.' });

      const followUpVerification = await safeRows(`
        SELECT lr.id, lr.house_id, h.name AS service_name, sa.title AS source_action_title,
               lr.verification_review_due_at, lr.verification_outcome
          FROM learning_records lr
          LEFT JOIN houses h ON h.id=lr.house_id
          LEFT JOIN risk_actions sa ON sa.id=lr.source_id AND lr.source_type='EFFECTIVENESS'
         WHERE lr.company_id=$1 AND lr.progress='CHANGE_IMPLEMENTED' AND lr.verification_review_due_at IS NOT NULL
           AND (lr.house_id=ANY($2::uuid[]) OR lr.house_id IS NULL)
         ORDER BY lr.verification_review_due_at`, [companyId, houses]);
      for (const l of followUpVerification) {
        const dueNow = !!l.verification_review_due_at && new Date(l.verification_review_due_at).getTime() <= Date.now();
        const item: GuidedWorkItem = { id:`learning-followup:${l.id}`, role, state: dueNow ? 'NEEDS_YOU' : 'WAITING', priority:'NORMAL', taskType:'LEARNING_REVIEW',
          title: dueNow ? 'Re-verify learning improvement' : 'Being managed', summary:l.source_action_title ? `Lesson from: ${l.source_action_title}` : 'A learning follow-up review is scheduled',
          reason: dueNow ? `Previously rated ${l.verification_outcome} — follow-up review is due.` : `Previously rated ${l.verification_outcome}. Follow-up review due ${new Date(l.verification_review_due_at).toLocaleDateString('en-GB')}.`,
          dueAt:l.verification_review_due_at, serviceName:l.service_name,
          canonicalEntityType:'learning', canonicalEntityId:l.id, requiredAction:'VERIFY_LEARNING',
          completionCondition:'Verify whether the implemented change actually improved the position, with evidence.',
          route:`/learning?focus=${l.id}&gw=learning-followup:${l.id}`,
          actionLabel: dueNow ? 'Verify Improvement' : 'View', whyAmISeeingThis:'This lesson\'s earlier verification was not Effective, so a follow-up review date was set.' };
        (dueNow ? needsYou : waiting).push(item);
      }

      // Weekly Governance is a review of the PREVIOUS completed Monday-Sunday evidence period.
      // It becomes actionable only when the provider-local configured cadence is reached.
      // The review spine is not just "this week": a missed week stays owed until it is done, so the
      // queue must show the BACKLOG (up to 8 weeks) per house — that is how ageing/"how many were
      // missed" becomes visible. Each week is generated at the provider-configured day/time, and only
      // weeks whose review time has passed and have no completed review are surfaced.
      const weekly = await safeRows(`
        WITH cfg AS (
          -- Effective-dated schedule in force today (matches overview()/ageing), so the Guided
          -- Work backlog and the dashboards compute identical periods and due dates.
          SELECT COALESCE(NULLIF(c.governance_timezone,''),'Europe/London') AS tz,
                 COALESCE(v.review_dow, c.weekly_governance_review_dow, 1) AS review_dow,
                 COALESCE(v.review_time, c.weekly_governance_review_time, '09:00'::time) AS review_time
            FROM companies c
            LEFT JOIN LATERAL (
              SELECT review_dow, review_time FROM company_schedule_versions
               WHERE company_id=c.id AND effective_from <= (NOW() AT TIME ZONE COALESCE(NULLIF(c.governance_timezone,''),'Europe/London'))::date
               ORDER BY effective_from DESC LIMIT 1
            ) v ON TRUE
           WHERE c.id=$1
        ), local_clock AS (
          SELECT (NOW() AT TIME ZONE cfg.tz) AS local_now, cfg.*
            FROM cfg
        ), weeks AS (
          SELECT g.n,
                 (date_trunc('week',local_now)::date - 1 - (g.n * 7)) AS week_ending,
                 (date_trunc('week',local_now)::date - (g.n * 7)
                   + ((review_dow + 7 - EXTRACT(DOW FROM date_trunc('week',local_now)::date)::int) % 7)
                   + review_time) AS due_local,
                 local_now
            FROM local_clock, generate_series(0, 7) AS g(n)
        )
        SELECT h.id,h.name,w.week_ending,w.due_local
          FROM canonical_house_state_v h
          CROSS JOIN weeks w
          -- Adoption floor: only count weeks from the house's FIRST completed review onward, so a
          -- house that has been doing reviews and skipped a week shows that week, but pre-adoption
          -- weeks are never surfaced as "missed". A house that has never reviewed shows the current
          -- week only (n=0) — its starting obligation, not 8 weeks of retrospective noise.
          LEFT JOIN LATERAL (
            SELECT MIN(week_ending) AS first_week FROM weekly_reviews wr2
             WHERE wr2.company_id=h.company_id AND wr2.house_id=h.id
               AND wr2.status IN ('pending_validation','LOCKED','published')
          ) fr ON TRUE
         WHERE h.company_id=$1 AND h.is_active
           AND w.local_now >= w.due_local
           AND ( (fr.first_week IS NULL AND w.n = 0) OR (fr.first_week IS NOT NULL AND date_trunc('week', w.week_ending) >= date_trunc('week', fr.first_week)) )
           AND NOT EXISTS (
             SELECT 1 FROM weekly_reviews wr
              WHERE wr.company_id=h.company_id AND wr.house_id=h.id
                -- Match on the ISO WEEK, not the exact date: reviews are saved with whatever date the
                -- RM picked (often not the canonical Sunday week-ending), so an exact-date match left
                -- completed reviews sitting on the queue every week. Same ISO week = the same review.
                AND date_trunc('week', wr.week_ending) = date_trunc('week', w.week_ending)
                AND wr.status IN ('pending_validation','LOCKED','published')
           )
         ORDER BY h.name, w.week_ending`, [companyId]);
      for (const h of weekly) {
        const wk = weekKey(h.week_ending);
        const daysOverdue = h.due_local ? Math.max(0, Math.floor((Date.now() - new Date(h.due_local).getTime()) / 86400000)) : 0;
        const overdue = daysOverdue >= 1;
        needsYou.push({
          // Each week is its own concern (composite id) so the backlog is NOT collapsed by dedupe —
          // three missed weeks for a house must show as three items, which is how ageing is seen.
          id:`weekly:${h.id}:${wk}`, role, state:'NEEDS_YOU',
          priority: daysOverdue >= 7 ? 'URGENT' : (overdue ? 'DUE' : 'NORMAL'), taskType:'WEEKLY_GOVERNANCE',
          title:`Complete Weekly Governance · ${h.name}${overdue ? ` · ${daysOverdue}d overdue` : ''}`,
          summary:`Review the completed week ending ${fmtWeek(h.week_ending)}.${overdue ? ` This review is ${daysOverdue} day(s) overdue.` : ''}`,
          reason:`Weekly Governance became due at the provider-local configured review time.`, serviceName:h.name, dueAt:h.due_local,
          canonicalEntityType:'weekly_governance', canonicalEntityId:`${h.id}:${wk}`, requiredAction:'WEEKLY_GOVERNANCE_REVIEW',
          completionCondition:'The specified service/week review is submitted into the existing weekly governance lifecycle.',
          route:`/weekly-review?guided=1&gw=weekly:${h.id}:${wk}&houseId=${h.id}&weekEnding=${wk}`,
          actionLabel:'Start Weekly Review', whyAmISeeingThis:'The previous completed governance week is now due for RM review under the provider governance cadence.' });
      }

      // Waiting = open actions in scoped services owned by someone else.
      const waitingActions = await safeRows(`
        SELECT ra.id,ra.title,ra.due_date,u.first_name,u.last_name,h.name AS service_name
          FROM canonical_action_state_v ra JOIN canonical_risk_state_v r ON r.id=ra.risk_id AND r.company_id=ra.company_id
          LEFT JOIN users u ON u.id=ra.assigned_to LEFT JOIN houses h ON h.id=r.house_id
         WHERE ra.company_id=$1 AND r.house_id=ANY($2::uuid[]) AND ra.is_open
           AND ra.assigned_to IS NOT NULL AND ra.assigned_to<>$3
         ORDER BY ra.due_date NULLS LAST LIMIT 20`, [companyId,houses,userId]);
      for (const a of waitingActions) waiting.push({ id:`waiting_action:${a.id}`, role, state:'WAITING', priority:'NORMAL', taskType:'WAITING_ACTION', title:a.title || 'Action in progress',
        summary:`Assigned to ${[a.first_name,a.last_name].filter(Boolean).join(' ') || 'another owner'}`, reason:'Another owner has the next action.', dueAt:a.due_date, serviceName:a.service_name,
        canonicalEntityType:'action', canonicalEntityId:a.id, route:`/my-actions?focus=${a.id}&guided=1&gw=waiting_action:${a.id}`,
        actionLabel:'View', whyAmISeeingThis:'This linked action remains open, but another owner is responsible for the next step.' });
    }

    // RI Queries (scoped and confirmed 21 Oct 2026): an OPEN query assigned to this user needs an
    // evidenced answer; an ANSWERED query this user raised needs them to review it and either close
    // it satisfied or reopen with a reason. Role-agnostic — a query's assigned_to/raised_by is
    // whichever RM/Director/RI/Admin it actually names, not inferred from role.
    if (['REGISTERED_MANAGER','DIRECTOR','RESPONSIBLE_INDIVIDUAL','ADMIN','SUPER_ADMIN'].includes(role)) {
      const toAnswer = await safeRows(`
        SELECT q.id, q.subject, q.raised_at, h.name AS service_name
          FROM governance_queries q LEFT JOIN houses h ON h.id=q.house_id
         WHERE q.company_id=$1 AND q.assigned_to=$2 AND q.status='OPEN'
         ORDER BY q.raised_at`, [companyId, userId]);
      for (const q of toAnswer) needsYou.push({
        id:`query_answer:${q.id}`, role, state:'NEEDS_YOU', priority:'NORMAL', taskType:'QUERY_ANSWER',
        title:'Query raised', summary:q.subject, reason:'An RI/Director query needs an evidenced answer.',
        dueAt:null, serviceName:q.service_name, canonicalEntityType:'query', canonicalEntityId:q.id, requiredAction:'ANSWER_QUERY',
        completionCondition:'An evidenced answer is recorded for this query.', route:`/queries?focus=${q.id}&guided=1&gw=query_answer:${q.id}`,
        actionLabel:'Answer', whyAmISeeingThis:'This query was raised against you or your service and is awaiting your answer.'
      });
      const toReview = await safeRows(`
        SELECT q.id, q.subject, q.response_text, q.responded_at, h.name AS service_name
          FROM governance_queries q LEFT JOIN houses h ON h.id=q.house_id
         WHERE q.company_id=$1 AND q.raised_by=$2 AND q.status='ANSWERED'
         ORDER BY q.responded_at`, [companyId, userId]);
      for (const q of toReview) needsYou.push({
        id:`query_review:${q.id}`, role, state:'NEEDS_YOU', priority:'NORMAL', taskType:'QUERY_REVIEW',
        title:'Query answered — review', summary:q.response_text || q.subject, reason:'Your query has been answered and is awaiting your review.',
        dueAt:null, serviceName:q.service_name, canonicalEntityType:'query', canonicalEntityId:q.id, requiredAction:'REVIEW_QUERY_ANSWER',
        completionCondition:'The query is closed as satisfied, or reopened with a reason.', route:`/queries?focus=${q.id}&guided=1&gw=query_review:${q.id}`,
        actionLabel:'Review answer', whyAmISeeingThis:'You raised this query and it now has an answer for you to accept or challenge.'
      });
    }

    // Escalation handover (Developer brief, Nov 2026 — "Escalation handover in My Work"):
    // escalations.service.ts's escalateFurther() (RM -> Director -> RI) moves e.escalated_to to the
    // next role, resets the SLA, records history and notifies — but this file had NO Director or RI
    // branch that ever read the escalations table at all, confirmed against live code, so a
    // successfully-transferred escalation never appeared under Needs Your Decision for the named
    // recipient. No new schema is needed: a pending handover is just the open escalation whose
    // CURRENT owner (escalated_to) is this exact user and who has not yet recorded a valid next
    // step. "Continue monitoring" (a named monitoring owner + a future next_review_at, the same
    // validMonitoring test used by the RM queue above and by EscalationLog.tsx) is the one next
    // step modelled here as clearing the item to Waiting; recording any other decision (acknowledge,
    // escalate further again, assign an action, or close it) removes it from is_open or moves
    // escalated_to off this user entirely, which naturally drops it out of this query.
    const loadEscalationHandover = async () => {
      const rows = await safeRows(`
        SELECT e.id, e.reason, e.priority, e.due_by, e.next_review_at, e.metadata,
               h.name AS service_name, (eb.first_name || ' ' || eb.last_name) AS escalated_by_name
          FROM canonical_escalation_state_v e
          LEFT JOIN houses h ON h.id = e.house_id
          LEFT JOIN users eb ON eb.id = e.escalated_by
         WHERE e.company_id=$1 AND e.escalated_to=$2 AND e.is_open
         ORDER BY e.due_by NULLS FIRST`, [companyId, userId]);
      for (const e of rows) {
        const monitoringOwnerId = e.metadata?.monitoring_owner_id || null;
        const rmAttention = e.metadata?.rm_attention === true || e.metadata?.rm_attention === 'true';
        const reviewDue = !e.next_review_at || new Date(e.next_review_at).getTime() <= Date.now();
        const validMonitoring = !!monitoringOwnerId && !reviewDue && !rmAttention;
        if (validMonitoring) {
          waiting.push({ id:`escalation:${e.id}`, role, state:'WAITING', priority:'NORMAL', taskType:'ESCALATION_MONITORING_WAIT',
            title:'Being managed', summary:e.reason || 'Escalation under active monitoring',
            reason:`Monitoring continues until ${new Date(e.next_review_at as string).toLocaleDateString('en-GB')} or an urgent update.`,
            dueAt:e.next_review_at, serviceName:e.service_name,
            canonicalEntityType:'escalation', canonicalEntityId:e.id,
            route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation:${e.id}`,
            actionLabel:'View', whyAmISeeingThis:'You decided to continue monitoring this escalation; it returns to you at the scheduled review or sooner if flagged urgent.' });
          continue;
        }
        const senderLabel = (e.escalated_by_name || '').trim() || 'a colleague';
        needsYou.push({
          id:`escalation:${e.id}`, role, state:'NEEDS_YOU',
          priority: rmAttention ? 'URGENT' : priorityFor(e.due_by, ['Urgent','Critical'].includes(e.priority)),
          taskType:'ESCALATION_REVIEW',
          title:'Escalation handed to you', summary:e.reason || 'Open escalation needs your decision',
          reason:`Escalated to you by ${senderLabel}${e.reason ? `: ${e.reason}` : ''}.`,
          dueAt:e.due_by, serviceName:e.service_name,
          canonicalEntityType:'escalation', canonicalEntityId:e.id, requiredAction:'ESCALATION_REVIEW',
          completionCondition:'Review the escalation and record its canonical next step, or close it through the existing escalation workflow.',
          route:`/escalation-log?focus=${e.id}&guided=1&gw=escalation:${e.id}`,
          actionLabel:'Review Escalation',
          whyAmISeeingThis:`This escalation was passed up to you by ${senderLabel} and needs your decision as the current owner.`
        });
      }
    };

    // DIRECTOR: weekly validations, cross-service patterns, strategic/critical risks and incomplete effectiveness.
    if (role === 'DIRECTOR') {
      await loadEscalationHandover();
      // Director Mobile My Work Navigation correction (13 Oct 2026): the Director's own personal
      // "overdue actions"/"assigned actions requiring attention" counts must come from the SAME
      // canonical action population this queue returns — not a separately-computed card total that
      // has no matching list to open. Mirrors the Team Leader assigned-action query above.
      const directorActions = await safeRows(`
        SELECT ra.id, ra.title, ra.due_date, ra.activity_type, h.name AS service_name
          FROM canonical_action_state_v ra
          LEFT JOIN risks r ON r.id=ra.risk_id AND r.company_id=ra.company_id
          LEFT JOIN houses h ON h.id=r.house_id
         WHERE ra.company_id=$1 AND ra.assigned_to=$2
           AND ra.is_open
         ORDER BY ra.due_date NULLS LAST, ra.created_at`, [companyId, userId]);
      // Same Nov 2026 brief fix as the Team Leader block above: a future deadline alone must not
      // move actionable assigned work into Waiting.
      for (const a of directorActions) {
        const dueNow = isDueByToday(a.due_date);
        const recurring = a.activity_type === 'recurring_governance';
        const item: GuidedWorkItem = {
          id:`action:${a.id}`, role, state:'NEEDS_YOU', priority:priorityFor(a.due_date), taskType:'ASSIGNED_ACTION',
          title:a.title || (recurring ? 'Record supervision outcome' : 'Complete assigned action'), summary:'Complete the assigned governance action and record factual completion evidence.',
          reason: dueNow ? 'This governance action is personally assigned to you.' : `Upcoming — due ${dueDateLabel(a.due_date)}. You can start now.`,
          dueAt:a.due_date, serviceName:a.service_name,
          canonicalEntityType:'action', canonicalEntityId:a.id, requiredAction:'COMPLETE_ASSIGNED_ACTION',
          completionCondition:'The assigned action is completed through the canonical completion service with factual completion evidence.',
          route: recurring ? `/supervision-outcome?focus=${a.id}&guided=1&gw=action:${a.id}` : `/my-actions?view=mine&focus=${a.id}&guided=1&gw=action:${a.id}`,
          actionLabel: recurring ? 'Record Outcome' : 'Complete Action', whyAmISeeingThis: dueNow ? 'This action is assigned to you and remains open.' : `This action is assigned to you, due ${dueDateLabel(a.due_date)} — you can begin it any time before then.`
        };
        needsYou.push(item);
      }

      const weekly = await safeRows(`SELECT id,week_ending FROM weekly_reviews WHERE company_id=$1 AND status='pending_validation' AND validation_status='Pending' ORDER BY week_ending`,[companyId]);
      for (const w of weekly) needsYou.push({id:`director_weekly:${w.id}`,role,state:'NEEDS_YOU',priority:'DUE',taskType:'WEEKLY_VALIDATION',title:'Validate weekly governance review',summary:`Week ending ${fmtWeek(w.week_ending)}`,reason:'A Registered Manager weekly review is awaiting Director validation.',canonicalEntityType:'weekly_governance',canonicalEntityId:w.id,requiredAction:'DIRECTOR_WEEKLY_VALIDATION',
completionCondition:'The specified weekly review is validated through the existing Director validation function.',
route:`/weekly-review/${w.id}?guided=1&gw=director_weekly:${w.id}`,actionLabel:'Validate Review',whyAmISeeingThis:'This weekly review has been submitted for Director validation.'});

      // Director oversight is CROSS-SERVICE (systemic) patterns only — individual per-service /
      // per-person patterns are the RM's operational work on the RM pipeline, not leadership review.
      // Show a systemic pattern when its review is due, or when it is escalated AND not yet reviewed;
      // once the Director reviews it (last_reviewed_at set, next review date in the future) it clears
      // until it is next due, so a reviewed pattern no longer sits on the queue.
      // A pattern whose linked risk is CLOSED no longer needs leadership review — its concern is
      // resolved everywhere else (register, oversight, escalations), so it must not keep nagging on
      // the Director's Guided Work queue (field-test issue, closed-risk pattern lingering).
      const patterns = await safeRows(`SELECT sc.id,sc.cluster_label,sc.trajectory::text,sc.linked_risk_id,h.name AS service_name FROM canonical_pattern_state_v sc LEFT JOIN houses h ON h.id=sc.house_id WHERE sc.company_id=$1 AND sc.is_active AND sc.scope='cross_service' AND (sc.review_due OR (sc.canonical_status='ESCALATED' AND sc.last_reviewed_at IS NULL)) AND NOT (sc.linked_risk_id IS NOT NULL AND EXISTS (SELECT 1 FROM canonical_risk_state_v r WHERE r.id=sc.linked_risk_id AND r.company_id=sc.company_id AND r.is_closed)) ORDER BY sc.updated_at DESC LIMIT 20`,[companyId]);
      // A promoted pattern opens the actual linked risk; an unpromoted one opens the pattern register.
      for (const p of patterns) needsYou.push({id:`director_pattern:${p.id}`,role,state:'NEEDS_YOU',priority:p.trajectory==='Critical'?'URGENT':'DUE',taskType:'CROSS_SERVICE_PATTERN',title:p.cluster_label||'Review governance pattern',summary:`Trajectory: ${p.trajectory}`,reason:'A material pattern requires leadership scrutiny.',serviceName:p.service_name,canonicalEntityType:'pattern',canonicalEntityId:p.id,concernRiskId:p.linked_risk_id||null,requiredAction:'DIRECTOR_PATTERN_REVIEW',completionCondition:'The exact systemic pattern receives the required leadership review.',route:`/systemic-patterns?focus=${p.id}&guided=1&gw=director_pattern:${p.id}`,actionLabel:'Review Pattern',whyAmISeeingThis:'This active pattern is deteriorating or critical and requires leadership scrutiny.'});

      const risks = await safeRows(`SELECT id,title,severity::text,review_due_at AS due_at FROM canonical_risk_state_v WHERE company_id=$1 AND is_active AND (severity::text='Critical' OR needs_review) ORDER BY (severity::text='Critical') DESC,review_due_at NULLS LAST,updated_at DESC LIMIT 20`,[companyId]);
      for (const r of risks) needsYou.push({id:`director_risk:${r.id}`,role,state:'NEEDS_YOU',priority:r.severity==='Critical'?'URGENT':priorityFor(r.due_at),taskType:'STRATEGIC_RISK_REVIEW',title:r.title||'Review strategic risk',summary:`${r.severity} risk`,reason:'A material risk requires Director oversight.',dueAt:r.due_at,canonicalEntityType:'risk',canonicalEntityId:r.id,concernRiskId:r.id,requiredAction:'DIRECTOR_RISK_REVIEW',completionCondition:'The required leadership review of this exact risk is persisted.',route:`/risk-register/${r.id}?guided=1&gw=director_risk:${r.id}`,actionLabel:'Review Risk',whyAmISeeingThis:'This risk is critical or deteriorating and requires leadership scrutiny.'});
    }

    // RI: material assurance exceptions and provider sign-off.
    if (role === 'RESPONSIBLE_INDIVIDUAL') {
      await loadEscalationHandover();
      const risks = await safeRows(`SELECT id,title,severity::text,trajectory::text,review_due_at AS due_at FROM canonical_risk_state_v WHERE company_id=$1 AND is_active AND severity::text='Critical' ORDER BY updated_at DESC LIMIT 20`,[companyId]);
      for (const r of risks) needsYou.push({id:`ri_risk:${r.id}`,role,state:'NEEDS_YOU',priority:'URGENT',taskType:'ASSURANCE_EXCEPTION',title:r.title||'Critical strategic risk',summary:`Trajectory: ${r.trajectory}`,reason:'This critical risk limits positive provider assurance.',dueAt:r.due_at,canonicalEntityType:'risk',canonicalEntityId:r.id,concernRiskId:r.id,requiredAction:'RI_ASSURANCE_RISK_REVIEW',completionCondition:'The required RI assurance review of this exact critical risk is persisted.',route:`/risk-register/${r.id}?guided=1&gw=ri_risk:${r.id}`,actionLabel:'Review Assurance Gap',whyAmISeeingThis:'This open critical risk materially limits provider assurance.'});

      // Readiness alignment (brief point 1): use the EXACT SAME included-service scope and
      // all-services-validated rule as Review Roll-up and the save endpoint, via providerRollup()
      // itself, instead of a separately written query that could (and previously did — it only
      // checked ONE weekly_reviews row, not every active service) disagree with them.
      const latestWeekRows = await safeRows(`SELECT MAX(week_ending) AS week_ending FROM weekly_reviews WHERE company_id=$1`,[companyId]);
      const latestWeekEnding = latestWeekRows[0]?.week_ending;
      if (latestWeekEnding) {
        const providerRollup = await weeklyReviewsService.providerRollup(companyId, latestWeekEnding);
        if (providerRollup.assurance_ready && !providerRollup.signoff) {
          needsYou.push({id:`ri_signoff:${providerRollup.week_ending}`,role,state:'NEEDS_YOU',priority:'DUE',taskType:'PROVIDER_ASSURANCE_SIGNOFF',title:'Provider position awaiting RI sign-off',summary:`Week ending ${fmtWeek(providerRollup.week_ending)}`,reason:'All included services are finalised and Director validated — ready for RI assurance sign-off.',canonicalEntityType:'provider_assurance',canonicalEntityId:String(providerRollup.week_ending),requiredAction:'RI_PROVIDER_ASSURANCE_SIGNOFF',completionCondition:'The RI assurance decision for this exact provider week is persisted.',route:`/service-review-rollup?weekEnding=${providerRollup.week_ending}&guided=1&gw=ri_signoff:${providerRollup.week_ending}`,actionLabel:'Record Assurance Decision',whyAmISeeingThis:'All included services are finalised and Director validated, and the provider-wide position is awaiting your assurance decision.'});
        }
      }
    }

    // Completed today is informational only; no state is owned by Guided Work.
    // UK day boundary (Europe/London, not server/UTC date) — a completion at 23:30 UTC in BST
    // (00:30 local) must count for the new local day, not linger on yesterday's list.
    // No LIMIT: the tile/list total must be the true count, not truncated to a page size.
    const completedActions = await safeRows(
      `SELECT ra.id, ra.title, ra.completed_at, ra.completed_by,
              u.first_name AS completer_first_name, u.last_name AS completer_last_name
         FROM canonical_action_state_v ra
         LEFT JOIN users u ON u.id = ra.completed_by
        WHERE ra.company_id=$1 AND ra.assigned_to=$2 AND ra.is_completed
          AND (ra.completed_at AT TIME ZONE 'Europe/London')::date = (NOW() AT TIME ZONE 'Europe/London')::date
        ORDER BY ra.completed_at DESC`,
      [companyId, userId]
    );
    for (const a of completedActions) {
      const completerName = a.completer_first_name || a.completer_last_name
        ? [a.completer_first_name, a.completer_last_name].filter(Boolean).join(' ')
        : null;
      completedToday.push({id:`completed_action:${a.id}`,role,state:'COMPLETE',priority:'NORMAL',taskType:'COMPLETED_ACTION',title:a.title||'Action completed',summary:'Completion recorded today.',reason:'Completed canonical action.',dueAt:null,completedAt:a.completed_at,completedByName:completerName,canonicalEntityType:'action',canonicalEntityId:a.id,route:`/my-actions?focus=${a.id}`,actionLabel:'View',whyAmISeeingThis:'An action assigned to you was recorded as completed today.'});
    }

    // 22 Nov 2026 brief -> Serious Incident workflow, Step 4: "Clear the completed assignment
    // from the owner's My Work" is satisfied by the active-review query above (status<>'Completed'
    // excludes it); this surfaces it as today's completion, same as completedActions above.
    const completedReviews = await safeRows(
      `SELECT ir.id, ir.incident_id, ir.completed_at, ir.completed_by, ir.decision_outcome, i.title
         FROM incident_reviews ir JOIN incidents i ON i.id = ir.incident_id
        WHERE ir.company_id=$1 AND ir.completed_by=$2 AND ir.status='Completed'
          AND (ir.completed_at AT TIME ZONE 'Europe/London')::date = (NOW() AT TIME ZONE 'Europe/London')::date
        ORDER BY ir.completed_at DESC`,
      [companyId, userId]
    );
    for (const rv of completedReviews) {
      completedToday.push({id:`completed_incident_review:${rv.id}`,role,state:'COMPLETE',priority:'NORMAL',taskType:'COMPLETED_INCIDENT_REVIEW',
        title:`Review Case — ${rv.title}`,summary:`Completed: ${rv.decision_outcome || 'Decision recorded.'}`,
        reason:'Completed serious incident review.',dueAt:null,completedAt:rv.completed_at,completedByName:null,
        canonicalEntityType:'incident',canonicalEntityId:rv.incident_id,route:`/incidents/${rv.incident_id}/review?focus=${rv.id}`,
        actionLabel:'View',whyAmISeeingThis:'A serious incident review assigned to you was completed today.'});
    }

    // Simplified Work Model — "one concern, one place": collapse items that resolve to the
    // same canonical concern so a subject appears exactly once (a pattern promoted to a risk,
    // or a risk carrying several due obligations, previously surfaced as duplicate rows — the
    // root cause of the reported "duplication"). Obligation-backed items win, because they
    // clear deterministically when the obligation completes; among equals, higher priority wins.
    // Corrective plan (18 Dec 2026, item 6): an acknowledgement item (e.g. ESCALATION_UPDATE_ACK)
    // shares its canonicalEntityType/Id with that same escalation's governance-decision item
    // (ESCALATION_REVIEW) -- without a distinguishing key, dedupeConcerns treated them as "the
    // same concern" and a competing decision item could silently replace the acknowledgement
    // requirement (or vice versa), hiding genuinely separate pending work. Acknowledgement task
    // types get their own namespaced key so they are only ever deduped against another
    // acknowledgement on the exact same entity, never against decision/review/effectiveness work.
    const ACK_TASK_TYPES = new Set(['ESCALATION_UPDATE_ACK', 'WEEKLY_ACK']);
    const concernKey = (it: GuidedWorkItem) =>
      ACK_TASK_TYPES.has(it.taskType) ? `ack:${it.taskType}:${it.canonicalEntityType}:${it.canonicalEntityId}`
      : it.concernRiskId ? `risk:${it.concernRiskId}` : `${it.canonicalEntityType}:${it.canonicalEntityId}`;
    const dedupeConcerns = (items: GuidedWorkItem[]) => {
      const best = new Map<string, GuidedWorkItem>();
      for (const it of items) {
        const k = concernKey(it);
        const cur = best.get(k);
        if (!cur) { best.set(k, it); continue; }
        const curBacked = !!cur.obligationId, itBacked = !!it.obligationId;
        if (itBacked !== curBacked) { if (itBacked) best.set(k, it); continue; }
        if (byPriority(it, cur) < 0) best.set(k, it);
      }
      return [...best.values()];
    };
    // Assigned-to-me work vs role decisions that are due (the mockup's two columns). A TL's
    // monitoring item is factual work they personally do, not a governance decision they own —
    // tagging it DECISION made it read as a decision overdue under "Decisions Due" (field report
    // 16 Oct 2026). Only the RM/owner-facing governance decision items are DECISION.
    const ASSIGNED_TASK_TYPES = new Set(['ASSIGNED_ACTION', 'WEEKLY_ACK', 'SIGNAL_MONITORING', 'ESCALATION_MONITORING']);
    // 27 Nov 2026 bug fix: this previously overwrote category unconditionally, silently undoing the
    // explicit category already set on urgent monitoring/escalation items above (e.g. the TL
    // "needs RM attention" flag) -- they always fell back to DECISION here regardless of urgency.
    // Only default the category when an item hasn't already stated one.
    const withCategory = (it: GuidedWorkItem): GuidedWorkItem =>
      it.category ? it : { ...it, category: ASSIGNED_TASK_TYPES.has(it.taskType) ? 'ASSIGNED' : 'DECISION' };

    // Guided Work never hides active work: the full canonical population is returned and
    // ordered by priority. Completion removes an item only by changing canonical state.
    const filteredNeeds = dedupeConcerns(needsYou).map(withCategory).sort(byPriority);
    const filteredWaiting = waiting.slice().sort(byPriority);

    // Weekly-review ageing: how many reviews are overdue right now, and how many of those fall in the
    // current calendar month (the "how many did we miss this month" figure the dashboards surface).
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const weeklyItems = filteredNeeds.filter(i => i.taskType === 'WEEKLY_GOVERNANCE');
    const weeklyOverdue = weeklyItems.filter(i => i.priority === 'DUE' || i.priority === 'URGENT');
    const weeklyMissedThisMonth = weeklyOverdue.filter(i => i.dueAt && new Date(i.dueAt).getTime() >= monthStart).length;

    return {
      needsYou: filteredNeeds,
      waiting: filteredWaiting,
      completedToday,
      counts: { needsYou: filteredNeeds.length, waiting: filteredWaiting.length, completedToday: completedToday.length },
      weeklyAgeing: { overdue: weeklyOverdue.length, missedThisMonth: weeklyMissedThisMonth, backlog: weeklyItems.length },
      next: filteredNeeds[0] || null,
      // No silent success: when any source failed the list is INCOMPLETE — the UI must warn
      // rather than present an empty queue as "nothing due".
      degraded: degraded.length > 0,
      degradedSources: degraded,
      doctrine: 'READ_PRIORITISE_ROUTE_REFRESH_ONLY'
    };
  }
};
