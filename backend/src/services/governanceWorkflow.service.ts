import { query, getClient } from '../config/database';
import { governanceDecisionsService } from './governanceDecisions.service';

/**
 * Frozen Governance Architecture — thin workflow layer.
 * The existing risk/escalation/action/pattern services stay authoritative; this only
 * adds the doctrine's lineage + workflow markers. A signal is permanent evidence and is
 * never replaced — every later record links back to it, and this service assembles that
 * linked history (Chapter 4).
 */
export const governanceWorkflowService = {
  // Leadership attention is a governance visibility marker, not a severity change.
  async markLeadershipAttention(company_id: string, pulse_id: string, user_id: string, reason: string) {
    if (!reason || !reason.trim()) throw new Error('Leadership attention requires a clear reason.');
    const result = await query(
      `UPDATE governance_pulses gp
          SET leadership_attention = TRUE,
              leadership_attention_at = NOW(),
              leadership_attention_by = $1,
              leadership_attention_reason = $2,
              reviewed_by = COALESCE(gp.reviewed_by, $1),
              reviewed_at = COALESCE(gp.reviewed_at, NOW())
         FROM houses h
        WHERE gp.id = $3 AND gp.house_id = h.id AND h.company_id = $4
        RETURNING gp.*`,
      [user_id, reason.trim(), pulse_id, company_id]
    );
    if (!result.rows[0]) throw new Error('Signal not found.');
    return result.rows[0];
  },

  // Signal Monitoring correction (16 Oct 2026 field report): the monitoring owner (usually a TL)
  // records a FACTUAL update on the signal they were asked to monitor. This is evidence, not a
  // governance decision — it never changes the decision, closes the signal or creates an action.
  // An urgent flag surfaces the RM immediately via Daily Oversight/Decisions Due, before the
  // scheduled review point (mirrors escalations.metadata.rm_attention).
  async addMonitoringUpdate(company_id: string, pulse_id: string, user_id: string, user_role: string, data: { note?: string; urgent?: boolean; urgent_reason?: string; client_submission_id?: string }) {
    const note = String(data.note || '').trim();
    if (!note) throw new Error('A monitoring update needs a brief factual note.');

    // Retry/offline-replay protection (17 Oct 2026 findings, P2): a stable client-supplied
    // reference means a double tap or a replayed offline submission returns the existing update
    // instead of inserting a duplicate.
    if (data.client_submission_id) {
      const existing = await query(
        `SELECT * FROM signal_monitoring_updates WHERE company_id = $1 AND client_submission_id = $2 LIMIT 1`,
        [company_id, data.client_submission_id]
      );
      if (existing.rows[0]) return existing.rows[0];
    }

    // TL closed-signal fix (19 Oct 2026): reject at the write, not just the queue — a closed signal
    // or a superseded cycle must never accept a monitoring update even if a stale form is submitted
    // directly (bypassing the queue display).
    const review = await query(
      `SELECT gr.id, gr.decision_owner_id, gp.house_id
         FROM governance_reviews gr
         JOIN governance_pulses gp ON gp.id = gr.pulse_entry_id
        WHERE gr.company_id = $1 AND gr.pulse_entry_id = $2
          AND gr.decision = 'Monitor' AND gr.decision_status = 'Monitoring'
          AND gp.review_status NOT IN ('Closed','Linked')
        ORDER BY gr.created_at DESC LIMIT 1`,
      [company_id, pulse_id]
    );
    const active = review.rows[0];
    if (!active) throw new Error('This signal is not currently under an active monitoring decision — it may already be closed or have moved to a new decision.');

    // 21 Nov 2026 developer brief ("Signal monitoring and urgent RM review"): "Allow the named
    // owner OR A COLLEAGUE AUTHORISED FOR THE SERVICE" — this previously only allowed the exact
    // named owner or RM/Admin oversight, so a covering colleague (e.g. another Team Leader at the
    // same service, standing in while the named owner is off) got a route-level 403 the frontend
    // showed as the generic "Failed to record the update". A colleague is authorised for the
    // service when they're assigned to the signal's house via user_houses.
    const role = String(user_role || '').toUpperCase();
    const isOwner = active.decision_owner_id === user_id;
    const isOversight = ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(role);
    let isAuthorisedColleague = false;
    if (!isOwner && !isOversight && role === 'TEAM_LEADER' && active.house_id) {
      const assigned = await query(
        `SELECT 1 FROM user_houses WHERE user_id = $1 AND house_id = $2 LIMIT 1`,
        [user_id, active.house_id]
      );
      isAuthorisedColleague = !!assigned.rows[0];
    }
    if (!isOwner && !isOversight && !isAuthorisedColleague) throw new Error('Only the named monitoring owner or a colleague assigned to this service can record this update.');

    const urgent = !!data.urgent;
    const result = await query(
      `INSERT INTO signal_monitoring_updates (company_id, governance_review_id, pulse_entry_id, author_id, note, urgent, urgent_reason, client_submission_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (company_id, client_submission_id) WHERE client_submission_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [company_id, active.id, pulse_id, user_id, note, urgent, urgent ? (data.urgent_reason ? String(data.urgent_reason).trim() : null) : null, data.client_submission_id || null]
    );
    if (!result.rows[0] && data.client_submission_id) {
      // Lost the race to a concurrent identical retry — return the row it inserted.
      const won = await query(`SELECT * FROM signal_monitoring_updates WHERE company_id = $1 AND client_submission_id = $2 LIMIT 1`, [company_id, data.client_submission_id]);
      return won.rows[0];
    }
    if (urgent) {
      await query(`UPDATE governance_reviews SET rm_attention = TRUE, rm_attention_at = NOW() WHERE id = $1`, [active.id]);
    }
    return result.rows[0];
  },

  // 5 Dec 2026 request — "who is picking up the task / who is it assigned to?": the live monitoring
  // owner of a signal, every hand-over so far, who the caller may hand it to, and whether the caller
  // may reassign it. Read by the signal page so any colleague can see who holds the task now.
  async monitoringOwner(company_id: string, pulse_id: string, user_id: string, user_role: string) {
    const active = (await query(
      `SELECT gr.id, gr.decision_owner_id, gr.due_at, gp.house_id,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS owner_name, u.role AS owner_role
         FROM governance_reviews gr
         JOIN governance_pulses gp ON gp.id = gr.pulse_entry_id
         LEFT JOIN users u ON u.id = gr.decision_owner_id
        WHERE gr.company_id = $1 AND gr.pulse_entry_id = $2
          AND gr.decision = 'Monitor' AND gr.decision_status = 'Monitoring'
          AND gp.review_status NOT IN ('Closed','Linked')
        ORDER BY gr.created_at DESC LIMIT 1`,
      [company_id, pulse_id]
    )).rows[0];
    if (!active) return { active: false };

    const changes = (await query(
      `SELECT c.id, c.reason, c.created_at,
              NULLIF(TRIM(COALESCE(f.first_name,'') || ' ' || COALESCE(f.last_name,'')),'') AS from_name,
              NULLIF(TRIM(COALESCE(t.first_name,'') || ' ' || COALESCE(t.last_name,'')),'') AS to_name,
              NULLIF(TRIM(COALESCE(b.first_name,'') || ' ' || COALESCE(b.last_name,'')),'') AS changed_by_name
         FROM monitoring_owner_changes c
         LEFT JOIN users f ON f.id = c.from_owner_id
         LEFT JOIN users t ON t.id = c.to_owner_id
         LEFT JOIN users b ON b.id = c.changed_by
        WHERE c.company_id = $1 AND c.governance_review_id = $2
        ORDER BY c.created_at`,
      [company_id, active.id]
    )).rows;

    const can_reassign = await this.canReassignMonitoring(user_id, user_role, active.house_id);
    const eligible_owners = can_reassign ? await this.eligibleMonitoringOwners(company_id, active.house_id) : [];
    return {
      active: true, governance_review_id: active.id, due_at: active.due_at,
      owner_id: active.decision_owner_id, owner_name: active.owner_name, owner_role: active.owner_role,
      is_me: String(active.decision_owner_id) === String(user_id),
      changes, can_reassign, eligible_owners,
    };
  },

  // Who may hand a live monitoring task over: RM/Admin oversight, or a Team Leader assigned to the
  // signal's service (so a colleague can pick up for someone who is off — the same "authorised
  // colleague" rule addMonitoringUpdate already uses).
  async canReassignMonitoring(user_id: string, user_role: string, house_id: string | null) {
    const role = String(user_role || '').toUpperCase().replace(/-/g, '_');
    if (['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(role)) return true;
    if (role !== 'TEAM_LEADER' || !house_id) return false;
    const r = await query(`SELECT 1 FROM user_houses WHERE user_id = $1 AND house_id = $2 LIMIT 1`, [user_id, house_id]);
    return !!r.rows[0];
  },

  // Valid new owners mirror the Monitor decision rule (governanceDecisions: TL or RM): active Team
  // Leaders assigned to this service, plus the company's active Registered Managers.
  async eligibleMonitoringOwners(company_id: string, house_id: string | null) {
    const r = await query(
      `SELECT u.id, NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS name, u.role
         FROM users u
        WHERE u.company_id = $1 AND u.status = 'active'
          AND (u.role = 'REGISTERED_MANAGER'
               OR (u.role = 'TEAM_LEADER' AND EXISTS (SELECT 1 FROM user_houses uh WHERE uh.user_id = u.id AND uh.house_id = $2)))
        ORDER BY u.role DESC, u.first_name, u.last_name`,
      [company_id, house_id]
    );
    return r.rows;
  },

  async reassignMonitoringOwner(company_id: string, pulse_id: string, user_id: string, user_role: string, data: { owner_id?: string; reason?: string }) {
    const newOwner = String(data.owner_id || '').trim();
    const reason = String(data.reason || '').trim();
    if (!newOwner) throw new Error('Choose who is taking over this monitoring task.');
    if (reason.length < 5) throw new Error('Say briefly why the task is being handed over (e.g. "Kuda on leave until 12 Dec").');

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const active = (await client.query(
        `SELECT gr.id, gr.decision_owner_id, gp.house_id
           FROM governance_reviews gr
           JOIN governance_pulses gp ON gp.id = gr.pulse_entry_id
          WHERE gr.company_id = $1 AND gr.pulse_entry_id = $2
            AND gr.decision = 'Monitor' AND gr.decision_status = 'Monitoring'
            AND gp.review_status NOT IN ('Closed','Linked')
          ORDER BY gr.created_at DESC LIMIT 1
          FOR UPDATE OF gr`,
        [company_id, pulse_id]
      )).rows[0];
      if (!active) throw new Error('This signal is not under an active monitoring decision — there is no task to hand over.');
      if (!(await this.canReassignMonitoring(user_id, user_role, active.house_id))) {
        const e: any = new Error('Only the Registered Manager or a Team Leader assigned to this service can hand over this task.');
        e.statusCode = 403; throw e;
      }
      if (String(active.decision_owner_id) === newOwner) throw new Error('That person already holds this monitoring task.');
      const eligible = await this.eligibleMonitoringOwners(company_id, active.house_id);
      if (!eligible.some((u: any) => String(u.id) === newOwner)) {
        throw new Error('The new owner must be an active Team Leader for this service or a Registered Manager.');
      }

      await client.query(`UPDATE governance_reviews SET decision_owner_id = $1 WHERE id = $2`, [newOwner, active.id]);
      const change = (await client.query(
        `INSERT INTO monitoring_owner_changes (company_id, governance_review_id, pulse_entry_id, from_owner_id, to_owner_id, changed_by, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [company_id, active.id, pulse_id, active.decision_owner_id || null, newOwner, user_id, reason]
      )).rows[0];
      await client.query(
        `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, new_values)
         VALUES (gen_random_uuid(), $1, $2, 'MONITORING_OWNER_REASSIGNED', 'governance_review', $3, $4)`,
        [company_id, user_id, active.id, JSON.stringify({ pulse_id, from: active.decision_owner_id, to: newOwner, reason })]
      );
      await client.query('COMMIT');

      // Tell the new owner (and the previous one, so nobody is left wondering who has it).
      try {
        const { notificationsService } = await import('./notifications.service');
        const selfPickup = newOwner === user_id;
        if (!selfPickup) {
          await notificationsService.create({
            company_id, user_id: newOwner, type: 'monitoring_reassigned',
            title: 'Monitoring task handed to you',
            body: `You are now the monitoring owner for this signal. Reason: ${reason}`,
            link: `/signals/${pulse_id}`, metadata: { pulse_id, governance_review_id: active.id },
          });
        }
        if (active.decision_owner_id && String(active.decision_owner_id) !== String(user_id)) {
          await notificationsService.create({
            company_id, user_id: active.decision_owner_id, type: 'monitoring_reassigned',
            title: 'Monitoring task handed over',
            body: `A monitoring task you held has been handed to a colleague. Reason: ${reason}`,
            link: `/signals/${pulse_id}`, metadata: { pulse_id, governance_review_id: active.id },
          });
        }
      } catch { /* notification is best-effort; the hand-over itself is committed */ }

      return change;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },

  // Full monitoring update history for a signal's active and prior monitoring decisions.
  async monitoringHistory(company_id: string, pulse_id: string) {
    const rows = await query(
      `SELECT smu.id, smu.note, smu.urgent, smu.urgent_reason, smu.created_at,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS author_name
         FROM signal_monitoring_updates smu
         LEFT JOIN users u ON u.id = smu.author_id
        WHERE smu.company_id = $1 AND smu.pulse_entry_id = $2
        ORDER BY smu.created_at`,
      [company_id, pulse_id]
    );
    return rows.rows;
  },

  // Evidence-validity correction (17 Oct 2026 findings, P1 "separate four concepts"): a workflow
  // decision is not a decision about whether an event happened. This sets ONLY the
  // validity_status axis — it never touches review_status, the governance decision, or detection
  // windows. VALID and PENDING_VALIDATION remain visible as qualifying evidence everywhere;
  // DUPLICATE/ENTERED_IN_ERROR/DISPROVED are excluded from qualifying counts (reports, detection)
  // but the row itself is never deleted and stays in the full history/evidence views.
  async setSignalValidity(company_id: string, pulse_id: string, user_id: string, data: { status: string; reason?: string; duplicate_of_id?: string }) {
    const allowed = ['VALID', 'DUPLICATE', 'ENTERED_IN_ERROR', 'DISPROVED', 'PENDING_VALIDATION'];
    const status = String(data.status || '').toUpperCase();
    if (!allowed.includes(status)) throw new Error(`Validity status must be one of: ${allowed.join(', ')}.`);
    const reason = String(data.reason || '').trim();
    if (status !== 'VALID' && status !== 'PENDING_VALIDATION' && !reason) {
      throw new Error('Marking a signal DUPLICATE, ENTERED_IN_ERROR or DISPROVED needs a clear reason — this is an auditable exclusion from qualifying counts, not a deletion.');
    }
    let duplicateOfId: string | null = null;
    if (status === 'DUPLICATE') {
      duplicateOfId = String(data.duplicate_of_id || '').trim() || null;
      if (!duplicateOfId) throw new Error('A duplicate must be linked to the canonical occurrence it duplicates.');
      const canonical = await query(`SELECT id FROM governance_pulses WHERE id = $1 AND company_id = $2`, [duplicateOfId, company_id]);
      if (!canonical.rows[0]) throw new Error('The canonical occurrence to link to was not found in this organisation.');
      if (duplicateOfId === pulse_id) throw new Error('A signal cannot be marked a duplicate of itself.');
    }
    const result = await query(
      `UPDATE governance_pulses gp
          SET validity_status = $1::signal_validity_status,
              validity_reason = $2,
              validity_set_by = $3,
              validity_set_at = NOW(),
              validity_duplicate_of_id = $4
         FROM houses h
        WHERE gp.id = $5 AND gp.house_id = h.id AND h.company_id = $6
        RETURNING gp.*`,
      [status, reason || null, user_id, duplicateOfId, pulse_id, company_id]
    );
    if (!result.rows[0]) throw new Error('Signal not found.');
    return result.rows[0];
  },

  // The Linked Governance Activity for a signal: every record that extends its history,
  // with the relationship and current status. The signal itself is never mutated here.
  async signalTimeline(company_id: string, pulse_id: string) {
    const rows: any[] = [];

    // Governance decisions taken on this signal (Chapter 3 lineage).
    // Signal Monitoring, History and Role Visibility correction (14 Oct 2026): the history must show
    // the CANONICAL decision (Monitor/Create Action/Escalate/Close) as the decision — never the
    // monitoring instruction, intended outcome or workflow state. Those stay separate, named fields.
    const decisions = await query(
      `SELECT gr.id, gr.decision, gr.decision_status, gr.what_is_happening, gr.decision_rationale,
              gr.due_at, gr.intended_outcome, gr.monitoring_trigger, gr.created_at, gr.reviewed_by,
              NULLIF(TRIM(COALESCE(ow.first_name,'') || ' ' || COALESCE(ow.last_name,'')),'') AS owner_name,
              NULLIF(TRIM(COALESCE(au.first_name,'') || ' ' || COALESCE(au.last_name,'')),'') AS author_name
         FROM governance_reviews gr
         LEFT JOIN users ow ON ow.id = gr.decision_owner_id
         LEFT JOIN users au ON au.id = gr.reviewed_by
        WHERE gr.company_id = $1 AND gr.pulse_entry_id = $2
        ORDER BY gr.created_at`,
      [company_id, pulse_id]
    );
    for (const d of decisions.rows) rows.push({
      record: 'Governance Decision', id: d.id, relationship: 'Decision from this signal',
      // Backward-compatible fields consumed by the generic timeline table:
      label: d.what_is_happening, status: d.decision, at: d.created_at, link: null,
      // Required separate fields (do not derive the decision label from any of these):
      governanceDecision: d.decision,
      workflowState: d.decision_status || null,
      reason: d.decision_rationale || null,
      monitoringOwner: d.decision === 'Monitor' ? (d.owner_name || null) : null,
      whatToWatch: d.decision === 'Monitor' ? (d.what_is_happening || null) : null,
      reviewDue: d.decision === 'Monitor' ? (d.due_at || null) : null,
      actSoonerIf: d.decision === 'Monitor' ? (d.monitoring_trigger || null) : null,
      expectedReviewOutcome: d.decision === 'Monitor' ? (d.intended_outcome || null) : null,
      author: d.author_name || null,
    });

    // Tasks created from this signal.
    const tasks = await query(
      `SELECT id, title, status, due_date, created_at FROM canonical_action_state_v
        WHERE company_id = $1 AND source_pulse_id = $2 ORDER BY created_at`,
      [company_id, pulse_id]
    );
    for (const t of tasks.rows) rows.push({
      record: 'Task', id: t.id, relationship: 'Created from decision', label: t.title,
      status: t.status, at: t.created_at, link: `/my-actions?focus=${t.id}`,
    });

    // Pattern(s) this signal contributes to.
    const clusters = await query(
      `SELECT sc.id, sc.cluster_label, sc.cluster_status, sc.linked_risk_id, sc.created_at
         FROM risk_signal_links rsl JOIN signal_clusters sc ON sc.id = rsl.cluster_id
        WHERE rsl.pulse_entry_id = $1 AND sc.company_id = $2 ORDER BY sc.created_at`,
      [pulse_id, company_id]
    );
    for (const c of clusters.rows) rows.push({
      record: 'Pattern', id: c.id, relationship: 'Contributing signal', label: c.cluster_label || 'Emerging pattern',
      status: c.cluster_status, at: c.created_at, link: '/rm5',
    });

    // Risk(s) this signal is part of.
    const risks = await query(
      `SELECT DISTINCT r.id, r.title, r.status, r.severity, r.created_at
         FROM risk_signal_links rsl JOIN risks r ON r.id = rsl.risk_id
        WHERE rsl.pulse_entry_id = $1 AND r.company_id = $2 ORDER BY r.created_at`,
      [pulse_id, company_id]
    );
    for (const r of risks.rows) rows.push({
      record: 'Risk', id: r.id, relationship: 'Included in risk', label: r.title,
      status: r.status, at: r.created_at, link: `/risk-register/${r.id}`,
    });

    // Escalation(s) raised from this signal.
    const escs = await query(
      `SELECT id, reason, COALESCE(lifecycle_status::text, status) AS status, created_at
         FROM canonical_escalation_state_v WHERE company_id = $1 AND source_pulse_id = $2 ORDER BY created_at`,
      [company_id, pulse_id]
    );
    for (const e of escs.rows) rows.push({
      record: 'Escalation', id: e.id, relationship: 'Related escalation', label: e.reason,
      status: e.status, at: e.created_at, link: `/escalation-log?focus=${e.id}`,
    });

    rows.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return rows;
  },

  // PDF Phase 6 — the unified governance timeline, reconstructed from relationships (never
  // by copying the same narrative into every table). Accepts any one anchor id and gathers
  // the connected records into one chronological list.
  async timeline(company_id: string, filters: { signalId?: string; patternId?: string; riskId?: string; escalationId?: string }) {
    if (filters.signalId) return this.signalTimeline(company_id, filters.signalId);

    const rows: any[] = [];
    const seen = new Set<string>();
    const push = (r: any) => { const k = `${r.record}:${r.id}`; if (!seen.has(k)) { seen.add(k); rows.push(r); } };

    // Resolve a common anchor set: cluster, risk, escalation.
    let clusterId = filters.patternId || null;
    let riskId = filters.riskId || null;
    const escalationId = filters.escalationId || null;

    if (escalationId) {
      const e = (await query(`SELECT id, reason, source_pulse_id, source_cluster_id, risk_id, COALESCE(lifecycle_status::text,status) AS status, created_at FROM canonical_escalation_state_v WHERE id=$1 AND company_id=$2`, [escalationId, company_id])).rows[0];
      if (e) {
        push({ record: 'Escalation', id: e.id, relationship: 'Escalation', label: e.reason, status: e.status, at: e.created_at, link: `/escalation-log?focus=${e.id}` });
        clusterId = clusterId || e.source_cluster_id; riskId = riskId || e.risk_id;
        if (e.source_pulse_id) { const s = (await query(`SELECT id, description, severity, created_at FROM governance_pulses WHERE id=$1 AND company_id=$2`, [e.source_pulse_id, company_id])).rows[0]; if (s) push({ record: 'Signal', id: s.id, relationship: 'Originating signal', label: s.description, status: s.severity, at: s.created_at, link: `/signals/${s.id}` }); }
      }
    }
    if (riskId) {
      const r = (await query(`SELECT id, title, status, source_cluster_id, created_at FROM risks WHERE id=$1 AND company_id=$2`, [riskId, company_id])).rows[0];
      if (r) {
        push({ record: 'Risk', id: r.id, relationship: 'Risk', label: r.title, status: r.status, at: r.created_at, link: `/risk-register/${r.id}` });
        clusterId = clusterId || r.source_cluster_id;
        for (const a of (await query(`SELECT id, title, status, created_at FROM canonical_action_state_v WHERE risk_id=$1 AND company_id=$2 ORDER BY created_at`, [riskId, company_id])).rows) push({ record: 'Task', id: a.id, relationship: 'Risk action', label: a.title, status: a.status, at: a.created_at, link: `/my-actions?focus=${a.id}` });
        for (const e of (await query(`SELECT id, reason, COALESCE(lifecycle_status::text,status) AS status, created_at FROM canonical_escalation_state_v WHERE risk_id=$1 AND company_id=$2`, [riskId, company_id])).rows) push({ record: 'Escalation', id: e.id, relationship: 'On this risk', label: e.reason, status: e.status, at: e.created_at, link: `/escalation-log?focus=${e.id}` });
      }
    }
    if (clusterId) {
      const c = (await query(`SELECT id, cluster_label, risk_domain, cluster_status, linked_risk_id, review_outcome, last_reviewed_at, created_at FROM signal_clusters WHERE id=$1 AND company_id=$2`, [clusterId, company_id])).rows[0];
      if (c) {
        push({ record: 'Pattern', id: c.id, relationship: 'Pattern', label: c.cluster_label || c.risk_domain, status: c.review_outcome || c.cluster_status, at: c.created_at, link: '/rm5' });
        for (const s of (await query(`SELECT gp.id, gp.description, gp.severity, gp.created_at FROM risk_signal_links rsl JOIN governance_pulses gp ON gp.id=rsl.pulse_entry_id WHERE rsl.cluster_id=$1 AND gp.company_id=$2 ORDER BY gp.created_at`, [clusterId, company_id])).rows) push({ record: 'Signal', id: s.id, relationship: 'Contributing signal', label: s.description, status: s.severity, at: s.created_at, link: `/signals/${s.id}` });
        for (const d of (await query(`SELECT id, what_is_happening, decision, decision_status, created_at FROM governance_reviews WHERE cluster_id=$1 AND company_id=$2 ORDER BY created_at`, [clusterId, company_id])).rows) push({ record: 'Governance Decision', id: d.id, relationship: 'Decision on this pattern', label: d.what_is_happening, status: d.decision_status || d.decision, at: d.created_at, link: null });
        for (const e of (await query(`SELECT id, reason, COALESCE(lifecycle_status::text,status) AS status, created_at FROM canonical_escalation_state_v WHERE source_cluster_id=$1 AND company_id=$2`, [clusterId, company_id])).rows) push({ record: 'Escalation', id: e.id, relationship: 'From this pattern', label: e.reason, status: e.status, at: e.created_at, link: `/escalation-log?focus=${e.id}` });
        if (c.linked_risk_id && !riskId) { const r = (await query(`SELECT id, title, status, created_at FROM risks WHERE id=$1 AND company_id=$2`, [c.linked_risk_id, company_id])).rows[0]; if (r) push({ record: 'Risk', id: r.id, relationship: 'Promoted risk', label: r.title, status: r.status, at: r.created_at, link: `/risk-register/${r.id}` }); }
      }
    }

    rows.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return rows;
  },

  // Chapter 7 — a Pattern Review is about the pattern (recurrence, trajectory), not one
  // signal. It records an outcome and, only when the linked risk/escalations are resolved,
  // permits pattern closure. The pattern is the last thing to close (organisational memory).
  async assessPatternClosure(company_id: string, cluster_id: string, tx?: any) {
    // Use the caller's transaction when closure is being submitted. This keeps the
    // eligibility decision and the state change on one locked database snapshot.
    const run = tx ? tx.query.bind(tx) : query;
    const blockers: string[] = [];
    const c = (await run(`SELECT * FROM signal_clusters WHERE id = $1 AND company_id = $2`, [cluster_id, company_id])).rows[0];
    if (!c) throw new Error('Pattern not found.');
    if (c.linked_risk_id) {
      const active = await run(
        `SELECT 1 FROM canonical_risk_state_v WHERE id = $1 AND company_id = $2 AND is_active LIMIT 1`,
        [c.linked_risk_id, company_id]
      );
      if (active.rows[0]) blockers.push('The linked risk remains active.');
    }
    const openEsc = await run(
      `SELECT COUNT(*)::int AS n FROM canonical_escalation_state_v escalations
        WHERE company_id = $1
          AND (source_cluster_id = $2
               OR ($3::uuid IS NOT NULL AND risk_id = $3)
               OR EXISTS (SELECT 1 FROM governance_reviews gr
                            WHERE gr.id = escalations.source_governance_review_id
                              AND gr.company_id = escalations.company_id
                              AND (gr.cluster_id = $2 OR ($3::uuid IS NOT NULL AND gr.risk_id = $3))))
          AND is_open`,
      [company_id, cluster_id, c.linked_risk_id || null]
    );
    if (openEsc.rows[0].n > 0) blockers.push('A linked escalation remains open.');

    // §5 — the pattern is the last thing to close. It cannot close while any of its work,
    // decisions or effectiveness reviews are still outstanding, or while fresh signals or an
    // as-yet-unmonitored period mean the concern has not actually been seen through.
    const openActions = await run(
      `SELECT COUNT(*)::int AS n FROM canonical_action_state_v risk_actions
        WHERE company_id = $1
          AND (source_cluster_id = $2
               OR ($3::uuid IS NOT NULL AND risk_id = $3)
               OR EXISTS (SELECT 1 FROM governance_reviews gr
                            WHERE gr.id = risk_actions.governance_review_id
                              AND gr.company_id = risk_actions.company_id
                              AND (gr.cluster_id = $2 OR ($3::uuid IS NOT NULL AND gr.risk_id = $3))))
          AND is_open`,
      [company_id, cluster_id, c.linked_risk_id || null]
    );
    if ((openActions.rows[0]?.n || 0) > 0) blockers.push('An action from this pattern is still open.');

    const pendingEff = await run(
      `SELECT COUNT(*)::int AS n FROM canonical_action_state_v risk_actions
        WHERE company_id = $1
          AND (source_cluster_id = $2
               OR ($3::uuid IS NOT NULL AND risk_id = $3)
               OR EXISTS (SELECT 1 FROM governance_reviews gr
                            WHERE gr.id = risk_actions.governance_review_id
                              AND gr.company_id = risk_actions.company_id
                              AND (gr.cluster_id = $2 OR ($3::uuid IS NOT NULL AND gr.risk_id = $3))))
          AND is_completed
          AND LOWER(COALESCE(effectiveness_outcome, effectiveness, '')) NOT IN
              ('effective','partially effective','neutral','not effective','ineffective')`,
      [company_id, cluster_id, c.linked_risk_id || null]
    );
    if ((pendingEff.rows[0]?.n || 0) > 0) blockers.push('A completed action still needs its effectiveness review.');

    const openDecision = await run(
      `SELECT COUNT(*)::int AS n FROM governance_reviews
        WHERE company_id = $1 AND cluster_id = $2 AND decision_status = 'Open'`,
      [company_id, cluster_id]
    );
    if ((openDecision.rows[0]?.n || 0) > 0) blockers.push('A governance decision on this pattern is still open.');

    const newSignals = await run(
      `SELECT COUNT(*)::int AS n FROM risk_signal_links rsl
         JOIN governance_pulses gp ON gp.id = rsl.pulse_entry_id
        WHERE rsl.cluster_id = $1 AND gp.company_id = $2 AND gp.review_status = 'New'`,
      [cluster_id, company_id]
    );
    if ((newSignals.rows[0]?.n || 0) > 0) blockers.push('New signals have arrived on this pattern and need review first.');

    // The Close submission is itself a recorded Pattern Review. Requiring an earlier
    // last_reviewed_at here made a first properly evidenced closure impossible.

    // Monitoring period incomplete — a scheduled review is still pending, so sustained
    // control has not yet been demonstrated over the monitoring window.
    if (c.next_review_date && new Date(c.next_review_date) > new Date()) {
      blockers.push('The scheduled monitoring review is still pending — sustained control has not yet been demonstrated.');
    }

    return { eligible: blockers.length === 0, blockers };
  },

  async reviewPattern(company_id: string, cluster_id: string, user_id: string, outcome: string, rationale: string, nextReviewDate?: string) {
    // Doctrine: trajectory (Improving / Stable / Deteriorating) is EVIDENCE, shown read-only — it is
    // never a review decision. Management chooses one of these governance actions on an established
    // pattern; the current trajectory is displayed alongside, not selected.
    const OUTCOMES = ['Continue Monitoring', 'Promote to Risk', 'Escalate', 'Close'];
    if (!OUTCOMES.includes(outcome)) throw new Error('Choose a valid pattern review decision.');
    if (!rationale || !rationale.trim()) throw new Error('Pattern review requires a meaningful rationale.');
    if (outcome === 'Continue Monitoring' && !nextReviewDate) throw new Error('Continue Monitoring requires a future review date so the pattern returns for review.');
    if (outcome === 'Continue Monitoring') {
      const reviewAt = new Date(`${nextReviewDate}T00:00:00.000Z`);
      if (Number.isNaN(reviewAt.getTime()) || reviewAt.getTime() <= Date.now()) {
        throw new Error('Continue Monitoring requires a valid future review date.');
      }
    }

    // A monitoring date belongs only to a Continue Monitoring decision. Clearing it for
    // every other outcome prevents a stale date from contradicting promotion/closure state.
    const nextReview = outcome === 'Continue Monitoring' ? nextReviewDate! : null;
    const today = new Date().toISOString().slice(0, 10);

    // §3 — the review and any downstream object (risk / escalation) are created atomically.
    // A pattern never shows Promoted or Escalated unless the linked record actually exists;
    // if creation fails, the whole review rolls back (no swallowed errors, no phantom status).
    const client = await getClient();
    let next_action: any = null;
    try {
      await client.query('BEGIN');
      const cur = (await client.query(`SELECT * FROM signal_clusters WHERE id = $1 AND company_id = $2 FOR UPDATE`, [cluster_id, company_id])).rows[0];
      if (!cur) throw new Error('Pattern not found.');

      if (outcome === 'Close') {
        const closure = await this.assessPatternClosure(company_id, cluster_id, client);
        if (!closure.eligible) throw new Error(`Pattern cannot close: ${closure.blockers.join(' ')}`);
      }

      // Promote to Risk / Escalate delegate to the ONE shared executor (§2): it creates and
      // links exactly one record, dedups duplicate submissions, and records the decision.
      let out: any = null;
      let linkedRiskId: string | null = cur.linked_risk_id || null;
      if (outcome === 'Promote to Risk' || outcome === 'Escalate') {
        out = await governanceDecisionsService.executeInTx(client, {
          company_id, user_id, cluster_id,
          house_id: cur.house_id || (Array.isArray(cur.affected_house_ids) ? cur.affected_house_ids[0] : null),
          what_is_happening: `Pattern review — ${outcome}: ${rationale.trim()}`.slice(0, 900),
          decision_rationale: rationale.trim(),
          decision: outcome === 'Promote to Risk' ? 'Promote to Risk' : 'Escalate',
          idempotency_key: `pattern-review:${cluster_id}:${outcome}:${today}`,
        });
        if (out?.risk) linkedRiskId = out.risk.id;
      } else {
        // Monitoring and closure outcomes are governance records in their own right.
        // Do not write a Close review as "Monitor": the audit decision must match the
        // state transition it authorised.
        const recordedDecision = outcome === 'Close' ? 'Close' : 'Monitor';
        await client.query(
          `INSERT INTO governance_reviews (company_id, cluster_id, review_type, reviewed_by, what_is_happening, decision, decision_rationale, decision_status)
           VALUES ($1,$2,'RM_REVIEW',$3,$4,$5,$6,'Completed')`,
          [company_id, cluster_id, user_id, `Pattern review — ${outcome}: ${rationale.trim()}`.slice(0, 900), recordedDecision, rationale.trim()]
        );
      }

      // Status now only reflects records that were actually created above.
      const result = await client.query(
        `UPDATE signal_clusters
            SET last_reviewed_at = NOW(), last_reviewed_by = $1, next_review_date = $2,
                review_outcome = $3,
                closure_reason = CASE WHEN $3 = 'Close' THEN $4 ELSE closure_reason END,
                closed_at = CASE WHEN $3 = 'Close' THEN NOW() ELSE closed_at END,
                closed_by = CASE WHEN $3 = 'Close' THEN $1 ELSE closed_by END,
                cluster_status = CASE WHEN $3 = 'Close' THEN 'Resolved'
                                      WHEN $3 = 'Escalate' THEN 'Escalated'
                                      WHEN $3 = 'Promote to Risk' THEN 'Confirmed'
                                      ELSE cluster_status END,
                linked_risk_id = COALESCE($7, linked_risk_id),
                updated_at = NOW()
          WHERE id = $5 AND company_id = $6 RETURNING *`,
        [user_id, nextReview, outcome, rationale.trim(), cluster_id, company_id, linkedRiskId]
      );
      await client.query('COMMIT');

      if (out?.risk) next_action = { type: 'promoted', risk_id: out.risk.id };
      else if (out?.escalation) next_action = { type: 'escalated', escalation_id: out.escalation.id };

      const cluster = result.rows[0];
      return { ...cluster, next_action };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },
};
