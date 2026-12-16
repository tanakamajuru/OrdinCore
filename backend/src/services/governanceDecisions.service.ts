import { getClient, query } from '../config/database';
import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { emitToCompany } from '../websocket/socket.server';
import { canonicalGovernanceActionService } from './canonicalGovernanceAction.service';
import { escalationLifecycleService } from './escalationLifecycle.service';
import { risksService } from './risks.service';

/**
 * The Daily Governance Review is the engine that generates management work. A Governance
 * Decision is a leadership decision recorded during the review; when it is to act, it
 * creates the linked downstream record (task / escalation / risk / closure review) with
 * full lineage — never a second task system, never just a status label.
 *
 * §2 (Completion Guide): Daily Governance decisions and standalone decisions run through
 * ONE executor — `executeInTx` — so both behave identically and idempotently. A decision
 * is never "completed" unless its required downstream record was created in the same
 * transaction.
 */

export type GovernanceDecisionType =
  | 'Monitor' | 'Create Action' | 'Create Pattern' | 'Link to Pattern' | 'Escalate' | 'Promote to Risk'
  | 'Close' | 'Close Signal' | 'Request Risk Closure' | 'Reopen';

export type DecisionInput = {
  company_id: string;
  user_id: string;
  daily_governance_log_id?: string | null;
  house_id?: string | null;
  pulse_entry_id?: string | null;
  cluster_id?: string | null;
  risk_id?: string | null;
  escalation_id?: string | null;
  what_is_happening: string;
  decision: GovernanceDecisionType;
  owner_id?: string | null;
  due_at?: string | null;
  intended_outcome?: string | null;
  review_requirement?: 'COMPLETION_ONLY' | 'EFFECTIVENESS_REQUIRED';
  /** Create Action, effectiveness-required only — "When will effectiveness be reviewed?",
   *  distinct from due_at (the action's own deadline). */
  effectiveness_due_at?: string | null;
  decision_rationale?: string | null;
  action_description?: string | null;
  idempotency_key?: string | null;
  severity?: 'Low' | 'Moderate' | 'High' | 'Critical';
  /** "What happened during monitoring?" / evidence supporting closure — stored as the decision's
   *  review findings (governance_reviews.evidence). Required on a returning monitoring review. */
  monitoring_observation?: string | null;
  /** Optional reference to a record/document that evidences the finding. */
  evidence_reference?: string | null;
  /** Monitor — "When should action be taken sooner?" (trigger for acting before the next review). */
  monitoring_trigger?: string | null;
  /** Returning monitoring review — "How has the concern changed?" (Improved/Unchanged/Worsened/Not enough evidence). */
  change_outcome?: string | null;
  /** Escalate — "What immediate action is already in place?" */
  immediate_action?: string | null;
  /** 20 Nov 2026 developer brief ("Signal monitoring and urgent RM review"): the active monitor
   *  row's rm_attention_at the RM had loaded when they opened this review (SignalDetail.tsx).
   *  Guards against silently dropping a newer urgent update that arrives mid-review — mirrors
   *  escalations.service.ts's rm_attention_seen_at pattern. */
  rm_attention_seen_at?: string | null;
};

export const governanceDecisionsService = {
  // Shared executor — runs inside a caller-supplied transaction (PoolClient). Returns the
  // decision plus whichever downstream record it created. Idempotent on idempotency_key.
  async executeInTx(client: PoolClient, input: DecisionInput) {
    if (!input.what_is_happening || !input.what_is_happening.trim()) {
      throw new Error('Describe what is happening.');
    }
    if (!input.pulse_entry_id && !input.cluster_id && !input.risk_id && !input.escalation_id && !input.house_id) {
      throw new Error('A governance decision must identify its source (a signal, pattern, risk or service).');
    }
    const c = input.company_id, u = input.user_id;
    const decision = input.decision;
    const allowed: GovernanceDecisionType[] = ['Monitor','Create Action','Create Pattern','Link to Pattern','Escalate','Promote to Risk','Close','Close Signal','Request Risk Closure','Reopen'];
    if (!allowed.includes(decision)) throw new Error('Unsupported governance decision.');
    let progressReview=false;
    if (input.severity && !['Low','Moderate','High','Critical'].includes(input.severity)) throw new Error('Invalid governance severity.');
    if (!input.decision_rationale || !input.decision_rationale.trim()) {
      throw new Error('Record why this governance decision is appropriate.');
    }

    // Resolve and tenant-check the source before writing the decision. A status update that affects
    // zero rows must never leave behind an apparently valid governance review.
    if (input.house_id) {
      const h = await client.query(`SELECT id FROM houses WHERE id=$1 AND company_id=$2`, [input.house_id, c]);
      if (!h.rows[0]) throw new Error('Service not found.');
    }
    if (input.pulse_entry_id) {
      // 27 Nov 2026 fix (QA audit, confirmed live): a 'Promote to Risk' decision calls
      // promoteToRiskInTx -> risksService.promoteFromSignal, which writes to this EXACT
      // governance_pulses row (review_status = 'Linked') through the shared `query()` helper --
      // a SEPARATE pool connection from this transaction's `client`. Locking the row here with
      // FOR UPDATE and then awaiting that other connection's write is a guaranteed self-deadlock:
      // this transaction can't COMMIT (and release the lock) until promoteFromSignal returns, and
      // promoteFromSignal can't return until it gets a lock this transaction is holding. The
      // request hung indefinitely (never errored, never timed out) until the reverse proxy gave up
      // with a 502. No FOR UPDATE is actually needed for this path: promoteFromSignal already
      // guards against duplicate promotion itself (its own risk_signal_links lookup above).
      const p = await client.query(
        `SELECT id,house_id,signal_type,signal_label,governance_domain,severity,
                requires_immediate_action,escalation_required FROM governance_pulses WHERE id=$1 AND company_id=$2${decision === 'Promote to Risk' ? '' : ' FOR UPDATE'}`,
        [input.pulse_entry_id, c]
      );
      if (!p.rows[0]) throw new Error('Signal not found.');
      if (input.house_id && String(p.rows[0].house_id) !== String(input.house_id)) throw new Error('Signal does not belong to the selected service.');
      const source=p.rows[0];
      // Only the existing positive capture shape qualifies. Never trust a client classification.
      progressReview=source.signal_type==='Positive signal'
        && !!source.governance_domain && !/safeguard/i.test(source.governance_domain)
        && (!source.signal_label || source.signal_label===source.governance_domain)
        && (!source.escalation_required || /^(none|no escalation)$/i.test(String(source.escalation_required))) && !source.requires_immediate_action
        && (!source.severity || source.severity==='Unrated')
        && !input.cluster_id && !input.risk_id && !input.escalation_id
        && ['Close','Close Signal','Monitor','Create Action','Reopen'].includes(decision);
      if (!progressReview && !input.severity)
        throw new Error('Registered Manager severity is required when triaging a signal.');
      // A retry must return before completing any currently active monitoring cycle.
      if(progressReview && input.idempotency_key){
        const prior=(await client.query(
          'SELECT * FROM governance_reviews WHERE company_id=$1 AND idempotency_key=$2',[c,input.idempotency_key])).rows[0];
        if(prior){
          if(prior.pulse_entry_id!==input.pulse_entry_id || prior.reviewed_by!==u || prior.decision!==decision)
            throw new Error('This submission key belongs to another decision. Reload.');
          return {decision:prior,idempotent:true,task:null,escalation:null,risk:null,pattern:null};
        }
      }
    }
    if (input.cluster_id) {
      const p = await client.query(`SELECT id FROM signal_clusters WHERE id=$1 AND company_id=$2`, [input.cluster_id, c]);
      if (!p.rows[0]) throw new Error('Pattern not found.');
    }
    if (input.risk_id) {
      const p = await client.query(`SELECT id FROM risks WHERE id=$1 AND company_id=$2`, [input.risk_id, c]);
      if (!p.rows[0]) throw new Error('Risk not found.');
    }
    if (input.escalation_id) {
      const p = await client.query(`SELECT id FROM canonical_escalation_state_v WHERE id=$1 AND company_id=$2`, [input.escalation_id, c]);
      if (!p.rows[0]) throw new Error('Escalation not found.');
    }
    if (input.owner_id) {
      const owner = await client.query(`SELECT id,role FROM users WHERE id=$1 AND company_id=$2 AND status='active'`, [input.owner_id, c]);
      if (!owner.rows[0]) throw new Error('The selected owner is not an active user in this organisation.');
      const ownerRole = String(owner.rows[0].role || '').toUpperCase();
      if (decision === 'Monitor' && !['TEAM_LEADER','REGISTERED_MANAGER'].includes(ownerRole)) throw new Error('Monitoring must be owned by a Team Leader or Registered Manager.');
      if (decision === 'Escalate' && !['REGISTERED_MANAGER','DIRECTOR','RESPONSIBLE_INDIVIDUAL'].includes(ownerRole)) throw new Error('Escalations must be assigned through the management accountability ladder.');
    }
    // An action must have an accountable owner, and a Monitor decision must name who is watching
    // it and when it is reviewed — otherwise work is created that nobody holds or is "monitored"
    // with no one accountable.
    if (decision === 'Create Action' && !input.owner_id) {
      throw new Error('Choose an accountable owner before creating an action.');
    }
    if (decision === 'Create Action') {
      const reviewRequirement = input.review_requirement || 'EFFECTIVENESS_REQUIRED';
      if (!input.due_at) throw new Error('A governance action needs a due date.');
      const due = new Date(input.due_at).getTime();
      if (!Number.isFinite(due)) throw new Error('A governance action needs a valid due date.');
      const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
      if (due < startToday.getTime()) throw new Error('A governance action due date cannot be in the past.');
      if (reviewRequirement === 'EFFECTIVENESS_REQUIRED' && (!input.intended_outcome || !input.intended_outcome.trim())) throw new Error('Record the intended outcome so effectiveness can later be judged.');
      if (reviewRequirement === 'EFFECTIVENESS_REQUIRED') {
        if (!input.effectiveness_due_at) throw new Error('Set when effectiveness will be reviewed.');
        const effDue = new Date(input.effectiveness_due_at).getTime();
        if (!Number.isFinite(effDue)) throw new Error('Set a valid effectiveness review date.');
        if (effDue < startToday.getTime()) throw new Error('The effectiveness review date cannot be in the past.');
      }
    }
    if (decision === 'Monitor') {
      if (!input.owner_id) throw new Error('A Monitor decision needs an owner who is watching this concern.');
      if (!input.due_at) throw new Error('A Monitor decision needs a review date.');
      const reviewAt = new Date(input.due_at).getTime();
      if (!Number.isFinite(reviewAt) || reviewAt <= Date.now()) throw new Error('A Monitor decision needs a valid future review date.');
      // No separate intended_outcome requirement for Monitor (6 Nov correction) — the Monitor form
      // has no field for it; the four monitoring questions (observe/owner/review date/trigger) plus
      // the combined assessment/rationale are the record of what the review establishes.
    }

    // Returning monitoring review: when an active Monitor cycle already exists for this signal, the
    // RM must record what happened during monitoring before the next decision (brief: "Capture What
    // happened during monitoring?"). This is also what preserves the finding as linked history.
    let priorMonitorActive = false;
    if (input.pulse_entry_id) {
      const pm = await client.query(
        `SELECT id, rm_attention, rm_attention_at FROM governance_reviews
          WHERE company_id=$1 AND pulse_entry_id=$2 AND decision='Monitor' AND decision_status='Monitoring' LIMIT 1`,
        [c, input.pulse_entry_id]
      );
      priorMonitorActive = !!pm.rows[0];
      if(progressReview && pm.rows[0]?.rm_attention){
        if(!input.severity) throw new Error("Urgent monitoring update. Reload and assess severity.");
        progressReview=false;
      }

      // 20 Nov 2026 developer brief: "If an urgent observation arrives after the RM opened the
      // review, keep it pending for a fresh review." Without this check, completing the prior
      // Monitor row below (whatever decision is being recorded) removes it from Decisions Due/
      // Daily Oversight unconditionally — silently dropping a newer urgent update the RM never
      // saw. Block the save instead, rather than lose the flag.
      if (priorMonitorActive && pm.rows[0].rm_attention) {
        const currentRmAttentionAt = pm.rows[0].rm_attention_at
          ? new Date(pm.rows[0].rm_attention_at).toISOString() : null;
        const seenRmAttentionAt = input.rm_attention_seen_at
          ? new Date(input.rm_attention_seen_at).toISOString() : null;
        if (currentRmAttentionAt !== seenRmAttentionAt) {
          throw new Error('A newer urgent update was added to this signal after you opened this review. Reload the signal to see it before recording your decision.');
        }
      }
    }
    const observation = (input.monitoring_observation || '').trim();
    if (priorMonitorActive && !observation) {
      throw new Error('Record what happened during monitoring before the next decision.');
    }
    // Compose the review findings: the monitoring/closure observation plus any evidence reference.
    const evidenceText = [
      observation || null,
      input.evidence_reference?.trim() ? `Evidence reference: ${input.evidence_reference.trim()}` : null,
    ].filter(Boolean).join('\n\n') || null;

    // Bug fix (confirmed live, 23 Oct 2026, user-reported): a "continue monitoring" decision on a
    // signal that already has an active Monitor row threw a raw Postgres error --
    // "duplicate key value violates unique constraint idx_governance_reviews_one_active_monitor_
    // per_signal" -- straight into the UI. Root cause: the INSERT below ran BEFORE the prior active
    // Monitor row was marked Completed, so inserting a second decision_status='Monitoring' row for
    // the same signal collided with the partial unique index (one active Monitor per signal) every
    // time the decision being recorded was itself 'Monitor'. Complete the prior cycle FIRST, so the
    // new row is the only active one at insert time.
    if (input.pulse_entry_id && decision === 'Monitor') {
      await client.query(
        `UPDATE governance_reviews SET decision_status='Completed'
          WHERE company_id=$1 AND pulse_entry_id=$2 AND decision='Monitor' AND decision_status='Monitoring'`,
        [c, input.pulse_entry_id]
      );
    }

    const review = await client.query(
      `INSERT INTO governance_reviews (
         company_id, service_id, risk_id, escalation_id, pulse_entry_id, cluster_id, daily_governance_log_id,
         review_type, reviewed_by, what_is_happening, decision, escalation_required, action_required, evidence, decision_rationale,
         decision_owner_id, due_at, intended_outcome, decision_status, idempotency_key,
         monitoring_trigger, change_outcome, immediate_action
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'RM_REVIEW',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [c, input.house_id ?? null, input.risk_id ?? null, input.escalation_id ?? null, input.pulse_entry_id ?? null,
       input.cluster_id ?? null, input.daily_governance_log_id ?? null, u, input.what_is_happening.trim(), decision,
       decision === 'Escalate', decision === 'Create Action', evidenceText, input.decision_rationale.trim(), input.owner_id ?? null, input.due_at ?? null,
       input.intended_outcome ?? null, decision === 'Monitor' ? 'Monitoring' : 'Open', input.idempotency_key ?? null,
       input.monitoring_trigger?.trim() || null, input.change_outcome?.trim() || null, input.immediate_action?.trim() || null]
    );
    // Idempotent replay — the decision (and its consequence) already exist.
    if (!review.rows[0]) {
      const existing = await client.query(`SELECT * FROM governance_reviews WHERE company_id = $1 AND idempotency_key = $2`, [c, input.idempotency_key]);
      return { decision: existing.rows[0] || null, idempotent: true, task: null, escalation: null, risk: null, pattern: null };
    }
    const decisionId = review.rows[0].id;
    if (input.pulse_entry_id && decision !== 'Monitor') {
      // A non-Monitor decision (Close, Escalate, Create Action, etc.) also completes any still-open
      // monitoring cycle for this signal -- the Monitor-decision case above already did this first.
      await client.query(
        `UPDATE governance_reviews SET decision_status='Completed'
          WHERE company_id=$1 AND pulse_entry_id=$2 AND decision='Monitor'
            AND decision_status='Monitoring' AND id<>$3`,
        [c, input.pulse_entry_id, decisionId]
      );
    }
    const title = (input.action_description || input.what_is_happening).trim().slice(0, 255);
    let task: any = null, escalation: any = null, risk: any = null, pattern: any = null;

    if (decision === 'Create Action') {
      const reviewRequirement = input.review_requirement || 'EFFECTIVENESS_REQUIRED';
      // Carry ALL the completed governance questions onto the action, not just the first sentence:
      // what is happening, the rationale, and (when effectiveness is required) the intended outcome.
      const composedDescription = [
        input.what_is_happening?.trim(),
        input.decision_rationale?.trim() ? `Rationale: ${input.decision_rationale.trim()}` : null,
        (reviewRequirement === 'EFFECTIVENESS_REQUIRED' && input.intended_outcome?.trim()) ? `Intended outcome: ${input.intended_outcome.trim()}` : null,
      ].filter(Boolean).join('\n\n');
      task = await canonicalGovernanceActionService.create({
        companyId:c, createdBy:u, title, description:composedDescription,
        assignedTo:input.owner_id??null, dueDate:input.due_at??null, houseId:input.house_id??null,
        riskId:input.risk_id??null, governanceReviewId:decisionId, sourcePulseId:input.pulse_entry_id??null,
        sourceClusterId:input.cluster_id??null, reviewRequirement,
        intendedOutcome:reviewRequirement === 'EFFECTIVENESS_REQUIRED' ? input.intended_outcome??null : null,
        effectivenessDueAt:reviewRequirement === 'EFFECTIVENESS_REQUIRED' ? input.effectiveness_due_at??null : null,
      }, client);
    } else if (decision === 'Escalate') {
      // Dedup: never open a second live escalation for the same source pattern/risk/signal.
      const dupSrc = input.cluster_id ? ['source_cluster_id', input.cluster_id]
        : input.risk_id ? ['risk_id', input.risk_id]
        : input.pulse_entry_id ? ['source_pulse_id', input.pulse_entry_id] : null;
      if (dupSrc) {
        const existing = await client.query(
          `SELECT * FROM canonical_escalation_state_v WHERE company_id = $1 AND ${dupSrc[0]} = $2
             AND is_open LIMIT 1`,
          [c, dupSrc[1]]
        );
        if (existing.rows[0]) { escalation = existing.rows[0]; }
      }
      if (escalation) {
        // Frozen doctrine: an open SAFETY-NET alert for this source is PROMOTED into the formal
        // escalation pathway (never duplicated) — record the decision, mark it governance-driven,
        // and retarget to the chosen owner if the RM named one.
        const promoted = await client.query(
          `UPDATE escalations
              SET trigger_type = 'GOVERNANCE_DECISION',
                  source_governance_review_id = COALESCE(source_governance_review_id, $2),
                  escalated_to = COALESCE($3, escalated_to),
                  reason = CASE WHEN COALESCE(reason,'') = '' THEN $4 ELSE reason END
            WHERE id = $1 RETURNING *`,
          [escalation.id, decisionId, input.owner_id ?? null, (input.action_description || input.what_is_happening).slice(0, 1000)]
        );
        escalation = promoted.rows[0] || escalation;
      } else {
      const target = input.owner_id || (await client.query(
        `SELECT id FROM users WHERE company_id=$1 AND status='active' AND role = ANY(ARRAY['REGISTERED_MANAGER','DIRECTOR']) ORDER BY CASE role WHEN 'REGISTERED_MANAGER' THEN 0 ELSE 1 END LIMIT 1`, [c]
      )).rows[0]?.id;
      if (!target) throw new Error('No manager available to escalate to.');
      const e = await client.query(
        `INSERT INTO escalations (id, company_id, risk_id, source_pulse_id, source_cluster_id, source_governance_review_id, house_id, escalated_by, escalated_to, reason, status, lifecycle_status, priority, due_by, trigger_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Pending','Open','Urgent', NOW() + INTERVAL '48 hours','GOVERNANCE_DECISION') RETURNING *`,
        [uuidv4(), c, input.risk_id ?? null, input.pulse_entry_id ?? null, input.cluster_id ?? null, decisionId, input.house_id ?? null, u, target, (input.action_description || input.what_is_happening).slice(0, 1000)]
      );
      escalation = e.rows[0];
      }
    } else if (decision === 'Promote to Risk') {
      risk = await this.promoteToRiskInTx(client, input, decisionId);
    } else if (decision === 'Create Pattern') {
      // Create a new pattern and link the originating signal to it.
      if (!input.pulse_entry_id) throw new Error('Create Pattern needs an originating signal.');
      const p = (await client.query(`SELECT id, house_id, risk_domain, related_person FROM governance_pulses WHERE id = $1 AND company_id = $2`, [input.pulse_entry_id, c])).rows[0];
      if (!p) throw new Error('Originating signal not found.');
      const dom = Array.isArray(p.risk_domain) ? p.risk_domain[0] : p.risk_domain;
      const label = (input.action_description || input.what_is_happening).trim().slice(0, 120);
      pattern = (await client.query(
        `INSERT INTO signal_clusters (company_id, house_id, risk_domain, linked_person, cluster_label, cluster_status, signal_count, first_signal_date, last_signal_date, trajectory)
         VALUES ($1,$2,$3,$4,$5,'Emerging',1,NOW(),NOW(),'Stable') RETURNING *`,
        [c, p.house_id, dom, p.related_person || null, label]
      )).rows[0];
      await client.query(`INSERT INTO risk_signal_links (id, cluster_id, pulse_entry_id, linked_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [uuidv4(), pattern.id, p.id, u]);
      await client.query(`UPDATE governance_reviews SET cluster_id = $1 WHERE id = $2`, [pattern.id, decisionId]);
      await client.query(`UPDATE governance_pulses SET review_status = 'Linked' WHERE id = $1 AND company_id = $2`, [p.id, c]);
    } else if (decision === 'Link to Pattern') {
      // Link the signal to an existing pattern (both must belong to this company).
      if (!input.pulse_entry_id || !input.cluster_id) throw new Error('Link to Pattern needs a signal and a pattern.');
      const cl = (await client.query(`SELECT id FROM signal_clusters WHERE id = $1 AND company_id = $2 FOR UPDATE`, [input.cluster_id, c])).rows[0];
      if (!cl) throw new Error('Pattern not found.');
      const linked = await client.query(`INSERT INTO risk_signal_links (id, cluster_id, pulse_entry_id, linked_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [uuidv4(), cl.id, input.pulse_entry_id, u]);
      if (linked.rows[0]) {
        await client.query(`UPDATE signal_clusters SET signal_count = COALESCE(signal_count,0) + 1, last_signal_date = NOW(), updated_at = NOW() WHERE id = $1`, [cl.id]);
      }
      await client.query(`UPDATE governance_pulses SET review_status = 'Linked' WHERE id = $1 AND company_id = $2`, [input.pulse_entry_id, c]);
      pattern = cl;
    } else if (decision === 'Close' || decision === 'Close Signal') {
      // Close only the processed signal — never the pattern/risk.
      if (input.pulse_entry_id) {
        await client.query(`UPDATE governance_pulses SET review_status = 'Closed', reviewed_by = COALESCE(reviewed_by,$1), reviewed_at = COALESCE(reviewed_at, NOW()) WHERE id = $2 AND company_id = $3`, [u, input.pulse_entry_id, c]);
      }
    } else if (decision === 'Request Risk Closure' && input.risk_id) {
      // Do NOT close directly — mark the risk for a closure review.
      await client.query(`UPDATE risks SET closure_eligible = true, last_governance_review_at = NOW(), updated_at = NOW() WHERE id = $1 AND company_id = $2`, [input.risk_id, c]);
    } else if (decision === 'Reopen') {
      // Bug fix (confirmed live, 22 Oct 2026): 'Reopen' was a declared/allowed decision type with
      // no handling branch at all -- it fell through to the generic "advance status" block below,
      // which set review_status to 'Reviewed' (since decision !== 'Monitor'). The open-queue check
      // used everywhere else (risks.service.ts, rm5.service.ts, governanceWorkflow.service.ts) is
      // `review_status IS NULL OR review_status = 'New'`, so 'Reviewed' never actually returns a
      // signal to the day's undecided queue -- a mistaken Close (e.g. the wrong findings pasted
      // onto the wrong signal) had no way to be corrected before it carried forward into a signed
      // Daily Oversight record. Reopen now genuinely clears the prior review so the signal is
      // undecided again; the original (mistaken) decision row is never deleted or edited in place
      // -- it stays as permanent audit history, and this Reopen row records why it was reopened.
      if (!input.pulse_entry_id) throw new Error('Reopen needs the originating signal.');
      await client.query(
        `UPDATE governance_pulses SET review_status = 'New', reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW()
          WHERE id = $1 AND company_id = $2`,
        [input.pulse_entry_id, c]
      );
    }

    // The source signal remains permanent evidence — only its status advances. Pattern-linking,
    // closing and reopening decisions already set the signal's status above, so skip the generic
    // update for those (Reopen must not be re-marked 'Reviewed' immediately after being reopened).
    if (input.pulse_entry_id && !['Close', 'Close Signal', 'Create Pattern', 'Link to Pattern', 'Reopen'].includes(decision)) {
      await client.query(
        `UPDATE governance_pulses SET review_status = CASE WHEN $2 = 'Monitor' THEN 'Monitoring'::review_status ELSE 'Reviewed'::review_status END,
                reviewed_by = COALESCE(reviewed_by,$1), reviewed_at = COALESCE(reviewed_at, NOW())
          WHERE id = $3 AND company_id = $4`,
        [u, decision, input.pulse_entry_id, c]
      );
    }
    if (input.pulse_entry_id && input.severity && !progressReview) {
      await client.query(`UPDATE governance_pulses SET severity = $1::severity_level, updated_at = NOW() WHERE id = $2 AND company_id = $3`, [input.severity, input.pulse_entry_id, c]);
    }
    if (decision === 'Monitor' && input.risk_id) {
      await client.query(`UPDATE risks SET last_governance_review_at = NOW(), updated_at = NOW() WHERE id = $1 AND company_id = $2`, [input.risk_id, c]);
    }

    // Frozen doctrine — the RM's daily triage IS the management response to a SAFETY-NET alert
    // escalation (auto-opened on capture for Critical/flagged signals). A non-Escalate decision on
    // the signal resolves that alert: the record is preserved, closed, and references the decision.
    // Formal governance escalations (trigger 'GOVERNANCE_DECISION') are untouched — they close only
    // through the evidence-based closure review. Escalate promotes the alert instead (handled above).
    if (!progressReview && input.pulse_entry_id && decision !== 'Escalate') {
      const bits = [`Safety-net requirement satisfied through RM governance triage → ${decision}`];
      if (input.owner_id && decision === 'Create Action') bits.push('action allocated to owner');
      if (input.owner_id && decision === 'Monitor') bits.push('monitoring allocated to owner');
      if (input.due_at) bits.push(`due ${new Date(input.due_at).toISOString().slice(0, 10)}`);
      await client.query(
        `UPDATE escalations
            SET lifecycle_status = 'Closed', status = 'Resolved', resolved_at = NOW(),
                resolution_notes = $2, source_governance_review_id = COALESCE(source_governance_review_id, $3)
          WHERE company_id = $1 AND source_pulse_id = $4
            AND COALESCE(trigger_type, '') <> 'GOVERNANCE_DECISION'
            AND COALESCE(lifecycle_status::text, 'Open') <> 'Closed'`,
        [c, bits.join(' · '), decisionId, input.pulse_entry_id]
      );
    }

    return { decision: review.rows[0], task, escalation, risk, pattern, idempotent: false };
  },

  // Promote a pattern (or a single signal) to ONE formal risk.
  // Section 3 correction (23 Oct developer corrections, "Consolidate validation and creation" --
  // "Use one shared promotion policy and transaction-safe executor for web, mobile, governance
  // decisions, candidates, pattern reviews and interventions. Do not implement another risk
  // lifecycle"): this executor used to carry its OWN copy of every eligibility/threshold/severity
  // rule (fixed to at least match risksService's rules on 23 Oct), which meant two places to keep
  // in sync forever. It now delegates directly to risksService.promoteFromCluster/
  // promoteFromSignal -- the actual, single source of truth every other promotion route already
  // uses -- so a rule change only ever needs to happen once.
  //
  // Runs OUTSIDE this decision's own SQL transaction (risksService's helpers -- risksRepo,
  // eventBus, checkAutoEscalation -- are not transaction-aware, so true in-transaction threading
  // would mean widening all of those for one caller). The same non-atomicity is already accepted
  // elsewhere in this file for post-commit side effects (notifications, websocket emits); here it
  // means a crash in the narrow window between the risk committing and the line below would leave
  // this decision row's risk_id temporarily unlinked rather than losing any data.
  async promoteToRiskInTx(client: PoolClient, input: DecisionInput, decisionId: string) {
    const c = input.company_id, u = input.user_id;
    const title = (input.action_description || input.what_is_happening).slice(0, 255);
    const description = input.what_is_happening.trim();
    let risk: any;
    if (input.cluster_id) {
      // severity/trajectory/house_id/category_id/likelihood/impact are intentionally left blank --
      // promoteFromCluster derives every one of them from the cluster's actual linked evidence.
      risk = await risksService.promoteFromCluster(c, u, {
        cluster_id: input.cluster_id, title, severity: '', trajectory: '', description,
        house_id: '', category_id: '', likelihood: 0, impact: 0,
      });
    } else if (input.pulse_entry_id) {
      risk = await risksService.promoteFromSignal(c, u, {
        source_pulse_id: input.pulse_entry_id, title, description,
        reason: (input.decision_rationale || '').trim(),
      });
    } else {
      throw new Error('Promote to Risk needs a source pattern or signal.');
    }
    await client.query(`UPDATE governance_reviews SET risk_id = $1 WHERE id = $2`, [risk.id, decisionId]);
    return risk;
  },

  // Standalone decision endpoint — wraps the shared executor in its own transaction.
  async create(input: DecisionInput) {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const out = await this.executeInTx(client, input);
      await client.query('COMMIT');
      if (!out.idempotent && out.task?.id) {
        await escalationLifecycleService.syncForAction(out.task.id, input.company_id);
      }
      emitToCompany(input.company_id, 'governance.case.updated', {
        reason: 'governance_decision_recorded',
        decision_id: out.decision?.id || null,
        pulse_entry_id: input.pulse_entry_id || null,
        cluster_id: input.cluster_id || null,
        risk_id: input.risk_id || out.risk?.id || null,
        escalation_id: input.escalation_id || out.escalation?.id || null,
        action_id: out.task?.id || null,
      });
      if (!out.idempotent && out.task && input.owner_id) {
        try {
          const { notificationsService } = await import('./notifications.service');
          await notificationsService.create({ company_id: input.company_id, user_id: input.owner_id, type: 'task_assigned', title: 'Governance decision assigned to you', body: `${out.task.title}${input.due_at ? ` · due ${new Date(input.due_at).toLocaleDateString('en-GB')}` : ''}`, link: '/my-actions' });
        } catch { /* notification is best-effort */ }
      }
      if (!out.idempotent && input.decision === 'Monitor' && input.owner_id) {
        try {
          const { notificationsService } = await import('./notifications.service');
          await notificationsService.create({ company_id: input.company_id, user_id: input.owner_id, type: 'monitoring_assigned', title: 'Governance monitoring assigned to you', body: `${input.what_is_happening}${input.due_at ? ` · review ${new Date(input.due_at).toLocaleDateString('en-GB')}` : ''}`, link: '/governance-dashboard' });
        } catch { /* notification is best-effort */ }
      }
      return out;
    } catch (err: any) {
      await client.query('ROLLBACK');
      // Defensive translation, in case this is ever reached by a path other than the one fixed
      // above (e.g. a genuine concurrent submission) -- never leak a raw constraint name to the UI.
      if (err?.code === '23505' && String(err?.constraint || '').includes('one_active_monitor_per_signal')) {
        throw new Error('This signal already has an active monitoring cycle. Refresh and try again — your decision will complete it and start the new one.');
      }
      throw err;
    } finally {
      client.release();
    }
  },

  // Typing-error correction for a recorded decision's own text (what_is_happening /
  // decision_rationale) — mirrors pulse.service.ts's correctTyping for signals (migration 205).
  // Non-substantive spelling/punctuation fix only, with a required reason, kept as its own
  // append-only event (governance_review_typing_corrections, migration 210). The decision's type,
  // status, owner, due date and every downstream record it created are never touched here.
  async correctTyping(
    review_id: string, company_id: string, user_id: string, role: string,
    field: string, corrected_text: string, reason: string,
    expected_updated_at: string | undefined, client_correction_id: string | undefined
  ) {
    const ALLOWED_FIELDS = ['what_is_happening', 'decision_rationale'];
    if (!ALLOWED_FIELDS.includes(field)) {
      throw new Error('This field cannot be corrected through typing-error correction.');
    }
    if (!corrected_text || !corrected_text.trim()) throw new Error('The corrected text cannot be empty.');
    if (!reason || !reason.trim()) throw new Error('Give a brief reason for this correction.');

    const cur = (await query(
      `SELECT reviewed_by, what_is_happening, decision_rationale, updated_at FROM governance_reviews WHERE id = $1 AND company_id = $2`,
      [review_id, company_id]
    )).rows[0];
    if (!cur) throw new Error('Decision not found');
    const r = String(role || '').toUpperCase();
    const isPrivileged = ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(r);
    const isAuthor = cur.reviewed_by === user_id;
    if (!isPrivileged && !isAuthor) throw new Error('You can only correct a decision you recorded, or have oversight permission for.');

    if (expected_updated_at && cur.updated_at && new Date(expected_updated_at).getTime() !== new Date(cur.updated_at).getTime()) {
      const err: any = new Error('This decision has changed since you opened it — reload and reapply your correction.');
      err.statusCode = 409;
      throw err;
    }

    const originalText = String(cur[field] || '');
    if (originalText.trim() === corrected_text.trim()) {
      throw new Error('The corrected text is identical to the current text.');
    }

    if (client_correction_id) {
      const existing = (await query(
        `SELECT id FROM governance_review_typing_corrections WHERE review_id = $1 AND client_correction_id = $2`,
        [review_id, client_correction_id]
      )).rows[0];
      if (existing) {
        return (await query(`SELECT * FROM governance_reviews WHERE id = $1 AND company_id = $2`, [review_id, company_id])).rows[0];
      }
    }

    await query(
      `INSERT INTO governance_review_typing_corrections (review_id, company_id, field, original_text, corrected_text, reason, corrected_by, client_correction_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [review_id, company_id, field, originalText, corrected_text.trim(), reason.trim(), user_id, client_correction_id || null]
    );
    await query(
      `UPDATE governance_reviews SET ${field} = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
      [corrected_text.trim(), review_id, company_id]
    );
    await query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, old_values, new_values)
       VALUES ($1, $2, $3, 'GOVERNANCE_DECISION_TYPING_CORRECTED', 'governance_review', $4, $5, $6)`,
      [uuidv4(), company_id, user_id, review_id,
       JSON.stringify({ field, text: originalText }),
       JSON.stringify({ field, text: corrected_text.trim(), reason: reason.trim() })]
    );
    return (await query(`SELECT * FROM governance_reviews WHERE id = $1 AND company_id = $2`, [review_id, company_id])).rows[0];
  },

  // Decisions for a day (default today) with their linked task status.
  async list(company_id: string, opts: { date?: string; house_id?: string } = {}) {
    const params: any[] = [company_id];
    let where = 'gr.company_id = $1';
    if (opts.date) { params.push(opts.date); where += ` AND gr.created_at::date = $${params.length}`; }
    if (opts.house_id) { params.push(opts.house_id); where += ` AND gr.service_id = $${params.length}`; }

    const res = await query(
      `SELECT gr.id, gr.what_is_happening, gr.decision, gr.decision_status, gr.due_at,
              gr.intended_outcome, gr.created_at, gr.review_date, gr.service_id, gr.pulse_entry_id,
              gr.decision_rationale, gr.evidence AS findings,
              gr.monitoring_trigger, gr.change_outcome, gr.immediate_action,
              gr.rm_attention, gr.rm_attention_at,
              h.name AS house_name,
              ow.first_name || ' ' || ow.last_name AS owner_name,
              rb.first_name || ' ' || rb.last_name AS recorded_by_name,
              ra.id AS task_id, ra.status AS task_status, ra.due_date AS task_due,
              ra.effectiveness AS task_effectiveness,
              gp.related_person AS signal_person, gp.severity AS signal_severity,
              gp.governance_domain AS signal_domain, gp.description AS signal_description,
              gp.entry_date AS signal_date
         FROM governance_reviews gr
         LEFT JOIN houses h ON h.id = gr.service_id
         LEFT JOIN users ow ON ow.id = gr.decision_owner_id
         LEFT JOIN users rb ON rb.id = gr.reviewed_by
         LEFT JOIN risk_actions ra ON ra.governance_review_id = gr.id
         LEFT JOIN governance_pulses gp ON gp.id = gr.pulse_entry_id
        WHERE ${where} AND gr.review_type = 'RM_REVIEW'
        ORDER BY gr.created_at DESC`,
      params
    );
    const rows = res.rows.map((r: any) => {
      const overdue = r.task_due && new Date(r.task_due) < new Date() && !['Complete', 'Completed'].includes(r.task_status);
      const status = r.task_id
        ? (['Complete', 'Completed'].includes(r.task_status) ? 'Completed' : overdue ? 'Overdue' : 'In progress')
        : (r.decision_status === 'Monitoring' ? 'Monitoring' : r.decision);
      return { ...r, rollup_status: status };
    });
    const summary = {
      total: rows.length,
      tasks_created: rows.filter((r) => r.task_id).length,
      completed: rows.filter((r) => r.rollup_status === 'Completed').length,
      in_progress: rows.filter((r) => r.rollup_status === 'In progress').length,
      overdue: rows.filter((r) => r.rollup_status === 'Overdue').length,
    };
    return { decisions: rows, summary };
  },
};
