import { risksRepo } from '../repositories/risks.repo';
import { eventBus, EVENTS } from '../events/eventBus';
import { query, getClient } from '../config/database';
import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { escalationDueBy } from './escalations.service';
import { notificationsService } from './notifications.service';
import { trajectoryForCluster, trajectoryForRisk } from './trajectory.service';
import { riskMetricsService } from './riskMetrics.service';
import { riskReviewObligationsService } from './riskReviewObligations.service';
import { PROMOTION_THRESHOLD } from '../config/governance.constants';
import { canonicalGovernanceActionService, ActionReviewRequirement } from './canonicalGovernanceAction.service';
import { escalationLifecycleService } from './escalationLifecycle.service';
import { governanceCaseService } from './governanceCase.service';

// Map a severity band to a 5×5-matrix likelihood/impact pair so the derived risk_score
// (likelihood × impact) always agrees with the severity badge: Critical→25, High→16,
// Medium/Moderate→9, Low→4. Used at promotion so a Critical risk never scores like a Low one.
export function severityToScore(severity?: string): { likelihood: number; impact: number } {
  switch (String(severity || '').toLowerCase()) {
    case 'critical': return { likelihood: 5, impact: 5 };
    case 'high': return { likelihood: 4, impact: 4 };
    case 'low': return { likelihood: 2, impact: 2 };
    default: return { likelihood: 3, impact: 3 }; // Medium / Moderate
  }
}

export class RisksService {
  // Bug fix (6 Nov 2026, user-reported duplicate risks): the optional `client` lets a caller
  // holding its own transaction (promoteFromCluster/promoteFromCandidate's lockClient) run the
  // risk insert + its 'created' event as part of THAT transaction, so a later failure in the same
  // promotion rolls back the risk too instead of leaving an orphaned, re-promotable duplicate.
  async create(company_id: string, created_by: string, data: {
    house_id: string; title: string; description?: string; severity?: string; category_id?: string;
    likelihood?: number; impact?: number; assigned_to?: string; review_due_date?: Date;
    source_cluster_id?: string; status?: string; trajectory?: string;
    risk_domain?: string;
    metadata?: any;
    linked_person?: string;
    critical_exception_reason?: string;
  }, client?: PoolClient) {
    // [GOVERNANCE] Risk provenance: risks are never created out of thin air.
    // They must originate from a detected cluster (source_cluster_id) OR be a
    // documented critical exception. (Doctrine: "Risks never auto-created;
    // formal risks come from source cluster or critical exception.")
    const exceptionReason = (data.critical_exception_reason || data.metadata?.critical_exception_reason || '').trim();
    if (!data.source_cluster_id && !exceptionReason) {
      throw new Error('Risk provenance required: provide a source_cluster_id, or a critical exception reason to justify a manually-created risk.');
    }

    // Fold the exception reason into metadata so the provenance is auditable.
    const metadata = exceptionReason
      ? { ...(data.metadata || {}), critical_exception_reason: exceptionReason }
      : data.metadata;
    const { critical_exception_reason, ...rest } = data;

    const risk = await risksRepo.create({ company_id, created_by, ...rest, metadata }, client);
    await risksRepo.addEvent(
      risk.id, company_id, 'created',
      data.source_cluster_id ? 'Risk created from source cluster' : `Risk created (critical exception): ${exceptionReason}`,
      created_by, client
    );
    // Post-commit-style side effects (notification/event bus) stay on the shared pool even when a
    // client is supplied -- same non-atomicity already accepted elsewhere in this file; the part
    // that matters for the duplication bug (the risk row itself) is now covered above.
    await eventBus.emitEvent(EVENTS.RISK_CREATED,
      { risk_id: risk.id, company_id, created_by, severity: risk.severity },
      { idempotencyKey: `risk-created:${risk.id}` });

    // [ENGINE] Automated Escalation Trigger
    await this.checkAutoEscalation(risk);

    return risk;
  }

  async findAll(company_id: string, filters: Record<string, unknown> = {}, page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const [risks, total] = await Promise.all([
      risksRepo.findByCompany(company_id, filters, limit, offset),
      risksRepo.countByCompany(company_id, filters),
    ]);
    return { risks, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async findById(id: string, company_id: string) {
    const risk = await risksRepo.findById(id, company_id);
    if (!risk) throw new Error('Risk not found');

    // Attach the previous chapter, if this risk is a recurrence. The detail view leads with it
    // so nobody re-investigates from scratch a concern that already has a history.
    if (risk.previous_risk_id) {
      const prev = (await query(
        `SELECT r.title, r.severity, r.created_at, COALESCE(r.closed_at, r.resolved_at) AS closed_on,
                r.resolution_outcome, r.resolution_reason, h.name AS house
           FROM risks r LEFT JOIN houses h ON h.id = r.house_id
          WHERE r.id = $1 AND r.company_id = $2`,
        [risk.previous_risk_id, company_id]
      )).rows[0];
      if (prev) {
        risk.previous_chapter = {
          ...prev,
          // The front end links by risk id but never renders it — ids are not presentable.
          risk_id: risk.previous_risk_id,
          occurrence: (Number(risk.recurrence_count) || 0) + 1,
        };
      }
    }

    // Attach the computed trajectory with its plain-language basis, so the Evidence Trail can
    // NARRATE the direction of travel ("Signals rising…", "Last control rated effective…")
    // rather than just showing a badge. Same SSOT engine every other view reads.
    try {
      const tr = await trajectoryForRisk(risk.id, risk.source_cluster_id);
      risk.trajectory_direction = tr.direction;
      risk.trajectory_narrative = tr.basis;
    } catch { /* best-effort — never fail the detail load over a narrative */ }

    return risk;
  }

  async update(id: string, company_id: string, user_id: string, data: Record<string, unknown>) {
    const risk = await risksRepo.findById(id, company_id);
    if (!risk) throw new Error('Risk not found');

    // [GOVERNANCE] Locked Means Locked
    if (['escalated', 'closed', 'resolved'].includes((risk.status || '').toLowerCase())) {
      throw new Error('This record is locked and cannot be modified (Governance Integrity Rule Section 7.2)');
    }

    const updated = await risksRepo.update(id, company_id, data);
    await risksRepo.addEvent(id, company_id, 'updated', `Risk updated`, user_id);

    // [ENGINE] Automated Escalation Trigger
    if (data.severity) {
      await this.checkAutoEscalation(updated);
    }

    return updated;
  }

  // Change the CURRENT severity (leadership judgement as the picture evolves). The initial
  // severity the risk was promoted at is preserved separately. Keeps likelihood/impact — and
  // therefore the generated risk_score — aligned to the new band, and logs the change.
  async updateSeverity(id: string, company_id: string, user_id: string, severity: string) {
    const risk = await risksRepo.findById(id, company_id);
    if (!risk) throw new Error('Risk not found');
    if (['closed', 'resolved'].includes((risk.status || '').toLowerCase())) {
      throw new Error('This record is closed and its severity can no longer be changed.');
    }
    const allowed = ['Low', 'Medium', 'Moderate', 'High', 'Critical'];
    const next = allowed.find((s) => s.toLowerCase() === String(severity || '').toLowerCase());
    if (!next) throw new Error('Severity must be Low, Medium, High or Critical.');
    const li = severityToScore(next);
    const updated = await risksRepo.update(id, company_id, { severity: next, likelihood: li.likelihood, impact: li.impact });
    await risksRepo.addEvent(id, company_id, 'severity_changed', `Current severity changed from ${risk.severity} to ${next}.`, user_id);
    return updated;
  }

  // Set the compulsory human Impact rating (High/Medium/Low). This is the consequence-if-it-
  // happens judgement — it drives S in the Risk Index, so the authoritative grade is recomputed.
  async updateImpactRating(id: string, company_id: string, user_id: string, rating: string) {
    const next = ['High', 'Medium', 'Low'].find((a) => a.toLowerCase() === String(rating || '').toLowerCase());
    if (!next) throw new Error('Impact must be High, Medium or Low.');
    const risk = await risksRepo.findById(id, company_id);
    if (!risk) throw new Error('Risk not found');
    await query(`UPDATE risks SET impact_rating = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`, [next, id, company_id]);
    await risksRepo.addEvent(id, company_id, 'impact_rated', `Impact rated ${next} (consequence if the risk materialises).`, user_id);
    try { await riskMetricsService.recompute(id, company_id); } catch { /* non-fatal */ }
    return risksRepo.findById(id, company_id);
  }

  // Update the risk's CQC analysis fields (impact / mitigation / root cause), merged
  // into metadata so other keys (provenance, source_pulse_id) are preserved. These are
  // optional inspector-facing fields; editable while the risk is active.
  async updateAssessment(id: string, company_id: string, user_id: string, data: { impact?: string; mitigation?: string; rootCause?: string }) {
    const risk = await risksRepo.findById(id, company_id);
    if (!risk) throw new Error('Risk not found');
    if (['closed', 'resolved'].includes((risk.status || '').toLowerCase())) {
      throw new Error('This record is closed and its assessment can no longer be edited (Governance Integrity Rule Section 7.2).');
    }

    const patch: Record<string, string> = {};
    if (typeof data.impact === 'string') patch.impact = data.impact;
    if (typeof data.mitigation === 'string') patch.mitigation = data.mitigation;
    if (typeof data.rootCause === 'string') patch.rootCause = data.rootCause;
    if (Object.keys(patch).length === 0) throw new Error('Nothing to update');

    const result = await query(
      `UPDATE risks SET metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, company_id, JSON.stringify(patch)]
    );
    await risksRepo.addEvent(id, company_id, 'assessment_updated', `Risk assessment updated: ${Object.keys(patch).join(', ')}`, user_id);
    try {
      const { reviewObligationsService } = await import('./reviewObligations.service');
      await reviewObligationsService.complete(company_id, 'RISK_POST_EFFECTIVENESS', id, user_id, `Risk reviewed: ${Object.keys(patch).join(', ')}`);
    } catch { /* migration may not yet be applied during a rolling deployment */ }
    return result.rows[0];
  }

  async delete(id: string, company_id: string, user_id: string) {
    // [GOVERNANCE] No Deletion Implementation
    throw new Error('Hard deletion is prohibited for governance records (Governance Integrity Rule Section 7.1). Please resolve or close the risk instead.');
  }

  async addEvent(risk_id: string, company_id: string, user_id: string, data: { event_type: string; description: string }) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    return risksRepo.addEvent(risk_id, company_id, data.event_type, data.description, user_id);
  }

  async addAction(risk_id: string, company_id: string, user_id: string, data: { title: string; description?: string; assigned_to?: string; due_date?: Date; intended_outcome?: string; review_requirement?: ActionReviewRequirement }) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');

    const isStrategic = Number(risk.services_affected_count || 0) > 1 || !!risk.strategic_theme || !risk.house_id;

    // Strategic/cross-service controls must have a deliberately selected leadership owner.
    // Falling back to an arbitrary Team Leader would silently turn an organisation-level
    // control into one service's task and weaken reconstructable accountability.
    if (isStrategic && !data.assigned_to) {
      throw new Error('Strategic risk actions require an explicitly selected Registered Manager, Director or Responsible Individual.');
    }

    if (data.assigned_to) {
      const owner = (await query(
        `SELECT id, role FROM users WHERE id=$1 AND company_id=$2 AND status='active'`,
        [data.assigned_to, company_id]
      )).rows[0];
      if (!owner) throw new Error('The selected action owner is not an active user in this organisation.');
      const role = String(owner.role || '').toUpperCase().replace(/-/g, '_');
      const allowed = isStrategic
        ? ['REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN']
        : ['SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN'];
      if (!allowed.includes(role)) {
        throw new Error(isStrategic
          ? 'Strategic risk actions must be owned by a Registered Manager, Director or Responsible Individual.'
          : 'The selected person cannot own this action.');
      }
    }

    let assigned_to = data.assigned_to;
    if (!assigned_to && !isStrategic) {
      // Find Team Leader(s) mapped to this house — prefer an AVAILABLE one (Finding F),
      // falling back to any house TL, then any company TL.
      const tlRes = await query(
        `SELECT u.id FROM users u
         JOIN user_houses uh ON uh.user_id = u.id
         WHERE uh.house_id = $1 AND u.role IN ('TEAM_LEADER', 'TL') AND u.company_id = $2
           AND COALESCE(u.status,'active') = 'active'
         ORDER BY COALESCE(u.is_available, true) DESC
         LIMIT 1`,
        [risk.house_id, company_id]
      );
      assigned_to = tlRes.rows[0]?.id || null;
      if (!assigned_to) {
        // Fallback to any available TEAM_LEADER in the company if no house TL is mapped.
        const fallbackRes = await query(
          `SELECT id FROM users WHERE role IN ('TEAM_LEADER', 'TL') AND company_id = $1
             AND COALESCE(status,'active') = 'active'
           ORDER BY COALESCE(is_available, true) DESC LIMIT 1`,
          [company_id]
        );
        assigned_to = fallbackRes.rows[0]?.id || null;
      }
    }

    const action = await canonicalGovernanceActionService.create({
      companyId:company_id,createdBy:user_id,title:data.title,description:data.description||null,
      assignedTo:assigned_to,dueDate:data.due_date||null,houseId:risk.house_id||null,riskId:risk_id,
      governanceDomain:risk.risk_domain||null,reviewRequirement:data.review_requirement||'EFFECTIVENESS_REQUIRED',
      intendedOutcome:data.intended_outcome||null,
    });
    // A risk may already have an open escalation. Keep every linked escalation on the
    // same canonical lifecycle immediately after action creation; do not wait for completion.
    await escalationLifecycleService.syncForAction(action.id, company_id);
    // Notify the Team Leader the action is now theirs — previously they only discovered
    // it by opening their queue (Finding F).
    if (assigned_to) {
      try {
        await notificationsService.create({
          company_id, user_id: assigned_to, type: 'action_assigned',
          title: 'Action assigned to you',
          body: `${data.title} — ${risk.title || 'risk'}`,
          link: `/risk-register/${risk_id}?section=actions`,
        });
      } catch { /* non-fatal */ }
    }
    return action;
  }

  // Move an open action to a different Team Leader (RM/Admin act). Validates the target
  // is an active TL (multi-role aware), notifies them, and writes an audit event (Finding F).
  async reassignAction(risk_id: string, action_id: string, company_id: string, user_id: string, assigned_to: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const tl = await query(
      `SELECT id, first_name, last_name FROM users u
        WHERE u.id = $1 AND u.company_id = $2 AND u.status = 'active'
          AND (u.role IN ('TEAM_LEADER','TL') OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role = 'TEAM_LEADER'))`,
      [assigned_to, company_id]
    );
    if (!tl.rows[0]) throw new Error('Assignee must be an active Team Leader');
    // Reassignment resets the advance-reminder clock (Nov 2026 brief §4: "Cancel obsolete prompts
    // on ... reassignment ... regenerate only applicable reminders") — a 7-day reminder already
    // sent to the PREVIOUS assignee must not suppress the new assignee's own 7-day/2-day prompts.
    const upd = await query(
      `UPDATE risk_actions SET assigned_to = $1, reminder_7d_sent_at = NULL, reminder_2d_sent_at = NULL WHERE id = $2 AND risk_id = $3 AND company_id = $4 RETURNING *`,
      [assigned_to, action_id, risk_id, company_id]
    );
    if (!upd.rows[0]) throw new Error('Action not found');
    const tlName = `${tl.rows[0].first_name || ''} ${tl.rows[0].last_name || ''}`.trim();
    await risksRepo.addEvent(risk_id, company_id, 'action_reassigned', `Action reassigned to ${tlName}`, user_id);
    try {
      await notificationsService.create({
        company_id, user_id: assigned_to, type: 'action_reassigned',
        title: 'Action reassigned to you',
        body: `${upd.rows[0].title} — ${risk.title || 'risk'}`,
        link: `/risk-register/${risk_id}?section=actions`,
      });
    } catch { /* non-fatal */ }
    return upd.rows[0];
  }

  async getActions(risk_id: string, company_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    return risksRepo.getActions(risk_id, company_id);
  }

  async findAllActions(company_id: string, filters: any = {}) {
    return risksRepo.findAllActions(company_id, filters);
  }

  async escalate(risk_id: string, company_id: string, escalated_by: string, data: { escalated_to: string; reason: string }) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');

    if (risk.status.toLowerCase() === 'escalated') {
      throw new Error('Risk is already escalated');
    }

    // Belt-and-braces: never raise a second live escalation for a risk that already has an
    // open one (guards against the status field drifting out of sync with the escalations
    // table). A resolved/closed escalation does not block re-escalation.
    const openEsc = await query(
      `SELECT 1 FROM canonical_escalation_state_v
        WHERE risk_id = $1 AND company_id = $2
          AND is_open
        LIMIT 1`,
      [risk_id, company_id]
    );
    if (openEsc.rows.length) {
      throw new Error('An open escalation already exists for this risk.');
    }

    // Find default target if missing
    let target = data.escalated_to;
    if (!target) {
      const adminRes = await query(
        "SELECT id FROM users WHERE company_id = $1 AND role IN ('ADMIN', 'SUPER_ADMIN') LIMIT 1",
        [company_id]
      );
      target = adminRes.rows[0]?.id || risk.created_by;
    }

    // Create escalation record with an SLA due date so the overdue sweep and
    // stats work (previously due_by was NULL -> never flagged overdue / always "on time").
    const domains: string[] = Array.isArray(risk.risk_domain) ? risk.risk_domain : (risk.risk_domain ? [risk.risk_domain] : []);
    const trigger = domains.some((d) => String(d).toLowerCase().includes('safeguard')) ? 'HIGH_SAFEGUARDING' : 'SIMILAR_SIGNALS_14_DAYS';
    const id = uuidv4();
    await query(
      `INSERT INTO escalations (id, company_id, risk_id, escalated_by, escalated_to, reason, status, lifecycle_status, due_by)
       VALUES ($1,$2,$3,$4,$5,$6,'Pending','Open',$7)`,
      [id, company_id, risk_id, escalated_by, target, data.reason, escalationDueBy(trigger)]
    );

    await risksRepo.update(risk_id, company_id, { status: 'Escalated' });
    // Confirmed escalation supersedes any prior recommendation flag.
    await query(
      `UPDATE risks SET escalation_recommended = FALSE, escalation_recommended_at = NULL WHERE id = $1 AND company_id = $2`,
      [risk_id, company_id]
    );
    await risksRepo.addEvent(risk_id, company_id, 'Escalated', `Risk escalated: ${data.reason}`, escalated_by);
    await eventBus.emitEvent(EVENTS.RISK_ESCALATED,
      { risk_id, escalation_id: id, company_id, escalated_by, escalated_to: target },
      { idempotencyKey: `risk-escalated:${id}` });

    return { escalation_id: id, message: 'Risk escalated successfully' };
  }

  // Gap #5 fix: previously this returned risk_events ONLY — the log of things done directly
  // on the risk record post-promotion (status changes, assignment, attachments). It never
  // showed the governance history of the signal(s) that were promoted INTO this risk (RM
  // decisions, monitoring updates, escalations) — the user's explicit requirement is that "the
  // promoted Risk should carry all signal history". governanceCaseService.timeline() already
  // resolves that full case graph (signals → decisions/actions/escalations/monitoring updates)
  // for a risk anchor — merge its entries with risk_events into one chronological array,
  // distinguished by `record` so the frontend can render each kind appropriately. risk_events
  // keeps its own shape (description/created_by_name) for backward compatibility; the merged
  // case entries are normalised onto the same `created_at`/`description`/`created_by_name`
  // fields PLUS the richer `record`/`status`/`link`/`evidence` fields for new rendering.
  async getTimeline(risk_id: string, company_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const riskEvents = (await risksRepo.getTimeline(risk_id, company_id)).map((e: any) => ({
      ...e,
      record: 'Risk Event',
    }));
    let caseEntries: any[] = [];
    try {
      const rows = await governanceCaseService.timeline(company_id, { riskId: risk_id });
      // Risk Events (Promotion/Recurrence/etc.) are also addable directly to the risk id itself
      // via resolve()'s risk-anchored decisions/actions query — de-dupe by (record,id) against
      // what risk_events already carries isn't needed since governanceCaseService never reads
      // risk_events; the two sources are disjoint by construction.
      caseEntries = rows.map((r: any) => ({
        id: r.id,
        created_at: r.at,
        description: r.label,
        created_by_name: r.author || null,
        record: r.record,
        relationship: r.relationship,
        status: r.status,
        link: r.link,
        evidence: r.evidence,
      }));
    } catch {
      // Non-fatal: if the case graph can't be resolved for some reason, the risk's own
      // risk_events timeline still renders rather than the whole endpoint failing.
    }
    return [...riskEvents, ...caseEntries].sort(
      (a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    );
  }

  async getLinkedSignals(risk_id: string, company_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    return risksRepo.getLinkedSignals(risk_id, company_id);
  }

  async getLinkedDecisions(risk_id: string, company_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    return risksRepo.getLinkedDecisions(risk_id, company_id);
  }

  async getCategories(company_id: string) {
    return risksRepo.getCategories(company_id);
  }

  async createCategory(company_id: string, user_id: string, data: { name: string; description?: string; color?: string }) {
    return risksRepo.createCategory(company_id, { ...data, created_by: user_id });
  }

  async getAttachments(risk_id: string, company_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    return risksRepo.getAttachments(risk_id, company_id);
  }

  async addAttachment(risk_id: string, company_id: string, user_id: string, data: { file_name: string; file_url: string; file_type?: string; file_size?: number }) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const attachment = await risksRepo.addAttachment(risk_id, company_id, { ...data, uploaded_by: user_id });
    await risksRepo.addEvent(risk_id, company_id, 'attachment_added', `Attachment added: ${data.file_name}`, user_id);
    return attachment;
  }

  async removeAttachment(risk_id: string, company_id: string, user_id: string, attachment_id: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    await risksRepo.removeAttachment(attachment_id, risk_id, company_id);
    await risksRepo.addEvent(risk_id, company_id, 'attachment_removed', `Attachment removed`, user_id);
  }

  async assignRisk(risk_id: string, company_id: string, user_id: string, assigned_to: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const updated = await risksRepo.assignRisk(risk_id, company_id, assigned_to);
    await risksRepo.addEvent(risk_id, company_id, 'assigned', `Risk assigned`, user_id);
    return updated;
  }

  async getAssignedToMe(company_id: string, user_id: string, page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const filters = { assigned_to: user_id, status: 'open' };
    const [risks, total] = await Promise.all([
      risksRepo.findByCompany(company_id, filters, limit, offset),
      risksRepo.countByCompany(company_id, filters),
    ]);
    return { risks, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async updateStatus(risk_id: string, company_id: string, user_id: string, status: string) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const updated = await risksRepo.updateStatus(risk_id, company_id, status);
    await risksRepo.addEvent(risk_id, company_id, 'status_updated', `Status changed to ${status}`, user_id);
    if (['closed', 'resolved'].includes(status.toLowerCase())) {
      await risksRepo.update(risk_id, company_id, { resolved_at: new Date() });
    }
    return updated;
  }

  // Finding B — evidence-gated closure. A risk closes only with a verdict + rationale;
  // "controls effective" is refused unless a control was actually rated effective, and a
  // 60-day recurrence window is stamped (read by recurrenceWatch.worker).
  // Chapter 6 — the four-question Risk Review, derived from evidence. Closure can NEVER
  // come from task completion alone; it comes from a deliberate review that asks whether
  // the underlying risk has genuinely reduced. Returns the four answers + blockers.
  async closureReview(risk_id: string, company_id: string) {
    // Compatibility endpoint only: delegate to the single canonical governance-state engine.
    // Do not independently recalculate actions/effectiveness/escalations/trajectory here.
    const { canonicalGovernanceStateService } = await import('./canonicalGovernanceState.service');
    const state:any = await canonicalGovernanceStateService.riskState(risk_id, company_id);
    const trajectory:any = state.trajectory || {};
    const evidence:any = trajectory.evidence || {};
    const cp:any = state.effectiveness?.control_position || {};
    const blockers:any[] = state.closure?.blockers || [];
    return {
      questions: {
        actions_complete: Number(state.actions?.open || 0) === 0,
        interventions_effective: cp.current?.overall === 'Effective',
        trajectory_improved: trajectory.direction !== 'Deteriorating',
        no_recurring_signals: Number(evidence.current14DaySignals || 0) === 0,
      },
      detail: {
        actions_open: Number(state.actions?.open || 0),
        actions_total: Number(state.actions?.total || 0),
        effective_controls: Number(cp.current?.effective || 0),
        controls_rated: Number(cp.current?.effective || 0)+Number(cp.current?.partially_effective || 0)+Number(cp.current?.not_effective || 0),
        controls_awaiting_final_review: Number(state.effectiveness?.outstanding || 0),
        current_control_position: cp.current?.overall || 'Not yet reviewed',
        historical_partial_or_failed_controls: Number(cp.historical?.partially_or_not_effective || 0),
        open_escalations: state.escalation?.is_open ? 1 : 0,
        signals_last_14d: Number(evidence.current14DaySignals || 0),
        signals_prior_14d: Number(evidence.previous14DaySignals || 0),
        weighted_burden_last_14d: Number(evidence.current14DayWeight || 0),
        weighted_burden_prior_14d: Number(evidence.previous14DayWeight || 0),
        trajectory_direction: trajectory.direction,
        trajectory_basis: trajectory.basis,
        trajectory_calculation_version: evidence.calculationVersion || 'trajectory-v3',
        evidence_scope: 'canonicalGovernanceStateService + canonical control-position + governance_pulses lineage',
        signal_provenance_rule: 'Only governance_pulses records count as signals.',
      },
      blocking_records: {
        actions: blockers.filter((b:any)=>b.record_type==='ACTION'),
        escalations: blockers.filter((b:any)=>b.record_type==='ESCALATION'),
        effectiveness_reviews: blockers.filter((b:any)=>b.record_type==='EFFECTIVENESS'),
      },
      eligible: !!state.closure?.eligible,
      blockers: blockers.map((b:any)=>b.message),
      contract_version: state.contract_version,
      calculated_at: state.calculated_at,
    };
  }

  async closeRisk(risk_id: string, company_id: string, user_id: string, opts: { verdict: string; reason: string }) {
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) throw new Error('Risk not found');
    const VERDICTS = ['Resolved — controls effective', 'Resolved — no longer applicable', 'Tolerated — risk accepted'];
    const verdict = String(opts?.verdict || '');
    if (!VERDICTS.includes(verdict)) throw new Error('A resolution verdict is required.');
    const reason = String(opts?.reason || '').trim();
    if (!reason) throw new Error('A closure rationale is required.');

    // Chapter 6 — the Risk Review gate. Closure is refused while required actions or a
    // linked escalation are still open, regardless of verdict. Task completion alone can
    // never close a risk; this is a separate, evidence-based governance decision.
    const { canonicalGovernanceStateService } = await import('./canonicalGovernanceState.service');
    const canonical = await canonicalGovernanceStateService.riskState(risk_id, company_id);
    if (!canonical.closure.eligible) {
      throw new Error(`Risk cannot be closed yet: ${canonical.closure.blockers.map((item) => `${item.message} [${item.record_type}:${item.record_id}]`).join(' ')}`);
    }
    if (verdict === 'Resolved — controls effective') {
      const cp:any = (canonical.effectiveness as any).control_position;
      if (!cp || cp.current?.overall !== 'Effective') {
        throw new Error("Cannot close as 'controls effective' — the current canonical linked-control position is not Effective.");
      }
    }
    const updated = await query(
      `UPDATE risks
          SET status = 'Closed', closed_at = NOW(), resolved_at = NOW(),
              resolution_outcome = $1, resolution_reason = $2, resolved_by = $3,
              recurrence_window_until = NOW() + INTERVAL '60 days'
        WHERE id = $4 AND company_id = $5 RETURNING *`,
      [verdict, reason, user_id, risk_id, company_id]
    );
    if (!updated.rows[0]) throw new Error('Risk not found');
    await risksRepo.addEvent(risk_id, company_id, 'risk_closed', `Closed — ${verdict}: ${reason}`, user_id);
    return updated.rows[0];
  }

  // Resolution Effectiveness Rate — of risks closed as Resolved, how many stayed resolved
  // (no reopen inside the recurrence window). The real Well-Led test: did it hold? (Finding B)
  async resolutionEffectivenessRate(company_id: string) {
    // Bug fix (2 Nov 2026, "Resolution Durability" Step 7 validation): `risks.reopened_at` is
    // never written anywhere in the codebase (confirmed by grep and against production — 0
    // rows have it set out of 47 closures) — a risk is never literally reopened on the same
    // row. Recurrence is instead modeled by promoteFromCluster() creating a NEW risk row with
    // `previous_risk_id` pointing back at the closed one (see priorClosedChapter() above).
    // The old `reopened_at IS NULL` test was therefore structurally guaranteed to report 100%
    // durability forever. Production has 3 confirmed recurrences via previous_risk_id against
    // 29 mature closures (~90%, not 100%) — "stayed" now checks for the absence of a recurring
    // risk instead of a column nothing sets.
    const r = await query(
      `SELECT COUNT(*) FILTER (WHERE resolution_outcome LIKE 'Resolved%'
                                AND recurrence_window_until <= NOW())::int AS resolved,
              COUNT(*) FILTER (WHERE resolution_outcome LIKE 'Resolved%'
                                AND recurrence_window_until <= NOW()
                                AND NOT EXISTS (SELECT 1 FROM risks nr WHERE nr.previous_risk_id = risks.id))::int AS stayed,
              COUNT(*) FILTER (WHERE resolution_outcome LIKE 'Resolved%'
                                AND (recurrence_window_until IS NULL OR recurrence_window_until > NOW()))::int AS pending_observation
         FROM risks
        WHERE company_id = $1 AND resolution_outcome IS NOT NULL`,
      [company_id]
    );
    const resolved = Number(r.rows[0]?.resolved || 0);
    const stayed = Number(r.rows[0]?.stayed || 0);
    const pending_observation = Number(r.rows[0]?.pending_observation || 0);
    // Resolution DURABILITY (doctrine §13.1): a rate over a small denominator is misleading, so
    // the numerator, denominator, observation window, pending cases and an evidence-base warning
    // must travel with the number. `resolved` here is the MATURE denominator (60-day window elapsed).
    const MIN_SAMPLE = 5;
    // 30 Oct 2026 spec, Step 7: "A zero denominator must show Not enough eligible records,
    // never 100%." resolved===0 already returns rate: null above (never 100%); this is the
    // exact required label, and recurrence vs no-recurrence vs still-under-observation stay
    // separated as `stayed`/`resolved-stayed`/`pending_observation` rather than one blended rate.
    return {
      resolved, stayed, pending_observation,
      rate: resolved ? Math.round((stayed / resolved) * 100) : null,
      observation_window_days: 60,
      min_sample: MIN_SAMPLE,
      evidence_base: resolved === 0 ? 'none' : resolved < MIN_SAMPLE ? 'limited' : resolved < 15 ? 'moderate' : 'adequate',
      summary: resolved === 0
        ? `Not enough eligible records${pending_observation ? ` — ${pending_observation} closure(s) still under observation` : ''}.`
        : `${stayed} of ${resolved} mature resolved risk(s) show no linked recurrence through the 60-day observation window${pending_observation ? `; ${pending_observation} further closure(s) still under observation` : ''}. Evidence base: ${resolved < MIN_SAMPLE ? 'limited' : resolved < 15 ? 'moderate' : 'adequate'}.`,
    };
  }

  async updateActionStatus(action_id: string, risk_id: string, company_id: string, user_id: string, status: string) {
    const action = await risksRepo.getActionById(action_id, company_id);
    if (!action || action.risk_id !== risk_id) throw new Error('Action not found');

    const updated = await risksRepo.updateAction(action_id, company_id, { status });
    await risksRepo.addEvent(risk_id, company_id, 'action_updated', `Action "${action.title}" status changed to ${status}`, user_id);
    
    if (status === 'Completed') {
      await risksRepo.updateAction(action_id, company_id, { completed_at: new Date() });
    }

    return updated;
  }

  async verifyAction(action_id: string, risk_id: string, company_id: string, user: { id: string; role: string }, data: { notes: string }) {
    const action = await risksRepo.getActionById(action_id, company_id);
    if (!action || action.risk_id !== risk_id) throw new Error('Action not found');

    // [GOVERNANCE] Four-Eyes Principle Section 8.1
    if (action.created_by === user.id) {
      throw new Error('Independent Verification Required: A user cannot verify an action they created themselves (Governance Integrity Rule Section 8.1).');
    }

    const updateData: Record<string, any> = { verification_notes: data.notes };

    if (user.role === 'REGISTERED_MANAGER') {
      updateData.verified_by_rm = user.id;
      updateData.verified_at_rm = new Date();
    } else if (user.role === 'DIRECTOR' || user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') {
      updateData.verified_by_ri = user.id;
      updateData.verified_at_ri = new Date();
    } else {
      throw new Error('Unauthorized: Only Managers or Directors can verify governance actions.');
    }

    const updated = await risksRepo.updateAction(action_id, company_id, updateData);
    await risksRepo.addEvent(risk_id, company_id, 'action_verified', `Action "${action.title}" verified by ${user.role}`, user.id);

    return updated;
  }

  /**
   * Finds the most recent CLOSED risk this pattern descends from, so a recurrence continues the
   * existing story instead of starting a blank one.
   *
   * A closed risk is never deleted — it stays in the register under Closed Oversight with its
   * closure verdict and evidence. Within its recurrence window the watcher simply reopens it
   * (same record). AFTER that window a returning pattern is legitimately a new chapter, and this
   * is what stitches it to the previous one: same tenant, same risk domain, and — where the
   * pattern is about a named person — the same person. Without the person match a domiciliary
   * "medication" recurrence for one client would wrongly inherit another client's history.
   */
  private async priorClosedChapter(company_id: string, risk_domain: string | null, linked_person: string | null) {
    if (!risk_domain || !String(risk_domain).trim()) return null;
    const prior = (await query(
      `SELECT r.id, r.title, r.created_at, r.severity, r.recurrence_count,
              COALESCE(r.closed_at, r.resolved_at) AS closed_on,
              r.resolution_outcome, r.resolution_reason, h.name AS house
         FROM risks r LEFT JOIN houses h ON h.id = r.house_id
        WHERE r.company_id = $1
          AND LOWER(COALESCE(r.status::text, '')) IN ('closed', 'resolved')
          AND LOWER(TRIM(COALESCE(r.risk_domain, ''))) = LOWER(TRIM($2))
          AND ($3::text IS NULL OR COALESCE(r.linked_person, '') = $3)
        ORDER BY COALESCE(r.closed_at, r.resolved_at, r.updated_at) DESC
        LIMIT 1`,
      [company_id, risk_domain, linked_person || null]
    )).rows[0];
    if (!prior) return null;

    // Pull what was actually DONE last time. The point of continuity is not that the risk
    // returned — it is that these controls were signed off as effective and it returned anyway.
    const controls = (await query(
      `SELECT COALESCE(title, description) AS action_description, COALESCE(effectiveness_outcome, effectiveness::text) AS outcome
         FROM risk_actions
        WHERE risk_id = $1
        ORDER BY COALESCE(effectiveness_reviewed_at, completed_at, created_at) ASC
        LIMIT 10`,
      [prior.id]
    )).rows;

    const dt = (d: any) => (d ? new Date(d).toLocaleDateString('en-GB') : '—');
    const lines = [
      `⚠ RECURRENCE — this concern was previously raised and closed. The story continues here.`,
      ``,
      `Previous chapter: "${prior.title}"${prior.house ? ` (${prior.house})` : ''}`,
      `Raised ${dt(prior.created_at)} · Closed ${dt(prior.closed_on)}${prior.severity ? ` · Closed at ${prior.severity}` : ''}`,
      prior.resolution_outcome ? `Closure verdict: ${prior.resolution_outcome}` : null,
      prior.resolution_reason ? `Closure rationale: ${prior.resolution_reason}` : null,
      controls.length ? `` : null,
      controls.length ? `Controls put in place last time:` : null,
      ...controls.map((c: any) => `  • ${c.action_description || 'Control'}${c.outcome ? ` — rated ${c.outcome}` : ' — never rated'}`),
      ``,
      `Those controls did not hold: the same pattern has reached the promotion threshold again.`,
      `This is occurrence ${(Number(prior.recurrence_count) || 0) + 2} of this concern.`,
      ``,
      `─── NEW EVIDENCE ───`,
      ``,
    ].filter((l) => l !== null) as string[];

    return { prior, header: lines.join('\n') };
  }

  async promoteFromCluster(company_id: string, user_id: string, data: {
    cluster_id: string; title: string; severity: string; trajectory: string;
    description: string; house_id: string; category_id: string; likelihood: number; impact: number;
  }) {
    const clusterRes = await query(
      `SELECT id, signal_count, first_signal_date, last_signal_date, risk_domain, linked_person, linked_risk_id,
              scope, house_id, affected_house_ids FROM signal_clusters
       WHERE id = $1 AND company_id = $2`,
      [data.cluster_id, company_id]
    );
    if (clusterRes.rows.length === 0) throw new Error('Source cluster not found');
    const cluster = clusterRes.rows[0];

    // Idempotency: a pattern that has already been promoted must not spawn a second risk.
    // Point the caller at the existing risk instead of silently duplicating it.
    if (cluster.linked_risk_id) {
      throw new Error('This pattern has already been promoted to a risk — open it from "View risk".');
    }

    // 2 Nov 2026 ("Candidate promotion, classification and evidence" §2 "Prevent repeated
    // promotion", "Coordinate candidate and cluster routes"): the check above is a plain
    // SELECT-then-later-UPDATE — a concurrent promoteFromCandidate() call for a candidate
    // sourced from this same cluster (or a second promoteFromCluster retry/double-click) could
    // pass it before either writes. Atomically claim the cluster with a single conditional
    // UPDATE (succeeds only if linked_risk_id is still NULL) before doing any further work; a
    // concurrent claim attempt simply returns 0 rows and is rejected. The sentinel is corrected
    // to the real risk id once created, and reverted to NULL if anything below fails, so a
    // failed promotion never leaves the cluster permanently unclaimable.
    const PROMOTION_CLAIM_SENTINEL = '00000000-0000-0000-0000-000000000001';
    const claim = await query(
      `UPDATE signal_clusters SET linked_risk_id = $1
        WHERE id = $2 AND company_id = $3 AND linked_risk_id IS NULL
        RETURNING id`,
      [PROMOTION_CLAIM_SENTINEL, data.cluster_id, company_id]
    );
    if (claim.rows.length === 0) {
      throw new Error('This pattern has already been promoted to a risk — open it from "View risk".');
    }
    // Bug fix (6 Nov 2026, user-reported duplicate risks): tracks whether this.create() actually
    // succeeded before any LATER step in this method throws. The catch block below used to always
    // revert the cluster's claim to NULL on any failure -- if the risk had already been created by
    // then, that made the cluster promotable again while the already-created risk stayed behind,
    // producing a permanent orphan duplicate on every retry (confirmed live: three identical
    // "Physical Health: Jethro K" risks). A later failure now links the cluster to the risk that
    // WAS created instead of releasing it, so the risk itself is never silently duplicated.
    let createdRisk: any = null;
    try {

    // [GOVERNANCE] Promotion evidentiary floor (Doctrine §9 / correction.md §2.1):
    // a cluster may only be promoted to a formal risk if it has ≥3 linked signals,
    // OR at least one of its signals is Critical. This keeps every risk anchored to
    // a genuine pattern (or a single critical event), never a one-off.
    // EXCEPTION: Safeguarding — a lone safeguarding concern should not have to wait
    // for a pattern; a single signal is promotable (doctrine: safeguarding 1/1).
    const linkCountRes = await query(
      `SELECT historical_evidence_count AS count, qualifying_count, threshold
         FROM canonical_pattern_formation_v WHERE cluster_id = $1`,
      [data.cluster_id]
    );
    // COUNT() returns 0 (not null) when a cluster has no direct risk_signal_links — which
    // is the case for a cross-service (systemic) cluster whose evidence lives on its
    // per-service child clusters. Fall back to the cluster's own signal_count (the figure
    // the RM actually sees) so a genuine cross-service pattern isn't blocked as "0 signals".
    const linkedSignals = Number(linkCountRes.rows[0]?.count) || Number(cluster.signal_count) || 0;
    const qualifyingSignals = process.env.PATTERN_COHERENCE_V3 === 'false'
      ? linkedSignals : Number(linkCountRes.rows[0]?.qualifying_count || 0);
    const promotionThreshold = Number(linkCountRes.rows[0]?.threshold || PROMOTION_THRESHOLD);
    const criticalRes = await query(
      `SELECT 1
         FROM risk_signal_links rsl
         JOIN governance_pulses gp ON gp.id = rsl.pulse_entry_id
        WHERE rsl.cluster_id = $1 AND gp.severity = 'Critical'
        LIMIT 1`,
      [data.cluster_id]
    );
    const hasCritical = criticalRes.rows.length > 0;
    const isSafeguarding = String(cluster.risk_domain || '').toLowerCase().includes('safeguard');
    if (qualifyingSignals < promotionThreshold && !hasCritical && !isSafeguarding) {
      throw new Error(
        `Cluster does not meet the promotion threshold: ${qualifyingSignals} coherent signal(s) ` +
        `from ${linkedSignals} historical signal(s), and no Critical signal. ` +
        `A risk requires at least ${promotionThreshold} related signals in the configured window, or one Critical signal.`
      );
    }

    // Build the governance description from the FULL observation text of the linked
    // signals (attributed + dated), not a fixed template, so the inspector sees what
    // was actually observed.
    let sigRows = (await query(
      `SELECT gp.description, gp.immediate_action, gp.related_person, gp.entry_date, gp.entry_time, gp.severity, h.name AS house
         FROM risk_signal_links rsl JOIN governance_pulses gp ON gp.id = rsl.pulse_entry_id
         LEFT JOIN houses h ON h.id = gp.house_id
        WHERE rsl.cluster_id = $1 ORDER BY gp.entry_date ASC, gp.entry_time ASC`,
      [data.cluster_id]
    )).rows;

    // A systemic (cross-service) cluster has no direct risk_signal_links — its evidence lives
    // on the per-service child clusters. Gather the actual signals by domain across the
    // affected houses so the description lists them in detail (not just "includes N signals").
    if (sigRows.length === 0 && Array.isArray(cluster.affected_house_ids) && cluster.affected_house_ids.length) {
      sigRows = (await query(
        `SELECT gp.description, gp.immediate_action, gp.related_person, gp.entry_date, gp.entry_time, gp.severity, h.name AS house
           FROM governance_pulses gp LEFT JOIN houses h ON h.id = gp.house_id
          WHERE gp.company_id = $1
            AND gp.risk_domain && ARRAY[$2]::text[]
            AND gp.house_id = ANY($3::uuid[])
          ORDER BY gp.entry_date ASC, gp.entry_time ASC
          LIMIT 30`,
        [company_id, cluster.risk_domain, cluster.affected_house_ids]
      )).rows;
    }
    // Each point carries date AND time, and points are blank-line separated so the
    // governance description reads clearly rather than as one crowded block.
    const stamp = (s: any) => {
      const d = s.entry_date ? new Date(s.entry_date).toLocaleDateString('en-GB') : '';
      const t = s.entry_time ? String(s.entry_time).slice(0, 5) : '';
      return [d, t].filter(Boolean).join(' ');
    };
    const composed = sigRows.length
      ? `Promoted from pattern detection — ${sigRows.length} linked signal(s):\n\n` +
        sigRows.map((s: any) => `• ${stamp(s)} (${s.severity || '—'}${s.related_person ? ', ' + s.related_person : ''}${s.house ? ', ' + s.house : ''}): ${s.description || ''}${s.immediate_action ? ` — Immediate action: ${s.immediate_action}` : ''}`).join('\n\n')
      : data.description;

    // Recurrence continuity: if this pattern was closed before, the new risk opens with the
    // previous chapter — verdict, controls and their ratings — above the new evidence, so the
    // register reads as one continuous story rather than an unexplained fresh entry.
    const chapter = await this.priorClosedChapter(company_id, cluster.risk_domain, cluster.linked_person);
    const description = chapter ? `${chapter.header}${composed || data.description}` : (composed || data.description);

    // Make severity, likelihood/impact and the derived risk_score agree from the outset.
    // Previously every promotion hard-coded likelihood=impact=3 (score 9) regardless of the
    // signal severity, and the mobile path hard-coded severity 'Medium' — so a Critical and a
    // Low risk both scored 9. Derive severity from the evidence (a Critical signal wins; else
    // the strongest linked signal), then set likelihood/impact from that severity so the
    // score band matches the badge.
    const sevRank: Record<string, number> = { critical: 4, high: 3, medium: 2, moderate: 2, low: 1 };
    const maxSev = sigRows.reduce((m: number, s: any) => Math.max(m, sevRank[String(s.severity || '').toLowerCase()] || 0), 0);
    const effectiveSeverity = hasCritical ? 'Critical'
      : maxSev >= 3 ? 'High'
      : (data.severity && data.severity !== 'Medium') ? data.severity
      : maxSev === 2 ? 'Medium'
      : (data.severity || 'Medium');
    const li = severityToScore(effectiveSeverity);

    // A systemic (cross-service) pattern spans several services, so its risk belongs to the
    // organisation, not one house — carry house_id = null and mark it strategic. A
    // within-service pattern uses the cluster's own house.
    const affectedIds: string[] = Array.isArray(cluster.affected_house_ids) ? cluster.affected_house_ids : [];
    const isCrossService = cluster.scope === 'cross_service' || affectedIds.length > 1;

    const risk = await this.create(company_id, user_id, {
      ...data,
      house_id: (cluster.house_id ?? (isCrossService ? null : data.house_id) ?? null) as any,
      severity: effectiveSeverity,
      likelihood: li.likelihood,
      impact: li.impact,
      description,
      source_cluster_id: data.cluster_id,
      status: 'Open',
      risk_domain: cluster.risk_domain,
      linked_person: cluster.linked_person,
      // 30 Oct 2026 brief, §4 "Preserve accessible evidence and correct provenance" — video
      // confirmed: Risk Details always showed Source "Manual" even for a cluster/candidate
      // promotion, because create() never stamped metadata.source and the frontend falls back
      // to 'Manual' whenever it's absent (RiskDetail.tsx). Stamp it explicitly here.
      metadata: { source: 'Pattern promotion', source_cluster_id: data.cluster_id },
    });
    createdRisk = risk;

    // Stamp the systemic reach so the register/dashboards read it as a Strategic risk
    // (services_affected_count > 1) themed on its domain, rather than an operational one.
    if (isCrossService) {
      await query(
        `UPDATE risks SET services_affected_count = $1, strategic_theme = COALESCE(strategic_theme, $2)
          WHERE id = $3 AND company_id = $4`,
        [Math.max(2, affectedIds.length), cluster.risk_domain, risk.id, company_id]
      );
    }

    // Update cluster status to 'Escalated' and stamp the promotion (link + time) so
    // the Patterns view can show "Promoted ✓ · View risk" instead of re-offering it.
    await query('UPDATE signal_clusters SET cluster_status = $1, linked_risk_id = $2, promoted_at = NOW() WHERE id = $3',
      ['Escalated', risk.id, data.cluster_id]);

    // Promotion is a relationship mutation, not only a status change. Carry the formal risk id
    // onto every source signal and action while the ids are known and the operation is auditable.
    await query(
      `UPDATE risk_signal_links SET risk_id=$1
        WHERE cluster_id=$2 AND risk_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM risk_signal_links x
                           WHERE x.risk_id=$1 AND x.pulse_entry_id=risk_signal_links.pulse_entry_id)`,
      [risk.id, data.cluster_id]
    );
    await query(
      `UPDATE risk_actions SET risk_id=$1, updated_at=NOW()
        WHERE company_id=$3 AND risk_id IS NULL AND source_cluster_id=$2`,
      [risk.id, data.cluster_id, company_id]
    );
    // Gap #6 fix: an action created off a single signal's governance review (source_pulse_id
    // set, source_cluster_id NULL) before that signal was swept into this cluster never got
    // risk_id backfilled by the cluster-scoped UPDATE above, and silently vanished from the
    // risk's Actions tab post-promotion. Backfill via risk_signal_links (just linked above) so
    // any action tied to one of THIS risk's now-linked signals is carried across too. Only
    // touches rows with risk_id IS NULL so an action already attributed to a different risk is
    // never clobbered.
    await query(
      `UPDATE risk_actions ra SET risk_id = $1, updated_at = NOW()
         FROM risk_signal_links rsl
        WHERE rsl.risk_id = $1 AND rsl.pulse_entry_id = ra.source_pulse_id
          AND ra.company_id = $2 AND ra.risk_id IS NULL`,
      [risk.id, company_id]
    );

    await risksRepo.addEvent(risk.id, company_id, 'Promotion',
      `Promoted from signal pattern${cluster.risk_domain ? ` — ${cluster.risk_domain}` : ''}${cluster.linked_person ? ` (${cluster.linked_person})` : ''}`,
      user_id);

    // Stamp the lineage back to the closed chapter and count the return. recurrence_count is
    // what leadership reads as "closed and came back N times" — the recurrence itself is the
    // governance finding, so it is recorded on the timeline of both chapters.
    if (chapter) {
      const occurrence = (Number(chapter.prior.recurrence_count) || 0) + 1;
      await query(
        `UPDATE risks SET previous_risk_id = $1, recurrence_count = $2 WHERE id = $3 AND company_id = $4`,
        [chapter.prior.id, occurrence, risk.id, company_id]
      );
      const closedOn = chapter.prior.closed_on ? new Date(chapter.prior.closed_on).toLocaleDateString('en-GB') : 'a previous date';
      await risksRepo.addEvent(risk.id, company_id, 'Recurrence',
        `This concern has RETURNED. It was previously closed on ${closedOn}${chapter.prior.resolution_outcome ? ` (${chapter.prior.resolution_outcome})` : ''} and the pattern has since met the promotion threshold again. Prior history and controls carried forward.`,
        user_id);
      await risksRepo.addEvent(chapter.prior.id, company_id, 'Recurrence',
        `The pattern behind this closed risk has recurred and been re-promoted. The story continues on the new risk — closure did not hold.`,
        user_id);
    }

    // Close the loop back to the raw signals: every pulse behind this cluster is now evidence
    // on a formal risk, so mark it Linked — removing it from the daily oversight / governance
    // queues (which exclude Linked). One signal, one live home. (Signal-flow closure.)
    await query(
      `UPDATE governance_pulses gp
          SET review_status = 'Linked', updated_at = NOW()
        FROM risk_signal_links rsl
        WHERE rsl.cluster_id = $1 AND rsl.pulse_entry_id = gp.id
          AND gp.company_id = $2
          AND (gp.review_status IS NULL OR gp.review_status <> 'Closed')`,
      [data.cluster_id, company_id]
    );

    // Seed the risk's cached trajectory from the engine at birth, so the register/reports
    // (which read the cache) match the RM detail (live engine) immediately, not on the next signal.
    try {
      const tr = await trajectoryForRisk(risk.id, data.cluster_id);
      await risksRepo.update(risk.id, company_id, { trajectory: tr.direction });
    } catch { /* best-effort cache seed */ }

    // Authoritative scoring: set the grade from the computed Risk Index (no manual scoring).
    try { await riskMetricsService.recompute(risk.id, company_id); } catch { /* non-fatal */ }

    return risk;
    } catch (e) {
      if (createdRisk) {
        // The risk itself was already created before this failure -- link the cluster to IT
        // rather than releasing the claim, so a retry reopens/continues this same risk instead of
        // creating a second one for the same pattern.
        await query(
          `UPDATE signal_clusters SET linked_risk_id = $1, promoted_at = COALESCE(promoted_at, NOW()) WHERE id = $2 AND company_id = $3 AND linked_risk_id = $4`,
          [createdRisk.id, data.cluster_id, company_id, PROMOTION_CLAIM_SENTINEL]
        ).catch(() => undefined);
      } else {
        // Release the claim so a genuine failure (not a duplicate) never leaves the cluster
        // permanently unpromotable — only revert if still holding our own sentinel (the
        // cluster-status UPDATE above already replaced it with the real risk id on success).
        await query(
          `UPDATE signal_clusters SET linked_risk_id = NULL WHERE id = $1 AND company_id = $2 AND linked_risk_id = $3`,
          [data.cluster_id, company_id, PROMOTION_CLAIM_SENTINEL]
        ).catch(() => undefined);
      }
      throw e;
    }
  }

  async promoteFromCandidate(company_id: string, user_id: string, data: {
    candidate_id: string; title: string; severity: string; trajectory: string;
    description: string; house_id: string; category_id: string; likelihood: number; impact: number;
    reason?: string; cluster_id?: string;
  }) {
    // 2 Nov 2026 ("Candidate promotion, classification and evidence" §2 "Prevent repeated
    // promotion"): the 30 Oct fix added the status/linked_risk_id check below, but as a plain
    // SELECT-then-UPDATE it is still a race — two concurrent requests (double-click, retry
    // storm) can both read "not yet promoted" before either writes. Lock the candidate row with
    // FOR UPDATE inside its own transaction so a second concurrent caller blocks here until the
    // first either commits (and then correctly sees it already promoted) or rolls back (and can
    // retry). The lock is held for the duration of this method via `lockClient` and released by
    // COMMIT/ROLLBACK at the end.
    const lockClient = await getClient();
    await lockClient.query('BEGIN');
    let candidate: any;
    let reopenTargetRisk: any = null;
    try {
      const candidateRes = await lockClient.query(
        `SELECT id, risk_domain, linked_person, cluster_id, status, linked_risk_id, source_signals
         FROM risk_candidates WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [data.candidate_id, company_id]
      );
      if (candidateRes.rows.length === 0) throw new Error('Risk candidate not found');
      candidate = candidateRes.rows[0];
      if (candidate.linked_risk_id) {
        // Bug fix (6 Nov 2026, user-reported): a candidate linked to a risk that has SINCE been
        // CLOSED represents recurrence after closure, not a live double-promotion -- registering
        // it used to be blocked outright ("already promoted"), and the only alternative was a
        // brand-new duplicate risk for the same person/domain even though the RM only wanted to
        // reclassify/reopen the existing one. Reopen and reclassify that same risk instead of
        // creating a second one. A link to a risk that is still OPEN is unchanged: still blocked.
        const lr = (await lockClient.query(`SELECT id, status FROM risks WHERE id = $1 AND company_id = $2 FOR UPDATE`, [candidate.linked_risk_id, company_id])).rows[0];
        if (lr && lr.status !== 'Closed') {
          throw new Error('This candidate has already been promoted to a risk — open it from "View existing risk".');
        }
        reopenTargetRisk = lr || null;
      }
      if (candidate.status === 'Promoted') {
        throw new Error('This candidate is already marked Promoted — reload and reconcile before retrying.');
      }
      // Stale-form protection (2026-11 brief §8): a form opened before this candidate was
      // dismissed elsewhere must not be able to promote it on submit. A genuine promotion of a
      // dismissed candidate requires an explicit reassessment decision first, not a stale click.
      if (candidate.status === 'Dismissed') {
        throw new Error('This candidate was dismissed — it needs a recorded reassessment before it can be promoted. Reload to see its current state.');
      }
      // §2 "Coordinate candidate and cluster routes so the same source cannot create two risks
      // through different entry points": also lock and check the cluster this candidate came
      // from, inside the same transaction — a concurrent promoteFromCluster() call for the same
      // cluster blocks here until this transaction commits or rolls back.
      const clusterId = data.cluster_id || candidate.cluster_id;
      if (clusterId) {
        const clusterRes = await lockClient.query(
          // FOR UPDATE must name the table to lock when the query includes an outer join —
          // Postgres refuses "FOR UPDATE" bare across a LEFT JOIN ("cannot be applied to the
          // nullable side of an outer join"), unconditionally, not just when the joined row is
          // actually null. Only signal_clusters needs locking here. (User-reported, 9 Nov 2026:
          // the error text itself was leaking into the Promote to Risk UI.)
          `SELECT sc.linked_risk_id, r.status AS linked_risk_status FROM signal_clusters sc
             LEFT JOIN risks r ON r.id = sc.linked_risk_id
            WHERE sc.id = $1 AND sc.company_id = $2 FOR UPDATE OF sc`,
          [clusterId, company_id]
        );
        const cr = clusterRes.rows[0];
        // Same relaxation as the candidate's own linked_risk_id above: a pattern linked to a risk
        // that has since closed is recurrence after closure, not a live double-promotion.
        if (cr?.linked_risk_id && cr.linked_risk_status && cr.linked_risk_status !== 'Closed') {
          // Self-heal, don't just block: this candidate's own status/linked_risk_id is stale
          // (e.g. the cluster was linked to a risk through a different candidate, or by a manual
          // data repair) -- left at 'New' it stays stuck on Decisions Due forever, since every
          // future Register attempt hits this same guard. Bring it into line with the cluster's
          // real state in the same locked transaction, so it drops off the queue immediately
          // instead of requiring another fix later. (User-reported, 9 Nov 2026: "jK has
          // registered ... if I try to register again it says risk has been registered but its
          // still on decision due" -- traced to exactly this: risk_candidates still said 'New'
          // for a pattern whose signal_clusters row already pointed at the live risk.)
          await lockClient.query(`UPDATE risk_candidates SET status = 'Promoted', linked_risk_id = $1 WHERE id = $2`, [cr.linked_risk_id, data.candidate_id]);
          await lockClient.query('COMMIT');
          // COMMIT already released the transaction; let the outer catch's ROLLBACK below no-op
          // (no transaction in progress) and release the client exactly once, rather than
          // double-releasing it here.
          throw new Error('This pattern has already been promoted to a risk via another route — open it from "View risk".');
        }
      }
    } catch (e) {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      lockClient.release();
      throw e;
    }
    const sourceCluster = data.cluster_id || candidate.cluster_id || undefined;

    // 30 Oct 2026 brief, §3 "Save and display the reviewed classification" — code confirmed:
    // this forced risk_domain back to the candidate's ORIGINAL auto-detected domain regardless
    // of the category the RM actually selected on the promotion screen, while category_id saved
    // the RM's real choice — the two then disagreed (video evidence: category showed "Mental
    // Health Stability" while the heading/description still read "Physical Health"). Derive the
    // saved domain from the selected category when one was chosen, consistent with category_id;
    // the candidate's original risk_domain remains visible as historical source context in the
    // auto-generated description text (built in RiskPromotion.tsx), never rewritten here.
    let resolvedDomain = candidate.risk_domain;
    if (data.category_id) {
      const cat = await query(`SELECT name FROM risk_categories WHERE id = $1 AND company_id = $2`, [data.category_id, company_id]);
      if (cat.rows[0]?.name) resolvedDomain = cat.rows[0].name;
    }

    // §5 "Transaction, recovery and acceptance" asks for risk creation, classification,
    // evidence links, candidate/cluster linkage and audit events to commit together with a
    // rollback on failure. this.create() calls into risksRepo/eventBus on the shared pool, not
    // this locked connection, so true single-transaction atomicity across all of those would
    // need a wider refactor of create() than this fix attempts — documented here rather than
    // silently claimed. What IS guaranteed: the candidate row stays locked (FOR UPDATE) for the
    // whole operation, so no concurrent caller can observe or act on it mid-promotion, and any
    // failure here rolls back the lock (leaving the candidate exactly as it was, safe to retry)
    // rather than leaving it stuck in a half-promoted state.
    let risk: any;
    let reopened = false;
    try {
      if (reopenTargetRisk) {
        // Reopen and reclassify the SAME risk this candidate's recurrence relates to, rather than
        // creating a duplicate (user-reported 6 Nov 2026: "if I change risk category, its
        // seemingly opening a new risk, it should just alter the category").
        const upd = await lockClient.query(
          `UPDATE risks SET status = 'Open', category_id = COALESCE($1, category_id), risk_domain = $2,
                  closed_at = NULL, updated_at = NOW()
            WHERE id = $3 AND company_id = $4 RETURNING *`,
          [data.category_id || null, resolvedDomain, reopenTargetRisk.id, company_id]
        );
        risk = upd.rows[0];
        if (!risk) throw new Error('The risk this candidate was linked to could not be found to reopen.');
        reopened = true;
      } else {
        risk = await this.create(company_id, user_id, {
          ...data,
          status: 'Open',
          // Provenance: the originating cluster is the risk's source. If the candidate
          // has no cluster (some candidate types), the RM's promotion reason becomes the
          // documented critical-exception provenance — so promotion never silently fails
          // the provenance guard. (RM Bug #5.)
          source_cluster_id: sourceCluster,
          critical_exception_reason: sourceCluster
            ? undefined
            : ((data.reason && data.reason.trim().length >= 10)
                ? data.reason
                : `Promoted from review queue: ${candidate.risk_domain || 'risk candidate'}`),
          risk_domain: resolvedDomain,
          // §4: stamp Source explicitly so RiskDetail.tsx never falls back to "Manual" for a
          // candidate promotion (video-confirmed defect — see promoteFromCluster() above).
          metadata: {
            source: sourceCluster ? 'Candidate promotion (pattern-linked)' : 'Candidate promotion (critical exception)',
            promotion_reason: data.reason, original_candidate_domain: candidate.risk_domain,
          },
          linked_person: candidate.linked_person
        }, lockClient);
      }

      // Candidate status is updated on the SAME locked connection/transaction that holds the
      // FOR UPDATE lock, so it commits (and releases the lock) together with this decision.
      await lockClient.query('UPDATE risk_candidates SET status = $1, linked_risk_id = $2 WHERE id = $3',
        ['Promoted', risk.id, data.candidate_id]);

      // If this candidate came from a cluster, mark that cluster promoted too so the
      // Patterns view reflects it consistently.
      if (sourceCluster) {
        await lockClient.query('UPDATE signal_clusters SET linked_risk_id = $1, promoted_at = NOW() WHERE id = $2 AND linked_risk_id IS NULL',
          [risk.id, sourceCluster]);
      }

      // 30 Oct 2026 brief, §4 "Preserve accessible evidence and correct provenance" — code
      // confirmed: this never carried the candidate's own source_signals into risk_signal_links,
      // unlike the cluster-promotion route (which links every signal behind the cluster). A
      // candidate promoted without a cluster (critical-exception path) left its evidence signals
      // with no link to the new risk at all — individually unreachable from it.
      if (Array.isArray(candidate.source_signals) && candidate.source_signals.length) {
        // 27 Nov 2026 fix (QA-reported, confirmed live: "duplicate key value violates unique
        // constraint idx_risk_signal_links_cluster_pulse"): the pattern worker already links
        // every qualifying signal to its cluster the moment it's evaluated (pattern.worker.ts),
        // so for any pattern-linked candidate every one of these pulses is ALREADY in
        // risk_signal_links with this exact (cluster_id, pulse_entry_id) pair -- that pair has
        // its own partial unique index (migration 032), separate from (risk_id, pulse_entry_id).
        // The NOT EXISTS guard below only ever checked the latter, so inserting a second row for
        // the same (cluster_id, pulse_entry_id) always violated the former. Backfill risk_id onto
        // the existing cluster-linked row instead of inserting a duplicate; only a genuinely new
        // pulse (e.g. a critical-exception candidate with no cluster) gets a fresh INSERT.
        await lockClient.query(
          `UPDATE risk_signal_links SET risk_id = $1
            WHERE cluster_id = $2 AND pulse_entry_id = ANY($3::uuid[]) AND risk_id IS NULL`,
          [risk.id, sourceCluster || null, candidate.source_signals]
        );
        await lockClient.query(
          `INSERT INTO risk_signal_links (id, risk_id, cluster_id, pulse_entry_id, linked_by, linked_at)
           SELECT gen_random_uuid(), $1, $2, s.id, $3, NOW()
             FROM unnest($4::uuid[]) AS s(id)
            WHERE NOT EXISTS (
              SELECT 1 FROM risk_signal_links x WHERE x.risk_id = $1 AND x.pulse_entry_id = s.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM risk_signal_links x WHERE x.cluster_id = $2 AND x.pulse_entry_id = s.id
            )`,
          [risk.id, sourceCluster || null, user_id, candidate.source_signals]
        );
        await lockClient.query(
          `UPDATE governance_pulses SET review_status = 'Linked', updated_at = NOW()
            WHERE id = ANY($1::uuid[]) AND company_id = $2 AND (review_status IS NULL OR review_status <> 'Closed')`,
          [candidate.source_signals, company_id]
        );
      }

      // Gap #6 fix (same as promoteFromCluster): carry risk_id onto any risk_actions created
      // directly off one of this candidate's source signals (source_pulse_id set) that hasn't
      // already been attributed to a different risk.
      await lockClient.query(
        `UPDATE risk_actions ra SET risk_id = $1, updated_at = NOW()
           FROM risk_signal_links rsl
          WHERE rsl.risk_id = $1 AND rsl.pulse_entry_id = ra.source_pulse_id
            AND ra.company_id = $2 AND ra.risk_id IS NULL`,
        [risk.id, company_id]
      );

      await lockClient.query('COMMIT');
    } catch (e) {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      lockClient.release();
    }

    await risksRepo.addEvent(
      risk.id, company_id, reopened ? 'Reopened' : 'Promotion',
      reopened
        ? `Reopened and reclassified from Risk Candidate ${data.candidate_id} (recurrence after closure). Reason: ${data.reason}`
        : `Promoted from Risk Candidate ${data.candidate_id}. Reason: ${data.reason}`,
      user_id
    );

    return risk;
  }

  // [GOVERNANCE] Single-signal promotion. The normal route is Signal → Pattern → Risk
  // (a cluster of ≥3, or one Critical). But a lone High/Critical/Safeguarding signal
  // should not have to wait for a pattern — that delay is clinically wrong. This is the
  // documented "critical exception" path: the single serious signal becomes the risk's
  // provenance AND its first evidence. A low/moderate one-off is rejected here and must
  // go through its cluster.
  async promoteFromSignal(company_id: string, user_id: string, data: {
    source_pulse_id: string; title?: string; description?: string; severity?: string;
    trajectory?: string; category_id?: string; likelihood?: number; impact?: number; reason?: string;
  }) {
    if (!data.source_pulse_id) throw new Error('source_pulse_id is required');

    const sigRes = await query(
      `SELECT id, house_id, severity, signal_type, risk_domain, related_person, service_user_id,
              description, immediate_action
         FROM governance_pulses
        WHERE id = $1 AND company_id = $2`,
      [data.source_pulse_id, company_id]
    );
    if (sigRes.rows.length === 0) throw new Error('Source signal not found');
    const sig = sigRes.rows[0];

    // P1 correction (23 Oct 2026 developer corrections): "Conflicting promotion rules... Repeated
    // requests ... create no duplicate risks." Unlike promoteFromCluster (which checks
    // signal_clusters.linked_risk_id before creating), this route had no existing-risk check at
    // all -- a double-click or retry created a second risk from the same signal. Mirrors
    // promoteFromCluster's idempotency: if this signal is already linked to an active risk,
    // return that risk instead of creating another.
    const already = await query(
      `SELECT r.* FROM risk_signal_links rsl
         JOIN risks r ON r.id = rsl.risk_id AND r.company_id = $2
        WHERE rsl.pulse_entry_id = $1 AND r.status NOT IN ('Closed', 'Resolved')
        ORDER BY rsl.linked_at ASC LIMIT 1`,
      [data.source_pulse_id, company_id]
    );
    if (already.rows[0]) return already.rows[0];

    // Eligibility is deliberately narrow: only a CRITICAL signal, or a Safeguarding concern
    // (which cannot wait for a pattern), may bypass the pattern route. A single HIGH signal is
    // NOT enough — it must build toward its cluster first; otherwise every High becomes a
    // trajectory-less risk (register noise) that distorts every downstream metric.
    const severity = String(sig.severity || '').toLowerCase();
    const domainStr = (Array.isArray(sig.risk_domain) ? sig.risk_domain.join(' ') : String(sig.risk_domain || '')).toLowerCase();
    const isSafeguarding = domainStr.includes('safeguard') || String(sig.signal_type || '').toLowerCase().includes('safeguard');
    const isCritical = severity === 'critical';
    if (!isCritical && !isSafeguarding) {
      throw new Error(
        'This signal is not eligible for direct promotion. Only a Critical signal, or a Safeguarding concern, ' +
        'may become a risk on its own — a High signal (and everything else) must build toward a pattern (cluster) first.'
      );
    }

    const domain = Array.isArray(sig.risk_domain) ? (sig.risk_domain[0] || null) : (sig.risk_domain || null);
    const provenance = (data.reason && data.reason.trim().length >= 10)
      ? data.reason.trim()
      : `Single-signal promotion (${isSafeguarding ? 'safeguarding 1/1' : `${sig.severity} severity`}): ${String(sig.description || '').slice(0, 600)}`;

    const effectiveSeverity = data.severity || sig.severity || 'High';
    const li = severityToScore(effectiveSeverity);
    const risk = await this.create(company_id, user_id, {
      house_id: sig.house_id,
      title: data.title || `Risk: ${domain || sig.signal_type || 'Signal'}${sig.related_person ? ' — ' + sig.related_person : ''}`,
      description: data.description || sig.description,
      severity: effectiveSeverity,
      trajectory: data.trajectory || 'Stable',
      category_id: data.category_id,
      // Score follows severity (5×5 matrix) unless the caller supplied explicit figures.
      likelihood: data.likelihood ?? li.likelihood,
      impact: data.impact ?? li.impact,
      status: 'Open',
      risk_domain: domain || undefined,
      linked_person: sig.related_person || undefined,
      // No cluster — the serious single signal is the documented critical exception.
      critical_exception_reason: provenance,
      metadata: { source_pulse_id: sig.id, immediate_action: sig.immediate_action },
    });
    // P1 correction (23 Oct developer corrections, "Incomplete ongoing risk updates"): a
    // directly-promoted risk had no stable person key, so nothing could later match new signals
    // to it as ongoing evidence (unlike a cluster-linked risk, which keeps absorbing evidence
    // automatically). risksRepo.create() doesn't carry service_user_id through its generic
    // insert, so set it directly here rather than widen that shared insert for one caller.
    if (sig.service_user_id) {
      await query(`UPDATE risks SET service_user_id = $1 WHERE id = $2`, [sig.service_user_id, risk.id]);
      risk.service_user_id = sig.service_user_id;
    }

    // Carry the originating signal across as the risk's first evidence.
    await query(
      `INSERT INTO risk_signal_links (id, risk_id, pulse_entry_id, linked_by, link_note)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [uuidv4(), risk.id, sig.id, user_id, 'Originating signal — promoted directly to risk']
    );
    await query(`UPDATE governance_pulses SET review_status = 'Linked', updated_at = NOW() WHERE id = $1`, [sig.id]);
    // Gap #6 fix: carry risk_id onto any risk_action already created off this signal's own
    // governance review before this direct promotion (source_pulse_id = sig.id, risk_id NULL).
    await query(
      `UPDATE risk_actions SET risk_id = $1, updated_at = NOW()
        WHERE company_id = $2 AND source_pulse_id = $3 AND risk_id IS NULL`,
      [risk.id, company_id, sig.id]
    );
    await risksRepo.addEvent(risk.id, company_id, 'Promotion', `Promoted directly from signal ${sig.id} (${isSafeguarding ? 'safeguarding 1/1' : sig.severity})`, user_id);

    return risk;
  }

  async dismissCandidate(company_id: string, user_id: string, candidate_id: string, reason: string) {
    // Locked the same way as promote() (FOR UPDATE on the candidate row, same transaction as the
    // status write) so a concurrent promote/dismiss pair on the same candidate serializes instead
    // of racing — neither can silently overwrite the other's outcome.
    const lockClient = await getClient();
    await lockClient.query('BEGIN');
    let clusterId: string | null;
    try {
      const candidateRes = await lockClient.query(
        // FOR UPDATE must name the table to lock across an outer join -- bare FOR UPDATE here
        // threw "cannot be applied to the nullable side of an outer join" on every call,
        // regardless of whether linked_risk_id was actually set, leaking the Postgres error text
        // into the Dismiss/Promote UI (user-reported, 9 Nov 2026). Only risk_candidates needs
        // locking here.
        `SELECT rc.id, rc.cluster_id, rc.status, rc.linked_risk_id, r.status AS linked_risk_status
           FROM risk_candidates rc
           LEFT JOIN risks r ON r.id = rc.linked_risk_id
          WHERE rc.id = $1 AND rc.company_id = $2 FOR UPDATE OF rc`,
        [candidate_id, company_id]
      );
      if (candidateRes.rows.length === 0) throw new Error('Risk candidate not found');
      const candidate = candidateRes.rows[0];
      // Bug fix (6 Nov 2026, user-reported): a candidate whose linked_risk_id points at a risk
      // that has SINCE been closed is stale, historical linkage, not a live promotion -- blocking
      // its dismissal left it permanently stuck (can't Register -- already linked; can't Dismiss
      // -- "already promoted"). Only an actual Promoted status, or a link to a still-OPEN risk, is
      // a genuine promotion that must not be dismissed.
      const linkedRiskStillOpen = candidate.linked_risk_id && candidate.linked_risk_status && candidate.linked_risk_status !== 'Closed';
      if (linkedRiskStillOpen || candidate.status === 'Promoted') {
        throw new Error('This candidate has already been promoted to a risk and can no longer be dismissed.');
      }
      clusterId = candidate.cluster_id;

      await lockClient.query(
        `UPDATE risk_candidates
         SET status = 'Dismissed', dismissal_reason = $1, dismissed_by = $2, dismissed_at = NOW()
         WHERE id = $3`,
        [reason, user_id, candidate_id]
      );

      // Field report (11 Dec 2026): a cluster's linked risk_candidate is a 1:1 shadow of the
      // same underlying concern (uq_risk_candidates_cluster_id), but dismissing the candidate
      // here never touched signal_clusters itself -- so a Confirmed/Escalated cluster kept
      // showing on the RM's decision board with "Review for promotion" still live, even though
      // the RM had already dismissed it moments earlier through this exact screen. Close the
      // cluster in the same transaction so the two can't drift apart again.
      if (clusterId) {
        await lockClient.query(
          `UPDATE signal_clusters
              SET cluster_status = 'Resolved', review_outcome = 'Close',
                  closure_reason = COALESCE(closure_reason, $1), closed_at = COALESCE(closed_at, NOW()),
                  closed_by = COALESCE(closed_by, $2), last_reviewed_at = NOW(), last_reviewed_by = $2,
                  updated_at = NOW()
            WHERE id = $3 AND company_id = $4 AND cluster_status <> 'Resolved'`,
          [reason, user_id, clusterId, company_id]
        );
      }

      // Record the decision on the underlying signals: reviewed and deliberately NOT promoted.
      // They move off the live decision queues (which exclude Reviewed) but are NOT hard-closed —
      // they remain in history and can still contribute to a future pattern. Only touch signals
      // still 'New' so we never overwrite a Linked/Closed state. (Signal-flow closure.)
      if (clusterId) {
        // Bug fix (6 Nov 2026, user-reported): this marked every linked signal 'Reviewed' with
        // reviewed_by/reviewed_at left NULL -- the signal showed as "ACTIONED" in the UI with no
        // one attached to the decision and no audit trail of who dismissed it or why. Attribute it
        // to the user dismissing the candidate, same as every other decision path in this file.
        const touched = await lockClient.query(
          `UPDATE governance_pulses gp
              SET review_status = 'Reviewed', reviewed_by = COALESCE(gp.reviewed_by, $3),
                  reviewed_at = COALESCE(gp.reviewed_at, NOW()), updated_at = NOW()
            FROM risk_signal_links rsl
            WHERE rsl.cluster_id = $1 AND rsl.pulse_entry_id = gp.id
              AND gp.company_id = $2
              AND (gp.review_status IS NULL OR gp.review_status = 'New')
            RETURNING gp.id, gp.house_id, gp.description`,
          [clusterId, company_id, user_id]
        );
        // Bug fix (6 Nov 2026, user-reported: "recent work still not there"): dismissal never
        // created a governance_reviews row at all, so a dismissed signal could never appear in
        // Decision History no matter what -- it had the appearance of a decision with none of the
        // substance. Record one per affected signal, same shape every other decision leaves behind.
        for (const row of touched.rows) {
          await lockClient.query(
            `INSERT INTO governance_reviews (
               company_id, service_id, pulse_entry_id, cluster_id, review_type, reviewed_by,
               what_is_happening, decision, decision_rationale, decision_status
             ) VALUES ($1,$2,$3,$4,'RM_REVIEW',$5,$6,'Close Signal',$7,'Closed')`,
            [company_id, row.house_id, row.id, clusterId, user_id, row.description || 'Signal reviewed as part of a dismissed risk candidate.', reason]
          );
        }
      }
      await lockClient.query('COMMIT');
    } catch (e) {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      lockClient.release();
    }
  }

  private async checkAutoEscalation(risk: any) {
    // Rule 1: High/Critical severity.
    // [GOVERNANCE] Do NOT auto-escalate (and thereby lock) a fresh risk — escalation
    // is the RM's decision. We *flag* a recommendation and notify; the RM confirms by
    // calling escalate(). This preserves "RM completes the risk form / RM decides".
    if (risk.severity === 'High' || risk.severity === 'Critical') {
        await this.recommendEscalation(risk, `Automated recommendation: ${String(risk.severity).toUpperCase()} severity risk — review for escalation.`);
    }

    // Rule 2: Open > 14 days (Defensible Governance). A risk left open this long has
    // had time to be shaped, so the time-based rule does escalate automatically.
    const createdAt = new Date(risk.created_at);
    const now = new Date();
    const diffDays = Math.ceil((now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays > 14 && risk.status === 'Open') {
        await this.triggerEscalation(risk, `Defensible Governance Rule: Risk open for more than 14 days without resolution.`);
    }
  }

  /**
   * [GOVERNANCE] Non-blocking escalation recommendation. Sets a flag on the risk and
   * notifies the Director/RM, but leaves the risk Open and editable. The RM turns this
   * into a real escalation (which locks the record) by calling escalate().
   */
  private async recommendEscalation(risk: any, reason: string) {
    // Already escalated or already flagged — nothing to do.
    if (String(risk.status || '').toLowerCase() === 'escalated' || risk.escalation_recommended) return;

    await query(
      `UPDATE risks
          SET escalation_recommended = TRUE,
              escalation_recommended_reason = $2,
              escalation_recommended_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [risk.id, reason]
    );
    await risksRepo.addEvent(risk.id, risk.company_id, 'escalation_recommended', reason, risk.created_by);

    // Best-effort notify the first Director (fallback Admin) so the recommendation surfaces.
    try {
      const targetRes = await query(
        `SELECT id FROM users
          WHERE company_id = $1 AND role IN ('DIRECTOR', 'ADMIN', 'SUPER_ADMIN')
          ORDER BY CASE role WHEN 'DIRECTOR' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END
          LIMIT 1`,
        [risk.company_id]
      );
      const targetId = targetRes.rows[0]?.id;
      if (targetId) {
        await notificationsService.create({
          company_id: risk.company_id,
          user_id: targetId,
          type: 'escalation_recommended',
          title: 'Escalation recommended',
          body: `${risk.title || 'A risk'} — ${reason}`,
          link: `/risk-register/${risk.id}`,
        });
      }
    } catch {
      // Notification is best-effort; do not block risk creation.
    }
  }

  private async triggerEscalation(risk: any, reason: string) {
    // Check if already escalated
    const existing = await query(
      "SELECT id FROM canonical_escalation_state_v WHERE risk_id = $1 AND status = 'Pending'",
      [risk.id]
    );
    if (existing.rows.length > 0) return;

    // Find the first Director of the company
    const directorRes = await query(
      "SELECT id FROM users WHERE company_id = $1 AND role = 'DIRECTOR' LIMIT 1",
      [risk.company_id]
    );
    
    // Fallback to Admin or Creator if no Director exists
    let escalated_to = directorRes.rows[0]?.id;
    if (!escalated_to) {
        const adminRes = await query(
            "SELECT id FROM users WHERE company_id = $1 AND role IN ('ADMIN', 'SUPER_ADMIN') LIMIT 1",
            [risk.company_id]
        );
        escalated_to = adminRes.rows[0]?.id || risk.created_by;
    }

    await this.escalate(risk.id, risk.company_id, risk.created_by, {
      escalated_to,
      reason
    });
  }

  async updateTrajectoryFromActions(risk_id: string, company_id: string) {
    // SSOT (Finding K): the stored risks.trajectory is only ever a CACHE of the one computed
    // engine (trajectory.service), which reads effectiveness_outcome (canonical, migration 096)
    // plus the signal series. So the register / reports / oversight (stored column) can never
    // diverge from the RM detail / rm5 (live engine). The old two-rating heuristic that read the
    // legacy `effectiveness` enum only — and produced the split-brain — is gone.
    const risk = await risksRepo.findById(risk_id, company_id);
    if (!risk) return;

    const tr = await trajectoryForRisk(risk_id, (risk as any).source_cluster_id);
    await risksRepo.update(risk_id, company_id, { trajectory: tr.direction });
    await risksRepo.addEvent(
      risk_id, company_id, 'trajectory_auto_update',
      `Trajectory recalculated to ${tr.direction}. Signal movement is derived only from genuine linked governance_pulses; control effectiveness is supporting evidence. ${tr.basis}`,
      risk.created_by
    );

    // Control effectiveness feeds C in the Risk Index — recompute the authoritative grade too.
    try { await riskMetricsService.recompute(risk_id, company_id); } catch { /* non-fatal */ }

    // Separate safeguard (unchanged intent): two consecutive ineffective control ratings is a
    // governance concern in its own right, regardless of the netted direction. Reads the
    // canonical effectiveness_outcome, falling back to the legacy enum.
    const recent = await query(
      `SELECT COALESCE(effectiveness_outcome, effectiveness::text) AS outcome
         FROM risk_actions
        WHERE risk_id = $1 AND company_id = $2 AND status = 'Completed'
          AND (effectiveness_outcome IS NOT NULL OR effectiveness IS NOT NULL)
        ORDER BY COALESCE(effectiveness_reviewed_at, completed_at, created_at) DESC
        LIMIT 2`,
      [risk_id, company_id]
    );
    const isIneffective = (o: string) => {
      const v = String(o || '').toLowerCase();
      return v.includes('not effective') || v === 'ineffective';
    };
    if (recent.rows.length === 2 && recent.rows.every((r: any) => isIneffective(r.outcome))) {
      const note = 'Critical Governance Concern: Two consecutive ineffective control actions detected.';
      await risksRepo.addEvent(risk_id, company_id, 'governance_concern', note, risk.created_by);
      await eventBus.emitEvent(EVENTS.GOVERNANCE_CONCERN, { risk_id, company_id, note });
    }
    // Return the authoritative trajectory so callers (e.g. RM action review) can surface the
    // engine's direction instead of computing their own.
    return tr;
  }

  /**
   * Governance Oversight Register summary: banner counts + the four oversight
   * buckets (Emerging / Active / Strategic / Closed). Reuses existing risk,
   * cluster, candidate and action data — no new tables.
   */
  async getOversightSummary(company_id: string, houseIds?: string[]) {
    // Make every due date actionable before reading the register. The database unique index
    // ensures repeated refreshes cannot create duplicate open review obligations.
    await riskReviewObligationsService.syncDue(company_id);
    const hasHouseFilter = Array.isArray(houseIds) && houseIds.length > 0;
    // Scoped roles (RM/TL) see their own sites' risks PLUS strategic / cross-service risks,
    // which have house_id = null — those belong to every service the RM governs, so they must
    // surface on the register (and be actionable), not vanish because they have no single house.
    const houseClause = hasHouseFilter ? ' AND (r.house_id = ANY($2::uuid[]) OR r.house_id IS NULL)' : '';
    const params: unknown[] = hasHouseFilter ? [company_id, houseIds] : [company_id];

    const risksRes = await query(
      `SELECT r.id, r.title, r.strategic_theme, r.source_cluster_id, r.trajectory, r.trend, r.status, r.canonical_status, r.is_active, r.is_closed, r.needs_review, r.review_overdue, r.review_due_at, r.severity,
              r.impact_rating, r.risk_index,
              COALESCE(r.services_affected_count, 1) AS services_affected_count,
              r.last_governance_review_at, r.review_due_date, r.next_review_date, r.house_id,
              r.closed_at, r.updated_at,
              -- Next review tracks the next open action's due date (the concrete thing that
              -- moves the risk forward), falling back to any explicit review date.
              LEAST(
                (SELECT MIN(ra.due_date) FROM canonical_action_state_v ra
                   WHERE (ra.risk_id = r.id OR (r.source_cluster_id IS NOT NULL AND ra.source_cluster_id=r.source_cluster_id))
                     AND ra.due_date IS NOT NULL AND ra.is_open),
                (SELECT MIN(gro.due_at)::date FROM canonical_review_obligation_state_v gro
                   WHERE gro.company_id=r.company_id AND gro.source_risk_id=r.id AND gro.is_actionable)
              ) AS next_action_date,
              h.name AS service_name,
              (SELECT COUNT(DISTINCT rsl.pulse_entry_id) FROM risk_signal_links rsl
                 WHERE rsl.risk_id = r.id OR (r.source_cluster_id IS NOT NULL AND rsl.cluster_id=r.source_cluster_id)) AS evidence_count,
              (SELECT COUNT(DISTINCT ra.id) FROM canonical_action_state_v ra
                 WHERE ra.risk_id = r.id OR (r.source_cluster_id IS NOT NULL AND ra.source_cluster_id=r.source_cluster_id)) AS controls_count,
              (SELECT ra.effectiveness_outcome FROM canonical_action_state_v ra
                 WHERE ra.risk_id = r.id AND ra.effectiveness_outcome IS NOT NULL
                 ORDER BY ra.effectiveness_reviewed_at DESC NULLS LAST LIMIT 1) AS latest_effectiveness,
              CASE
                WHEN r.canonical_status='UNDER_REVIEW' THEN 'UNDER_REVIEW'
                WHEN r.review_overdue THEN 'OVERDUE'
                WHEN r.needs_review THEN 'DUE'
                ELSE 'NOT_DUE'
              END AS review_state,
              u.first_name || ' ' || u.last_name AS owner_name, u.role AS owner_role
         FROM canonical_risk_state_v r
         LEFT JOIN houses h ON h.id = r.house_id
         LEFT JOIN users u ON u.id = r.assigned_to
        WHERE r.company_id = $1${houseClause}
        ORDER BY r.created_at DESC`,
      params
    );

    const positionOf = (r: any): string => {
      if (r.canonical_status === 'ESCALATED') return 'Escalating';
      const t = (r.trajectory || r.trend || 'Stable').toString().toLowerCase();
      if (t.includes('critical')) return 'Critical';
      if (t.includes('deteriorat') || t.includes('escalat') || t.includes('worsen')) return 'Escalating';
      if (t.includes('improv')) return 'Improving';
      return 'Stable';
    };

    const shape = (r: any) => ({
      id: r.id,
      concern: r.strategic_theme || r.title,
      type: (Number(r.services_affected_count) > 1 || r.strategic_theme || !r.house_id) ? 'Strategic' : 'Operational',
      position: positionOf(r),
      trajectory: r.trajectory || r.trend || 'Stable',
      trajectoryBasis: r.trajectory_basis || null,
      trajectoryVersion: r.trajectory_version || null,
      severity: r.severity,
      impact: r.impact_rating || null,
      riskIndex: r.risk_index ?? null,
      evidence: Number(r.evidence_count) || 0,
      controls: Number(r.controls_count) || 0,
      effectiveness: r.latest_effectiveness || 'Not yet reviewed',
      owner: r.owner_name?.trim() || r.owner_role || 'Unassigned',
      service: r.service_name || '—',
      // 26 Oct developer requirements, "Services Overview": the register had no house id on each
      // row, so a drill-down link like /risk-register?house=<id> had nothing to filter against and
      // silently showed the whole unfiltered list.
      house_id: r.house_id || null,
      reviewDate: r.review_due_at || r.next_review_date || r.review_due_date || null,
      nextReview: r.next_action_date || r.next_review_date || r.review_due_date || null,
      lastUpdated: r.updated_at || null,
      closed_at: r.closed_at || null,
      closed_by: null,
      awaitingReview: ['DUE','OVERDUE','UNDER_REVIEW'].includes(r.review_state),
      reviewState: r.review_state || 'NOT_DUE',
    });

    // Read the authoritative rolling calculation now. Stored trajectory is a cache only and may
    // age even when no new write occurs.
    const hydratedRisks = await Promise.all(risksRes.rows.map(async (r: any) => {
      try {
        const tr = await trajectoryForRisk(r.id, r.source_cluster_id);
        return { ...r, trajectory: tr.direction, trajectory_basis: tr.basis, trajectory_version: tr.evidence?.calculationVersion };
      } catch { return r; }
    }));
    const all = hydratedRisks.map(shape);
    const open = hydratedRisks.filter(r => r.is_active);
    // Strategic = genuinely cross-service (>1 service) OR carries an explicit strategic theme. A
    // missing house link on its own does NOT make a risk strategic — many single-service risks are
    // promoted without a house_id, and treating those as strategic emptied Active Oversight even
    // while open operational risks existed. Org-wide/systemic risks should carry a strategic_theme
    // (or a services-affected count > 1) to sit under Strategic.
    const isStrategic = (r: any) => Number(r.services_affected_count) > 1 || !!r.strategic_theme;
    const active = open.filter(r => !isStrategic(r)).map(shape);
    const strategic = open.filter(isStrategic).map(shape);
    const closed = hydratedRisks.filter(r => r.is_closed).map(shape);

    // Emerging concerns = unpromoted signal clusters + new risk candidates.
    const clustersRes = await query(
      `SELECT id, cluster_label, risk_domain, signal_count, trajectory, house_id
         FROM signal_clusters
        WHERE company_id = $1 AND linked_risk_id IS NULL
              AND cluster_status <> 'Resolved'${hasHouseFilter ? ' AND house_id = ANY($2::uuid[])' : ''}
        ORDER BY signal_count DESC NULLS LAST`,
      params
    );
    const candidatesRes = await query(
      `SELECT id, risk_domain, candidate_type, house_id, cluster_id
         FROM risk_candidates
        WHERE company_id = $1 AND status = 'New'${hasHouseFilter ? ' AND house_id = ANY($2::uuid[])' : ''}`,
      params
    );
    const emergingClusters = await Promise.all(clustersRes.rows.map(async (c: any) => {
      const tr = await trajectoryForCluster(c.id).catch(() => null);
      return {
        id: c.id, source: 'cluster',
        concern: c.cluster_label || c.risk_domain || 'Emerging cluster',
        type: 'Emerging', position: tr?.direction || c.trajectory || 'Stable',
        trajectory: tr?.direction || c.trajectory || 'Stable', trajectoryBasis: tr?.basis || null,
        evidence: Number(c.signal_count) || 0,
        service: null,
      };
    }));
    const emergingCandidates = await Promise.all(candidatesRes.rows.map(async (c: any) => {
      const tr = c.cluster_id ? await trajectoryForCluster(c.cluster_id).catch(() => null) : null;
      return {
        id: c.id, source: 'candidate',
        concern: c.risk_domain || 'Risk candidate',
        type: 'Emerging', position: tr?.direction || 'Stable',
        trajectory: tr?.direction || 'Stable', trajectoryBasis: tr?.basis || null, evidence: 0, service: null,
      };
    }));
    const emerging = [...emergingClusters, ...emergingCandidates];

    // Banner
    const counts = { escalating: 0, stable: 0, improving: 0, critical: 0 };
    for (const r of [...active, ...strategic]) {
      if (r.position === 'Escalating') counts.escalating++;
      else if (r.position === 'Improving') counts.improving++;
      else if (r.position === 'Critical') counts.critical++;
      else counts.stable++;
    }
    const cfRes = await query(
      `SELECT COUNT(DISTINCT source_key) FROM canonical_control_failures ccf
        WHERE ccf.company_id = $1${hasHouseFilter ? ' AND (ccf.service_id = ANY($2::uuid[]) OR ccf.service_id IS NULL)' : ''}`,
      params
    );
    const lastReviewRes = await query(
      `SELECT MAX(last_governance_review_at) AS last FROM risks WHERE company_id = $1${hasHouseFilter ? ' AND house_id = ANY($2::uuid[])' : ''}`,
      params
    );

    return {
      banner: {
        activeOversight: active.length + strategic.length,
        ...counts,
        controlFailures: Number(cfRes.rows[0]?.count) || 0,
        lastReviewAt: lastReviewRes.rows[0]?.last || null,
      },
      emerging,
      active,
      strategic,
      closed,
      all,
    };
  }
}

export const risksService = new RisksService();
