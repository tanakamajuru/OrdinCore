import { createFindings, FindingError } from './riFindings';
import { getClient, query } from '../config/database';
import { normalizeWeekEnding, normalizeWeekEndingSafe, formatWeekEndingUK } from '../utils/weekEnding';
import { assertIndependent } from '../utils/separationOfDuties';
import { v4 as uuidv4 } from 'uuid';
import { trajectoryForRisk } from './trajectory.service';
import { governanceRhythmService } from './governanceRhythm.service';
import { aiService } from './ai.service';
import logger from '../utils/logger';

// Normalise an auto-population field that may arrive as an array OR a summary string.
// Assurance History brief (rev 2): every PDF/preview export of a related matter must carry its
// full decision-event trail (who, when, what role, what was decided, resulting stage/due/owner),
// not just the matter's current snapshot fields -- reusing riFindings.ts's own canonical event
// projection (the one already used for the live RI Findings screen) so the two views can never
// drift apart. Never fabricates a field: an event row only reports what was actually recorded.
export const RI_FINDING_EVENT_HISTORY_SQL = `(SELECT jsonb_agg(jsonb_build_object(
   'actor', concat_ws(' ', a.first_name, a.last_name), 'role', e.capacity, 'at', e.recorded_at,
   'decision', e.decision, 'note', e.note,
   'stage', e.snapshot->>'stage', 'due', e.snapshot->>'due',
   'director', concat_ws(' ', ed.first_name, ed.last_name),
   'owner', CASE WHEN e.snapshot->>'owner_id' IS NOT NULL THEN concat_ws(' ', eo.first_name, eo.last_name) END
 ) ORDER BY e.version)
 FROM ri_finding_events e JOIN users a ON a.id = e.actor
 LEFT JOIN users ed ON ed.id = (e.snapshot->>'director_id')::uuid
 LEFT JOIN users eo ON eo.id = (e.snapshot->>'owner_id')::uuid
 WHERE e.finding_id = f.id) AS history`;

const asList = (v: any): string[] => Array.isArray(v)
  ? v.map((x) => (typeof x === 'string' ? x : x?.description || x?.title || JSON.stringify(x))).filter(Boolean)
  : (v ? [String(v)] : []);

// export class WeeklyReviewsService {
export class WeeklyReviewsService {
  async validateStepDependency(targetStep: number, existingContent: any) {
    // 13-step UI numbering: steps 1–10 auto-populate (no mandatory input); the manager
    // supplies Leadership Interpretation (step 11), Overall Position (step 12), and the
    // Narrative (step 13). Keys are indexed by (targetStep - 1), matching the save() loop.
    const fieldLabels: Record<string, string> = {
      step8_interpretation: 'Leadership Interpretation',
      step14_overall_position: 'Overall Position',
      step15_narrative: 'Governance Narrative',
    };
    const mandatoryFields: Record<number, string[]> = {
      // Overall Position is ENTERED on UI step 12, so it must only be required when advancing PAST
      // it to the Narrative (UI step 13 → step_reached 13, checked as mandatoryFields[13-1=12]).
      // Keying it at 11 demanded it a step early — when merely leaving Daily Oversight (step 11) —
      // which made the wizard un-passable ("Failed to save progress"). The frontend already gates
      // the field on its own step; this keeps the server gate before narrative/finalise, no earlier.
      12: ['step14_overall_position'],
    };

    const required = mandatoryFields[targetStep - 1] || [];
    for (const field of required) {
      if (!existingContent || !existingContent[field]) {
        throw new Error(`Governance Block: '${fieldLabels[field] || field}' must be completed before proceeding.`);
      }
    }
  }

  async save(company_id: string, user_id: string, data: { house_id: string; week_ending: string; content: any; step_reached?: number; status?: string }) {
    // 1. Fetch Existing
    const existing = await query(
      'SELECT id, status, content, step_reached FROM weekly_reviews WHERE company_id = $1 AND house_id = $2 AND week_ending = $3',
      [company_id, data.house_id, data.week_ending]
    );

    if (existing.rows[0]?.status === 'LOCKED') {
      throw new Error('Governance Integrity Rule: This weekly review is locked and cannot be modified.');
    }

    const mergedContent = { ...(existing.rows[0]?.content || {}), ...(data.content || {}) };
    const currentStep = existing.rows[0]?.step_reached || 1;
    const targetStep = data.step_reached || currentStep;

    // 2. Validate Sequence
    if (targetStep > currentStep) {
      for (let s = currentStep + 1; s <= targetStep; s++) {
        await this.validateStepDependency(s, mergedContent);
      }
    }

    // 3. Narrative (Step 15). Finding G: the machine text is only ever a DRAFT — never
    // silently promoted to the final narrative. The RM must author step15_narrative in
    // their own words; finalise() gates on it.
    if (targetStep === 15 && !mergedContent.step15_narrative_draft) {
      mergedContent.step15_narrative_draft = this.generateNarrative(mergedContent);
    }

    const id = existing.rows[0]?.id || uuidv4();
    const result = await query(
      `INSERT INTO weekly_reviews (id, company_id, house_id, week_ending, content, step_reached, status, created_by, governance_narrative, overall_position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (house_id, week_ending) DO UPDATE
       SET content = $5, step_reached = $6, status = COALESCE($7, weekly_reviews.status), 
           governance_narrative = $9, overall_position = $10, updated_at = NOW()
       RETURNING *`,
      [
        id, 
        company_id, 
        data.house_id, 
        data.week_ending, 
        JSON.stringify(mergedContent), 
        targetStep, 
        data.status || 'draft', 
        user_id,
        mergedContent.step15_narrative || null,
        mergedContent.step14_overall_position || null
      ]
    );
    return result.rows[0];
  }

  private generateNarrative(content: any): string {
    const parts = [];
    parts.push(`GOVERNANCE OVERSIGHT SUMMARY: WEEK ENDING ${content.step2_period?.split(' to ')?.[1] || 'N/A'}`);
    
    // 1. Activity & Signals
    parts.push(`1. ACTIVITY ANALYSIS:\nA total of ${content.step3_pulse_count || 0} governance pulses were completed this period. Signal analysis identified ${content.step4_signals?.length || 0} frontline observations.`);
    
    // 2. Patterns & Worsening Trends
    if (content.step5_repeats || content.step6_worsening) {
      parts.push(`2. PATTERNS & TRENDS:\nRepeated Issues: ${content.step5_repeats || 'None identified'}.\nWorsening Trends: ${content.step6_worsening || 'None identified'}.`);
    }

    // 3. Risk & Control Analysis
    const risks = content.step10_risk_analysis || [];
    if (risks.length > 0) {
      const ineffective = risks.filter((r: any) => r.controls_effective !== 'Yes');
      parts.push(`3. RISK CONTROL ANALYSIS:\nReview of ${risks.length} active risks performed. ${ineffective.length} control sets were identified as requiring refinement.`);
      if (content.step11_control_failures) {
        parts.push(`CONTROL FAILURE ANALYSIS: ${content.step11_control_failures}`);
      }
    }

    // 4. Incident Forensics
    if (content.step9_incident_summary) {
        parts.push(`4. INCIDENT FORENSICS:\n${content.step9_incident_summary}`);
    }

    // 5. Manager Interpretation & Decisions
    parts.push(`5. MANAGEMENT INTERPRETATION:\n${content.step8_interpretation || 'No interpretation provided'}.`);
    parts.push(`DECISIONS & ACTIONS: ${content.step12_decisions || 'No new decisions recorded'}.`);

    // 6. Lessons Learnt (Finding L)
    if (content.lessons_learnt) parts.push(`6. LESSONS LEARNT:\n${content.lessons_learnt}`);

    // 7. Week Ahead — Anticipated Risks (Finding L)
    const antItems = content.anticipated_risks?.items || [];
    const antNote = content.anticipated_risks?.rm_note || '';
    if (antItems.length || antNote) {
      const list = antItems.map((a: any) => `- ${a.theme} (${a.reason})`).join('\n') || 'None flagged.';
      parts.push(`7. WEEK AHEAD — ANTICIPATED RISKS:\n${list}${antNote ? `\nManager note: ${antNote}` : ''}`);
    }

    // Final Position
    parts.push(`OVERALL SERVICE POSITION: ${content.step14_overall_position?.toUpperCase() || 'STABLE'}`);

    return parts.join('\n\n');
  }

  // Finding L: pre-fill the week-ahead watch-list from live data — open risks that are
  // deteriorating (computed trajectory, Finding K), have an open escalation, or an overdue
  // action. The RM confirms/edits and adds a note; "what could go wrong" is evidenced.
  async buildAnticipatedRisks(company_id: string, house_id: string) {
    const risks = (await query(
      `SELECT r.id, COALESCE(r.strategic_theme, r.title) AS theme, r.source_cluster_id,
              EXISTS (SELECT 1 FROM canonical_escalation_state_v e WHERE e.risk_id = r.id AND e.is_open) AS has_open_esc,
              EXISTS (SELECT 1 FROM canonical_action_state_v a WHERE a.risk_id = r.id AND a.is_open AND a.due_date < NOW()) AS has_overdue
         FROM canonical_risk_state_v r
        WHERE r.house_id = $1 AND r.company_id = $2 AND r.is_active`,
      [house_id, company_id]
    )).rows;
    const out: Array<{ risk_id: string; theme: string; reason: string }> = [];
    for (const r of risks) {
      const reasons: string[] = [];
      try { if ((await trajectoryForRisk(r.id, r.source_cluster_id)).direction === 'Deteriorating') reasons.push('trajectory deteriorating'); } catch { /* non-fatal */ }
      if (r.has_open_esc) reasons.push('open escalation');
      if (r.has_overdue) reasons.push('overdue action');
      if (reasons.length) out.push({ risk_id: r.id, theme: r.theme, reason: reasons.join(', ') });
    }
    return out;
  }

  async prepareReview(company_id: string, house_id: string, week_ending: string) {
    const end = new Date(week_ending);
    const start = new Date(end);
    start.setDate(start.getDate() - 6);

    const startStr = start.toISOString().split('T')[0];
    const endStr = end.toISOString().split('T')[0];

    const houseRes = await query('SELECT name FROM houses WHERE id = $1 AND company_id = $2', [house_id, company_id]);
    const house = houseRes.rows[0];
    if (!house) throw new Error('House not found or access denied');

    // Bug fix (confirmed live, 25 Oct 2026, user-reported): 1 Grafton Rd's weekly narrative said
    // 73 signals for 12-18 Oct; the user's own count of genuine TL entries was 10. Reproduced
    // exactly against production: 73 raw governance_pulses rows for that house/week, 10 once the
    // auto-generated 'Scheduled Governance Pulse' reminder placeholders are excluded -- this
    // query (the base signal set the headline count, repeats grouping and AI narrative input all
    // derive from) had no exclusion at all, unlike guidedWork.service.ts/pattern.worker.ts/
    // rm5.service.ts, which already correctly exclude reminders and non-qualifying validity
    // states (DUPLICATE/ENTERED_IN_ERROR/DISPROVED) everywhere else in the app. Dismissed/closed
    // signals are deliberately still INCLUDED here (they remain genuine recorded occurrences,
    // per doctrine) -- only reminders and confirmed-invalid records are excluded.
    const QUALIFYING_WEEKLY_PULSE = `COALESCE(description,'') <> 'Scheduled Governance Pulse'
       AND COALESCE(validity_status, 'VALID') NOT IN ('DUPLICATE', 'ENTERED_IN_ERROR', 'DISPROVED')`;

    // Step 3 & 4: Pulse Data
    const signalsRes = await query(
      `SELECT id, entry_date, entry_time, signal_type, severity, risk_domain, pattern_concern, description
       FROM governance_pulses
       WHERE house_id = $1 AND company_id = $2
       AND entry_date BETWEEN $3 AND $4
       AND ${QUALIFYING_WEEKLY_PULSE}
       ORDER BY entry_date DESC, entry_time DESC`,
      [house_id, company_id, startStr, endStr]
    );
    const signals = signalsRes.rows;

    // Step 5: Repeating Issues (Clusters)
    const clustersRes = await query(
      `SELECT risk_domain, COUNT(*) as count, ARRAY_AGG(DISTINCT pattern_concern) as concerns
       FROM governance_pulses
       WHERE house_id = $1 AND company_id = $2 AND entry_date BETWEEN $3 AND $4
       AND ${QUALIFYING_WEEKLY_PULSE}
       GROUP BY risk_domain
       HAVING COUNT(*) >= 2`,
      [house_id, company_id, startStr, endStr]
    );
    // Return repeats as an ARRAY (the UI lists them and counts them). It used to be a single
    // joined string, which the review wizard then tried to .map() over — crashing the whole
    // page. Each entry carries a human label plus its parts.
    const repeats = clustersRes.rows.map(r => {
      // r.concerns is a Postgres array_agg — it can arrive as a JS array ([null]) or as the
      // raw literal '{NULL}'. Normalise both, drop NULL/empty entries so the label reads clean.
      const concernArr: any[] = Array.isArray(r.concerns)
        ? r.concerns
        : typeof r.concerns === 'string' ? r.concerns.replace(/[{}]/g, '').split(',') : [];
      const concernsList = concernArr
        .map((c: any) => String(c ?? '').trim())
        .filter((c: string) => c && c.toUpperCase() !== 'NULL')
        .join('/');
      return {
        risk_domain: Array.isArray(r.risk_domain) ? r.risk_domain[0] : r.risk_domain,
        count: Number(r.count) || 0,
        concern: concernsList,
        label: `${Array.isArray(r.risk_domain) ? r.risk_domain[0] : r.risk_domain} (${r.count} signals${concernsList ? ', ' + concernsList : ''})`,
      };
    });

    // Step 6: Worsening (Escalating or Severity Increase)
    const worsening = signals.filter(s => s.pattern_concern === 'Escalating' || s.severity === 'Critical' || s.severity === 'High')
                             .map(s => `[${s.entry_date}] ${s.risk_domain}: ${s.severity}`).join('; ');

    // Step 9 & 10: Risks — last_effectiveness is the risk's latest FINAL effectiveness outcome
    // (was hard-coded NULL → "Unknown", which hid real evidence).
    const risksRes = await query(
      `SELECT r.id, r.title, r.trajectory, r.status,
              (SELECT COALESCE(a.effectiveness_outcome, a.effectiveness::text)
                 FROM canonical_action_state_v a
                WHERE a.risk_id = r.id AND a.company_id = r.company_id
                  AND COALESCE(a.effectiveness_outcome, a.effectiveness::text) IS NOT NULL
                ORDER BY a.effectiveness_reviewed_at DESC NULLS LAST LIMIT 1) AS last_effectiveness
       FROM canonical_risk_state_v r
       WHERE r.house_id = $1 AND r.company_id = $2 AND r.is_active`,
      [house_id, company_id]
    );

    // Step 7: Improvements — evidenced from the recorded risk trajectories, not a fixed sentence.
    const improvingCount = risksRes.rows.filter((r: any) => String(r.trajectory || '').toLowerCase().includes('improv')).length;
    const improvements = improvingCount > 0
      ? `${improvingCount} active risk(s) show an improving trajectory this period.`
      : 'No improving trajectory is evidenced from the recorded risks this period.';

    // [GOVERNANCE] Senior roles need a list of available houses to switch context
    const housesRes = await query("SELECT id, name FROM houses WHERE company_id = $1 AND status != 'closed'", [company_id]);

    // Fetch service users (residents) from pulses to populate the dropdown
    const serviceUsersRes = await query(
      `SELECT display_name as name FROM service_users WHERE house_id = $1 AND is_active = true ORDER BY display_name`,
      [house_id]
    );

    // Active leadership interventions — so the review evidences what is being DONE about the
    // recurring themes, not just what was observed.
    const interventionsRes = await query(
      `SELECT i.theme, i.intervention, i.status, i.review_date,
              (u.first_name || ' ' || u.last_name) AS owner_name
         FROM interventions i LEFT JOIN users u ON u.id = i.owner_id
        WHERE i.company_id = $1 AND i.status <> 'Complete'
          AND i.house_id = $2
        ORDER BY i.updated_at DESC LIMIT 20`,
      [company_id, house_id]
    );

    const dailyBriefs = (await query(
      `SELECT dgl.id, dgl.review_date AS date, dgl.team_brief AS summary, dgl.published_at,
              COUNT(dba.user_id)::int AS acknowledgement_count
         FROM daily_governance_log dgl
         LEFT JOIN daily_brief_acknowledgements dba ON dba.log_id = dgl.id
        WHERE dgl.company_id = $1 AND dgl.house_id = $2 AND dgl.completed = true
          AND dgl.published_at IS NOT NULL
          AND dgl.review_date BETWEEN $3::date AND $4::date
          AND NULLIF(TRIM(dgl.team_brief), '') IS NOT NULL
        GROUP BY dgl.id, dgl.review_date, dgl.team_brief, dgl.published_at
        ORDER BY dgl.review_date`, [company_id, house_id, startStr, endStr])).rows;

    const activeMeasures = (await query(
      `SELECT ra.id, ra.title AS measure,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), '') AS owner,
              ra.due_date, ra.effectiveness_due_at AS effectiveness_review_date,
              ra.status::text AS status, ra.completion_evidence AS evidence_expected
         FROM canonical_action_state_v ra
         LEFT JOIN users u ON u.id=ra.assigned_to AND u.company_id=ra.company_id
        WHERE ra.company_id=$1 AND ra.house_id=$2
          AND ra.is_open
        ORDER BY ra.due_date NULLS LAST LIMIT 30`, [company_id, house_id])).rows;

    // §23 weekly evidence contract — the additional canonical sections the review must carry.
    const safeR = async (sql: string, params: any[]) => { try { return (await query(sql, params)).rows; } catch (e) { return null; } };

    // Same-day daily-governance addenda in the week (doctrine §9.2 aggregation).
    const addenda = await safeR(
      `SELECT a.id, a.review_date AS date, a.sequence, a.reason, a.created_at,
              -- Count the STRUCTURALLY LINKED post-sign-off decisions, not the executed-prose summary,
              -- so a reason-only addendum that attests real saved decisions no longer reads as zero
              -- decisions (brief 1 §6). Fall back to the legacy summary for older addenda.
              GREATEST(COALESCE(array_length(a.decision_ids, 1), 0),
                       COALESCE(jsonb_array_length(a.decisions_summary), 0)) AS decision_count,
              (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                  'decision', gr.decision, 'concern', gr.what_is_happening, 'rationale', gr.decision_rationale,
                  'intendedOutcome', gr.intended_outcome, 'immediateAction', gr.immediate_action,
                  'monitoringTrigger', gr.monitoring_trigger, 'decidedAt', gr.created_at,
                  'reviewer', NULLIF(TRIM(COALESCE(ru.first_name,'') || ' ' || COALESCE(ru.last_name,'')), '')
                ) ORDER BY gr.created_at), '[]'::jsonb)
                 FROM governance_reviews gr LEFT JOIN users ru ON ru.id = gr.reviewed_by
                WHERE gr.company_id = a.company_id AND gr.id = ANY(a.decision_ids)) AS decisions
         FROM daily_governance_addendum a
        WHERE a.company_id = $1 AND a.house_id = $2 AND a.review_date BETWEEN $3::date AND $4::date
        ORDER BY a.review_date, a.sequence`, [company_id, house_id, startStr, endStr]);

    // Field report (18 Nov 2026): a decision made on a signal AFTER its day was signed off is real
    // (saved to governance_reviews) but the signed day's evidence_snapshot is frozen at sign-off time
    // and never reflects it, and the addenda query above only sees decisions an RM explicitly
    // attested via "Log addendum" — a decision made through the ordinary review flow after sign-off,
    // with nobody separately opening that dialog, was silently invisible to this report. Surface any
    // such decision directly (never losing it) and flag it below so the RM is prompted to formally
    // attest it via a signed addendum.
    const unattestedLateDecisions = await safeR(
      `SELECT gr.id, gr.review_date, gr.created_at, gr.decision, gr.what_is_happening,
              gr.decision_rationale, gr.intended_outcome, gr.immediate_action, gr.monitoring_trigger,
              NULLIF(TRIM(COALESCE(ru.first_name,'') || ' ' || COALESCE(ru.last_name,'')), '') AS reviewer,
              dgl.review_date::text AS log_date
         FROM governance_reviews gr
         JOIN daily_governance_log dgl
           ON dgl.company_id = gr.company_id AND dgl.house_id = gr.service_id
          AND dgl.review_date = gr.review_date::date
         LEFT JOIN users ru ON ru.id = gr.reviewed_by
        WHERE gr.company_id = $1 AND gr.service_id = $2
          AND dgl.completed = true
          AND dgl.review_date BETWEEN $3::date AND $4::date
          AND gr.created_at > COALESCE(dgl.published_at, dgl.completed_at, dgl.updated_at)
          AND NOT EXISTS (
            SELECT 1 FROM daily_governance_addendum a
             WHERE a.parent_log_id = dgl.id AND gr.id = ANY(a.decision_ids))
        ORDER BY gr.created_at`, [company_id, house_id, startStr, endStr]);

    // Escalations touching the week: opened, closed, overdue or reopened.
    const escalations = await safeR(
      `SELECT e.id, e.reason, e.priority::text AS priority, e.created_at, e.due_by,
              COALESCE(e.closed_at, e.resolved_at) AS closed_at, e.is_open, e.is_overdue,
              (e.lifecycle_status = 'Reopened') AS reopened
         FROM canonical_escalation_state_v e
        WHERE e.company_id = $1 AND e.house_id = $2
          AND (e.created_at BETWEEN $3::timestamptz AND ($4::date + 1)::timestamptz
               OR COALESCE(e.closed_at, e.resolved_at) BETWEEN $3::timestamptz AND ($4::date + 1)::timestamptz
               OR e.is_open)
        ORDER BY e.created_at DESC LIMIT 40`, [company_id, house_id, startStr, endStr]);

    // Actions completed in the week, with their completion evidence and effectiveness state.
    const completedActions = await safeR(
      `SELECT ra.id, ra.title, ra.completed_at, ra.completion_evidence,
              COALESCE(ra.effectiveness_outcome, ra.effectiveness::text) AS effectiveness,
              ra.review_requirement
         FROM canonical_action_state_v ra
        WHERE ra.company_id = $1 AND ra.house_id = $2
          AND ra.completed_at BETWEEN $3::timestamptz AND ($4::date + 1)::timestamptz
        ORDER BY ra.completed_at DESC LIMIT 40`, [company_id, house_id, startStr, endStr]);

    // Canonical pattern state for the service (forming/confirmed/dismissed/resolved) — replaces
    // relying on the broad-domain "repeats" grouping as the pattern truth.
    const patterns = await safeR(
      `SELECT sc.id, sc.cluster_label, sc.canonical_status, sc.scope::text AS scope,
              sc.is_active, sc.review_outcome, sc.last_reviewed_at
         FROM canonical_pattern_state_v sc
        WHERE sc.company_id = $1 AND sc.house_id = $2
        ORDER BY sc.is_active DESC, sc.last_reviewed_at DESC NULLS LAST LIMIT 30`, [company_id, house_id]);

    // Serious incidents in the week + reconstruction status.
    const incidents = await safeR(
      `SELECT i.id, i.title, i.severity::text AS severity, i.status, i.occurred_at,
              (SELECT ir.status FROM incident_reconstruction ir WHERE ir.incident_id = i.id ORDER BY ir.created_at DESC LIMIT 1) AS reconstruction_status
         FROM incidents i
        WHERE i.company_id = $1 AND i.house_id = $2
          AND COALESCE(i.occurred_at, i.created_at) BETWEEN $3::timestamptz AND ($4::date + 1)::timestamptz
        ORDER BY COALESCE(i.occurred_at, i.created_at) DESC LIMIT 20`, [company_id, house_id, startStr, endStr]);

    const evidenceGaps: string[] = [];
    if (dailyBriefs.length < 7) evidenceGaps.push(`${7 - dailyBriefs.length} day(s) have no completed published Daily Team Brief in the selected week.`);
    for (const [name, rows] of [['addenda', addenda], ['escalations', escalations], ['completed actions', completedActions], ['patterns', patterns], ['incidents', incidents]] as const) {
      if (rows === null) evidenceGaps.push(`Weekly ${name} evidence source could not be loaded — this section is incomplete.`);
    }
    if (unattestedLateDecisions && unattestedLateDecisions.length > 0) {
      evidenceGaps.push(`${unattestedLateDecisions.length} decision(s) made after the day's sign-off have not yet been formally logged as a same-day addendum.`);
    }
    if (signals.some((s: any) => ['High','Critical'].includes(String(s.severity))) && activeMeasures.length === 0) evidenceGaps.push('High/critical activity is recorded but no active measure is linked to this service.');
    activeMeasures.filter((m: any) => !m.owner).slice(0, 3).forEach((m: any) => evidenceGaps.push(`No owner recorded for active measure: ${m.measure}.`));

    return {
      house_id,
      house_name: house.name,
      available_houses: housesRes.rows,
      service_users: serviceUsersRes.rows,
      week_range: { start: startStr, end: endStr },
      anticipated: await this.buildAnticipatedRisks(company_id, house_id),
      weekly_evidence: {
        daily_briefs: dailyBriefs, brief_days: dailyBriefs.length, active_measures: activeMeasures,
        addenda: addenda || [], escalations: escalations || [], completed_actions: completedActions || [],
        patterns: patterns || [], serious_incidents: incidents || [],
        unattested_late_decisions: unattestedLateDecisions || [],
        evidence_gaps: evidenceGaps,
      },
      auto_population: {
        pulse_count: signals.length,
        signals: signals,
        repeats: repeats,
        worsening: worsening,
        improvements: improvements,
        active_risks: risksRes.rows.map(r => ({
          id: r.id,
          title: r.title,
          current_trajectory: r.trajectory,
          last_effectiveness: r.last_effectiveness || 'Unknown'
        })),
        interventions: interventionsRes.rows,
      }
    };
  }

  // 28 Oct developer instructions (Revision 3, §6 "Validate input facts and every factual
  // output"): weekly drafting had no post-generation factual gate at all -- narrative.service.ts
  // (the frozen-report path) already validates its AI draft against supplied canonical facts via
  // contradictsFacts() and falls back to deterministic wording on a contradiction; weekly drafting
  // simply returned whatever the model produced. This is the weekly-drafting equivalent, checked
  // against the exact facts object this draft was grounded on.
  contradictsWeeklyFacts(text: string, facts: any): boolean {
    const t = String(text || '').toLowerCase();
    if (!t) return false;
    if ((facts.signals_recorded || 0) > 0 && /no signals? (?:were|was|are|is) (?:recorded|identified)/i.test(t)) return true;
    if ((facts.high_or_critical_signals || 0) > 0 && /no high.{0,10}critical|no high\/critical/i.test(t)) return true;
    if (Array.isArray(facts.active_risks) && facts.active_risks.length > 0 && /no (?:open |active )?risks? (?:were|was|are|is) (?:open|identified|recorded)/i.test(t)) return true;
    if (Array.isArray(facts.leadership_interventions) && facts.leadership_interventions.length > 0 && /no (?:leadership )?interventions?/i.test(t)) return true;
    return false;
  }

  // Deterministic, fact-only fallback — used when the AI draft fails validation (twice) or AI is
  // unavailable mid-draft. Never fills the gap with plausible-sounding invented content.
  deterministicWeeklyNarrative(facts: any): { narrative: string; lessons_learnt: string } {
    const risks = (facts.active_risks || []).length;
    const interventions = (facts.leadership_interventions || []).length;
    const narrative = [
      `${facts.service || 'This service'} recorded ${facts.signals_recorded || 0} signal(s) for the week ${facts.week || ''}, including ${facts.high_or_critical_signals || 0} High or Critical.`,
      `${risks} active risk(s) and ${interventions} recorded leadership intervention(s) are shown in the supplied data.`,
      'This is a deterministic, fact-only summary. The AI-drafted narrative could not be validated against the recorded facts and was not used — the manager must complete this section directly.',
    ].join(' ');
    return { narrative, lessons_learnt: '' };
  }

  // AI-drafted narrative for the weekly governance review. Grounded strictly in the same
  // structured data the review auto-populates from — the model phrases it, it never invents facts.
  // Returns a draft the manager edits and signs off; nothing is finalised by AI.
  async aiDraftNarrative(company_id: string, house_id: string, week_ending: string) {
    if (!aiService.available()) throw new Error('AI narrative is not enabled on this server.');
    const data: any = await this.prepareReview(company_id, house_id, week_ending);
    const sector = (await query(`SELECT sector FROM houses WHERE id = $1`, [house_id])).rows[0]?.sector || 'SUPPORTED_LIVING';
    const ap = data.auto_population || {};
    const signals: any[] = Array.isArray(ap.signals) ? ap.signals : [];
    const hi = signals.filter((s) => ['High', 'Critical'].includes(s.severity)).length;
    // 24 Nov 2026 brief ("Weekly Review: minimal-risk corrections"): the draft previously used only
    // aggregate counts and asked the model to invent learning. Reusing prepareReview's own
    // weekly_evidence.daily_briefs here (same data retrieval/authorisation already used to render
    // the Collective Daily Team Briefing section) grounds the draft in what was actually recorded
    // each completed day, not just totals. Excludes drafts (daily_briefs is already completed +
    // published only) and other services (already scoped to this house_id).
    const dailyBriefs: any[] = Array.isArray(data.weekly_evidence?.daily_briefs) ? data.weekly_evidence.daily_briefs : [];

    // A compact, factual snapshot — the ONLY thing the model is allowed to use.
    const facts = {
      service: data.house_name,
      sector: sector === 'DOMICILIARY' ? 'Domiciliary Care' : 'Supported Living',
      week: `${data.week_range?.start} to ${data.week_range?.end}`,
      signals_recorded: ap.pulse_count ?? signals.length,
      high_or_critical_signals: hi,
      recurring_or_repeat_concerns: asList(ap.repeats),
      worsening: asList(ap.worsening),
      improvements: asList(ap.improvements),
      active_risks: (ap.active_risks || []).map((r: any) => ({ title: r.title, trajectory: r.current_trajectory, last_effectiveness: r.last_effectiveness })),
      leadership_interventions: (ap.interventions || []).map((i: any) => ({ theme: i.theme, intervention: i.intervention, status: i.status, owner: i.owner_name })),
      overall_position_selected: data?.content?.step14_overall_position || null,
      completed_daily_governance_reviews: dailyBriefs.map((b: any) => ({ date: b.date, review: b.summary })),
    };

    const system = [
      'You are a governance assistant for a UK CQC-regulated care provider, drafting the weekly governance review narrative.',
      'Write in measured, professional, regulator-ready British English. Be concise and specific.',
      'Summarise only the supplied completed Daily Governance Reviews. Consolidate repetition.',
      'Report recorded events, decisions, monitoring, outcomes and outstanding concerns. Do not invent actions, recommendations, opinions, learning or effectiveness.',
      'If information is missing, say it was not recorded. Return a concise factual narrative; do not generate new lessons.',
      'CRITICAL GROUNDING RULES:',
      '- Use ONLY the data provided in the user message. Do NOT invent, infer, or assume anything about residents, staff, or events.',
      '- If something is not in the data, do not mention it. Never state a number that is not in the data.',
      '- Do not use residents\' full names. Refer to people generically unless an initial/label is provided.',
      '- The tone reflects leadership oversight: what the picture is, what is being done about it, and the position.',
      'Return STRICT JSON with exactly two string fields: "narrative" (2-4 short paragraphs, factual summary only) and "lessons_learnt" (leave this an empty string — the Registered Manager records learning directly, never generated).',
    ].join('\n');
    const user = `Draft the weekly governance review narrative for this service and week. Data (JSON):\n${JSON.stringify(facts, null, 2)}`;

    let out = await aiService.generateJSON<{ narrative?: string; lessons_learnt?: string; text?: string }>(system, user, 900);
    let narrative = out.narrative || out.text || '';
    let failed = this.contradictsWeeklyFacts(narrative, facts);

    // One retry with the specific contradiction named, per doctrine ("retry with precise errors").
    if (failed) {
      logger.error('[weekly-narrative] generated draft failed factual validation; retrying once');
      const retryUser = `${user}\n\nYour previous draft contradicted the supplied facts (it stated zero/none of something the data shows is non-zero). Re-draft using ONLY the figures above; do not state "no signals", "no risks" or similar when the data shows a non-zero count.`;
      out = await aiService.generateJSON<{ narrative?: string; lessons_learnt?: string; text?: string }>(system, retryUser, 900);
      narrative = out.narrative || out.text || '';
      failed = this.contradictsWeeklyFacts(narrative, facts);
    }

    if (failed) {
      logger.error('[weekly-narrative] retry still failed factual validation; deterministic fallback used');
      const fallback = this.deterministicWeeklyNarrative(facts);
      return {
        narrative: fallback.narrative,
        lessons_learnt: fallback.lessons_learnt,
        grounded_on: facts,
        provenance: {
          source: 'deterministic-template' as const,
          provider: null, model: null,
          prompt_version: 'weekly-narrative-v1',
          generated_at: new Date().toISOString(),
        },
        label: 'The AI draft could not be validated against the recorded facts and was not used — this is a deterministic, fact-only summary. Review and complete it directly before approval.',
      };
    }

    return {
      narrative,
      lessons_learnt: out.lessons_learnt || '',
      grounded_on: facts,
      // Structural provenance (doctrine §24) — persist this with the review instead of inferring
      // AI authorship by string-comparing the draft against the editable field.
      provenance: {
        source: 'ai' as const,
        provider: 'openai-compatible',
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        prompt_version: 'weekly-narrative-v1',
        generated_at: new Date().toISOString(),
      },
      label: 'AI-assisted draft — generated from the listed canonical evidence. Review, amend and approve before sign-off; the approver remains accountable for the final wording.',
    };
  }

  async findByHouse(company_id: string, house_id: string, limit = 10) {
// ...
    const result = await query(
      `SELECT wr.*, u.first_name || ' ' || u.last_name AS created_by_name, h.name AS house_name
       FROM weekly_reviews wr
       JOIN users u ON u.id = wr.created_by
       JOIN houses h ON h.id = wr.house_id
       WHERE wr.company_id = $1 AND wr.house_id = $2
       ORDER BY wr.week_ending DESC LIMIT $3`,
      [company_id, house_id, limit]
    );
    return result.rows;
  }

  async findById(id: string, company_id: string) {
    const result = await query(
      `SELECT wr.*, u.first_name || ' ' || u.last_name AS created_by_name, h.name AS house_name,
              NULLIF(TRIM(COALESCE(pu.first_name,'') || ' ' || COALESCE(pu.last_name,'')), '') AS published_by_name
       FROM weekly_reviews wr
       JOIN users u ON u.id = wr.created_by
       JOIN houses h ON h.id = wr.house_id
       LEFT JOIN users pu ON pu.id = wr.published_by
       WHERE wr.id = $1 AND wr.company_id = $2`,
      [id, company_id]
    );
    const row = result.rows[0];
    if (row) row.team_report = await this.buildTeamReport(row, company_id);
    return row;
  }

  // "Show the work first" overview (weekly-review brief): every active service for the CURRENT
  // reporting period with one status each — Not started / In progress / Awaiting validation /
  // Completed, plus an Overdue modifier once the shared due day/time has passed. One review per
  // service-period (the table is UNIQUE on house_id+week_ending), so completing one service never
  // removes the others. Period, due day/time and matching are Europe/London and ISO-week based,
  // consistent with the My Work weekly backlog.
  async overview(company_id: string) {
    const rows = (await query(
      `WITH cfg AS (
         -- Effective-dated schedule: the version in force today (changes are stored future-dated,
         -- so a schedule change never moves the current/existing period's due date). Falls back to
         -- the company columns if no version row exists yet.
         SELECT COALESCE(NULLIF(c.governance_timezone,''),'Europe/London') AS tz,
                COALESCE(v.review_dow, c.weekly_governance_review_dow, 1) AS dow,
                COALESCE(v.review_time, c.weekly_governance_review_time, '09:00'::time) AS rt
           FROM companies c
           LEFT JOIN LATERAL (
             SELECT review_dow, review_time FROM company_schedule_versions
              WHERE company_id=c.id AND effective_from <= (NOW() AT TIME ZONE COALESCE(NULLIF(c.governance_timezone,''),'Europe/London'))::date
              ORDER BY effective_from DESC LIMIT 1
           ) v ON TRUE
          WHERE c.id=$1
       ), clk AS (
         SELECT (NOW() AT TIME ZONE tz)::date AS local_date, (NOW() AT TIME ZONE tz) AS local_now, cfg.* FROM cfg
       ), period AS (
         -- The reviewed period is the completed week ENDING THE DAY BEFORE the configured review
         -- day (e.g. dow=Monday => period ends the prior Sunday, due Monday morning), matching
         -- guidedWork.service.ts's definition exactly -- that is what review rows are actually
         -- saved against. Computing end_date as "most recent occurrence of dow" instead lands on
         -- TODAY when today IS the review day, a day ahead of the real period, which left genuinely
         -- completed reviews showing as Not started on the due day itself.
         SELECT (local_date - ((EXTRACT(DOW FROM local_date)::int - ((dow - 1 + 7) % 7) + 7) % 7)) AS end_date,
                dow, local_now, rt, tz FROM clk
       ), per AS (
         SELECT end_date, (end_date - 6) AS start_date, (end_date + 1 + rt) AS due_local, local_now FROM period
       )
       SELECT h.id, h.name,
              per.start_date, per.end_date, per.due_local, per.local_now,
              wr.id AS review_id, wr.status, wr.step_reached, wr.updated_at,
              wr.published_at, wr.rm_finalised_at, wr.validation_status, wr.week_ending,
              COALESCE(
                NULLIF(TRIM(COALESCE(ar.first_name,'') || ' ' || COALESCE(ar.last_name,'')),''),
                NULLIF(TRIM(COALESCE(cu.first_name,'') || ' ' || COALESCE(cu.last_name,'')),'')
              ) AS reviewer_name
         FROM per
         CROSS JOIN houses h
         LEFT JOIN users ar ON ar.id = h.assigned_reviewer_id
         LEFT JOIN LATERAL (
           SELECT * FROM weekly_reviews w
            WHERE w.company_id=$1 AND w.house_id=h.id
              AND date_trunc('week', w.week_ending) = date_trunc('week', per.end_date)
            ORDER BY w.updated_at DESC NULLS LAST LIMIT 1
         ) wr ON TRUE
         LEFT JOIN users cu ON cu.id = COALESCE(wr.rm_finalised_by, wr.created_by)
        WHERE h.company_id=$1 AND h.status = 'active'
        ORDER BY h.name`,
      [company_id]
    )).rows;

    let period: any = null;
    const services = rows.map((r: any) => {
      period = period || { start: r.start_date, end: r.end_date, due: r.due_local };
      const s = String(r.status || '');
      const overdue = new Date(r.local_now).getTime() > new Date(r.due_local).getTime();
      let state: 'NOT_STARTED' | 'IN_PROGRESS' | 'AWAITING_VALIDATION' | 'COMPLETED';
      if (!r.review_id) state = 'NOT_STARTED';
      else if (s === 'published' || s === 'LOCKED') state = 'COMPLETED';
      else if (s === 'pending_validation') state = 'AWAITING_VALIDATION';
      else state = 'IN_PROGRESS';
      return {
        house_id: r.id, house_name: r.name, review_id: r.review_id || null,
        week_ending: r.week_ending || r.end_date,
        state,
        // Overdue only modifies work that is not yet finished for the period.
        overdue: overdue && (state === 'NOT_STARTED' || state === 'IN_PROGRESS'),
        step_reached: r.step_reached || 0,
        last_saved_at: r.updated_at || null,
        completed_at: r.published_at || r.rm_finalised_at || null,
        validation_status: r.validation_status || null,
        reviewer_name: r.reviewer_name || null,
      };
    });
    const completed = services.filter((s) => s.state === 'COMPLETED').length;
    return {
      period: period ? { start: period.start, end: period.end, due: period.due } : null,
      summary: { completed, total: services.length },
      services,
    };
  }

  // Finalised reviews awaiting a Director/RI validation decision — the queue behind the
  // "weekly reviews to validate" item, so a validator can pick one instead of hitting a
  // non-existent /weekly-reviews/validate id.
  async awaitingValidation(company_id: string) {
    const result = await query(
      `SELECT wr.id, wr.week_ending, wr.status, wr.validation_status, wr.rm_finalised_at,
              u.first_name || ' ' || u.last_name AS created_by_name, h.name AS house_name
         FROM weekly_reviews wr
         JOIN users u ON u.id = wr.created_by
         JOIN houses h ON h.id = wr.house_id
        WHERE wr.company_id = $1 AND wr.status = 'pending_validation'
        ORDER BY wr.rm_finalised_at DESC NULLS LAST, wr.week_ending DESC`,
      [company_id]
    );
    return result.rows;
  }

  // Read-only presentation enrichment for the team-facing Weekly Governance Team Report.
  // Assembled ONLY from records already published in the selected week — signals grouped by
  // domain (with a trajectory only where one is recorded on an open risk), the week's daily
  // team briefs, and the service's active measures. No governance decision is recalculated and
  // no trajectory/conclusion is invented; unknowns are returned null and shown as gaps in the UI.
  async buildTeamReport(row: any, company_id: string) {
    const p = [company_id, row.house_id, row.week_ending];
    const domainGroups = (await query(
      `WITH dg AS (
         SELECT (gp.risk_domain)[1] AS domain, COUNT(*)::int AS signal_count,
                COUNT(*) FILTER (WHERE gp.severity::text IN ('High','Critical'))::int AS high_critical
           FROM governance_pulses gp
          WHERE gp.company_id = $1 AND gp.house_id = $2
            AND gp.entry_date BETWEEN ($3::date - INTERVAL '6 days') AND $3::date
            AND COALESCE(array_length(gp.risk_domain, 1), 0) > 0
          GROUP BY (gp.risk_domain)[1]
       )
       SELECT dg.domain, dg.signal_count, dg.high_critical,
              (SELECT r.trajectory::text FROM canonical_risk_state_v r
                 WHERE r.company_id = $1 AND r.house_id = $2 AND r.risk_domain::text = dg.domain
                   AND r.is_active
                 ORDER BY r.updated_at DESC NULLS LAST LIMIT 1) AS trajectory
         FROM dg ORDER BY dg.signal_count DESC`, p)).rows;

    // A concise one-line source entry per day: the collective summary carries the narrative, and
    // these dated headlines are the retained "source trail" (not the full brief, which lives in
    // Daily Governance). `summary` is kept for reconstruction; `headline` is what the report shows.
    const headlineOf = (s: string) => {
      const first = String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
      return first.length > 160 ? `${first.slice(0, 157)}…` : first;
    };
    const events = (await query(
      `SELECT dgl.id, dgl.review_date AS date, dgl.team_brief AS summary,
              (SELECT (gp.risk_domain)[1] FROM governance_pulses gp
                WHERE gp.company_id=dgl.company_id AND gp.house_id=dgl.house_id AND gp.entry_date=dgl.review_date
                  AND COALESCE(array_length(gp.risk_domain,1),0)>0 ORDER BY gp.created_at LIMIT 1) AS theme,
              -- Signed reports keep their frozen snapshot; the live fallback now carries the FULL
              -- decision (not status alone): concern, decision, rationale, intended outcome, evidence,
              -- reviewer and the actual decision time, so a report explains the decision (briefs R1–R3).
              -- Field report (23 Nov 2026): a signed day's evidence_snapshot is captured verbatim
              -- at sign-off (dailyGovernance.service.ts) with no 'Scheduled Governance Pulse'
              -- exclusion of its own, unlike the live-fallback subquery below -- so a report built
              -- from a signed snapshot showed the reminder placeholder again even though the live
              -- path already excludes it. Filter BOTH paths here, after the COALESCE, so the
              -- exclusion applies uniformly without touching the frozen snapshot itself.
              (SELECT COALESCE(jsonb_agg(sig), '[]'::jsonb)
                 FROM jsonb_array_elements(
                  COALESCE((dgl.evidence_snapshot::jsonb)->'signals',
                (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'id',gp.id,'person',gp.related_person,'domain',(gp.risk_domain)[1],
                   'description',gp.description,'severity',gp.severity,'reviewStatus',gp.review_status,
                   -- 16 Nov 2026 closed-loop audit: this independently re-assembled the decision
                   -- narrative and dropped immediate_action/monitoring_trigger that
                   -- DailyOversightBoard.tsx's own brief now carries — a weekly review and the
                   -- daily brief it was built from disagreed on what detail existed for the same
                   -- decision.
                   'signalImmediateAction',gp.immediate_action,
                   'decision',gr.decision,
                   'decisionId',gr.id,
                   'concern',gr.what_is_happening,
                   'rationale',gr.decision_rationale,
                   'intendedOutcome',gr.intended_outcome,
                   'immediateAction',gr.immediate_action,
                   'monitoringTrigger',gr.monitoring_trigger,
                   'decisionEvidence',gr.evidence,
                   'reviewer',NULLIF(TRIM(COALESCE(ru.first_name,'') || ' ' || COALESCE(ru.last_name,'')),''),
                   'decidedAt',gr.created_at,
                   'followUpDue',gr.due_at
                 ) ORDER BY COALESCE(gp.created_at,gp.entry_date::timestamptz)), '[]'::jsonb)
                   FROM governance_pulses gp
                   LEFT JOIN LATERAL (
                     SELECT gr.* FROM governance_reviews gr
                      WHERE gr.company_id=gp.company_id AND gr.pulse_entry_id=gp.id
                      ORDER BY gr.created_at DESC LIMIT 1
                   ) gr ON true
                   LEFT JOIN users ru ON ru.id = gr.reviewed_by AND ru.company_id = gp.company_id
                  WHERE gp.company_id=dgl.company_id AND gp.house_id=dgl.house_id AND gp.entry_date=dgl.review_date
                    -- Field report (12 Nov 2026): "these are scheduled pre-made schedules, can we
                    -- have only the actuals appearing" -- this subquery had no exclusion at all,
                    -- unlike the QUALIFYING_WEEKLY_PULSE filter already applied elsewhere in this
                    -- same file (prepareReview, above). The auto-generated 'Scheduled Governance
                    -- Pulse' reminder placeholder was printed as a real signal, repeated once per
                    -- scheduled reminder that day, each with no RM decision because nobody reviews
                    -- a placeholder -- "HOW EVENTS UNFOLDED" filled up with identical empty rows
                    -- instead of the real content recorded that day.
                    AND COALESCE(gp.description,'') <> 'Scheduled Governance Pulse'
                    AND COALESCE(gp.validity_status::text, 'VALID') NOT IN ('DUPLICATE', 'ENTERED_IN_ERROR', 'DISPROVED'))
              )) sig
                WHERE COALESCE(sig->>'description','') <> 'Scheduled Governance Pulse'
              ) AS signals
         FROM daily_governance_log dgl
        WHERE dgl.company_id=$1 AND dgl.house_id=$2
          AND dgl.review_date BETWEEN ($3::date - INTERVAL '6 days') AND $3::date
        ORDER BY dgl.review_date`, p)).rows
      .map((e:any)=>({ ...e, headline: headlineOf(e.summary) }));

    // "Area" is the governance theme, not the word "Governance": use the linked risk's domain,
    // else the originating signal's domain (source pulse), else the source cluster's domain.
    const measures = (await query(
      `SELECT ra.id,
              COALESCE(rk.risk_domain::text, (gp.risk_domain)[1], sc.risk_domain, 'Governance') AS area,
              ra.title AS measure,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), '') AS owner,
              ra.due_date, ra.effectiveness_due_at AS effectiveness_review_date,
              ra.status::text AS status, ra.completion_evidence AS evidence_expected, ra.created_at
         FROM canonical_action_state_v ra
         LEFT JOIN risks rk ON rk.id = ra.risk_id AND rk.company_id = ra.company_id
         LEFT JOIN governance_pulses gp ON gp.id = ra.source_pulse_id
         LEFT JOIN signal_clusters sc ON sc.id = ra.source_cluster_id
         LEFT JOIN users u ON u.id = ra.assigned_to AND u.company_id = ra.company_id
        WHERE ra.company_id = $1 AND ra.house_id = $2
          AND ra.is_open
        ORDER BY ra.due_date NULLS LAST LIMIT 20`, [company_id, row.house_id])).rows;

    // Active leadership interventions (the improvement PLAN) with their DERIVED delivery evidence —
    // relevant action coverage and the latest effectiveness outcome read from the canonical action
    // state, never a separate copy (intervention brief §2/§4). Reports show plan, owner, expected
    // outcome, progress, effectiveness and remaining gaps; completion is implementation, not success.
    const leadership_interventions = (await query(
      `SELECT i.id, i.theme, i.intervention AS plan, i.status, i.expected_outcome, i.review_date,
              (i.house_id IS NULL) AS org_wide,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS owner,
              (SELECT COUNT(*) FROM canonical_action_state_v ra
                WHERE ra.company_id = i.company_id
                  AND (ra.id = i.linked_action_id
                       OR ra.id IN (SELECT l.action_id FROM intervention_action_links l WHERE l.intervention_id = i.id AND l.removed_at IS NULL)
                       OR (i.linked_risk_id IS NOT NULL AND ra.risk_id = i.linked_risk_id))
                  AND ra.canonical_status <> 'CANCELLED') AS actions_total,
              (SELECT COUNT(*) FROM canonical_action_state_v ra
                WHERE ra.company_id = i.company_id
                  AND (ra.id = i.linked_action_id
                       OR ra.id IN (SELECT l.action_id FROM intervention_action_links l WHERE l.intervention_id = i.id AND l.removed_at IS NULL)
                       OR (i.linked_risk_id IS NOT NULL AND ra.risk_id = i.linked_risk_id))
                  AND ra.is_completed) AS actions_completed,
              (SELECT COALESCE(a.effectiveness_outcome, a.effectiveness::text)
                 FROM canonical_action_state_v a
                WHERE a.company_id = i.company_id
                  AND (a.id = i.linked_action_id
                       OR a.id IN (SELECT l.action_id FROM intervention_action_links l WHERE l.intervention_id = i.id AND l.removed_at IS NULL)
                       OR (i.linked_risk_id IS NOT NULL AND a.risk_id = i.linked_risk_id))
                  AND COALESCE(a.effectiveness_outcome, a.effectiveness::text) IS NOT NULL
                ORDER BY a.effectiveness_reviewed_at DESC NULLS LAST LIMIT 1) AS latest_effectiveness
         FROM interventions i
         LEFT JOIN users u ON u.id = i.owner_id AND u.company_id = i.company_id
        WHERE i.company_id = $1 AND i.status <> 'Complete'
          AND i.house_id = $2
        ORDER BY i.updated_at DESC LIMIT 20`, [company_id, row.house_id])).rows;

    // Escalation monitoring reviews recorded this week — each is a dated, accountable decision to
    // keep an escalation open, with its complete snapshot (owner, evidence watched, trigger, next
    // review). The report must carry this detail, not reduce it to "Monitor" (monitoring brief §4).
    // Field report (12 Nov 2026): "Evidence to watch" and "Trigger for action/escalation" showed
    // "Not recorded" almost every time -- confirmed this query was reading escalation_actions.
    // metadata, a JSONB blob nothing in the live Monitor-decision flow writes to. The real data
    // (governanceDecisionsService.executeInTx, Daily Governance Review's Monitor decision) is
    // saved to governance_reviews' own columns instead: monitoring_trigger, evidence (the
    // monitoring observation/what to watch for), decision_owner_id (the monitoring owner) and
    // due_at (next review). "Monitoring owner" occasionally showed a real name only because a
    // handful of older rows happened to carry it in escalation_actions.metadata from a
    // since-replaced flow -- everything recorded through the current decision flow was invisible.
    const monitoring_reviews = (await query(
      `SELECT gr.id, gr.created_at AS reviewed_at,
              COALESCE(NULLIF(TRIM(e.reason), ''), NULLIF(TRIM(gp.description), ''), gr.what_is_happening) AS concern,
              gr.what_is_happening AS note,
              NULLIF(TRIM(COALESCE(ru.first_name,'') || ' ' || COALESCE(ru.last_name,'')),'') AS reviewed_by,
              NULLIF(TRIM(COALESCE(ou.first_name,'') || ' ' || COALESCE(ou.last_name,'')),'') AS monitoring_owner,
              gr.evidence AS evidence_to_observe,
              gr.monitoring_trigger,
              gr.due_at AS next_review_at
         FROM governance_reviews gr
         LEFT JOIN escalations e ON e.id = gr.escalation_id AND e.company_id = gr.company_id
         LEFT JOIN governance_pulses gp ON gp.id = gr.pulse_entry_id AND gp.company_id = gr.company_id
         LEFT JOIN users ru ON ru.id = gr.reviewed_by AND ru.company_id = gr.company_id
         LEFT JOIN users ou ON ou.id = gr.decision_owner_id AND ou.company_id = gr.company_id
        WHERE gr.company_id = $1 AND gr.service_id = $2 AND gr.decision = 'Monitor'
          AND gr.created_at::date BETWEEN ($3::date - INTERVAL '6 days') AND $3::date
        ORDER BY gr.created_at DESC`, p)).rows;

    // Structured learning recorded this week, for leadership scrutiny (learning brief L6). Shows
    // concern/lesson/change/progress with provenance; AI suggestions are flagged, never presented as
    // approved human learning. Empty learning is shown honestly rather than invented.
    const learning_records = (await query(
      `SELECT lr.id, lr.source_type, lr.state, lr.what_happened, lr.what_learnt, lr.change_needed,
              lr.no_learning_reason, lr.progress, lr.review_date, lr.is_ai_suggested,
              (lr.approved_at IS NOT NULL) AS approved,
              lr.house_id IS NULL AS org_wide, lr.created_at,
              NULLIF(TRIM(COALESCE(au.first_name,'') || ' ' || COALESCE(au.last_name,'')),'') AS author,
              ra.title AS linked_action_title, ra.status::text AS linked_action_status
         FROM learning_records lr
         LEFT JOIN users au ON au.id = lr.author_id
         LEFT JOIN risk_actions ra ON ra.id = lr.linked_action_id
        WHERE lr.company_id = $1 AND lr.house_id = $2
          AND lr.created_at::date BETWEEN ($3::date - INTERVAL '6 days') AND $3::date
        ORDER BY lr.created_at DESC`, p)).rows;

    const signals_reviewed = domainGroups.reduce((n: number, g: any) => n + (g.signal_count || 0), 0);
    const high_critical = domainGroups.reduce((n: number, g: any) => n + (g.high_critical || 0), 0);
    return {
      monitoring_reviews,
      leadership_interventions,
      learning_records,
      prepared_by: row.published_by_name || row.created_by_name,
      period_start: null,
      signals_reviewed,
      high_critical,
      main_domain_count: domainGroups.filter((g: any) => g.signal_count > 0).length,
      domain_groups: domainGroups,
      events,
      measures,
      collective_daily_brief_summary: String(row.content?.collective_daily_brief_summary || '').trim() || null,
      // events now also carries days whose sign-off was missed (so their real signal decisions are
      // never lost from the report) — brief_days must still count only days with an actual published
      // brief, not every day with any event row, or an unsigned day would misreport as briefed.
      brief_days: events.filter((e: any) => String(e.summary || '').trim()).length,
      evidence_gaps: [
        ...(events.length < 7 ? [`${7 - events.length} day(s) have no completed published Daily Team Brief in the selected week.`] : []),
        ...((row.content?.unresolved_concerns_text || '').trim() ? [] : ['The RM has not recorded a separate unresolved-concerns summary.'])
      ],
    };
  }

  async complete(id: string, company_id: string, user_id: string) {
    const existing = await this.findById(id, company_id);
    if (!existing) throw new Error('Review not found');

    const result = await query(
      `UPDATE weekly_reviews 
       SET status = 'LOCKED', updated_at = NOW() 
       WHERE id = $1 AND company_id = $2 
       RETURNING *`,
      [id, company_id]
    );
    return result.rows[0];
  }

  async finalise(id: string, company_id: string, user_id: string) {
    const existing = await this.findById(id, company_id);
    if (!existing) throw new Error('Review not found');

    const houseRes = await query('SELECT name FROM houses WHERE id = $1', [existing.house_id]);
    const houseName = houseRes.rows[0]?.name || 'Service';

    // Finding G: gate on an overall position and an RM-authored narrative (own words,
    // >=40 chars, not the machine draft), and capture a signed acknowledgement.
    const content = existing.content || {};
    const position = existing.overall_position || content.step14_overall_position;
    if (!position) throw new Error('An overall service position is required before finalising.');
    const narrative = String(content.step15_narrative || '').trim();
    const draft = String(content.step15_narrative_draft || '').trim();
    // Doctrine §24: an AI-assisted narrative may be finalised as-is because its provenance
    // (provider/model/prompt-version) and the approving RM are recorded structurally on the review,
    // which is the accountability the doctrine requires — so this no longer hard-blocks on the RM
    // not having reworded the AI draft.
    if (!narrative) throw new Error('A Registered Manager narrative in your own words is required before finalising.');
    if (draft && narrative === draft) throw new Error('The governance narrative must be your own words, not the machine-generated draft.');
    // Finding L: Lessons Learnt + a week-ahead anticipated-risks decision are required.
    if (!String(content.lessons_learnt || '').trim()) throw new Error('Lessons Learnt is required before finalising.');
    if (!String(content.collective_daily_brief_summary || '').trim()) {
      throw new Error('A collective Daily Team Briefing summary is required before finalising.');
    }
    if (!String(content.unresolved_concerns_text || '').trim()) {
      throw new Error('Record what remains a concern/not rectified, or explicitly state that none remain, before finalising.');
    }
    const ant = content.anticipated_risks || {};
    if (!(Array.isArray(ant.items) && ant.items.length) && !String(ant.rm_note || '').trim()) {
      throw new Error('Record the week-ahead anticipated risks (or a note if none are anticipated) before finalising.');
    }

    const rmRow = (await query(`SELECT first_name || ' ' || last_name AS name FROM users WHERE id = $1`, [user_id])).rows[0];
    const rmName = rmRow?.name || 'Registered Manager';
    const ackStatement = `I, ${rmName} (Registered Manager), have reviewed the governance for ${houseName} for the week ending ${existing.week_ending} and acknowledge the overall position (${position}) and the trajectory narrative recorded above.`;

    // Update status to awaiting validation — record WHO finalised (separation-of-duties
    // guard in validate()) plus the signed acknowledgement and the RM-authored narrative.
    const result = await query(
      `UPDATE weekly_reviews
       SET status = 'pending_validation',
           validation_status = 'Pending',
           rm_finalised_at = NOW(),
           rm_finalised_by = $3,
           acknowledged_by = $3,
           acknowledged_by_name = $4,
           acknowledged_at = NOW(),
           acknowledgement_statement = $5,
           governance_narrative = $6,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [id, company_id, user_id, rmName, ackStatement, narrative]
    );

    const seniorUsers = await query(
      "SELECT id FROM users WHERE company_id = $1 AND role IN ('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN')",
      [company_id]
    );

    const { notificationsService } = require('./notifications.service');
    for (const user of seniorUsers.rows) {
      await notificationsService.create({
        company_id,
        user_id: user.id,
        type: 'weekly_review_ready',
        title: 'Weekly Review Ready',
        body: `Weekly review for ${houseName} (W/E ${existing.week_ending}) is ready for validation.`,
        link: `/weekly-reviews/${id}`,
        metadata: { review_id: id, house_id: existing.house_id }
      });
    }

    return result.rows[0];
  }

  async validate(id: string, company_id: string, user_id: string, data: { validation_status: string; validation_comment: string }) {
    const existing = await this.findById(id, company_id);
    if (!existing) throw new Error('Review not found');

    // Separation of duties: the person who finalised (or authored) this review cannot
    // also validate it — even if they hold both RM and RI/Director roles.
    assertIndependent(existing.rm_finalised_by || existing.created_by, user_id, 'validation');

    const { validation_status, validation_comment } = data;
    const allowed = ['Approved', 'Challenged', 'Reopened'];
    if (!allowed.includes(validation_status)) throw new Error('Invalid validation status');

    let status = existing.status;
    if (validation_status === 'Approved') {
      status = 'LOCKED';
    } else if (validation_status === 'Challenged') {
      status = 'draft'; // Allow RM to edit again
    } else if (validation_status === 'Reopened') {
      status = 'draft';
    }

    const result = await query(
      `UPDATE weekly_reviews 
       SET status = $1, 
           validation_status = $2, 
           validation_comment = $3, 
           validation_by = $4, 
           validation_at = NOW(), 
           updated_at = NOW() 
       WHERE id = $5 AND company_id = $6 
       RETURNING *`,
      [status, validation_status, validation_comment, user_id, id, company_id]
    );

    // Notify RM
    const { notificationsService } = require('./notifications.service');
    await notificationsService.create({
      company_id,
      user_id: existing.created_by,
      type: 'weekly_review_validated',
      title: `Weekly Review ${validation_status}`,
      body: `Your weekly review was ${validation_status.toLowerCase()}: ${validation_comment}`,
      link: `/weekly-reviews/${id}`,
      metadata: { review_id: id, status: validation_status }
    });

    return result.rows[0];
  }

  // Publish a validated/locked review to the house team. Only runs once validated,
  // stamps publisher + time, and fans out a notification to all active staff at the
  // house (+ users granted all-site visibility).
  async publish(id: string, company_id: string, user_id: string) {
    const rev = await this.findById(id, company_id);
    if (!rev) throw new Error('Review not found');
    if (rev.status !== 'LOCKED' && rev.status !== 'published' && rev.validation_status !== 'Approved') {
      throw new Error('Only a validated/locked review can be published to the team.');
    }

    const result = await query(
      `UPDATE weekly_reviews
          SET status = 'published', published_at = NOW(), published_by = $1, updated_at = NOW()
        WHERE id = $2 AND company_id = $3
        RETURNING *`,
      [user_id, id, company_id]
    );

    // Recipients: active staff at this house (+ all-site-visibility users).
    const team = await query(
      `SELECT DISTINCT u.id
         FROM users u
         LEFT JOIN user_houses uh ON uh.user_id = u.id
        WHERE u.company_id = $1 AND u.status = 'active'
          AND (uh.house_id = $2 OR u.can_view_all_houses = true)`,
      [company_id, rev.house_id]
    );

    const { notificationsService } = require('./notifications.service');
    for (const m of team.rows) {
      await notificationsService.create({
        company_id, user_id: m.id,
        type: 'weekly_review_published',
        title: 'Weekly review published',
        body: `The weekly governance review for your service (W/E ${rev.week_ending}) is ready to read.`,
        link: `/weekly-reviews/${id}`,
        metadata: { review_id: id, house_id: rev.house_id },
      });
    }

    return { ...result.rows[0], recipients: team.rows.length };
  }

  // Current user marks a published review as read. Idempotent.
  async acknowledge(reviewId: string, company_id: string, user_id: string) {
    const allowed = (await query(
      `SELECT wr.id FROM weekly_reviews wr
        WHERE wr.id=$1 AND wr.company_id=$2 AND wr.status='published'
          AND (EXISTS (SELECT 1 FROM user_houses uh WHERE uh.user_id=$3 AND uh.house_id=wr.house_id)
               OR EXISTS (SELECT 1 FROM users u WHERE u.id=$3 AND u.can_view_all_houses=true))`,
      [reviewId, company_id, user_id]
    )).rows[0];
    if (!allowed) throw new Error('Published weekly review not found or not authorised for your service.');
    await query(
      `INSERT INTO weekly_review_acknowledgements (company_id, review_id, user_id)
       VALUES ($1, $2, $3) ON CONFLICT (review_id, user_id) DO NOTHING`,
      [company_id, reviewId, user_id]
    );
    return { acknowledged: true };
  }

  // Finding M: who has / hasn't read a published review. Mirrors publish()'s recipient
  // rule exactly so the figures can't drift.
  async getReadStatus(id: string, company_id: string) {
    const rev = await this.findById(id, company_id);
    if (!rev) throw new Error('Review not found');
    const recipients = (await query(
      `SELECT DISTINCT u.id, u.first_name || ' ' || u.last_name AS name, u.role
         FROM users u
         LEFT JOIN user_houses uh ON uh.user_id = u.id
        WHERE u.company_id = $1 AND u.status = 'active'
          AND (uh.house_id = $2 OR u.can_view_all_houses = true)`,
      [company_id, rev.house_id]
    )).rows;
    const acked = new Set((await query(
      `SELECT user_id FROM weekly_review_acknowledgements WHERE review_id = $1`, [id]
    )).rows.map((r: any) => r.user_id));
    const read = recipients.filter((r: any) => acked.has(r.id));
    const unread = recipients.filter((r: any) => !acked.has(r.id));
    return { recipients: recipients.length, read: read.length, unread };
  }

  // Finding M: chase only the recipients who haven't acknowledged.
  async remindUnacknowledged(id: string, company_id: string, _actor_id: string) {
    const status = await this.getReadStatus(id, company_id);
    const rev = await this.findById(id, company_id);
    const { notificationsService } = require('./notifications.service');
    for (const u of status.unread) {
      await notificationsService.create({
        company_id, user_id: u.id,
        type: 'weekly_review_reminder',
        title: 'Reminder: weekly review to read',
        body: `Please read the weekly governance review for your service (W/E ${rev?.week_ending}).`,
        link: `/weekly-reviews/${id}`,
        metadata: { review_id: id },
      });
    }
    return { reminded: status.unread.length };
  }

  // Finding O: provider-level roll-up for a given week — per-site finalisation + the
  // provider-wide position (worst-of) + any existing provider sign-off.
  async providerRollup(company_id: string, week_ending_in: string) {
    const week_ending = normalizeWeekEnding(week_ending_in);
    // Canonical active-service population — the SINGLE source (canonical_house_state_v.is_active) also
    // used by serviceRollup, weekly ageing, Guided Work and reports, so every surface agrees on which
    // services are in scope (no more 0/3 vs 3/4 divergence).
    const sites = (await query(
      `SELECT h.id AS house_id, h.name AS house, wr.id AS review_id,
              wr.status, wr.validation_status, wr.overall_position AS position,
              wr.rm_finalised_at, wr.published_at,
              wr.acknowledged_by_name AS rm_signed_by, wr.acknowledged_at AS rm_signed_at
         FROM canonical_house_state_v h
         LEFT JOIN weekly_reviews wr
                ON wr.house_id = h.id AND wr.week_ending = $2 AND wr.company_id = $1
        WHERE h.company_id = $1 AND h.is_active
        ORDER BY h.name`,
      [company_id, week_ending]
    )).rows;

    // Lifecycle derived from INDEPENDENT signals, not one status string. A draft is never counted as
    // finalised or validated.
    const sitesData = sites.map((s: any) => {
      const has_review = !!s.review_id;
      const rm_finalised = !!s.rm_finalised_at || ['pending_validation', 'validated', 'published', 'LOCKED'].includes(s.status);
      const director_validated = s.validation_status === 'Approved';
      const published = !!s.published_at || s.status === 'published';
      const lifecycle = !has_review ? 'Not started'
        : director_validated ? (published ? 'Published' : 'Director validated')
        : s.validation_status === 'Challenged' ? 'Challenged'
        : rm_finalised ? 'Awaiting Director validation'
        : 'Draft';
      return {
        house_id: s.house_id, house: s.house, review_id: s.review_id || null,
        status: s.status || 'not started', validation_status: s.validation_status || 'Not submitted',
        position: s.position || null, // OPERATIONAL position (Stable/Watch/…) — kept distinct from RI assurance
        has_review, rm_finalised, director_validated, published, lifecycle,
        finalised: rm_finalised, // backward-compat alias
        rm_signed: !!s.rm_signed_by, rm_signed_by: s.rm_signed_by || null,
      };
    });

    const included_service_count = sitesData.length;
    const rm_finalised_count = sitesData.filter((s) => s.rm_finalised).length;
    const director_validated_count = sitesData.filter((s) => s.director_validated).length;

    // service_positions: counts of the OPERATIONAL positions — evidence only, never converted into an
    // RI assurance conclusion.
    const service_positions: Record<string, number> = { Stable: 0, Watch: 0, Concern: 0, Escalating: 0, 'Serious Concern': 0 };
    for (const s of sitesData) if (s.position && service_positions[s.position] !== undefined) service_positions[s.position]++;

    // Provider assurance gate: ready ONLY when every included service is Director-validated.
    const blockers = sitesData.filter((s) => !s.director_validated).map((s) => ({
      service_id: s.house_id, name: s.house, lifecycle: s.lifecycle,
      reason: !s.has_review ? 'No weekly review started'
        : !s.rm_finalised ? 'Weekly review not finalised by the Registered Manager'
        : s.validation_status === 'Challenged' ? 'Weekly review challenged — awaiting RM correction'
        : 'Awaiting Director validation',
    }));
    const assurance_ready = included_service_count > 0 && blockers.length === 0;

    const signoff = (await query(
      `SELECT id, position, acknowledged_by_name, acknowledged_at, statement, rationale,
              included_service_ids, validated_weekly_review_ids, evidence_totals_snapshot,
              snapshot_taken_at, linked_followup_refs
         FROM provider_review_signoffs WHERE company_id = $1 AND week_ending = $2`,
      [company_id, week_ending]
    )).rows[0] || null;

    const outstanding = sitesData.filter((s) => !s.rm_finalised).map((s) => s.house); // backward-compat

    // Evidence totals for the SAME week + canonical active-service population. Signals are the week's
    // inflow (7 days ending week_ending), excluding scheduled-pulse placeholders; the rest are the
    // current open governance load the assurance decision is taken against.
    const ev = (await query(
      `SELECT
         (SELECT COUNT(*) FROM governance_pulses p JOIN canonical_house_state_v h ON h.id=p.house_id AND h.is_active
            WHERE p.company_id=$1 AND COALESCE(p.entry_date, p.created_at::date) BETWEEN ($2::date - 6) AND $2::date
              AND COALESCE(p.description,'') <> 'Scheduled Governance Pulse')::int AS signals,
         (SELECT COUNT(*) FROM signal_clusters c WHERE c.company_id=$1 AND c.cluster_status IN ('Emerging','Confirmed','Escalated') AND c.linked_risk_id IS NULL)::int AS patterns,
         (SELECT COUNT(*) FROM canonical_risk_state_v r WHERE r.company_id=$1 AND r.is_active)::int AS open_risks,
         (SELECT COUNT(*) FROM canonical_escalation_state_v e WHERE e.company_id=$1 AND e.is_open)::int AS open_escalations,
         (SELECT COUNT(*) FROM canonical_action_state_v a WHERE a.company_id=$1 AND a.is_open AND a.due_date < NOW())::int AS overdue_actions,
         (SELECT COUNT(*) FROM canonical_action_state_v a WHERE a.company_id=$1 AND a.effectiveness_outcome='Effective')::int AS eff_effective,
         (SELECT COUNT(*) FROM canonical_action_state_v a WHERE a.company_id=$1 AND a.effectiveness_outcome='Partially Effective')::int AS eff_partial,
         (SELECT COUNT(*) FROM canonical_action_state_v a WHERE a.company_id=$1 AND a.effectiveness_outcome='Not Effective')::int AS eff_not_effective,
         (SELECT COUNT(*) FROM canonical_action_state_v a WHERE a.company_id=$1 AND a.effectiveness_outcome='Too Early To Assess')::int AS eff_too_early`,
      [company_id, week_ending]
    )).rows[0] || {};
    // G15: Governance Rhythm's aggregate completion figures, outstanding work and material
    // findings for the SAME week (7 days ending week_ending, the same window signals use above)
    // are folded into live_evidence_totals so they get frozen into evidence_totals_snapshot by the
    // same sign-off write below -- no separate snapshot mechanism needed.
    const weekStart = new Date(`${week_ending}T00:00:00Z`);
    weekStart.setUTCDate(weekStart.getUTCDate() - 6);
    let governance_rhythm: any = null;
    try {
      const rhythm = await governanceRhythmService.reporting(
        company_id, null, weekStart.toISOString().slice(0, 10), week_ending
      );
      governance_rhythm = {
        eligible_due_occurrences: rhythm.eligible_due_occurrences,
        completed_due_occurrences: rhythm.completed_due_occurrences,
        completion_rate: rhythm.completion_rate,
        by_outcome: rhythm.by_outcome,
        recurring_themes: rhythm.recurring_themes,
      };
    } catch (e) {
      logger.warn('Governance Rhythm evidence unavailable for weekly assurance snapshot', e as Error);
    }

    const live_evidence_totals = {
      signals: ev.signals || 0, patterns: ev.patterns || 0, open_risks: ev.open_risks || 0,
      open_escalations: ev.open_escalations || 0, overdue_actions: ev.overdue_actions || 0,
      effectiveness: { effective: ev.eff_effective || 0, partially_effective: ev.eff_partial || 0, not_effective: ev.eff_not_effective || 0, too_early: ev.eff_too_early || 0 },
      governance_rhythm,
    };

    // Point 3 — retrieval must show what the RI actually saw, not today's recalculation. A signed
    // week with a real snapshot (snapshot_taken_at set — signed after migration 213) returns the
    // FROZEN totals as `evidence_totals` / `evidence_is_historical: true`; the live numbers are
    // still available separately as `live_evidence_totals`. An older sign-off that predates the
    // snapshot column (snapshot_taken_at NULL) is labelled explicitly as unavailable rather than
    // silently substituting live numbers for it (brief point 3).
    const hasSnapshot = !!(signoff && signoff.snapshot_taken_at);
    const evidence_totals = hasSnapshot ? signoff.evidence_totals_snapshot : live_evidence_totals;
    const evidence_is_historical = hasSnapshot;
    const historical_evidence_unavailable = !!signoff && !hasSnapshot;

    return {
      week_ending, week_ending_label: formatWeekEndingUK(week_ending),
      included_service_count, rm_finalised_count, director_validated_count,
      assurance_ready, blockers, service_positions,
      evidence_totals, live_evidence_totals, evidence_is_historical, historical_evidence_unavailable,
      ri_signoff: signoff, permitted_signoff_role: 'RESPONSIBLE_INDIVIDUAL',
      // Backward-compatible fields still consumed by the current UI and the sign-off path:
      sites: sitesData, sites_total: included_service_count, sites_finalised: rm_finalised_count,
      outstanding, signoff,
    };
  }

  // The four conclusions the RI may record.
  static readonly ALLOWED_PROVIDER_CONCLUSIONS = ['Assured', 'Assured with actions', 'Further evidence required', 'Not assured'];

  // Finding O: sign the provider-wide position — gated on every site being finalised,
  // by a Director/RI (separation of duties from the RM per-site sign-offs).
  //
  // Point 1 (readiness alignment): this method, providerRollup() above (Review Roll-up's
  // retrieval) and guidedWork.service.ts's RI "ready to sign" check all derive readiness from
  // THIS SAME providerRollup() call — no second, independently written readiness query is left
  // anywhere in the codebase.
  //
  // Point 2 (save decision + evidence together): included_service_ids, validated_weekly_review_ids,
  // evidence_totals_snapshot and snapshot_taken_at are captured from the SAME rollup read used to
  // pass the readiness gate, and inserted in the same statement as the decision.
  async signProviderRollup(company_id: string, week_ending_in: string, user_id: string, dto: { position?: string; statement?: string; rationale?: string; linked_followup_refs?: unknown[]; findings?: unknown }, capacity = "RESPONSIBLE_INDIVIDUAL") {
    const week_ending = normalizeWeekEnding(week_ending_in);
    const rollup = await this.providerRollup(company_id, week_ending);
    const me = (await query(`SELECT first_name || ' ' || last_name AS name, role FROM users WHERE id = $1`, [user_id])).rows[0] || {};
    const company = (await query(`SELECT name FROM companies WHERE id = $1`, [company_id])).rows[0] || {};

    // Server-side enforcement of an allowed conclusion (brief point 1) — no silent default to
    // 'Assured' any more; a missing or mistyped conclusion is rejected, not quietly upgraded.
    const position = String(dto.position || '').trim();
    if (!WeeklyReviewsService.ALLOWED_PROVIDER_CONCLUSIONS.includes(position)) {
      throw new Error(`Provider sign-off rejected: conclusion must be one of ${WeeklyReviewsService.ALLOWED_PROVIDER_CONCLUSIONS.join(', ')}.`);
    }
    const rationale = String(dto.rationale || dto.statement || '').trim();
    if (!rationale) {
      throw new Error('Provider sign-off rejected: a written rationale is required.');
    }

    if (!rollup.sites_total) throw new Error('Provider sign-off blocked: no active services were found.');
    if (rollup.outstanding.length > 0) {
      throw new Error(`Provider sign-off blocked: weekly governance is outstanding for ${rollup.outstanding.join(', ')}.`);
    }
    // Uses the SAME scope/validation rule as providerRollup's `blockers` (director_validated on
    // every included service) rather than a locally re-derived condition.
    if (rollup.blockers.length) {
      throw new Error(`Provider sign-off blocked: Director validation is outstanding for ${rollup.blockers.map((b: any) => b.name).join(', ')}.`);
    }
    if (rollup.signoff) throw new Error('The provider position for this week is already signed and immutable.');

    const coverage = `all ${rollup.sites_total} services finalised and Director validated`;
    const statement = dto.statement ||
      `I, ${me.name} (${me.role}), have reviewed the weekly governance of ${company.name} for the week ending ` +
      `${week_ending} — ${coverage} — and acknowledge the provider-level position: ${position}.`;

    const includedServiceIds = rollup.sites.map((s: any) => s.house_id);
    const validatedReviewIds = rollup.sites.map((s: any) => s.review_id).filter(Boolean);
    const linkedFollowupRefs = JSON.stringify(Array.isArray(dto.linked_followup_refs) ? dto.linked_followup_refs : []);

    const client = await getClient();
    let res;
    try {
      await client.query('BEGIN');
      res = await client.query(
      `INSERT INTO provider_review_signoffs
         (company_id, week_ending, position, acknowledged_by, acknowledged_by_name, acknowledged_at, statement,
          rationale, included_service_ids, validated_weekly_review_ids, evidence_totals_snapshot,
          snapshot_taken_at, linked_followup_refs)
       VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7, $8, $9, $10, NOW(), $11)
       ON CONFLICT (company_id, week_ending) DO NOTHING
       RETURNING *`,
      [
        company_id, week_ending, position, user_id, me.name, statement,
        rationale, includedServiceIds, validatedReviewIds, JSON.stringify(rollup.live_evidence_totals),
        linkedFollowupRefs,
      ]
    );
    if (!res.rows[0]) throw new Error('The provider position for this week is already signed and immutable.');

      await createFindings(client, company_id, user_id, res.rows[0], rollup.sites, dto.findings, position, capacity);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof FindingError || (error instanceof Error && error.message.includes('already signed'))) throw error;
      logger.error('Provider assurance transaction failed', error);
      throw new Error('Unable to save the weekly assurance and its findings.');
    } finally { client.release(); }

    // Governance Audit Log: record the sign-off event (provider, week, signer, timestamp,
    // conclusion, record reference). Best-effort — must never unwind the committed sign-off.
    await query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, new_values)
       VALUES (uuid_generate_v4(), $1, $2, 'provider_assurance.signed', 'provider_review_signoff', $3, $4)`,
      [company_id, user_id, res.rows[0].id, JSON.stringify({ week_ending, position, signed_by: me.name, signed_at: res.rows[0].acknowledged_at })]
    ).catch((e) => logger.warn('Failed to write audit log for provider assurance sign-off', e));

    return res.rows[0];
  }

  // Weekly assurance history corrective brief (29 Dec 2026): the RI dashboard had no direct
  // history control -- "Include history" belongs to Outstanding Assurance Matters, not to signed
  // weekly sign-offs, and serviceRollup()'s DISTINCT-week query carries a LIMIT 26 that is a
  // navigation limitation for THAT read model, not a retrieval limit on signed assurance records.
  // This queries provider_review_signoffs directly -- no fixed cap, newest-first, with optional
  // date-range/conclusion filtering and pagination.
  async signoffHistory(company_id: string, opts: { limit?: number; offset?: number; conclusion?: string; from?: string; to?: string } = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
    const offset = Math.max(Number(opts.offset) || 0, 0);
    const conditions: string[] = ['company_id = $1'];
    const params: unknown[] = [company_id];
    if (opts.conclusion) { params.push(opts.conclusion); conditions.push(`position = $${params.length}`); }
    if (opts.from) { params.push(normalizeWeekEndingSafe(opts.from) || opts.from); conditions.push(`week_ending >= $${params.length}`); }
    if (opts.to) { params.push(normalizeWeekEndingSafe(opts.to) || opts.to); conditions.push(`week_ending <= $${params.length}`); }
    const where = conditions.join(' AND ');
    const total = (await query(`SELECT COUNT(*)::int AS n FROM provider_review_signoffs WHERE ${where}`, params)).rows[0]?.n || 0;
    params.push(limit, offset);
    const rows = (await query(
      `SELECT id, week_ending::text AS week_ending, position, acknowledged_by_name, acknowledged_at,
              (snapshot_taken_at IS NOT NULL) AS has_snapshot
         FROM provider_review_signoffs WHERE ${where}
        ORDER BY week_ending DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )).rows;
    return { rows, total, limit, offset };
  }

  // Open the exact signed record -- read-only, frozen evidence only, never a live recalculation.
  // Related ri_findings matters are listed with their CURRENT status alongside the frozen sign-off
  // (brief §4 "Related matters": label current status separately from signed evidence).
  async getSignoff(company_id: string, id: string) {
    const signoff = (await query(
      `SELECT id, week_ending::text AS week_ending, position, acknowledged_by_name, acknowledged_at,
              statement, rationale, included_service_ids, validated_weekly_review_ids,
              evidence_totals_snapshot, snapshot_taken_at, linked_followup_refs
         FROM provider_review_signoffs WHERE company_id = $1 AND id = $2`,
      [company_id, id]
    )).rows[0];
    if (!signoff) throw new Error('Signed assurance record not found.');
    const hasSnapshot = !!signoff.snapshot_taken_at;
    const serviceNames = (await query(
      `SELECT id, name FROM houses WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [company_id, signoff.included_service_ids || []]
    )).rows;
    const matters = (await query(
      `SELECT f.id AS reference, f.kind, f.stage, f.question AS concern, f.expected AS expected_response,
              f.due::text AS due, f.owner_id, h.name AS house, s.week_ending::text AS source_week,
              f.escalation_id, f.action_id, f.learning_id, f.published_text,
              concat_ws(' ', d.first_name, d.last_name) AS director,
              concat_ws(' ', m.first_name, m.last_name) AS owner,
              ${RI_FINDING_EVENT_HISTORY_SQL}
         FROM ri_findings f LEFT JOIN houses h ON h.id = f.house_id
         JOIN users d ON d.id = f.director_id LEFT JOIN users m ON m.id = f.owner_id
         JOIN provider_review_signoffs s ON s.id = f.signoff_id
        WHERE f.company_id = $1 AND f.signoff_id = $2
        ORDER BY f.kind, h.name`,
      [company_id, id]
    )).rows;
    return {
      ...signoff,
      evidence_totals: hasSnapshot ? signoff.evidence_totals_snapshot : null,
      evidence_is_historical: hasSnapshot,
      historical_evidence_unavailable: !hasSnapshot,
      included_services: serviceNames,
      related_matters: matters,
    };
  }

  // Consolidated 1-4 week export (brief §5/§6): reuses the SAME signed sources as the single-week
  // PDF -- no recalculation, no fabricated snapshot for a missing/unsigned week. end_week_ending is
  // the LATEST week in the range; weeks counts backwards from it in 7-day steps (always
  // consecutive calendar weeks, never a gap-filled or re-ordered selection).
  async getConsolidatedSignoffs(company_id: string, end_week_ending: string, weeks: number) {
    const n = Number(weeks);
    if (!Number.isInteger(n) || n < 1 || n > 4) throw new Error('Select 1 to 4 consecutive reporting weeks.');
    const end = normalizeWeekEnding(end_week_ending);
    // H09: every real week_ending in this system falls on a Sunday -- an arbitrary weekday picked
    // in the date control would silently look up a date that can never have a signed record,
    // surfacing as a confusing "no signed record" rather than a clear validation message.
    if (new Date(`${end}T12:00:00Z`).getUTCDay() !== 0)
      throw new Error('Week ending must be a Sunday, the governance week-ending convention used throughout this provider.');
    const weekDates: string[] = [];
    for (let i = n - 1; i >= 0; i--) {
      weekDates.push((await query(`SELECT ($1::date - ($2 * 7))::text AS d`, [end, i])).rows[0].d);
    }
    const results = [];
    for (const wk of weekDates) {
      const signoff = (await query(
        `SELECT id, week_ending::text AS week_ending, position, acknowledged_by_name, acknowledged_at,
                statement, rationale, included_service_ids, validated_weekly_review_ids,
                evidence_totals_snapshot, snapshot_taken_at
           FROM provider_review_signoffs WHERE company_id = $1 AND week_ending = $2`,
        [company_id, wk]
      )).rows[0];
      if (!signoff) { results.push({ week_ending: wk, signed: false }); continue; }
      const matters = (await query(
        `SELECT f.id AS reference, f.kind, f.stage, f.question AS concern, f.expected AS expected_response,
                f.due::text AS due, f.owner_id, h.name AS house, $3::text AS source_week,
                f.escalation_id, f.action_id, f.learning_id, f.published_text,
                concat_ws(' ', m.first_name, m.last_name) AS owner,
                ${RI_FINDING_EVENT_HISTORY_SQL}
           FROM ri_findings f LEFT JOIN houses h ON h.id = f.house_id
           LEFT JOIN users m ON m.id = f.owner_id
          WHERE f.company_id = $1 AND f.signoff_id = $2`,
        [company_id, signoff.id, wk]
      )).rows;
      results.push({
        week_ending: wk, signed: true, ...signoff,
        evidence_totals: signoff.snapshot_taken_at ? signoff.evidence_totals_snapshot : null,
        evidence_is_historical: !!signoff.snapshot_taken_at,
        related_matters: matters,
      });
    }
    // Brief (30 Dec 2026, P2): a matter raised before this export's earliest week but still
    // open throughout it was previously invisible to the consolidated export entirely -- its
    // signoff_id belongs to a week outside the requested range, so no per-week query above ever
    // reaches it. Carry it forward once, deduplicated by its own stable id, labelled with the
    // week it actually originated in (not the export's period) and an as-of generation date --
    // never recomputed, never given a fabricated "as of this period" status.
    //
    // H07: filtering by the matter's CURRENT stage wrongly drops one that was genuinely
    // outstanding throughout this exported period but has since been closed (Accepted/Published/
    // Withheld) AFTER the period ended -- continuity must reflect what was true during the period,
    // not today. ri_finding_events retains every stage transition with its own recorded_at, so the
    // matter's first transition into a closed stage tells us WHEN it actually closed; a matter is
    // included if it was either never closed, or closed strictly after this export's end date.
    const earliestWeek = weekDates[0];
    const carriedForward = (await query(
      `SELECT f.id AS reference, f.kind, f.stage, f.question AS concern, f.expected AS expected_response,
              f.due::text AS due, f.owner_id, h.name AS house,
              f.escalation_id, f.action_id, f.learning_id, f.published_text,
              concat_ws(' ', m.first_name, m.last_name) AS owner,
              s.week_ending::text AS origin_week_ending, s.week_ending::text AS source_week,
              c.closed_at::text AS closed_at,
              (c.closed_at IS NOT NULL) AS closed_after_period,
              ${RI_FINDING_EVENT_HISTORY_SQL}
         FROM ri_findings f
         JOIN provider_review_signoffs s ON s.id = f.signoff_id AND s.company_id = f.company_id
         LEFT JOIN houses h ON h.id = f.house_id
         LEFT JOIN users m ON m.id = f.owner_id
         LEFT JOIN LATERAL (
           SELECT MIN(e.recorded_at) AS closed_at
             FROM ri_finding_events e
            WHERE e.finding_id = f.id AND e.snapshot->>'stage' IN ('Accepted', 'Published', 'Withheld')
              AND e.recorded_at::date > $3::date
         ) c ON true
        WHERE f.company_id = $1 AND s.week_ending < $2
          AND (f.stage NOT IN ('Accepted', 'Published', 'Withheld') OR c.closed_at IS NOT NULL)
        ORDER BY s.week_ending`,
      [company_id, earliestWeek, end]
    )).rows;
    return { weeks: results, carried_forward: carriedForward, carried_forward_as_of: new Date().toISOString() };
  }

  // Service-level roll-up (Director/RI, read-only): aggregate the week's per-house
  // reviews into one organisational picture. Authoring stays at the house; leadership
  // reads the synthesised whole — no separately authored service review.
  async serviceRollup(company_id: string, weekEnding?: string) {
    const weeksRes = await query(
      `SELECT DISTINCT week_ending FROM weekly_reviews WHERE company_id = $1
        ORDER BY week_ending DESC LIMIT 26`,
      [company_id]
    );
    const weeks = weeksRes.rows.map((r: any) => r.week_ending);
    // A missing weekly review is itself assurance evidence. Always choose the current
    // week-ending when no review exists, then LEFT JOIN every active service below.
    const now = new Date();
    const day = now.getUTCDay();
    const daysToFriday = (5 - day + 7) % 7;
    const currentWeekEnding = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysToFriday)).toISOString().slice(0, 10);
    // week_ending is a date-only key; normalise so a timestamp from the client never shifts the day.
    const wk = normalizeWeekEnding(weekEnding || weeks[0] || currentWeekEnding);

    const rows = (await query(
      `SELECT wr.id, wr.house_id, wr.status, wr.validation_status, wr.content,
              wr.rm_finalised_at, wr.published_at, h.name AS house_name,
              u.first_name || ' ' || u.last_name AS created_by_name
         FROM weekly_reviews wr
         JOIN houses h ON h.id = wr.house_id
         LEFT JOIN users u ON u.id = wr.created_by
        WHERE wr.company_id = $1 AND wr.week_ending = $2
        ORDER BY h.name`,
      [company_id, wk]
    )).rows;

    // Canonical active-service population — the SAME selector as providerRollup / ageing / Guided Work.
    const allHouses = (await query(
      `SELECT id, name FROM canonical_house_state_v WHERE company_id = $1 AND is_active ORDER BY name`,
      [company_id]
    )).rows;
    const reviewed = new Set(rows.map((r: any) => r.house_id));

    const completedHouses = rows.map((r: any) => {
      const c = r.content || {};
      return {
        review_id: r.id,
        house_id: r.house_id,
        house_name: r.house_name,
        status: r.status,
        validation_status: r.validation_status,
        created_by_name: r.created_by_name,
        position: c.step14_overall_position || null,
        interpretation: c.step8_interpretation || null,
        narrative: c.step15_narrative || null,
        signals: c.step3_pulse_count ?? (Array.isArray(c.step4_signals) ? c.step4_signals.length : 0),
        repeats: Array.isArray(c.step5_repeats) ? c.step5_repeats.length : 0,
        risks: Array.isArray(c.step10_risk_analysis) ? c.step10_risk_analysis.length : 0,
        finalised: !!r.rm_finalised_at,
        published: !!r.published_at,
      };
    });

    const missingHouses = allHouses.filter((h: any) => !reviewed.has(h.id)).map((h: any) => ({
      review_id: null,
      house_id: h.id,
      house_name: h.name,
      status: 'not_started',
      validation_status: 'Not submitted',
      created_by_name: null,
      position: null,
      interpretation: null,
      narrative: null,
      signals: 0,
      repeats: 0,
      risks: 0,
      finalised: false,
      published: false,
    }));
    const houses = [...completedHouses, ...missingHouses].sort((a: any, b: any) => a.house_name.localeCompare(b.house_name));
    const positions = completedHouses.reduce((acc: Record<string, number>, h: any) => {
      const p = h.position || 'Not set';
      acc[p] = (acc[p] || 0) + 1; return acc;
    }, {});

    return {
      week_ending: wk,
      week_ending_label: formatWeekEndingUK(wk),
      weeks: weeks.map((w: any) => normalizeWeekEndingSafe(w)).filter(Boolean),
      houses,
      summary: {
        services_reviewed: completedHouses.length, // services with ANY review (started); see counts below
        services_started: completedHouses.length,
        rm_finalised_count: completedHouses.filter((h: any) => h.finalised).length,
        director_validated_count: completedHouses.filter((h: any) => h.validation_status === 'Approved').length,
        services_total: allHouses.length,
        awaiting: allHouses.filter((h: any) => !reviewed.has(h.id)).map((h: any) => ({ house_id: h.id, house_name: h.name })),
        total_signals: completedHouses.reduce((s: number, h: any) => s + (Number(h.signals) || 0), 0),
        positions,
      },
    };
  }

  // Published reviews the current user is entitled to READ (their assigned houses, or all if
  // can_view_all_houses). Powers the Team Leader / viewer "view by date & house" list.
  async publishedForUser(company_id: string, user_id: string) {
    return (await query(
      `SELECT wr.id, wr.week_ending, wr.house_id, h.name AS house_name, wr.published_at,
              (wr.content->>'step14_overall_position') AS position,
              EXISTS (SELECT 1 FROM weekly_review_acknowledgements a WHERE a.review_id = wr.id AND a.user_id = $2) AS acknowledged
         FROM weekly_reviews wr
         JOIN houses h ON h.id = wr.house_id
        WHERE wr.company_id = $1 AND wr.status = 'published'
          AND (
            EXISTS (SELECT 1 FROM user_houses uh WHERE uh.user_id = $2 AND uh.house_id = wr.house_id)
            OR EXISTS (SELECT 1 FROM users u WHERE u.id = $2 AND u.can_view_all_houses = true)
          )
        ORDER BY wr.week_ending DESC, h.name ASC`,
      [company_id, user_id]
    )).rows;
  }

  async getAcknowledgements(reviewId: string, company_id: string) {
    const rev = await this.findById(reviewId, company_id);
    if (!rev) throw new Error('Review not found');
    // EXISTS (not a JOIN on user_houses) so a user assigned to several houses — or one with
    // can_view_all_houses and multiple assignments — appears exactly ONCE. The old JOIN emitted
    // a roster row per house assignment, which duplicated the team acknowledgement list.
    const result = await query(
      `SELECT u.id, u.first_name || ' ' || u.last_name AS name, u.role,
              a.acknowledged_at,
              (a.id IS NOT NULL) AS acknowledged
         FROM users u
         LEFT JOIN weekly_review_acknowledgements a
           ON a.user_id = u.id AND a.review_id = $1
        WHERE u.company_id = $2 AND u.status = 'active'
          AND (u.can_view_all_houses = true
               OR EXISTS (SELECT 1 FROM user_houses uh WHERE uh.user_id = u.id AND uh.house_id = $3))
        ORDER BY acknowledged DESC, u.first_name`,
      [reviewId, company_id, rev.house_id]
    );
    const roster = result.rows;
    return {
      total: roster.length,
      acknowledged: roster.filter((r: any) => r.acknowledged).length,
      roster,
    };
  }
  // Weekly-review ageing: which service/week reviews are overdue right now, how many fall in the
  // current calendar month ("how many did we miss this month"), and a per-house breakdown. Same
  // adoption-bounded logic Guided Work uses (only weeks from a house's first completed review
  // onward; a never-reviewed house counts only its current due week), so the dashboards and the
  // queue tell the same story. Optional houseIds scopes to an RM's own services.
  async getAgeing(company_id: string, houseIds?: string[]) {
    const hasHouseFilter = Array.isArray(houseIds) && houseIds.length > 0;
    const houseClause = hasHouseFilter ? ' AND h.id = ANY($2::uuid[])' : '';
    const params: unknown[] = hasHouseFilter ? [company_id, houseIds] : [company_id];
    const res = await query(
      `WITH cfg AS (
         -- Effective-dated schedule in force today (see overview()); consistent across queues.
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
         SELECT (NOW() AT TIME ZONE cfg.tz) AS local_now, cfg.* FROM cfg
       ), weeks AS (
         SELECT g.n,
                (date_trunc('week',local_now)::date - 1 - (g.n * 7)) AS week_ending,
                (date_trunc('week',local_now)::date - (g.n * 7)
                  + ((review_dow + 7 - EXTRACT(DOW FROM date_trunc('week',local_now)::date)::int) % 7)
                  + review_time) AS due_local,
                local_now
           FROM local_clock, generate_series(0, 7) AS g(n)
       )
       SELECT h.id AS house_id, h.name AS house_name, w.week_ending, w.due_local,
              (w.due_local < w.local_now) AS overdue,
              GREATEST(0, EXTRACT(DAY FROM (w.local_now - w.due_local))::int) AS days_overdue,
              (date_trunc('month', w.week_ending) = date_trunc('month', (w.local_now)::date)) AS this_month
         FROM canonical_house_state_v h
         CROSS JOIN weeks w
         LEFT JOIN LATERAL (
           SELECT MIN(week_ending) AS first_week FROM weekly_reviews wr2
            WHERE wr2.company_id=h.company_id AND wr2.house_id=h.id
              AND wr2.status IN ('pending_validation','LOCKED','published')
         ) fr ON TRUE
        WHERE h.company_id=$1 AND h.is_active${houseClause}
          AND w.local_now >= w.due_local
          AND ((fr.first_week IS NULL AND w.n = 0) OR (fr.first_week IS NOT NULL AND date_trunc('week', w.week_ending) >= date_trunc('week', fr.first_week)))
          AND NOT EXISTS (
            SELECT 1 FROM weekly_reviews wr
             WHERE wr.company_id=h.company_id AND wr.house_id=h.id
               -- Match on ISO week, not exact date (reviews are saved with the RM-picked date, not
               -- the canonical Sunday), so completed reviews correctly clear the ageing count.
               AND date_trunc('week', wr.week_ending) = date_trunc('week', w.week_ending)
               AND wr.status IN ('pending_validation','LOCKED','published')
          )
        ORDER BY h.name, w.week_ending`,
      params
    );
    const rows = res.rows;
    const byHouseMap = new Map<string, { house_id: string; house_name: string; overdue: number; oldestDaysOverdue: number }>();
    let missedThisMonth = 0;
    for (const r of rows) {
      if (r.this_month) missedThisMonth++;
      const cur = byHouseMap.get(r.house_id) || { house_id: r.house_id, house_name: r.house_name, overdue: 0, oldestDaysOverdue: 0 };
      cur.overdue++;
      cur.oldestDaysOverdue = Math.max(cur.oldestDaysOverdue, Number(r.days_overdue) || 0);
      byHouseMap.set(r.house_id, cur);
    }
    return {
      overdue: rows.length,
      missedThisMonth,
      byHouse: [...byHouseMap.values()].sort((a, b) => b.oldestDaysOverdue - a.oldestDaysOverdue),
    };
  }
}

export const weeklyReviewsService = new WeeklyReviewsService();
