import { query, getClient } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { eventBus, EVENTS } from '../events/eventBus';
import { risksRepo } from '../repositories/risks.repo';
import { notificationsService } from './notifications.service';
import { canonicalControlPositionService } from './canonicalControlPosition.service';
import { canonicalGovernanceActionService } from './canonicalGovernanceAction.service';
import { escalationLifecycleService } from './escalationLifecycle.service';
import logger from '../utils/logger';

export type EscalationLifecycleStatus =
  | 'Open'
  | 'Under Review'
  | 'Actions Implemented'
  | 'Monitoring Effectiveness'
  | 'Closed'
  | 'Reopened';

// Time-bound escalation SLAs (spec module 4). Hours until an escalation is "due by".
// Defaults; the authoritative values live in escalation_sla_rules and are loaded into
// slaCache (refreshEscalationSLAs), so the Escalation SLAs admin screen can tune them.
const ESCALATION_DUE_HOURS: Record<string, number> = {
  SIMILAR_SIGNALS_14_DAYS: 72,
  HIGH_SAFEGUARDING: 24,
  CROSS_SERVICE_PATTERN: 72,
  ACTION_INEFFECTIVE_TWICE: 72,
  SERIOUS_INCIDENT: 24,
  REOPENED_RISK: 72,
};
let slaCache: Record<string, number> = { ...ESCALATION_DUE_HOURS };

// Escalation-update acknowledgement routing (Developer Brief, 16 Dec 2026). Resolves the exact
// set of named recipients for a progress update, per the brief's routing table, never a role-wide
// broadcast: TL update -> the house's RM; RM update at operational tier -> the house's TL(s); RM
// update once the escalation has moved to senior-leadership tier -> Director + RI (not TL);
// Director update -> RM + RI; RI update -> RM + Director. The author is always excluded.
// Corrective plan (18 Dec 2026, item 3): resolve the escalation's OWN participants first
// (its escalated_by/escalated_to pathway, and who actually raised the progress history), not
// an arbitrary company-wide LIMIT 1 pick or every active house TL. A company-wide fallback is
// used only when no specific participant can be identified, and that fallback is logged as a
// visible routing exception on the escalation rather than silently guessed.
async function resolveUpdateRecipients(
  companyId: string,
  escalationId: string,
  houseId: string | null,
  authorId: string,
  authorRole: string,
  escalatedBy: string | null,
  escalatedByRole: string | null,
  currentOwnerId: string | null,
  currentOwnerRole: string | null
): Promise<string[]> {
  const role = String(authorRole || '').toUpperCase();
  const ownerRole = String(currentOwnerRole || '').toUpperCase();
  const byRole = String(escalatedByRole || '').toUpperCase();
  const seniorTier = ['DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'RI'].includes(ownerRole);
  const ids: string[] = [];
  const exceptions: string[] = [];

  const houseManager = async (): Promise<string | null> => {
    if (!houseId) return null;
    return (await query('SELECT manager_id FROM houses WHERE id = $1 AND company_id = $2', [houseId, companyId])).rows[0]?.manager_id || null;
  };
  const houseTeamLeaders = async (): Promise<string[]> => {
    if (!houseId) return [];
    const r = await query(
      `SELECT uh.user_id FROM user_houses uh JOIN users u ON u.id = uh.user_id
        WHERE uh.house_id = $1 AND u.company_id = $2 AND u.role = 'TEAM_LEADER' AND LOWER(COALESCE(u.status,'active'))='active'`,
      [houseId, companyId]
    );
    return r.rows.map((x: any) => x.user_id);
  };
  // Durable pathway first: is the escalation's own escalated_to (current owner) or escalated_by
  // (original escalator) actually the role we need? If so, that's the authorised participant --
  // not an arbitrary company-wide pick. Only fall back to LIMIT 1 (and record an exception) when
  // neither the owner nor the originator holds the role.
  const participantByRole = (roles: string[]): string | null => {
    if (currentOwnerId && roles.includes(ownerRole)) return currentOwnerId;
    if (escalatedBy && roles.includes(byRole)) return escalatedBy;
    return null;
  };
  const fallbackSingleByRole = async (roles: string[], label: string): Promise<string | null> => {
    const r = await query(
      `SELECT id FROM users WHERE company_id = $1 AND role = ANY($2::text[]) AND status = 'active' ORDER BY created_at ASC LIMIT 1`,
      [companyId, roles]
    );
    const picked = r.rows[0]?.id || null;
    if (picked) exceptions.push(`No named ${label} on this escalation's pathway — routed to the longest-standing active ${label} as a fallback; please confirm.`);
    return picked;
  };

  if (['TEAM_LEADER', 'SUPPORT_WORKER'].includes(role)) {
    const rm = await houseManager();
    if (rm) ids.push(rm);
    else exceptions.push('No Registered Manager is assigned to this service — routing exception, needs an accountable owner.');
  } else if (role === 'REGISTERED_MANAGER' || role === 'RM') {
    if (seniorTier) {
      const director = participantByRole(['DIRECTOR']) || await fallbackSingleByRole(['DIRECTOR'], 'Director');
      const ri = participantByRole(['RESPONSIBLE_INDIVIDUAL', 'RI']) || await fallbackSingleByRole(['RESPONSIBLE_INDIVIDUAL', 'RI'], 'Responsible Individual');
      if (director) ids.push(director);
      if (ri) ids.push(ri);
    } else {
      // Operational tier: the specific TL involved (the one who raised/is named on this
      // escalation), not every active TL in the house.
      const namedTl = (escalatedBy && byRole === 'TEAM_LEADER') ? escalatedBy : (currentOwnerId && ownerRole === 'TEAM_LEADER' ? currentOwnerId : null);
      if (namedTl) ids.push(namedTl);
      else ids.push(...await houseTeamLeaders());
    }
  } else if (role === 'DIRECTOR') {
    const rm = await houseManager();
    const ri = participantByRole(['RESPONSIBLE_INDIVIDUAL', 'RI']) || await fallbackSingleByRole(['RESPONSIBLE_INDIVIDUAL', 'RI'], 'Responsible Individual');
    if (rm) ids.push(rm); else exceptions.push('No Registered Manager is assigned to this service — routing exception, needs an accountable owner.');
    if (ri) ids.push(ri);
  } else if (role === 'RESPONSIBLE_INDIVIDUAL' || role === 'RI') {
    const rm = await houseManager();
    const director = participantByRole(['DIRECTOR']) || await fallbackSingleByRole(['DIRECTOR'], 'Director');
    if (rm) ids.push(rm); else exceptions.push('No Registered Manager is assigned to this service — routing exception, needs an accountable owner.');
    if (director) ids.push(director);
  }

  if (exceptions.length) {
    try {
      await query(
        `UPDATE escalations SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
           'routing_exception', true, 'routing_exception_at', NOW()::text, 'routing_exception_detail', $2::text
         ), updated_at = NOW() WHERE id = $1`,
        [escalationId, exceptions.join(' ')]
      );
    } catch { /* visibility flag is best-effort; the recipients resolved above still stand */ }
  }
  return Array.from(new Set(ids)).filter(uid => uid && uid !== authorId);
}

// Reload the SLA cache from the config table (called at startup and after admin edits).
export async function refreshEscalationSLAs(): Promise<Record<string, number>> {
  try {
    const r = await query(`SELECT trigger_type, hours FROM escalation_sla_rules WHERE is_active = true`);
    if (r.rows.length) {
      const next: Record<string, number> = { ...ESCALATION_DUE_HOURS };
      for (const row of r.rows) next[row.trigger_type] = Number(row.hours);
      slaCache = next;
    }
  } catch { /* table may not exist yet (pre-migration) — keep defaults */ }
  return slaCache;
}

export function escalationDueBy(triggerType: string | undefined | null, now = new Date()): Date {
  const hours = (triggerType && slaCache[triggerType]) || 72;
  return new Date(now.getTime() + hours * 60 * 60 * 1000);
}

// Allowed lifecycle transitions for time-bound escalations.
const LIFECYCLE_TRANSITIONS: Record<EscalationLifecycleStatus, EscalationLifecycleStatus[]> = {
  'Open': ['Under Review'],
  'Under Review': ['Actions Implemented', 'Reopened'],
  'Actions Implemented': ['Monitoring Effectiveness'],
  'Monitoring Effectiveness': ['Closed', 'Reopened'],
  'Reopened': ['Under Review'],
  'Closed': [],
};

export class EscalationsService {
  /**
   * An open escalation already linked to this signal/pattern/risk, by stable source
   * relationship (never by person name or theme text). Lets the review form prominently offer
   * "View/update existing escalation" before the RM fills in a new one — the actual submit path
   * (governanceDecisions.service.ts) already dedupes the same way server-side, so this is a
   * heads-up for the person filling the form, not the only guard against duplicates.
   */
  async openEscalationForSource(company_id: string, source: { pulse_entry_id?: string | null; cluster_id?: string | null; risk_id?: string | null }) {
    const col = source.cluster_id ? 'source_cluster_id' : source.risk_id ? 'risk_id' : source.pulse_entry_id ? 'source_pulse_id' : null;
    const val = source.cluster_id || source.risk_id || source.pulse_entry_id;
    if (!col || !val) return null;
    const r = await query(
      `SELECT id, reason, status, lifecycle_status, escalated_to, due_by, created_at
         FROM canonical_escalation_state_v
        WHERE company_id = $1 AND ${col} = $2 AND is_open
        LIMIT 1`,
      [company_id, val]
    );
    return r.rows[0] || null;
  }

  /**
   * Close the loop back to the front-line worker who raised the originating signal,
   * so they see their concern was picked up and progressed. Best-effort.
   */
  private async notifyOriginator(escalation: any, company_id: string, actorId: string, type: string, title: string, verb: string) {
    try {
      if (!escalation?.source_pulse_id) return;
      const pulseRes = await query(
        'SELECT created_by, related_person, risk_domain FROM governance_pulses WHERE id = $1',
        [escalation.source_pulse_id]
      );
      const originator = pulseRes.rows[0]?.created_by;
      if (!originator || originator === actorId) return; // don't notify yourself
      const actorRes = await query('SELECT first_name, last_name FROM users WHERE id = $1', [actorId]);
      const actor = actorRes.rows[0] ? `${actorRes.rows[0].first_name} ${actorRes.rows[0].last_name}`.trim() : 'A manager';
      const person = pulseRes.rows[0]?.related_person;
      const rd = pulseRes.rows[0]?.risk_domain;
      const domain = Array.isArray(rd) ? rd[0] : (rd || 'governance');
      await notificationsService.create({
        company_id, user_id: originator, type, title,
        body: `${actor} ${verb} the ${domain} escalation${person ? ` for ${person}` : ''}.`,
        link: '/escalation-log',
      });
    } catch { /* best-effort: never block the lifecycle action */ }
  }

  async findAll(company_id: string, filters: Record<string, unknown> = {}, page = 1, limit = 50, userId?: string) {
    const offset = (page - 1) * limit;
    const conditions = ['e.company_id = $1'];
    const params: unknown[] = [company_id];
    let idx = 2;
    const ackUserIdx = idx; params.push(userId || null); idx++;
    // Match either the lifecycle status (Open/Under Review/Closed…) or the legacy
    // status (Pending/Acknowledged/Resolved…) so dashboard filters work regardless.
    if (filters.status) { const raw=String(filters.status).toLowerCase(); const canonical=['closed','resolved'].includes(raw)?'CLOSED':raw==='under review'?'UNDER_REVIEW':['acknowledged','in progress'].includes(raw)?'IN_PROGRESS':'OPEN'; conditions.push(`e.canonical_status = $${idx}`); params.push(canonical); idx++; }
    // Finding E: narrow to a single risk server-side (governance-review modal).
    // Correction (16 Nov 2026, closed-loop audit): matched ONLY e.risk_id, same gap already found
    // and fixed in risks.repo.ts findById() — an escalation raised against the risk's originating
    // signal/pattern (not the risk record itself) never carries e.risk_id, so RiskDetail.tsx's
    // "GET /escalations?risk_id=..." silently missed it. Also matches via the risk's own
    // source_cluster_id and via risk_signal_links (the real signal<->risk/pattern link table).
    if (filters.risk_id) {
      conditions.push(`(e.risk_id = $${idx}
        OR e.source_cluster_id = (SELECT rr.source_cluster_id FROM risks rr WHERE rr.id = $${idx} AND rr.company_id = e.company_id)
        OR e.source_pulse_id IN (
          SELECT rsl.pulse_entry_id FROM risk_signal_links rsl
           WHERE rsl.risk_id = $${idx}
              OR rsl.cluster_id = (SELECT rr.source_cluster_id FROM risks rr WHERE rr.id = $${idx} AND rr.company_id = e.company_id)
        ))`);
      params.push(filters.risk_id); idx++;
    }
    if (filters.house_id) {
      const houseIds = Array.isArray(filters.house_id) ? filters.house_id : String(filters.house_id).split(',').filter(Boolean);
      conditions.push(`COALESCE(e.house_id,
        (SELECT rr.house_id FROM risks rr WHERE rr.id = e.risk_id),
        (SELECT ii.house_id FROM incidents ii WHERE ii.id = e.incident_id)) = ANY($${idx}::uuid[])`);
      params.push(houseIds); idx++;
    }
    // Field report (12 Nov 2026): "can we also be able to download a summary PDF that contains
    // period or per client" -- the Escalation Log Summary export had no date-range or
    // client/person filter at all, unlike the on-screen Escalation Log. Date filters the raised
    // date; client matches the originating signal's related_person the same way the on-screen
    // client filter does (EscalationLog.tsx), since escalations.service_user_id is not reliably
    // populated on every row.
    if (filters.startDate) { conditions.push(`e.created_at >= $${idx}::timestamptz`); params.push(filters.startDate); idx++; }
    if (filters.endDate) { conditions.push(`e.created_at < ($${idx}::date + INTERVAL '1 day')`); params.push(filters.endDate); idx++; }
    if (filters.client) {
      conditions.push(`EXISTS (SELECT 1 FROM governance_pulses gpf WHERE gpf.id = e.source_pulse_id AND gpf.related_person ILIKE $${idx})`);
      params.push(`%${filters.client}%`); idx++;
    }
    const where = conditions.join(' AND ');

    // Count query never references the ack-user placeholder ($2), so it must get its own
    // param list/placeholder numbering -- passing an unreferenced bound parameter makes
    // Postgres reject the whole query ("bind message supplies N parameters, but prepared
    // statement requires N-1"), which is what broke GET /escalations on live (18 Dec 2026).
    const countConditions = ['e.company_id = $1'];
    const countParams: unknown[] = [company_id];
    let countIdx = 2;
    if (filters.status) { const raw=String(filters.status).toLowerCase(); const canonical=['closed','resolved'].includes(raw)?'CLOSED':raw==='under review'?'UNDER_REVIEW':['acknowledged','in progress'].includes(raw)?'IN_PROGRESS':'OPEN'; countConditions.push(`e.canonical_status = $${countIdx}`); countParams.push(canonical); countIdx++; }
    if (filters.risk_id) {
      countConditions.push(`(e.risk_id = $${countIdx}
        OR e.source_cluster_id = (SELECT rr.source_cluster_id FROM risks rr WHERE rr.id = $${countIdx} AND rr.company_id = e.company_id)
        OR e.source_pulse_id IN (
          SELECT rsl.pulse_entry_id FROM risk_signal_links rsl
           WHERE rsl.risk_id = $${countIdx}
              OR rsl.cluster_id = (SELECT rr.source_cluster_id FROM risks rr WHERE rr.id = $${countIdx} AND rr.company_id = e.company_id)
        ))`);
      countParams.push(filters.risk_id); countIdx++;
    }
    if (filters.house_id) {
      const houseIds = Array.isArray(filters.house_id) ? filters.house_id : String(filters.house_id).split(',').filter(Boolean);
      countConditions.push(`COALESCE(e.house_id,
        (SELECT rr.house_id FROM risks rr WHERE rr.id = e.risk_id),
        (SELECT ii.house_id FROM incidents ii WHERE ii.id = e.incident_id)) = ANY($${countIdx}::uuid[])`);
      countParams.push(houseIds); countIdx++;
    }
    if (filters.startDate) { countConditions.push(`e.created_at >= $${countIdx}::timestamptz`); countParams.push(filters.startDate); countIdx++; }
    if (filters.endDate) { countConditions.push(`e.created_at < ($${countIdx}::date + INTERVAL '1 day')`); countParams.push(filters.endDate); countIdx++; }
    if (filters.client) {
      countConditions.push(`EXISTS (SELECT 1 FROM governance_pulses gpf WHERE gpf.id = e.source_pulse_id AND gpf.related_person ILIKE $${countIdx})`);
      countParams.push(`%${filters.client}%`); countIdx++;
    }
    const countWhere = countConditions.join(' AND ');

    const [esc, countResult] = await Promise.all([
      query(
        `SELECT e.*,
          u1.first_name || ' ' || u1.last_name AS escalated_by_name,
          u2.first_name || ' ' || u2.last_name AS escalated_to_name,
          r.title AS risk_title,
          i.title AS incident_title,
          h.name AS house_name,
          h.name AS service_name,
          COALESCE(e.house_id, r.house_id, i.house_id) AS house_id,
          -- Escalation-update acknowledgement routing (16 Dec 2026 brief): per-recipient, not a
          -- role-wide flag -- true only when THIS user has an unacknowledged update on this escalation.
          EXISTS(SELECT 1 FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id AND a.recipient_id = $${ackUserIdx}::uuid AND a.acknowledged_at IS NULL) AS pending_ack_for_me,
          (SELECT COUNT(*) FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id AND a.recipient_id = $${ackUserIdx}::uuid AND a.acknowledged_at IS NULL) AS pending_ack_count,
          -- Latest progress/evidence note so read surfaces (e.g. Daily Oversight) can reflect activity.
          (SELECT ea.description FROM escalation_actions ea WHERE ea.escalation_id = e.id ORDER BY ea.created_at DESC LIMIT 1) AS latest_note,
          e.is_overdue AS overdue,
          -- Originating signal — the decision-making evidence the detail pane needs.
          p.description AS observation,
          p.immediate_action AS signal_immediate_action,
          p.severity AS signal_severity,
          p.related_person AS signal_related_person,
          p.risk_domain AS signal_risk_domain,
          p.signal_type AS signal_type,
          p.created_at AS signal_logged_at,
          pu.first_name || ' ' || pu.last_name AS signal_logged_by_name,
          -- Read-only effectiveness context from the EXISTING risk_actions. This surfaces the
          -- latest formal effectiveness verdict + action completion counts for the linked risk;
          -- it is NOT a second effectiveness engine and never auto-closes the escalation.
          (SELECT COALESCE(ra.effectiveness_outcome, ra.effectiveness::text)
             FROM canonical_action_state_v ra
            WHERE ra.company_id = e.company_id
              AND (
                ra.escalation_id = e.id
                OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
                OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
                OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
                OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id)
              )
              AND (ra.effectiveness_outcome IS NOT NULL OR ra.effectiveness IS NOT NULL)
            ORDER BY COALESCE(ra.effectiveness_reviewed_at, ra.completed_at, ra.created_at) DESC
            LIMIT 1) AS latest_effectiveness,
          (SELECT COUNT(*) FROM canonical_action_state_v ra
            WHERE ra.company_id = e.company_id
              AND (ra.escalation_id = e.id
                OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
                OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
                OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
                OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id))
              AND ra.canonical_status <> 'CANCELLED') AS actions_total_count,
          (SELECT COUNT(*) FROM canonical_action_state_v ra
            WHERE ra.company_id = e.company_id
              AND (ra.escalation_id = e.id
                OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
                OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
                OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
                OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id))
              AND ra.is_completed) AS actions_completed_count,
          (SELECT COUNT(*) FROM canonical_action_state_v ra
            WHERE ra.company_id = e.company_id
              AND (ra.escalation_id = e.id
                OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
                OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
                OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
                OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id))
              AND ra.is_completed
              AND COALESCE(ra.effectiveness_outcome,
                CASE ra.effectiveness::text WHEN 'Neutral' THEN 'Partially Effective'
                  WHEN 'Ineffective' THEN 'Not Effective' ELSE ra.effectiveness::text END)
                IN ('Effective','Partially Effective','Not Effective')) AS actions_effectiveness_reviewed_count
         FROM canonical_escalation_state_v e
         JOIN users u1 ON u1.id = e.escalated_by
         LEFT JOIN users u2 ON u2.id = e.escalated_to
         LEFT JOIN risks r ON r.id = e.risk_id
         LEFT JOIN incidents i ON i.id = e.incident_id
         LEFT JOIN houses h ON h.id = COALESCE(e.house_id, r.house_id, i.house_id)
         LEFT JOIN governance_pulses p ON p.id = e.source_pulse_id
         LEFT JOIN users pu ON pu.id = p.created_by
         WHERE ${where}
         ORDER BY
           CASE
             WHEN e.is_closed THEN 2
             WHEN e.canonical_status = 'OPEN' THEN 0
             ELSE 1
           END,
           (e.due_by IS NOT NULL AND e.due_by < NOW()) DESC,
           e.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
        params
      ),
      query(`SELECT COUNT(*) FROM canonical_escalation_state_v e WHERE ${countWhere}`, countParams),
    ]);

    return { escalations: esc.rows, total: parseInt(countResult.rows[0].count), page, limit, pages: Math.ceil(parseInt(countResult.rows[0].count) / limit) };
  }

  async findById(id: string, company_id: string, userId?: string) {
    const result = await query(
      `SELECT e.*,
        u1.first_name || ' ' || u1.last_name AS escalated_by_name,
        u2.first_name || ' ' || u2.last_name AS escalated_to_name,
        EXISTS(SELECT 1 FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id AND a.recipient_id = $3::uuid AND a.acknowledged_at IS NULL) AS pending_ack_for_me,
        (SELECT COUNT(*) FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id AND a.recipient_id = $3::uuid AND a.acknowledged_at IS NULL) AS pending_ack_count,
        -- Corrective plan (18 Dec 2026, item 7): the exact pending ack row IDs for this
        -- recipient, so the client can request acknowledgement of only what it actually showed
        -- them, never a blanket "clear everything pending" that risks dropping a concurrent update.
        (SELECT COALESCE(ARRAY_AGG(a.id), ARRAY[]::uuid[]) FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id AND a.recipient_id = $3::uuid AND a.acknowledged_at IS NULL) AS pending_ack_ids,
        r.title AS risk_title,
        i.title AS incident_title,
        h.name AS house_name,
        h.name AS service_name,
        COALESCE(e.house_id, r.house_id, i.house_id) AS resolved_house_id,
        p.description AS observation,
        p.immediate_action AS signal_immediate_action,
        p.severity AS signal_severity,
        p.related_person AS signal_related_person,
        p.risk_domain AS signal_risk_domain,
        p.signal_type AS signal_type,
        p.created_at AS signal_logged_at,
        pu.first_name || ' ' || pu.last_name AS signal_logged_by_name,
        action_state.latest_effectiveness,
        COALESCE(action_state.actions_total_count, 0) AS actions_total_count,
        COALESCE(action_state.actions_completed_count, 0) AS actions_completed_count,
        COALESCE(action_state.actions_effectiveness_reviewed_count, 0) AS actions_effectiveness_reviewed_count,
        -- Gap #10: the title of the specific existing control cited on a no-linked-action
        -- closure, so the escalation record/PDF can name it rather than just an id.
        cited_control.title AS closure_cited_control_action_id_title
       FROM canonical_escalation_state_v e
       JOIN users u1 ON u1.id = e.escalated_by
       LEFT JOIN users u2 ON u2.id = e.escalated_to
       LEFT JOIN risks r ON r.id = e.risk_id
       LEFT JOIN incidents i ON i.id = e.incident_id
       LEFT JOIN houses h ON h.id = COALESCE(e.house_id, r.house_id, i.house_id)
       LEFT JOIN governance_pulses p ON p.id = e.source_pulse_id
       LEFT JOIN users pu ON pu.id = p.created_by
       LEFT JOIN risk_actions cited_control ON cited_control.id = e.closure_cited_control_action_id
       LEFT JOIN LATERAL (
         SELECT
           (ARRAY_AGG(COALESCE(ra.effectiveness_outcome, ra.effectiveness::text)
             ORDER BY COALESCE(ra.effectiveness_reviewed_at, ra.completed_at, ra.created_at) DESC)
             FILTER (WHERE ra.effectiveness_outcome IS NOT NULL OR ra.effectiveness IS NOT NULL))[1] AS latest_effectiveness,
           COUNT(*) FILTER (WHERE ra.canonical_status <> 'CANCELLED')::int AS actions_total_count,
           COUNT(*) FILTER (WHERE ra.is_completed)::int AS actions_completed_count,
           COUNT(*) FILTER (WHERE ra.is_completed
             AND COALESCE(ra.effectiveness_outcome,
               CASE ra.effectiveness::text WHEN 'Neutral' THEN 'Partially Effective'
                 WHEN 'Ineffective' THEN 'Not Effective' ELSE ra.effectiveness::text END)
               IN ('Effective','Partially Effective','Not Effective'))::int AS actions_effectiveness_reviewed_count
         FROM canonical_action_state_v ra
         WHERE ra.company_id = e.company_id
           AND (ra.escalation_id = e.id
             OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
             OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
             OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
             OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id))
       ) action_state ON TRUE
       WHERE e.id = $1 AND e.company_id = $2`,
      [id, company_id, userId || null]
    );
    if (!result.rows[0]) throw new Error('Escalation not found');
    const controlPosition = await canonicalControlPositionService.forEscalation(company_id, result.rows[0]);
    result.rows[0].control_position = controlPosition;
    // Backward-compatible latest verdict remains available, but the UI must label it as latest,
    // never as the overall/current linked-control position.

    // Join the actor so the Action History can show WHO took each action, not just
    // what and when — core to the audit trail (Well-Led).
    const actions = await query(
      `SELECT ea.*, COALESCE(u.first_name || ' ' || u.last_name, 'System') AS taken_by_name
         FROM escalation_actions ea
         LEFT JOIN users u ON u.id = ea.taken_by
        WHERE ea.escalation_id = $1
        ORDER BY ea.created_at DESC`,
      [id]
    );
    // Assigned corrective actions are governance evidence, not escalation diary notes. Return
    // them separately so clients can show completion and effectiveness without conflating the two.
    const linkedActions = await query(
      `SELECT DISTINCT ra.*,
              COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Unassigned') AS assigned_to_name,
              COALESCE(NULLIF(TRIM(cu.first_name || ' ' || cu.last_name), ''), 'Not recorded') AS completed_by_name,
              COALESCE(NULLIF(TRIM(eu.first_name || ' ' || eu.last_name), ''), 'Not reviewed') AS effectiveness_reviewed_by_name
         FROM canonical_escalation_state_v e
         JOIN canonical_action_state_v ra ON ra.company_id = e.company_id
          AND (ra.escalation_id = e.id
            OR (e.risk_id IS NOT NULL AND ra.risk_id = e.risk_id)
            OR (e.source_governance_review_id IS NOT NULL AND ra.governance_review_id = e.source_governance_review_id)
            OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id = e.source_pulse_id)
            OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id = e.source_cluster_id))
         LEFT JOIN users u ON u.id = ra.assigned_to
         LEFT JOIN users cu ON cu.id = ra.completed_by
         LEFT JOIN users eu ON eu.id = ra.effectiveness_reviewed_by
        WHERE e.id = $1 AND e.company_id = $2 AND ra.canonical_status <> 'CANCELLED'
        ORDER BY ra.created_at DESC`,
      [id, company_id]
    );
    // Also resolve the name of whoever closed/resolved it for the summary block.
    let closed_by_name: string | null = null;
    if (result.rows[0].closed_by) {
      const cb = await query(`SELECT first_name || ' ' || last_name AS name FROM users WHERE id = $1`, [result.rows[0].closed_by]);
      closed_by_name = cb.rows[0]?.name || null;
    }
    // Field report (12 Nov 2026): "decisions made from original signal... any/all recorded
    // decisions... on escalations assigned" -- the governance decisions recorded specifically
    // against THIS escalation, for the Escalation Record PDF's monitoring/decision history.
    const decisions = await query(
      `SELECT gr.decision::text AS decision, gr.decision_rationale, gr.review_date, gr.due_at,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), '') AS reviewer_name
         FROM governance_reviews gr
         LEFT JOIN users u ON u.id = gr.reviewed_by AND u.company_id = gr.company_id
        WHERE gr.escalation_id = $1 AND gr.company_id = $2
        ORDER BY gr.review_date ASC`,
      [id, company_id]
    );
    return {
      ...result.rows[0],
      house_id: result.rows[0].resolved_house_id || result.rows[0].house_id,
      closed_by_name,
      actions: actions.rows,
      linked_actions: linkedActions.rows,
      decisions: decisions.rows,
    };
  }

  async resolve(id: string, company_id: string, user_id: string, resolution_notes: string) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    // Doctrine: there is ONE closure route — the evidence-based closure review. This legacy
    // endpoint is retained only for route compatibility and no longer closes an escalation
    // directly, so it can never be used as a hidden shortcut around the governance gates
    // (actions complete, effectiveness reviewed, evidence recorded, return-to-risk). The
    // parameters are intentionally unused now that the method refuses.
    void user_id; void resolution_notes;
    throw new Error('Direct resolve is disabled. Close this escalation through the evidence-based closure review (POST /escalations/:id/closure-review), which enforces the governance gates and returns you to the linked risk.');
  }

  // Chapter 5/6 (§4) — after an escalation is closed, the RM must decide what happens to the
  // underlying risk. Closing the urgent response never closes the risk; this mandatory review
  // records one of four outcomes and creates the matching record. It is the ONLY thing that
  // clears the post-closure review flag.
  async postClosureRiskReview(id: string, company_id: string, user_id: string, input: { outcome: string; note?: string; due_at?: string; intended_outcome?: string }) {
    const OUTCOMES = ['Keep Open', 'Add Controls', 'Re-escalate', 'Request Risk Closure'];
    if (!OUTCOMES.includes(input.outcome)) throw new Error('Choose a valid post-escalation review outcome.');
    const note = (input.note || '').trim();
    if (input.outcome !== 'Keep Open' && !note) throw new Error('This outcome needs a short explanation.');

    const esc = (await query(`SELECT * FROM escalations WHERE id = $1 AND company_id = $2`, [id, company_id])).rows[0];
    if (!esc) throw new Error('Escalation not found.');
    if (!esc.post_closure_risk_review_required) throw new Error('This escalation is not awaiting a post-closure risk review.');

    // Resolve the linked risk (direct, or via the source pattern's promoted risk).
    let riskId: string | null = esc.risk_id || null;
    if (!riskId && esc.source_cluster_id) {
      riskId = (await query(`SELECT linked_risk_id FROM signal_clusters WHERE id = $1`, [esc.source_cluster_id])).rows[0]?.linked_risk_id || null;
    }

    let created: any = {};
    if (input.outcome === 'Keep Open') {
      if (riskId) {
        await risksRepo.updateStatus(riskId, company_id, 'Open');
        await risksRepo.addEvent(riskId, company_id, 'post_escalation_review', `Kept open after escalation closure — continued monitoring.${note ? ` ${note}` : ''}`.trim(), user_id);
      }
    } else if (input.outcome === 'Add Controls') {
      if (!riskId) throw new Error('No linked risk to add controls to.');
      const action = await canonicalGovernanceActionService.create({
        companyId:company_id,createdBy:user_id,title:note.slice(0,255),description:note,assignedTo:user_id,
        dueDate:input.due_at||null,houseId:esc.house_id||null,riskId,sourceClusterId:esc.source_cluster_id||null,
        escalationId:id,reviewRequirement:'EFFECTIVENESS_REQUIRED',
        intendedOutcome:input.intended_outcome||null,
      });
      const actionId=action.id;
      await risksRepo.updateStatus(riskId, company_id, 'Open');
      await risksRepo.addEvent(riskId, company_id, 'post_escalation_review', `New control added after escalation closure: ${note}`, user_id);
      created = { action_id: actionId };
    } else if (input.outcome === 'Re-escalate') {
      if (!riskId) throw new Error('No linked risk to re-escalate.');
      const dup = await query(`SELECT id FROM canonical_escalation_state_v WHERE company_id=$1 AND risk_id=$2 AND is_open LIMIT 1`, [company_id, riskId]);
      if (dup.rows[0]) {
        created = { escalation_id: dup.rows[0].id, reused: true };
      } else {
        const target = (await query(`SELECT id FROM users WHERE company_id=$1 AND status='active' AND role = ANY(ARRAY['REGISTERED_MANAGER','DIRECTOR']) ORDER BY CASE role WHEN 'REGISTERED_MANAGER' THEN 0 ELSE 1 END LIMIT 1`, [company_id])).rows[0]?.id;
        if (!target) throw new Error('No manager available to re-escalate to.');
        const newId = uuidv4();
        await query(
          `INSERT INTO escalations (id, company_id, risk_id, source_cluster_id, house_id, escalated_by, escalated_to, reason, status, lifecycle_status, priority, due_by, trigger_type)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Pending','Open','Urgent', NOW() + INTERVAL '48 hours','POST_CLOSURE_REVIEW')`,
          [newId, company_id, riskId, esc.source_cluster_id || null, esc.house_id || null, user_id, target, `Re-escalated after review: ${note}`.slice(0, 1000)]
        );
        await risksRepo.addEvent(riskId, company_id, 'post_escalation_review', `Re-escalated after review: ${note}`, user_id);
        created = { escalation_id: newId };
      }
    } else if (input.outcome === 'Request Risk Closure') {
      if (!riskId) throw new Error('No linked risk to request closure for.');
      await query(`UPDATE risks SET closure_eligible = true, last_governance_review_at = NOW(), updated_at = NOW() WHERE id = $1 AND company_id = $2`, [riskId, company_id]);
      await risksRepo.addEvent(riskId, company_id, 'post_escalation_review', `Risk closure requested after escalation review: ${note}`, user_id);
      created = { risk_id: riskId, closure_requested: true };
    }

    // A supplied next-review date schedules the linked risk's next governance review.
    if (input.due_at && riskId) {
      await query(`UPDATE risks SET next_review_date = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`, [input.due_at, riskId, company_id]);
    }

    // Record the review as an escalation action and clear the flag (audit + one-time gate).
    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'PostClosureReview',$4,$5)`,
      [uuidv4(), id, company_id, `${input.outcome}${note ? ` — ${note}` : ''}`.slice(0, 1000), user_id]
    );
    await query(`UPDATE escalations SET post_closure_risk_review_required = FALSE, updated_at = NOW() WHERE id = $1`, [id]);

    return { message: 'Post-escalation risk review recorded.', outcome: input.outcome, linked_risk_id: riskId, ...created };
  }

  async acknowledge(id: string, company_id: string, user_id: string) {
    const res = await query(
      `UPDATE escalations
          SET status = 'Acknowledged',
              acknowledged_at = NOW(),
              -- Keep the lifecycle state machine in step: an acknowledged escalation is no
              -- longer 'Open' (the triage queue buckets on lifecycle_status, so leaving it
              -- 'Open' mis-files an in-hand item back under "Needs action").
              lifecycle_status = CASE WHEN lifecycle_status = 'Open'
                                      THEN 'Under Review'::escalation_lifecycle_status
                                      ELSE lifecycle_status END,
              reviewed_at = COALESCE(reviewed_at, NOW()),
              updated_at = NOW()
        WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, company_id]
    );
    const escalation = res.rows[0];

    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by) VALUES ($1,$2,$3,'Acknowledged','Escalation acknowledged',$4)`,
      [uuidv4(), id, company_id, user_id]
    );

    // Close the loop back to the Team Leader who raised the signal.
    await this.notifyOriginator(escalation, company_id, user_id, 'ESCALATION_ACKNOWLEDGED', 'Your escalation was acknowledged', 'acknowledged');

    // If escalation linked to a risk, mark the risk status to 'Escalated'
    try {
      const riskId = escalation?.risk_id;
      if (riskId) {
        await risksRepo.updateStatus(riskId, company_id, 'Escalated');
        await risksRepo.addEvent(riskId, company_id, 'escalation_acknowledged', `Escalation acknowledged for this risk`, user_id);
      }
    } catch (err) {
      console.warn('Failed to update risk status after escalation acknowledged:', err);
    }

    return { message: 'Escalation acknowledged' };
  }

  async addAction(id: string, company_id: string, user_id: string, data: { action_type: string; description: string; next_review_at?: string; monitoring_owner_id?: string; monitoring_trigger?: string; evidence_to_observe?: string; rm_attention_seen_at?: string | null }) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    if (escalation.rows[0].status === 'Resolved' || escalation.rows[0].status === 'Closed') {
      throw new Error('This record is locked and cannot be modified (Governance Integrity Rule Section 7.2)');
    }

    // Doctrine: continuing oversight is time-bound AND accountable. When the RM keeps an escalation
    // open they set a next review point, a NAMED monitoring owner, what evidence is being watched and
    // the trigger that would force an action/further escalation. Persist the COMPLETE snapshot against
    // THIS review event (escalation_actions.metadata) so historical reviews stay whole and reports can
    // read the event that applied at a given time — never reconstructed from overwritten current state.
    const eventMeta: Record<string, unknown> = {};
    if (data.monitoring_owner_id) {
      eventMeta.monitoring_owner_id = data.monitoring_owner_id;
      // Store the owner's name alongside the id so the review event stays self-explanatory in the
      // log and reports without a later join (and remains correct even if the user is later renamed).
      const owner = await query(
        `SELECT NULLIF(TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')),'') AS name
           FROM users WHERE id = $1 AND company_id = $2`,
        [data.monitoring_owner_id, company_id]
      );
      if (owner.rows[0]?.name) eventMeta.monitoring_owner_name = owner.rows[0].name;
    }
    if (data.monitoring_trigger) eventMeta.monitoring_trigger = String(data.monitoring_trigger).trim();
    if (data.evidence_to_observe) eventMeta.evidence_to_observe = String(data.evidence_to_observe).trim();
    if (data.next_review_at) { eventMeta.next_review_at = data.next_review_at; eventMeta.monitoring_set_at = new Date().toISOString(); }

    // 30 Oct 2026 developer correction brief ("Learning assignment and review queue routing"),
    // §1 "Escalation routing": the metadata merge below (COALESCE(metadata,'{}') || eventMeta)
    // only ever ADDS/overwrites the keys present in eventMeta -- it never clears rm_attention,
    // the flag addProgress() sets when someone flags urgent attention. A valid "Continue
    // monitoring" decision (named owner + future review date) saved here is the manager
    // EXPLICITLY addressing the escalation, but the urgent flag silently survived the merge,
    // leaving guidedWork.service.ts's rmAttention check still true -- the escalation stayed in
    // Decisions Due instead of moving to Waiting even though a real decision was just recorded.
    // Resolve it in the same saved review, per doctrine: "record that disposition and
    // clear/resolve that flag in the same saved review."
    // 2 Nov 2026: the unconditional clear above still did exactly what the brief separately
    // warns against — "Do not blindly clear a newer urgent update received during saving." If a
    // NEW addProgress() urgent flag lands between when this review form was opened and when it
    // is saved, that newer concern is a different thing from whatever the manager is addressing
    // here and must survive. rm_attention_seen_at is the rm_attention_at the client had loaded
    // when the form opened (EscalationLog.tsx); only clear the flag if the escalation's current
    // rm_attention_at still matches what was seen — i.e. nothing newer arrived mid-edit.
    const currentRmAttentionAt = escalation.rows[0]?.metadata?.rm_attention_at ?? null;
    const seenMatchesCurrent = (data.rm_attention_seen_at ?? null) === currentRmAttentionAt;
    if (data.monitoring_owner_id && data.next_review_at && seenMatchesCurrent) {
      eventMeta.rm_attention = false;
      eventMeta.rm_attention_resolved_at = new Date().toISOString();
    }

    const result = await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING *`,
      [uuidv4(), id, company_id, data.action_type, data.description, user_id, JSON.stringify(eventMeta)]
    );

    // Keep the escalation's current metadata as the LATEST projection (for at-a-glance views), and
    // record the monitoring schedule on its own next_review_at column. The escalation SLA (due_by) is
    // deliberately NOT changed here: monitoring scheduling must not silently reset the overdue clock.
    if (Object.keys(eventMeta).length) {
      await query(
        `UPDATE escalations
            SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
                next_review_at = COALESCE($3::timestamptz, next_review_at),
                updated_at = NOW()
          WHERE id = $1`,
        [id, JSON.stringify(eventMeta), data.next_review_at || null]
      );
    }

    // 6 Nov 2026 field report: a POST_ESCALATION_RISK obligation (governancePropagation.service.ts,
    // opened after a linked action is rated Partially/Not Effective) has no linked risk when the
    // escalation itself has none — so riskReviewObligationsService.complete() (keyed by risk id) can
    // never reach it, and governanceReviews.service.ts only completes it via a formal risk review.
    // The RM recording a genuine monitoring decision HERE (named owner + future review date) is
    // exactly that obligation's completion condition; close it in the same saved review.
    if (data.monitoring_owner_id && data.next_review_at) {
      try {
        const { reviewObligationsService } = await import('./reviewObligations.service');
        await reviewObligationsService.complete(company_id, 'POST_ESCALATION_RISK', id, user_id,
          `Escalation reviewed: monitoring owner and next review date recorded.`);
      } catch { /* migration-safe — never block the review on this */ }
    }
    return result.rows[0];
  }

  // Append-only progress/evidence entry (Escalation Doctrine §2/§7). This is EVIDENCE, not a
  // governance decision: it never changes status, never sets a next-review, never creates an action.
  // Available to delivery roles (Team Leader/Support Worker) as well as oversight. An urgent flag
  // records that RM attention is required and best-effort notifies the oversight team.
  async addProgress(id: string, company_id: string, user_id: string, role: string, data: { note?: string; description?: string; urgent?: boolean; urgent_reason?: string; linked_action_id?: string }) {
    const escalation = await query(
      `SELECT e.*, COALESCE(e.house_id, r.house_id, i.house_id) AS resolved_house_id,
              u.role AS escalated_to_role, ub.role AS escalated_by_role
         FROM escalations e
         LEFT JOIN risks r ON r.id = e.risk_id
         LEFT JOIN incidents i ON i.id = e.incident_id
         LEFT JOIN users u ON u.id = e.escalated_to
         LEFT JOIN users ub ON ub.id = e.escalated_by
        WHERE e.id = $1 AND e.company_id = $2`,
      [id, company_id]
    );
    if (!escalation.rows[0]) throw new Error('Escalation not found');
    if (['Resolved', 'Closed'].includes(escalation.rows[0].status)) {
      throw new Error('This escalation is closed and cannot take new updates (Governance Integrity Rule 7.2).');
    }
    const text = String(data.note || data.description || '').trim();
    if (!text) throw new Error('A progress update needs a brief factual note.');
    const urgent = !!data.urgent;
    const description = urgent ? `[URGENT — RM attention required] ${data.urgent_reason ? `(${String(data.urgent_reason).trim()}) ` : ''}${text}` : text;
    // User-reported (7 Dec 2026): "any escalation from RI should indicate that its from RI" --
    // resolved up-front so the urgent flag below can carry who raised it and their role.
    const flaggerRow = (await query('SELECT first_name, last_name FROM users WHERE id = $1', [user_id])).rows[0];
    const flaggerName = flaggerRow ? `${flaggerRow.first_name} ${flaggerRow.last_name}`.trim() : 'A team member';

    // Corrective plan (18 Dec 2026, item 4): the progress row and its recipient acknowledgement
    // rows must be persisted together. Previously the progress insert committed on its own and
    // the acknowledgement/notification work ran afterwards inside a catch-all that could swallow
    // failures, silently leaving required recipients without a pending acknowledgement. Recipient
    // resolution happens first (read-only, outside the transaction); the write of the progress
    // row + every ack row now happens in one transaction so it all lands or none of it does.
    const houseId = escalation.rows[0].resolved_house_id;
    const recipients = await resolveUpdateRecipients(
      company_id, id, houseId, user_id, role,
      escalation.rows[0].escalated_by, escalation.rows[0].escalated_by_role,
      escalation.rows[0].escalated_to, escalation.rows[0].escalated_to_role
    );
    const client = await getClient();
    let result: { rows: any[] };
    try {
      await client.query('BEGIN');
      result = await client.query(
        `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by, acted_as_role)
         VALUES ($1,$2,$3,'progress',$4,$5,$6) RETURNING *`,
        [uuidv4(), id, company_id, description, user_id, role]
      );
      for (const recipientId of recipients) {
        await client.query(
          `INSERT INTO escalation_update_acknowledgements (id, company_id, escalation_id, action_id, recipient_id, author_id)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
           ON CONFLICT (action_id, recipient_id) DO NOTHING`,
          [company_id, id, result.rows[0].id, recipientId, user_id]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    if (urgent) {
      // Record the attention flag on the escalation and best-effort notify the oversight team so an
      // RM sees it on the exact escalation.
      try {
        await query(
          `UPDATE escalations SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
             'rm_attention', true, 'rm_attention_at', NOW()::text,
             'rm_attention_by', $2::text, 'rm_attention_by_name', $3::text, 'rm_attention_by_role', $4::text
           ), updated_at = NOW() WHERE id = $1`,
          [id, user_id, flaggerName, role]
        );
      } catch { /* metadata is best-effort */ }
      try {
        await query(
          `INSERT INTO notifications (id, company_id, user_id, type, title, body, metadata, created_at)
           SELECT gen_random_uuid(), $1, u.id, 'escalation_attention', 'Urgent escalation attention',
                  $2, jsonb_build_object('escalation_id', $3), NOW()
             FROM users u
            WHERE u.company_id = $1 AND UPPER(u.role) IN ('REGISTERED_MANAGER','DIRECTOR') AND LOWER(COALESCE(u.status,'active'))='active'`,
          [company_id, `${flaggerName} flagged escalation for urgent attention: ${text.slice(0, 120)}`, id]
        );
      } catch { /* notifications is best-effort; the metadata flag + audit entry still stand */ }
    }

    // 7 Dec 2026 request: every update (not just urgent ones) should put the ball visibly in the
    // other side's court. The acknowledgement rows themselves are now persisted atomically with
    // the progress row above (corrective plan item 4); the notification is still best-effort and
    // must never block or undo the already-committed progress update.
    try {
      for (const recipientId of recipients) {
        await query(
          `INSERT INTO notifications (id, company_id, user_id, type, title, body, link, data, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'escalation_update', 'Escalation update — needs your acknowledgement', $3, '/escalation-log', jsonb_build_object('escalation_id', $4), NOW())`,
          [company_id, recipientId, `${flaggerName} added an update: ${text.slice(0, 120)}`, id]
        );
      }
    } catch { /* best-effort: never block the progress update itself */ }

    return result.rows[0];
  }

  /**
   * Corrects a wrongly-logged progress/update entry (10 Dec 2026 field report: an update about one
   * person was logged under a different person's escalation). Never edits the original row in
   * place — a governance diary entry must stay available for audit/investigation. Instead this
   * inserts a new escalation_actions row with the corrected text and flags the original as
   * superseded; PDF/report rendering (governancePdf.service, narrative.service) must exclude any
   * row with supersedes_id/superseded_by set to the wrong one so corrected text never doubles up,
   * while the on-screen history still shows both, clearly labelled.
   */
  async correctProgress(id: string, company_id: string, actionId: string, user_id: string, role: string, correctedText: string, reason?: string) {
    const original = (await query(
      `SELECT * FROM escalation_actions WHERE id = $1 AND escalation_id = $2 AND company_id = $3`,
      [actionId, id, company_id]
    )).rows[0];
    if (!original) throw new Error('Entry not found on this escalation');
    if (original.superseded_by) throw new Error('This entry has already been corrected');
    const text = String(correctedText || '').trim();
    if (!text) throw new Error('The corrected entry needs text');

    const replacement = await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by, acted_as_role, supersedes_id, correction_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [uuidv4(), id, company_id, original.action_type, text, user_id, role, actionId, reason || null]
    );
    await query(`UPDATE escalation_actions SET superseded_by = $1 WHERE id = $2`, [replacement.rows[0].id, actionId]);
    return replacement.rows[0];
  }

  /**
   * Clears the "needs acknowledgement" flag a progress update set (see addProgress above). Either
   * side can only acknowledge the update that was addressed to them — a Team Leader can't silently
   * dismiss something flagged for the RM, and vice versa.
   */
  // Corrective plan (18 Dec 2026, item 7): acknowledging must clear only the specific pending
  // update(s) the user was actually shown, never every pending row on the escalation -- a
  // concurrent new update must stay pending through a repeat/retried acknowledge call. When the
  // client passes explicit ackIds, only those rows (still owned by this recipient, still
  // unacknowledged) are cleared; omitting ackIds preserves the old "clear everything currently
  // pending for me" behaviour for any caller that hasn't been updated to pass them yet.
  async acknowledgeUpdate(id: string, company_id: string, user_id: string, role: string, ackIds?: string[]) {
    const escalation = (await query('SELECT id FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id])).rows[0];
    if (!escalation) throw new Error('Escalation not found');
    const cleared = ackIds && ackIds.length
      ? await query(
          `UPDATE escalation_update_acknowledgements
              SET acknowledged_at = NOW(), acknowledged_by = $4
            WHERE escalation_id = $1 AND company_id = $2 AND recipient_id = $4
              AND id = ANY($3::uuid[]) AND acknowledged_at IS NULL
            RETURNING id`,
          [id, company_id, ackIds, user_id]
        )
      : await query(
          `UPDATE escalation_update_acknowledgements
              SET acknowledged_at = NOW(), acknowledged_by = $3
            WHERE escalation_id = $1 AND company_id = $2 AND recipient_id = $3 AND acknowledged_at IS NULL
            RETURNING id`,
          [id, company_id, user_id]
        );
    if (cleared.rows.length === 0) throw new Error('There is no update waiting on your acknowledgement.');
    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by, acted_as_role, metadata)
       VALUES ($1,$2,$3,'update_acknowledged','Update acknowledged',$4,$5,$6)`,
      [uuidv4(), id, company_id, user_id, role, JSON.stringify({ acknowledged_ids: cleared.rows.map((r: any) => r.id), acknowledged_by: user_id, acknowledged_at: new Date().toISOString() })]
    );
    return { message: 'Update acknowledged', acknowledged_ids: cleared.rows.map((r: any) => r.id) };
  }

  async getActions(id: string, company_id: string) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    const actions = await query(
      `SELECT a.*, u.first_name || ' ' || u.last_name AS assigned_to_name
         FROM risk_actions a
         LEFT JOIN users u ON u.id = a.assigned_to
        WHERE a.company_id = $2
          AND (a.escalation_id = $1 OR ($3::uuid IS NOT NULL AND a.risk_id = $3))
        ORDER BY a.created_at DESC`,
      [id, company_id, escalation.rows[0].risk_id || null]
    );
    return actions.rows;
  }

  async assignEscalation(id: string, company_id: string, user_id: string, assigned_to: string, reason?: string) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    if (escalation.rows[0].status === 'Resolved' || escalation.rows[0].status === 'Closed') {
      throw new Error('This record is locked and cannot be modified (Governance Integrity Rule Section 7.2)');
    }

    const result = await query(
      `UPDATE escalations SET escalated_to = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3 RETURNING *`,
      [assigned_to, id, company_id]
    );

    const taker = (await query(`SELECT first_name || ' ' || last_name AS name, role FROM users WHERE id = $1`, [user_id])).rows[0];
    const desc = `Handed over by ${taker?.name || 'a user'}${reason ? ` — ${reason}` : ''}`;
    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'assigned',$4,$5)`,
      [uuidv4(), id, company_id, desc, user_id]
    );

    return result.rows[0];
  }

  /**
   * "Escalation SLA and RI handback" brief (27 Nov 2026): a named, explicit RI decision --
   * distinct from generic reassignment -- that transfers ownership to the chosen RM, starts a
   * fresh response SLA from the moment of return, and keeps the case on the RI oversight list
   * (ri_oversight_active) until closure regardless of who the ladder subsequently moves it to.
   * Generic reassignment (assignEscalation) deliberately does none of this.
   */
  async returnToRegisteredManager(id: string, company_id: string, ri_user_id: string, rm_user_id: string, reason: string, instructions?: string) {
    const escalation = (await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id])).rows[0];
    if (!escalation) throw new Error('Escalation not found');
    if (escalation.status === 'Resolved' || escalation.status === 'Closed') {
      throw new Error('This record is locked and cannot be modified (Governance Integrity Rule Section 7.2)');
    }
    if (!reason || !reason.trim()) throw new Error('A reason for the return is required.');

    const rm = (await query(
      `SELECT id, first_name || ' ' || last_name AS name FROM users
        WHERE id = $1 AND company_id = $2 AND role IN ('REGISTERED_MANAGER', 'RM') AND status = 'active'`,
      [rm_user_id, company_id]
    )).rows[0];
    if (!rm) throw new Error('Choose an eligible, active Registered Manager for this service.');

    const freshDue = escalationDueBy(escalation.trigger_type);
    const updated = (await query(
      `UPDATE escalations
          SET escalated_to = $1, due_by = $2, ri_oversight_active = TRUE,
              ri_oversight_reason = 'Returned by RI for Registered Manager review', updated_at = NOW()
        WHERE id = $3 AND company_id = $4 RETURNING *`,
      [rm.id, freshDue, id, company_id]
    )).rows[0];

    const description = `Returned by RI for Registered Manager review — ${reason}`
      + (instructions ? `. What to review: ${instructions}` : '')
      + `. New response deadline: ${freshDue.toISOString()}`;
    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'ri_return',$4,$5)`,
      [uuidv4(), id, company_id, description, ri_user_id]
    );

    await notificationsService.create({
      company_id, user_id: rm.id, type: 'RI_RETURN',
      title: 'Escalation returned to you for review',
      body: `The Responsible Individual has returned an escalation for your review: ${reason}`,
      link: `/escalation-log?focus=${id}`,
    });

    return updated;
  }

  async updatePriority(id: string, company_id: string, user_id: string, priority: string) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    if (escalation.rows[0].status === 'Resolved' || escalation.rows[0].status === 'Closed') {
      throw new Error('This record is locked and cannot be modified (Governance Integrity Rule Section 7.2)');
    }

    // Normalize priority to capitalize first letter to match DB constraint
    const normalizedPriority = priority.charAt(0).toUpperCase() + priority.slice(1).toLowerCase();
    // Agreed routing: a Critical case is flagged to the RI for oversight immediately, without
    // changing the operational owner (brief table, "Critical or agreed material breach").
    const flagRi = normalizedPriority === 'Critical';
    const result = await query(
      `UPDATE escalations SET priority = $1, updated_at = NOW()${flagRi ? `, ri_oversight_active = TRUE, ri_oversight_reason = COALESCE(ri_oversight_reason, 'Critical severity — flagged for RI oversight')` : ''}
        WHERE id = $2 AND company_id = $3 RETURNING *`,
      [normalizedPriority, id, company_id]
    );

    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'priority_updated',$4,$5)`,
      [uuidv4(), id, company_id, `Priority updated to ${priority}`, user_id]
    );

    return result.rows[0];
  }

  /**
   * Move an escalation through its time-bound lifecycle, enforcing valid transitions.
   * Closure is handled separately by ClosureService (requires an evidenced closure review).
   */
  async transition(id: string, company_id: string, user_id: string, nextStatus: EscalationLifecycleStatus, rationale?: string) {
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    const current: EscalationLifecycleStatus = escalation.rows[0].lifecycle_status || 'Open';
    if (current === 'Closed') {
      throw new Error('This escalation is closed and cannot be modified (Governance Integrity Rule).');
    }
    if (!LIFECYCLE_TRANSITIONS[current]?.includes(nextStatus)) {
      throw new Error(`Invalid escalation transition: ${current} -> ${nextStatus}`);
    }
    if (nextStatus === 'Closed') {
      throw new Error('Use the closure review flow to close an escalation.');
    }

    const result = await query(
      `UPDATE escalations
         SET lifecycle_status = $1::escalation_lifecycle_status,
             reviewed_at = CASE WHEN $1::text = 'Under Review' AND reviewed_at IS NULL THEN NOW() ELSE reviewed_at END,
             actions_implemented_at = CASE WHEN $1::text = 'Actions Implemented' THEN NOW() ELSE actions_implemented_at END,
             effectiveness_review_due = CASE WHEN $1::text = 'Monitoring Effectiveness' THEN NOW() + INTERVAL '72 hours' ELSE effectiveness_review_due END,
             updated_at = NOW()
       WHERE id = $2 AND company_id = $3
       RETURNING *`,
      [nextStatus, id, company_id]
    );

    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'lifecycle_transition',$4,$5)`,
      [uuidv4(), id, company_id, `Lifecycle moved to ${nextStatus}${rationale?.trim() ? `: ${rationale.trim()}` : ''}`, user_id]
    );

    return result.rows[0];
  }

  async reopen(id: string, company_id: string, user_id: string, reopened_reason: string) {
    if (!reopened_reason || !reopened_reason.trim()) {
      throw new Error('A reason is required to reopen an escalation.');
    }
    const escalation = await query('SELECT * FROM escalations WHERE id = $1 AND company_id = $2', [id, company_id]);
    if (!escalation.rows[0]) throw new Error('Escalation not found');

    const result = await query(
      `UPDATE escalations
         SET lifecycle_status = 'Reopened',
             status = 'In Progress',
             reopened_at = NOW(),
             reopened_reason = $1,
             closed_at = NULL,
             due_by = $2,
             updated_at = NOW()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [reopened_reason, escalationDueBy('REOPENED_RISK'), id, company_id]
    );

    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'reopened',$4,$5)`,
      [uuidv4(), id, company_id, `Escalation reopened: ${reopened_reason}`, user_id]
    );

    return result.rows[0];
  }

  /**
   * Manually climb the accountability ladder (RM → Director → RI), independent of
   * the overdue sweep. Resets the SLA clock, audits, and notifies the next role.
   * This is the "Escalate further" action — distinct from closing.
   */
  async escalateFurther(id: string, company_id: string, user_id: string, reason?: string) {
    // Doctrine: moving accountability upward (RM → Director → RI) requires a meaningful rationale.
    if (!reason || !reason.trim()) {
      throw new Error('A reason is required to escalate further up the accountability ladder.');
    }
    const escRes = await query(
      `SELECT e.*, u.role AS current_role
         FROM canonical_escalation_state_v e LEFT JOIN users u ON u.id = e.escalated_to
        WHERE e.id = $1 AND e.company_id = $2`,
      [id, company_id]
    );
    const esc = escRes.rows[0];
    if (!esc) throw new Error('Escalation not found');
    if ((esc.lifecycle_status || '') === 'Closed') throw new Error('This escalation is closed.');

    const NEXT: Record<string, string> = { REGISTERED_MANAGER: 'DIRECTOR', RM: 'DIRECTOR', DIRECTOR: 'RESPONSIBLE_INDIVIDUAL' };
    const nextRole = NEXT[String(esc.current_role || '').toUpperCase()];
    if (!nextRole) throw new Error('This escalation is already at the top of the ladder (Responsible Individual).');

    const roles = nextRole === 'RESPONSIBLE_INDIVIDUAL' ? ['RESPONSIBLE_INDIVIDUAL', 'RI'] : [nextRole];
    const uRes = await query(
      `SELECT id, first_name, last_name FROM users WHERE company_id = $1 AND role = ANY($2::text[]) AND status = 'active' LIMIT 1`,
      [company_id, roles]
    );
    const nextUser = uRes.rows[0]?.id;
    const nextUserName = uRes.rows[0] ? `${uRes.rows[0].first_name || ''} ${uRes.rows[0].last_name || ''}`.trim() : '';
    const niceRole = nextRole.replace(/_/g, ' ').toLowerCase();
    if (!nextUser) throw new Error(`No active ${niceRole} is available to escalate to.`);

    await query(
      `UPDATE escalations
          SET escalated_to = $1, due_by = $2, status = 'In Progress',
              -- Same rule as acknowledge: escalating up means it's being worked, so it must
              -- leave 'Open' or the triage queue keeps it under "Needs action".
              lifecycle_status = CASE WHEN lifecycle_status = 'Open'
                                      THEN 'Under Review'::escalation_lifecycle_status
                                      ELSE lifecycle_status END,
              reviewed_at = COALESCE(reviewed_at, NOW()),
              priority = CASE WHEN priority = 'Critical' THEN priority ELSE 'Urgent' END,
              updated_at = NOW()
        WHERE id = $3`,
      [nextUser, escalationDueBy(esc.trigger_type), id]
    );
    await query(
      `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by)
       VALUES ($1,$2,$3,'escalate_further',$4,$5)`,
      [uuidv4(), id, company_id, `Escalated up to ${niceRole}${reason ? `: ${reason}` : ''}`, user_id]
    );
    try {
      await notificationsService.create({
        company_id, user_id: nextUser, type: 'ESCALATION_LADDER',
        title: 'Escalation escalated to you',
        body: `An escalation has been escalated up to you${reason ? `: ${reason}` : ''}.`,
        // Link to the exact escalation (not just the list) so the recipient lands on the
        // record itself, matching the "confirm the destination" requirement.
        link: `/escalation-log?focus=${id}`,
      });
    } catch { /* best-effort */ }
    // Confirm the destination in the success message: name AND role, not just the role, so the
    // sender can see exactly who now owns it (brief: "Confirm the destination").
    return {
      message: nextUserName ? `Escalated to ${nextUserName} (${niceRole}).` : `Escalated to ${niceRole}.`,
      escalated_to: nextUser,
      escalated_to_name: nextUserName || null,
      escalated_to_role: nextRole,
    };
  }

  // Add an assignable task (risk_action) from an escalation — WITH or WITHOUT a linked
  // risk. The task carries the escalation's house + source lineage, so a control/action can
  // be assigned for effectiveness even when the escalation isn't yet tied to a formal risk.
  //
  // 30 Oct 2026 developer correction brief ("Review rationale and tracked action"): the screen
  // labels "Review outcome and rationale" as required, but this method never required or
  // stored it -- the manager's finding/reason for allocating the action was silently dropped.
  // Rationale is now required and saved as its own escalation_actions diary entry (the same
  // table every other review decision on this escalation already writes to), separate from
  // the task's own title/description, so it shows in escalation history as the DECISION, not
  // duplicated into the task instructions.
  async addTask(id: string, company_id: string, user_id: string, body: { title?: string; assigned_to?: string; due_date?: string; intended_outcome?: string; review_requirement?: 'COMPLETION_ONLY' | 'EFFECTIVENESS_REQUIRED'; rationale?: string; idempotency_key?: string; force?: boolean }) {
    const rationale = String(body.rationale || '').trim();
    if (!rationale) throw new Error('Explain what your review found and why this action is needed.');
    const e = (await query(`SELECT id, house_id, risk_id, source_governance_review_id, source_pulse_id, source_cluster_id, reason FROM escalations WHERE id = $1 AND company_id = $2`, [id, company_id])).rows[0];
    if (!e) throw new Error('Escalation not found');
    const title = String(body.title || '').trim() || `Action from escalation: ${(e.reason || '').slice(0, 120)}`;
    if (!body.assigned_to) throw new Error('Choose who is responsible for this task.');
    const reviewRequirement = body.review_requirement || 'EFFECTIVENESS_REQUIRED';
    if (reviewRequirement === 'EFFECTIVENESS_REQUIRED' && (!body.intended_outcome || !body.intended_outcome.trim())) throw new Error('Record the intended outcome so effectiveness can later be judged.');
    // Nov 2026 duplicate-prevention brief §5: the action, its escalation_actions audit row and
    // the idempotency result are committed together in ONE transaction — a failure partway
    // through (e.g. the audit insert) rolls back the action too, so a failed response never
    // leaves a hidden action that duplicates on retry. Notification is scheduled only AFTER
    // commit, never inside the transaction.
    // A genuine duplicate CANDIDATE (different attempt, same title+source) is surfaced to the
    // caller (DuplicateActionCandidateError, 409) rather than silently returned as if a new
    // allocation succeeded — canonicalGovernanceActionService propagates it; this method does not
    // catch it, so the transaction rolls back and nothing is left half-committed.
    const client = await getClient();
    let action: any;
    let replayed = false;
    try {
      await client.query('BEGIN');
      action = await canonicalGovernanceActionService.create({
        companyId:company_id,createdBy:user_id,title,description:title,assignedTo:body.assigned_to,
        dueDate:body.due_date||null,houseId:e.house_id||null,riskId:e.risk_id||null,
        governanceReviewId:e.source_governance_review_id||null,sourcePulseId:e.source_pulse_id||null,
        sourceClusterId:e.source_cluster_id||null,escalationId:id,
        reviewRequirement,intendedOutcome:reviewRequirement === 'EFFECTIVENESS_REQUIRED' ? body.intended_outcome||null : null,
        idempotencyKey: body.idempotency_key || null, force: !!body.force, warnOnDuplicate: true,
      }, client);
      // A replay of the SAME attempt (idempotency key matched) already has its audit event and
      // notification from the original request — recording/notifying again here would duplicate
      // both, and since the returned action is guaranteed to be the one this request itself
      // created, there is never a "notified the wrong assignee" risk on a true replay.
      replayed = !!(action as any).__replayed;
      if (!replayed) {
        // Preserve the decision+rationale in the escalation's own audit trail, IN the same
        // transaction as the action — previously best-effort/outside any transaction, so a task
        // could commit while its allocation rationale silently failed to save.
        await client.query(
          `INSERT INTO escalation_actions (id, escalation_id, company_id, action_type, description, taken_by, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
          [uuidv4(), id, company_id, 'Action Allocated', rationale, user_id, JSON.stringify({ linked_action_id: action.id })]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    if (!replayed) {
      try {
        await notificationsService.create({ company_id, user_id: action.assigned_to || body.assigned_to, type: 'task_assigned', title: 'Task assigned to you', body: title, link: '/my-actions' });
      } catch (err) { logger.warn('Failed to notify assignee of allocated task', err); }
    }
    await escalationLifecycleService.syncForAction(action.id, company_id);
    return action;
  }

  async getEscalationStats(company_id: string) {
    // SSOT for "open": either lifecycle or legacy status may be set, so an escalation is
    // open unless one of them says Closed/Resolved. My Work, the nav badge and the daily
    // board all use this identical definition so the numbers can never disagree.
    const OPEN = `is_open`;
    // lifecycle_status has 10 enum values in use (Open, Under Review, Actions
    // Implemented, Monitoring Effectiveness, Closed, Reopened, Actions In Progress,
    // Awaiting Effectiveness, Monitoring, Ready For Closure). The buckets below are
    // gated on is_open (not the raw status string) and are exhaustive, so they
    // always sum to exactly the open total -- a legacy row whose lifecycle_status
    // is stale (e.g. still 'Open' after resolution) is correctly placed by is_open,
    // never double-counted into both an open bucket and "closed".
    const result = await query(
      `SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE ${OPEN}) AS open,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status = 'Open') AS new_open,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status = 'Under Review') AS under_review,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status IN ('Actions Implemented', 'Actions In Progress')) AS actions_implemented,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status IN ('Monitoring Effectiveness', 'Awaiting Effectiveness', 'Monitoring')) AS monitoring_effectiveness,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status = 'Ready For Closure') AS ready_for_closure,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status = 'Reopened') AS reopened,
        COUNT(*) FILTER (WHERE ${OPEN} AND lifecycle_status NOT IN ('Open', 'Under Review', 'Actions Implemented', 'Actions In Progress', 'Monitoring Effectiveness', 'Awaiting Effectiveness', 'Monitoring', 'Ready For Closure', 'Reopened')) AS other_open,
        COUNT(*) FILTER (WHERE NOT (${OPEN})) AS closed,
        COUNT(*) FILTER (WHERE ${OPEN} AND due_by IS NOT NULL AND due_by < NOW()) AS overdue,
        COUNT(*) FILTER (WHERE ${OPEN} AND (due_by IS NULL OR due_by >= NOW())) AS on_time,
        COUNT(*) FILTER (WHERE ${OPEN} AND (priority = 'Critical' OR priority = 'Urgent')) AS urgent_count
       FROM canonical_escalation_state_v
       WHERE company_id = $1`,
      [company_id]
    );
    return result.rows[0];
  }
}

export const escalationsService = new EscalationsService();
