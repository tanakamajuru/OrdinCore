import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';

export interface CreateIncidentDto {
  company_id: string;
  house_id: string;
  source_pulse_id?: string;
  category_id?: string;
  title: string;
  description: string;
  severity?: string;
  status?: string;
  occurred_at: Date;
  location?: string;
  immediate_action?: string;
  created_by: string;
  assigned_to?: string;
  la_referral?: string;
  cqc_notification?: string;
  police_reference?: string;
  other_references?: string;
  is_foreseeable?: string;
  risk_factors?: string;
  preventive_measures?: string;
  leadership_commentary?: string;
  lessons_learned?: string;
  learning_shared?: boolean;
  linked_risks?: string[];
  linked_escalations?: string[];
  // Governance Case Management (29 Nov 2026 brief). incidents.* doubles as "the case" record —
  // see migration 220 for the full rationale.
  case_type?: string;
  initial_route?: string;
  case_scope?: string;
  affected_person_ids?: string[];
  scope_confirmed?: boolean;
  case_lead_id?: string;
  first_review_date?: string | Date;
  when_first_known_date?: string | Date;
  case_management_reason?: string;
  current_risks_text?: string;
  what_tried_text?: string;
  external_outcome_status?: string;
  external_contact_date?: string | Date;
  follow_up_owner_id?: string;
}

// Allocate the next per-(company, year) incident number atomically and format it
// as a stable, human-readable reference (SI-2026-0001).
async function nextIncidentReference(company_id: string, occurred_at: Date): Promise<string> {
  const year = new Date(occurred_at || Date.now()).getFullYear();
  const res = await query(
    `INSERT INTO incident_counters (company_id, year, last_no) VALUES ($1, $2, 1)
     ON CONFLICT (company_id, year) DO UPDATE SET last_no = incident_counters.last_no + 1
     RETURNING last_no`,
    [company_id, year]
  );
  const n = res.rows[0].last_no as number;
  return `SI-${year}-${String(n).padStart(4, '0')}`;
}

export const incidentsRepo = {
  async findById(id: string, company_id?: string) {
    const params: unknown[] = [id];
    let sql = `SELECT i.*, ic.name AS category_name, h.name AS house_name,
        u1.first_name || ' ' || u1.last_name AS created_by_name,
        u2.first_name || ' ' || u2.last_name AS assigned_to_name,
        u3.first_name || ' ' || u3.last_name AS leadership_commentary_by_name,
        u4.first_name || ' ' || u4.last_name AS follow_up_owner_name,
        (ra.id IS NOT NULL) AS ri_acknowledged
      FROM incidents i
      LEFT JOIN incident_categories ic ON ic.id = i.category_id
      LEFT JOIN houses h ON h.id = i.house_id
      LEFT JOIN users u1 ON u1.id = i.created_by
      LEFT JOIN users u2 ON u2.id = i.assigned_to
      LEFT JOIN users u3 ON u3.id = i.leadership_commentary_by
      LEFT JOIN users u4 ON u4.id = i.follow_up_owner_id
      LEFT JOIN ri_acknowledgements ra ON ra.incident_id = i.id
      WHERE i.id = $1`;
    if (company_id) { sql += ' AND i.company_id = $2'; params.push(company_id); }
    const result = await query(sql, params);
    const incident = result.rows[0] || null;

    if (incident) {
      // Fetch linked risks. Field report (26 Nov 2026, "linked risks etc are not pulling — all
      // related things should pull and show from all related things to the case/signal"): this
      // only ever looked at the direct incident_risks join table, which is populated solely when
      // a risk is explicitly attached while creating/editing the incident — it never followed the
      // same originating-signal/pattern chain that risks.repo.ts's own detail view already widened
      // to (14 Nov 2026 correction, risk_signal_links by pulse/cluster). So a risk promoted from
      // the same signal or pattern that produced this incident showed up on the risk's own page as
      // related, but never appeared here. Widened to also pull risks reachable via that chain.
      const risksResult = await query(
        `SELECT DISTINCT r.id, r.title, r.severity, r.status, r.risk_domain
         FROM risks r
         WHERE r.company_id = $2 AND (
           r.id IN (SELECT risk_id FROM incident_risks WHERE incident_id = $1)
           OR r.id IN (
             SELECT rsl.risk_id FROM risk_signal_links rsl
             WHERE rsl.pulse_entry_id IN (SELECT pulse_id FROM incident_signals WHERE incident_id = $1)
                OR rsl.cluster_id IN (SELECT cluster_id FROM incident_patterns WHERE incident_id = $1)
           )
         )`,
        [id, incident.company_id]
      );
      incident.linked_risks = risksResult.rows;

      // Fetch linked escalations
      const escResult = await query(
        `SELECT e.id, e.reason, e.status, e.priority 
         FROM escalations e 
         JOIN incident_escalations ie ON ie.escalation_id = e.id 
         WHERE ie.incident_id = $1`,
        [id]
      );
      incident.linked_escalations = escResult.rows;

      // C1 correction: signals and patterns, including unpromoted ones.
      const sigResult = await query(
        `SELECT gp.id, gp.description, gp.severity, gp.review_status, gp.entry_date
         FROM governance_pulses gp
         JOIN incident_signals isg ON isg.pulse_id = gp.id
         WHERE isg.incident_id = $1`,
        [id]
      );
      incident.linked_signals = sigResult.rows;

      const patResult = await query(
        `SELECT sc.id, sc.cluster_label, sc.risk_domain, sc.cluster_status
         FROM signal_clusters sc
         JOIN incident_patterns ipt ON ipt.cluster_id = sc.id
         WHERE ipt.incident_id = $1`,
        [id]
      );
      incident.linked_patterns = patResult.rows;

      // Case Detail "at a glance" (29 Nov 2026 brief): open/overdue counts for this case's
      // live actions (canonical risk_actions carrying this incident's lineage — see migration 162).
      const actionCounts = await query(
        `SELECT COUNT(*) FILTER (WHERE ra.status NOT IN ('Complete','Completed'))::int AS open_actions,
                COUNT(*) FILTER (WHERE ra.status NOT IN ('Complete','Completed')
                                   AND ra.due_date IS NOT NULL AND ra.due_date < NOW())::int AS overdue_actions
           FROM risk_actions ra
          WHERE ra.company_id = $1 AND ra.incident_id = $2`,
        [incident.company_id, id]
      );
      incident.open_actions = actionCounts.rows[0]?.open_actions ?? 0;
      incident.overdue_actions = actionCounts.rows[0]?.overdue_actions ?? 0;
    }

    return incident;
  },

  async findByCompany(company_id: string, filters: Record<string, unknown> = {}, limit = 50, offset = 0) {
    const conditions: string[] = ['i.company_id = $1'];
    const params: unknown[] = [company_id];
    let idx = 2;

    if (filters.status) { 
      if (Array.isArray(filters.status)) {
        conditions.push(`i.status = ANY($${idx++})`);
        params.push(filters.status);
      } else {
        conditions.push(`i.status = $${idx++}`);
        params.push(filters.status);
      }
    }
    if (filters.severity) { conditions.push(`i.severity = $${idx++}`); params.push(filters.severity); }
    if (filters.house_id) {
      if (Array.isArray(filters.house_id)) {
        conditions.push(`i.house_id = ANY($${idx++})`);
        params.push(filters.house_id);
      } else {
        conditions.push(`i.house_id = $${idx++}`);
        params.push(filters.house_id);
      }
    }

    const where = conditions.join(' AND ');
    // 23 Nov 2026 brief -> Serious Incident workflow #3: the list card previously never
    // fetched linked risks/escalations at all (always rendered "0 items" even against real
    // records), while Incident Detail's findById() joined incident_risks/incident_escalations
    // unconditionally. Mirror that same unconditional join here (no status filter, so closed
    // links still count) so the card and Detail agree on the same canonical linkage.
    const result = await query(
      `SELECT i.*, ic.name AS category_name, h.name AS house_name,
              u.first_name || ' ' || u.last_name AS created_by_name,
              (ra.id IS NOT NULL) AS ri_acknowledged,
              COALESCE(lr.linked_risks, '[]'::json) AS linked_risks,
              COALESCE(le.linked_escalations, '[]'::json) AS linked_escalations
       FROM incidents i
       LEFT JOIN incident_categories ic ON ic.id = i.category_id
       LEFT JOIN houses h ON h.id = i.house_id
       LEFT JOIN users u ON u.id = i.created_by
       LEFT JOIN ri_acknowledgements ra ON ra.incident_id = i.id
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('id', r.id, 'title', r.title, 'severity', r.severity, 'status', r.status, 'risk_domain', r.risk_domain)) AS linked_risks
         FROM incident_risks ir JOIN risks r ON r.id = ir.risk_id WHERE ir.incident_id = i.id
       ) lr ON true
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('id', e.id, 'reason', e.reason, 'status', e.status, 'priority', e.priority)) AS linked_escalations
         FROM incident_escalations ie JOIN escalations e ON e.id = ie.escalation_id WHERE ie.incident_id = i.id
       ) le ON true
       WHERE ${where}
       ORDER BY i.occurred_at DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );
    return result.rows;
  },

  async countByCompany(company_id: string, filters: Record<string, unknown> = {}) {
    const conditions = ['company_id = $1'];
    const params: unknown[] = [company_id];
    let idx = 2;
    if (filters.status) { 
      if (Array.isArray(filters.status)) {
        conditions.push(`status = ANY($${idx++})`);
        params.push(filters.status);
      } else {
        conditions.push(`status = $${idx++}`);
        params.push(filters.status);
      }
    }
    if (filters.severity) { conditions.push(`severity = $${idx++}`); params.push(filters.severity); }
    const result = await query(`SELECT COUNT(*) FROM incidents WHERE ${conditions.join(' AND ')}`, params);
    return parseInt(result.rows[0].count);
  },

  async create(dto: CreateIncidentDto & {
    persons_involved?: string[];
    follow_up_required?: boolean;
    linked_risks?: string[];
    linked_escalations?: string[];
    linked_signals?: string[];
    linked_patterns?: string[];
    warning_signals?: string;
    // 22 Nov 2026 brief: free-text reason for the "Not known yet" warning_signals answer.
    warning_signals_reason?: string;
    client_submission_id?: string;
  }) {
    const id = uuidv4();
    // C2 correction: "Prevent duplicate submissions" -- a stable client-supplied reference means a
    // double-click or a replayed retry returns the existing incident instead of creating a second
    // one. The reference number is generated INSIDE this, so a retry after a timeout never produces
    // two different reference numbers for the same report.
    if (dto.client_submission_id) {
      const existing = await query(
        `SELECT * FROM incidents WHERE company_id = $1 AND client_submission_id = $2 LIMIT 1`,
        [dto.company_id, dto.client_submission_id]
      );
      if (existing.rows[0]) return existing.rows[0];
    }
    const reference = await nextIncidentReference(dto.company_id, dto.occurred_at);
    const result = await query(
      `INSERT INTO incidents (
        id, company_id, house_id, category_id, source_pulse_id, title, description, severity, status, occurred_at, location,
        immediate_action, created_by, assigned_to, persons_involved, follow_up_required,
        la_referral, cqc_notification, police_reference, other_references, is_foreseeable,
        risk_factors, preventive_measures, leadership_commentary, reference, lessons_learned, learning_shared, warning_signals,
        warning_signals_reason, client_submission_id,
        case_type, initial_route, case_scope, affected_person_ids, scope_confirmed, case_lead_id, first_review_date,
        when_first_known_date, case_management_reason, current_risks_text, what_tried_text
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,
        $29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41)
      ON CONFLICT (company_id, client_submission_id) WHERE client_submission_id IS NOT NULL DO NOTHING
      RETURNING *`,
      [
        id, dto.company_id, dto.house_id, dto.category_id || null, dto.source_pulse_id || null, dto.title, dto.description,
        dto.severity || 'Moderate', dto.status || 'Open', dto.occurred_at, dto.location || null,
        dto.immediate_action || null, dto.created_by, dto.assigned_to || null,
        JSON.stringify(dto.persons_involved || []), dto.follow_up_required || false,
        dto.la_referral || null, dto.cqc_notification || null, dto.police_reference || null, dto.other_references || null,
        dto.is_foreseeable || null, dto.risk_factors || null, dto.preventive_measures || null, dto.leadership_commentary || null,
        reference, dto.lessons_learned || null, dto.learning_shared || false,
        dto.warning_signals || null, dto.warning_signals_reason || null, dto.client_submission_id || null,
        dto.case_type || 'Serious Incident', dto.initial_route || null, dto.case_scope || 'Person',
        dto.affected_person_ids || [], dto.scope_confirmed ?? true, dto.case_lead_id || dto.assigned_to || null,
        dto.first_review_date || null, dto.when_first_known_date || null, dto.case_management_reason || null,
        dto.current_risks_text || null, dto.what_tried_text || null
      ]
    );
    if (!result.rows[0] && dto.client_submission_id) {
      // Lost the race to a concurrent identical retry -- return the row it inserted.
      const won = await query(`SELECT * FROM incidents WHERE company_id = $1 AND client_submission_id = $2 LIMIT 1`, [dto.company_id, dto.client_submission_id]);
      return won.rows[0];
    }

    const incident = result.rows[0];

    // Handle linked risks
    if (dto.linked_risks && dto.linked_risks.length > 0) {
      for (const riskId of dto.linked_risks) {
        await query(
          `INSERT INTO incident_risks (incident_id, risk_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, riskId]
        );
      }
    }

    // Handle linked escalations
    if (dto.linked_escalations && dto.linked_escalations.length > 0) {
      for (const escId of dto.linked_escalations) {
        await query(
          `INSERT INTO incident_escalations (incident_id, escalation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, escId]
        );
      }
    }

    // C1 correction: linked signals, including unpromoted ones and closed/dismissed signals --
    // never filtered out, so the original reason stays attached to the incident record.
    if (dto.linked_signals && dto.linked_signals.length > 0) {
      for (const pulseId of dto.linked_signals) {
        await query(
          `INSERT INTO incident_signals (incident_id, pulse_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, pulseId]
        );
      }
    }

    // C1 correction: linked patterns.
    if (dto.linked_patterns && dto.linked_patterns.length > 0) {
      for (const clusterId of dto.linked_patterns) {
        await query(
          `INSERT INTO incident_patterns (incident_id, cluster_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, clusterId]
        );
      }
    }

    return incident;
  },

  async update(id: string, company_id: string, data: Partial<CreateIncidentDto> & { status?: string; resolved_at?: Date }) {
    const allowed = [
      'title', 'description', 'severity', 'status', 'occurred_at', 'location', 'immediate_action',
      'assigned_to', 'resolved_at', 'follow_up_required',
      'la_referral', 'cqc_notification', 'police_reference', 'other_references',
      'is_foreseeable', 'risk_factors', 'preventive_measures', 'leadership_commentary',
      'leadership_commentary_by', 'leadership_commentary_at',
      'lessons_learned', 'learning_shared',
      // 22 Nov 2026 brief -> Serious Incident workflow: stamped once by incidents.service.ts
      // update() on the first Open -> In Progress transition; anchors the Review Incident
      // guided-work item's default due date (guidedWork.service.ts).
      'investigation_started_at',
      // Governance Case Management (29 Nov 2026 brief) — editable case-level fields.
      'case_type', 'initial_route', 'case_scope', 'affected_person_ids', 'scope_confirmed',
      'case_lead_id', 'first_review_date', 'when_first_known_date', 'case_management_reason',
      'current_risks_text', 'what_tried_text', 'external_outcome_status', 'external_contact_date',
      'follow_up_owner_id'
    ];
    const filteredData: Record<string, unknown> = {};
    for (const key of allowed) {
      if (key in data) filteredData[key] = (data as Record<string, unknown>)[key];
    }
    const fields = Object.keys(filteredData).map((k, i) => `${k} = $${i + 3}`).join(', ');
    const values = Object.values(filteredData);
    const result = await query(
      `UPDATE incidents SET ${fields}, updated_at = NOW() WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, company_id, ...values]
    );
    return result.rows[0];
  },

  async getTimeline(incident_id: string, company_id: string) {
    const result = await query(
      `SELECT ie.*, u.first_name || ' ' || u.last_name AS created_by_name
       FROM incident_events ie
       JOIN users u ON u.id = ie.created_by
       WHERE ie.incident_id = $1 AND ie.company_id = $2
       ORDER BY ie.created_at ASC`,
      [incident_id, company_id]
    );
    return result.rows;
  },

  async getCategories(company_id: string) {
    const result = await query(
      `SELECT * FROM incident_categories WHERE company_id = $1 ORDER BY name`,
      [company_id]
    );
    return result.rows;
  },

  async createCategory(company_id: string, data: { name: string; description?: string; severity_level?: string; created_by: string }) {
    const id = uuidv4();
    const result = await query(
      `INSERT INTO incident_categories (id, company_id, name, description, severity_level, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, company_id, data.name, data.description || null, data.severity_level || 'moderate', data.created_by]
    );
    return result.rows[0];
  },

  async getAttachments(incident_id: string, company_id: string) {
    const result = await query(
      `SELECT a.*, u.first_name || ' ' || u.last_name AS uploaded_by_name
       FROM incident_attachments a
       JOIN users u ON u.id = a.uploaded_by
       WHERE a.incident_id = $1 AND a.company_id = $2
       ORDER BY a.created_at DESC`,
      [incident_id, company_id]
    );
    return result.rows;
  },

  async addAttachment(incident_id: string, company_id: string, data: { file_name: string; file_url: string; file_type?: string; file_size?: number; uploaded_by: string }) {
    const id = uuidv4();
    const result = await query(
      `INSERT INTO incident_attachments (id, incident_id, company_id, file_name, file_url, file_type, file_size, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, incident_id, company_id, data.file_name, data.file_url, data.file_type || null, data.file_size || 0, data.uploaded_by]
    );
    return result.rows[0];
  },

  async removeAttachment(attachment_id: string, incident_id: string, company_id: string) {
    await query(
      `DELETE FROM incident_attachments WHERE id = $1 AND incident_id = $2 AND company_id = $3`,
      [attachment_id, incident_id, company_id]
    );
  },

  async assignIncident(incident_id: string, company_id: string, assigned_to: string) {
    const result = await query(
      `UPDATE incidents SET assigned_to = $1, case_lead_id = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3 RETURNING *`,
      [assigned_to, incident_id, company_id]
    );
    return result.rows[0];
  },

  async resolveIncident(incident_id: string, company_id: string, resolution_notes: string) {
    const result = await query(
      `UPDATE incidents SET status = 'Resolved', resolved_at = NOW(), updated_at = NOW() 
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [incident_id, company_id]
    );
    return result.rows[0];
  },

  async delete(id: string, company_id: string) {
    await query("UPDATE incidents SET status = 'Closed', updated_at = NOW() WHERE id = $1 AND company_id = $2", [id, company_id]);
  },

  async addEvent(incident_id: string, company_id: string, data: {
    event_type: string;
    title: string;
    description?: string;
    metadata?: Record<string, unknown>;
    created_by: string;
  }) {
    const id = uuidv4();
    const result = await query(
      `INSERT INTO incident_events (id, incident_id, company_id, event_type, title, description, metadata, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, incident_id, company_id, data.event_type, data.title, data.description || null, JSON.stringify(data.metadata || {}), data.created_by]
    );
    return result.rows[0];
  },

  async getGovernanceTimeline(incident_id: string, company_id: string) {
    // Get incident details first
    const incident = await this.findById(incident_id, company_id);
    if (!incident) return { timeline: [], metrics: {}, patterns: [], findings: [], recommendations: [], limitations: ['Incident not found — no evidence available.'], frozen: false };

    // If a reconstruction for this incident has been locked, publish its FROZEN snapshot
    // exactly (doctrine §8.3) rather than re-deriving live evidence that may have since moved.
    try {
      const frozen = await query(
        `SELECT evidence_snapshot, snapshot_at FROM incident_reconstruction
          WHERE incident_id = $1 AND company_id = $2
            AND status IN ('Completed','Approved') AND evidence_snapshot IS NOT NULL
          ORDER BY completed_at DESC NULLS LAST LIMIT 1`,
        [incident_id, company_id]
      );
      if (frozen.rows[0]?.evidence_snapshot) {
        return { ...frozen.rows[0].evidence_snapshot, frozen: true, frozen_at: frozen.rows[0].snapshot_at };
      }
    } catch (e) {
      // Fall through to live derivation if the snapshot lookup fails.
      console.log('Frozen reconstruction snapshot lookup failed:', e);
    }

    const timelineEvents: any[] = [];
    // Sources that failed to load become explicit limitations (never a silent "no gap").
    const evidenceGaps: string[] = [];

    // Governance Timeline dev plan (15 Dec 2026), Stage 04B "Enforce scope before counting or
    // exporting". A person-scoped case without a confirmed affected person is a release blocker
    // per the plan's "Immediate protection" directive: until a reviewer confirms who this case is
    // actually about, no derived (house-wide) evidence is returned -- only events already
    // directly linked to the incident record itself. This is deliberately a visible restriction,
    // not a silent one: the caller sees scope_unconfirmed and an explicit limitation, and the
    // frontend blocks CSV/PDF export on it (GovernanceTimeline.tsx).
    if (incident.case_scope === 'Person' && !incident.scope_confirmed) {
      const linkedOnly = [
        ...(incident.linked_risks || []).map((r: any) => ({ source_type: 'risk', source_id: r.id, label: 'Risk Logged (directly linked)', detail: r.title, actor: 'Unknown', actor_role: 'Risk Manager', timestamp: incident.occurred_at, gap_flag: false })),
        ...(incident.linked_escalations || []).map((e: any) => ({ source_type: 'escalation', source_id: e.id, label: 'Escalation Raised (directly linked)', detail: e.reason, actor: 'Unknown', actor_role: 'Manager', timestamp: incident.occurred_at, gap_flag: false })),
      ];
      // Stage 05A: a case's own signed review rounds are always incident-scoped (never
      // house-wide), so they stay visible even while wider scope is unconfirmed.
      try {
        const reviewEventResult = await query(
          `SELECT ie.id, ie.description, ie.metadata, ie.created_at,
                  (SELECT first_name||' '||last_name FROM users WHERE id = ie.created_by) AS actor
             FROM incident_events ie
            WHERE ie.incident_id = $1 AND ie.company_id = $2 AND ie.event_type = 'review_completed'
            ORDER BY ie.created_at ASC`,
          [incident.id, company_id]
        );
        for (const ev of reviewEventResult.rows) {
          const reviewId = ev.metadata?.review_id;
          if (!reviewId) continue;
          linkedOnly.push({
            source_type: 'review', source_id: reviewId,
            label: `Review Completed (v${ev.metadata?.version ?? '?'})`,
            detail: ev.description, actor: ev.actor || 'Unknown', actor_role: 'Reviewer',
            timestamp: ev.created_at, gap_flag: false,
          });
        }
      } catch (err) {
        console.log('Reconstruction review-history query (scope-unconfirmed branch) failed:', err);
      }
      return {
        timeline: linkedOnly, metrics: {}, patterns: [], findings: [], recommendations: [],
        limitations: ['Scope unconfirmed — this case has no confirmed affected person. Only evidence directly linked to this case is shown; wider related history is withheld until an authorised reviewer confirms scope.'],
        frozen: false, scope_unconfirmed: true,
      };
    }

    // 27 Nov 2026 fix (developer brief, "Serious Incident Reconstruction" §01, confirmed live):
    // every house-wide query below pulled in EVERY resident's risks/escalations/signals within
    // 30 days, not just the incident's own client -- a medication incident for one resident
    // showed a different resident's unrelated records in the main reconstruction timeline.
    // The incident's client is carried on persons_involved as {id, name, type:'client', roles}
    // (IncidentCaseHub.tsx) -- id is the service_user's stable id when the person was picked
    // from the directory. Only tighten scoping when a client id is actually known; an incident
    // with no identified client (e.g. "no individual affected", or legacy free-text data)
    // keeps today's house-wide behaviour rather than silently hiding evidence it can't attribute.
    //
    // Stage 04B: for a confirmed person-scoped case, use the reviewer-confirmed affected_person_ids
    // rather than every persons_involved entry typed 'client' -- a witness or reporter can be
    // recorded as type:'client' (another resident who saw the incident but wasn't affected by it)
    // and must not widen scope just by being present on the case. affected_person_ids is the
    // confirmed set; fall back to the old type:'client' derivation only when scope isn't
    // Person-confirmed (Service-scoped or no-individual-affected cases, which this branch would
    // not even reach if unconfirmed, per the gate above).
    const clientIds: string[] = (incident.case_scope === 'Person' && incident.scope_confirmed && Array.isArray(incident.affected_person_ids) && incident.affected_person_ids.length > 0)
      ? incident.affected_person_ids
      : (Array.isArray(incident.persons_involved) ? incident.persons_involved : [])
          .filter((p: any) => p && p.type === 'client' && p.id)
          .map((p: any) => p.id);

    // 1. Get related risk events
    // Scoping fix: $5 always carries clientIds (possibly empty) so an incident with an
    // identified client only pulls that client's house-wide risks, never a different
    // resident's -- an explicitly incident-linked risk ($4) is included regardless of client.
    try {
      const linkedRiskIds = incident.linked_risks?.map((r: any) => r.id) || [];
      const clientScope = clientIds.length > 0 ? `AND (r.service_user_id = ANY($5::uuid[]) OR r.service_user_id IS NULL)` : '';
      const riskIdsFilter = linkedRiskIds.length > 0 ? `OR r.id = ANY($4::uuid[])` : '';
      const params: any[] = [company_id, incident.house_id, incident.occurred_at, linkedRiskIds, clientIds];

      const riskResult = await query(
        `SELECT
          'risk' as source_type,
          r.id as source_id,
          'Risk Logged' as label,
          r.title as detail,
          (SELECT first_name || ' ' || last_name FROM users WHERE id = r.created_by) as actor,
          'Risk Manager' as actor_role,
          r.created_at as timestamp,
          false as gap_flag
        FROM risks r
        WHERE (r.company_id = $1
          AND r.house_id = $2
          AND r.created_at >= $3::timestamp - INTERVAL '30 days'
          AND r.created_at <= $3::timestamp
          ${clientScope})
          ${riskIdsFilter}
        ORDER BY r.created_at ASC`,
        params
      );
      timelineEvents.push(...riskResult.rows);
    } catch (err) {
      console.log('Risks table query failed:', err);
    }

    // 2. Get related escalation events — same client-scoping fix as risks above.
    try {
      const linkedEscIds = incident.linked_escalations?.map((e: any) => e.id) || [];
      const clientScope = clientIds.length > 0 ? `AND (e.service_user_id = ANY($5::uuid[]) OR e.service_user_id IS NULL)` : '';
      const escIdsFilter = linkedEscIds.length > 0 ? `OR e.id = ANY($4::uuid[])` : '';
      const params: any[] = [company_id, incident.house_id, incident.occurred_at, linkedEscIds, clientIds];

      const escalationResult = await query(
        `SELECT
          'escalation' as source_type,
          e.id as source_id,
          'Escalation Raised' as label,
          e.reason as detail,
          (SELECT first_name || ' ' || last_name FROM users WHERE id = e.escalated_by) as actor,
          'Manager' as actor_role,
          e.created_at as timestamp,
          false as gap_flag
        FROM escalations e
        WHERE (e.company_id = $1
          AND e.house_id = $2
          AND e.created_at >= $3::timestamp - INTERVAL '30 days'
          AND e.created_at <= $3::timestamp
          ${clientScope})
          ${escIdsFilter}
        ORDER BY e.created_at ASC`,
        params
      );
      timelineEvents.push(...escalationResult.rows);
    } catch (err) {
      console.log('Escalations table query failed:', err);
    }

    // 3. Get related governance pulse events (Signals) — same client-scoping fix.
    try {
      const domains = incident.linked_risks?.map((r: any) => r.risk_domain).filter(Boolean) || [];
      const domainFilter = domains.length > 0 ? `AND p.risk_domain && $4` : '';
      const clientScope = clientIds.length > 0 ? `AND (p.service_user_id = ANY($5::uuid[]) OR p.service_user_id IS NULL)` : '';
      const params: any[] = [company_id, incident.house_id, incident.occurred_at, domains, clientIds];

      const pulseResult = await query(
        `SELECT
          'pulse' as source_type,
          p.id as source_id,
          'Signal Captured' as label,
          p.description || ' (' || array_to_string(p.risk_domain, ', ') || ')' as detail,
          (SELECT first_name || ' ' || last_name FROM users WHERE id = p.created_by) as actor,
          'Staff' as actor_role,
          p.entry_date as timestamp,
          false as gap_flag
        FROM governance_pulses p
        WHERE p.company_id = $1
          AND p.house_id = $2
          AND p.entry_date >= $3::date - INTERVAL '30 days'
          AND p.entry_date <= $3::date
          ${domainFilter}
          ${clientScope}
        ORDER BY p.entry_date ASC`,
        params
      );
      timelineEvents.push(...pulseResult.rows);
    } catch (err) {
      console.log('Governance pulses table query failed:', err);
    }

    // 3.5. Get related weekly reviews. A weekly review has no person dimension at all -- it is
    // always about the whole service -- so when this case is scoped to a named client
    // (clientIds known), it is pure "whole service" noise exactly like the 30 Nov 2026 field
    // report described ("I selected only for 1 person JS" but the timeline still showed
    // service-wide weekly review entries). Only include it for an incident with no identified
    // client, where house-wide context is the best available scope.
    if (clientIds.length === 0) try {
      const reviewResult = await query(
        `SELECT
          'weekly-review' as source_type,
          wr.id as source_id,
          'Weekly Governance Review' as label,
          'Status: ' || wr.overall_position as detail,
          (SELECT first_name || ' ' || last_name FROM users WHERE id = wr.created_by) as actor,
          'Registered Manager' as actor_role,
          wr.week_ending as timestamp,
          false as gap_flag
        FROM weekly_reviews wr
        WHERE wr.company_id = $1
          AND wr.house_id = $2
          AND wr.week_ending >= $3::date - INTERVAL '30 days'
          AND wr.week_ending <= $3::date
        ORDER BY wr.week_ending ASC`,
        [company_id, incident.house_id, incident.occurred_at]
      );
      timelineEvents.push(...reviewResult.rows);
    } catch (err) {
      console.log('Weekly reviews query failed:', err);
    }
    
    // 3.6. Canonical actions in scope (incident-linked, or same house within 30 days): created,
    // completed (with evidence) and effectiveness-reviewed (with outcome) — the action/effectiveness
    // spine the reconstruction must include (doctrine §8.4).
    try {
      // Same client-scoping fix as risks/escalations/pulses above: a house-wide action whose
      // underlying risk belongs to a DIFFERENT named client must not appear on this person's
      // case timeline. An action tied directly to this incident is always included; the
      // house-wide fallback branch is narrowed to this client (or unattributed risks) once a
      // client is actually known.
      // Bug fix (7 Dec 2026, user-reported: Patrick's incident timeline showed ZJ's actions):
      // risk_actions carries its OWN service_user_id (migration 113/114, backfilled from the
      // linked risk but independently settable) -- this only ever checked the LEFT JOINed
      // risk's column, so a standalone action with no risk_id (r.service_user_id always NULL
      // via the join) always passed as "unattributed" even when ra.service_user_id correctly
      // named a different resident.
      const clientScope = clientIds.length > 0 ? `AND (COALESCE(ra.service_user_id, r.service_user_id) = ANY($5::uuid[]) OR COALESCE(ra.service_user_id, r.service_user_id) IS NULL)` : '';
      const actResult = await query(
        `SELECT ra.id, ra.title, ra.status, ra.created_at, ra.completed_at,
                ra.completion_evidence, ra.completion_outcome,
                ra.effectiveness_reviewed_at, ra.effectiveness_outcome, ra.review_requirement,
                (SELECT first_name||' '||last_name FROM users WHERE id=COALESCE(ra.assigned_to, ra.created_by)) AS owner
           FROM risk_actions ra
           LEFT JOIN risks r ON r.id=ra.risk_id AND r.company_id=ra.company_id
          WHERE ra.company_id=$1
            AND ( ra.incident_id=$2
               OR ( COALESCE(ra.house_id, r.house_id)=$3
                    AND ra.created_at >= $4::timestamp - INTERVAL '30 days'
                    AND ra.created_at <= $4::timestamp
                    ${clientScope} ) )
          ORDER BY ra.created_at ASC`,
        [company_id, incident.id, incident.house_id, incident.occurred_at, clientIds]
      );
      for (const a of actResult.rows) {
        timelineEvents.push({ source_type:'action', source_id:a.id, label:'Action Created',
          detail:a.title, actor:a.owner||'Unassigned', actor_role:'Action Owner', timestamp:a.created_at, gap_flag:false });
        if (a.completed_at) timelineEvents.push({ source_type:'action', source_id:a.id, label:'Action Completed',
          detail:`${a.title}${a.completion_evidence?` — evidence: ${a.completion_evidence}`:''}`,
          actor:a.owner||'Unknown', actor_role:'Action Owner', timestamp:a.completed_at, gap_flag:false });
        if (a.effectiveness_reviewed_at) timelineEvents.push({ source_type:'effectiveness', source_id:a.id, label:'Effectiveness Reviewed',
          detail:`${a.title} — outcome: ${a.effectiveness_outcome||'recorded'}`, actor:'Registered Manager', actor_role:'Reviewer',
          timestamp:a.effectiveness_reviewed_at, gap_flag:false });
        else if (a.completed_at && a.review_requirement==='EFFECTIVENESS_REQUIRED') timelineEvents.push({ source_type:'effectiveness', source_id:a.id,
          label:'Effectiveness Review Outstanding', detail:`${a.title} — completed but effectiveness not yet judged`,
          actor:'—', actor_role:'Reviewer', timestamp:a.completed_at, gap_flag:true });
      }
    } catch (err) {
      evidenceGaps.push('Canonical actions/effectiveness could not be loaded for this reconstruction.');
      console.log('Reconstruction actions query failed:', err);
    }

    // 3.7. Risk closure decisions in scope.
    try {
      const clientScope = clientIds.length > 0 ? `AND (r.service_user_id = ANY($4::uuid[]) OR r.service_user_id IS NULL)` : '';
      const closeResult = await query(
        `SELECT r.id, r.title, r.status, r.resolved_at
           FROM risks r
          WHERE r.company_id=$1 AND r.house_id=$2
            AND LOWER(r.status) IN ('closed','resolved') AND r.resolved_at IS NOT NULL
            AND r.resolved_at >= $3::timestamp - INTERVAL '30 days' AND r.resolved_at <= $3::timestamp
            ${clientScope}`,
        [company_id, incident.house_id, incident.occurred_at, clientIds]
      );
      for (const r of closeResult.rows) timelineEvents.push({ source_type:'closure', source_id:r.id,
        label:'Risk Closed', detail:`${r.title} — ${r.status}`, actor:'Registered Manager', actor_role:'Decision',
        timestamp:r.resolved_at, gap_flag:false });
    } catch (err) {
      evidenceGaps.push('Risk closure decisions could not be loaded for this reconstruction.');
      console.log('Reconstruction closures query failed:', err);
    }

    // 3.8. Case review history — Stage 05A, Governance Timeline dev plan (15 Dec 2026). Each
    // signed review round already writes a 'review_completed' incident_event (see
    // incidentReviews.service.ts completeReview()) carrying the exact review_id and version in
    // its metadata, but this timeline never read it back, so a case's own signed review rounds
    // never appeared on its own reconstruction. This is always incident-scoped (never house-wide),
    // so it is included regardless of clientIds and is safe to show even when scope is
    // unconfirmed. source_id is the review_id, used to link straight back to that exact
    // read-only round (/incidents/:id/review?reviewId=) rather than the live editable draft.
    try {
      const reviewEventResult = await query(
        `SELECT ie.id, ie.description, ie.metadata, ie.created_at,
                (SELECT first_name||' '||last_name FROM users WHERE id = ie.created_by) AS actor
           FROM incident_events ie
          WHERE ie.incident_id = $1 AND ie.company_id = $2 AND ie.event_type = 'review_completed'
          ORDER BY ie.created_at ASC`,
        [incident.id, company_id]
      );
      for (const ev of reviewEventResult.rows) {
        const reviewId = ev.metadata?.review_id;
        if (!reviewId) continue; // older event predating metadata.review_id — no exact round to link back to
        timelineEvents.push({
          source_type: 'review', source_id: reviewId,
          label: `Review Completed (v${ev.metadata?.version ?? '?'})`,
          detail: ev.description, actor: ev.actor || 'Unknown', actor_role: 'Reviewer',
          timestamp: ev.created_at, gap_flag: false,
        });
      }
    } catch (err) {
      evidenceGaps.push('Case review history could not be loaded for this reconstruction.');
      console.log('Reconstruction review-history query failed:', err);
    }

    // Sort events by timestamp
    timelineEvents.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    // 4. Calculate Metrics
    const riskSignals = timelineEvents.filter(e => e.source_type === 'risk');
    const escalations = timelineEvents.filter(e => e.source_type === 'escalation');
    const pulses = timelineEvents.filter(e => e.source_type === 'pulse');
    
    const lastPulse = pulses.length > 0 ? pulses[pulses.length - 1] : null;
    const lastOversightReviewDays = lastPulse 
      ? Math.floor((new Date(incident.occurred_at).getTime() - new Date(lastPulse.timestamp).getTime()) / (1000 * 60 * 60 * 24))
      : 30;

    const firstRisk = riskSignals.length > 0 ? riskSignals[0] : null;
    const firstSignalToIncidentDays = firstRisk
      ? Math.floor((new Date(incident.occurred_at).getTime() - new Date(firstRisk.timestamp).getTime()) / (1000 * 60 * 60 * 24))
      : 0;

    const firstEscalation = escalations.length > 0 ? escalations[0] : null;
    const escalationResponseHours = firstEscalation
      ? Math.floor((new Date(incident.occurred_at).getTime() - new Date(firstEscalation.timestamp).getTime()) / (1000 * 60 * 60))
      : 0;

    const metrics = {
      riskSignalsLogged: riskSignals.length,
      escalationsTriggered: escalations.length,
      leadershipReviews: pulses.length,
      lastOversightReviewDays: Math.max(0, lastOversightReviewDays),
      firstSignalToIncidentDays: Math.max(0, firstSignalToIncidentDays),
      escalationResponseHours: Math.max(0, escalationResponseHours)
    };

    // 5. Cross-House Patterns
    let patterns: { house: string; signal: string; detected: string }[] = [];
    let patternCheckFailed = false;
    try {
      const patternResult = await query(
        `SELECT DISTINCT h.name as house, r.title as signal, r.created_at as detected
         FROM risks r
         JOIN houses h ON h.id = r.house_id
         WHERE r.company_id = $1
           AND r.house_id != $2
           AND r.created_at >= $3::timestamp - INTERVAL '30 days'
           AND r.created_at <= $3::timestamp
           AND (LOWER(r.title) LIKE '%medication%' OR LOWER(r.title) LIKE '%behavior%' OR LOWER(r.title) LIKE '%staffing%')
         LIMIT 3`,
        [company_id, incident.house_id, incident.occurred_at]
      );
      patterns = patternResult.rows.map(r => ({
        house: r.house,
        signal: r.signal,
        detected: new Date(r.detected).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
      }));
    } catch (err) {
      patternCheckFailed = true;
      console.log('Pattern detection failed:', err);
    }

    // 6. Evidence-qualified findings (doctrine §8.4). No unsupported positive conclusion and
    // NO "nothing found" from an incomplete/failed dataset — every finding is scoped to the
    // records actually available, and unavailable sources are declared as limitations. This
    // timeline does NOT include the action/effectiveness/closure chain (see reconstruction
    // evidence contract), so it must not be read as a completed gap assessment.
    const findings: string[] = [];
    if (firstRisk) findings.push(`The earliest related risk signal in the records was ${metrics.firstSignalToIncidentDays} day(s) before the incident.`);
    else findings.push('No preceding related risk signal was found in the records available.');
    if (firstEscalation) findings.push(`The first related escalation in the records was ${metrics.escalationResponseHours} hour(s) before the incident.`);
    else findings.push('No related escalation was found in the records available.');
    findings.push(`${metrics.leadershipReviews} oversight record(s) were found in the 30 days before the incident (count only — this is not an assessment of whether oversight was adequate).`);
    const completedActions = timelineEvents.filter(e => e.label === 'Action Completed').length;
    const effReviews = timelineEvents.filter(e => e.source_type === 'effectiveness' && e.label === 'Effectiveness Reviewed').length;
    const outstandingEff = timelineEvents.filter(e => e.label === 'Effectiveness Review Outstanding').length;
    findings.push(`${completedActions} related action(s) completed; ${effReviews} effectiveness review(s) recorded${outstandingEff ? `; ${outstandingEff} completed action(s) still awaiting an effectiveness judgement` : ''} (from the records available).`);
    if (patternCheckFailed) findings.push('Cross-service pattern check was unavailable (data source error) — no conclusion can be drawn.');
    else if (patterns.length > 0) findings.push(`Possible cross-service signals recorded in ${patterns[0].signal.toLowerCase()} — leadership review required; this does not prove a shared cause.`);
    else findings.push('No cross-service pattern was identified in the records available (limited to a keyword check on medication/behaviour/staffing).');

    // Only genuinely-unavailable sources are limitations now that actions/effectiveness/closure
    // are pulled. Outstanding effectiveness is a finding, not a data gap.
    const limitations: string[] = [...evidenceGaps];
    if (patternCheckFailed) limitations.push('Cross-service pattern data source failed to load.');

    // Generic review prompts — NOT system-derived conclusions or learning.
    const recommendations = [
      'Suggested prompt: review protocols related to the incident category.',
      'Suggested prompt: consider staff training on identified risk factors.',
      'Suggested prompt: discuss this reconstruction at the next provider oversight meeting.'
    ];

    // 7. Format Timeline
    const formattedEvents = timelineEvents.map((row: any, index: number) => ({
      id: `gov-${index}`,
      timestamp: row.timestamp,
      sourceType: row.source_type,
      sourceId: row.source_id,
      label: row.label,
      detail: row.detail,
      actor: row.actor || 'Unknown',
      actorRole: row.actor_role || 'Unknown',
      gapFlag: row.gap_flag
    }));
    
    // Add the incident as the final event
    formattedEvents.push({
      id: 'incident-final',
      timestamp: incident.occurred_at,
      sourceType: 'incident',
      sourceId: incident.id,
      label: 'Serious Incident Occurred',
      detail: incident.title,
      actor: incident.created_by_name || 'Unknown',
      actorRole: 'Reporter',
      gapFlag: true
    });
    
    return {
      timeline: formattedEvents,
      metrics,
      patterns,
      findings,
      recommendations,
      limitations,
      // 27 Nov 2026 fix (developer brief, "Serious Incident Reconstruction" §02, confirmed live):
      // leadership_commentary is captured and saved on the incident (IncidentDetail.tsx sends it,
      // this.update() persists it), but the reconstruction report/PDF never read it at all, so a
      // reviewer's commentary silently never reached the exported record.
      // Attribution (28 Nov 2026, "Escalation SLA and RI handback" follow-up): incidents.service.ts
      // update() now stamps leadership_commentary_by/at whenever the text changes (migration 219).
      leadership_commentary: incident.leadership_commentary || null,
      leadership_commentary_by: incident.leadership_commentary_by_name || null,
      leadership_commentary_at: incident.leadership_commentary_at || null,
      frozen: false
    };
  },

  async addAction(incident_id: string, company_id: string, data: { 
    title: string; 
    description?: string; 
    assigned_to?: string; 
    due_date?: Date; 
    created_by: string 
  }) {
    const id = uuidv4();
    const result = await query(
      `INSERT INTO incident_actions (id, incident_id, company_id, title, description, assigned_to, due_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, incident_id, company_id, data.title, data.description || null, data.assigned_to || null, data.due_date || null, data.created_by]
    );
    return result.rows[0];
  }
};
