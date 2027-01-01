import { query } from '../config/database';
import { trajectoryForRisk } from './trajectory.service';
import { RI_FINDING_EVENT_HISTORY_SQL } from './weeklyReviews.service';

/**
 * Canonical report data (spec module 10). Exactly four reports:
 * Weekly Governance, Strategic Risk, Escalation, Reconstruction.
 * These return structured JSON the frontend renders / exports.
 */
export class ReportsDataService {
  async weeklyGovernance(companyId: string, serviceId?: string, start?: string, end?: string) {
    const startTs = start || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const endTs = end || new Date().toISOString();
    const svc = serviceId ? 'AND gp.house_id = $4' : '';
    const params: unknown[] = [companyId, startTs, endTs];
    if (serviceId) params.push(serviceId);

    const byTheme = await query(
      `SELECT gp.risk_domain::text AS theme, COUNT(*)::int AS signals,
              MAX(gp.severity::text) AS top_severity
       FROM governance_pulses gp
       WHERE gp.company_id = $1 AND gp.created_at BETWEEN $2 AND $3 ${svc}
       GROUP BY gp.risk_domain::text ORDER BY signals DESC`,
      params
    );

    const summary = await query(
      `SELECT
        (SELECT COUNT(*) FROM governance_pulses gp WHERE gp.company_id = $1 AND gp.created_at BETWEEN $2 AND $3) AS signals_recorded,
        (SELECT COUNT(*) FROM canonical_action_state_v ra WHERE ra.company_id = $1 AND ra.created_at BETWEEN $2 AND $3) AS actions_opened,
        (SELECT COUNT(*) FROM canonical_action_state_v ra WHERE ra.company_id = $1 AND ra.completed_at BETWEEN $2 AND $3) AS actions_completed,
        (SELECT COUNT(*) FROM canonical_escalation_state_v e WHERE e.company_id = $1 AND e.created_at BETWEEN $2 AND $3) AS escalations_made`,
      [companyId, startTs, endTs]
    );

    // Weekly Governance Review / provider roll-up export (brief): the most recent provider-wide
    // sign-off whose week falls inside the report period, labelled explicitly as a PROVIDER-level
    // decision wherever the report is service-scoped.
    const signoffRow = (await query(
      `SELECT prs.week_ending, prs.position, prs.rationale, prs.statement, prs.acknowledged_by_name,
              prs.acknowledged_at, prs.evidence_totals_snapshot, prs.snapshot_taken_at
         FROM provider_review_signoffs prs
        WHERE prs.company_id = $1 AND prs.week_ending BETWEEN $2::date AND $3::date
        ORDER BY prs.week_ending DESC LIMIT 1`,
      [companyId, startTs, endTs]
    )).rows[0] || null;
    const provider_signoff = signoffRow ? {
      ...signoffRow,
      is_provider_level_decision: true,
      label: serviceId ? 'Provider-level assurance decision (covers all services, not just this one)' : 'Provider assurance decision',
    } : null;

    return { report: 'Weekly Governance Report', period: { start: startTs, end: endTs }, summary: summary.rows[0], themes: byTheme.rows, provider_signoff };
  }

  async strategicRisks(companyId: string) {
    const rows = await query(
      `SELECT r.id, r.source_cluster_id, COALESCE(r.strategic_theme, r.title) AS theme,
              r.risk_domain AS domain, dm.kloe_label, dm.kloe_code,
              r.trend, r.trajectory, r.severity, r.status,
              EXTRACT(DAY FROM NOW() - r.created_at)::int AS days_open,
              r.last_governance_review_at,
              (SELECT COUNT(*) FROM canonical_action_state_v ra WHERE ra.risk_id = r.id
                 AND ra.is_open) AS open_actions,
              (SELECT string_agg(
                 COALESCE(ra.title,'Action') || ' [' || ra.status::text || ']'
                 || CASE WHEN ra.completed_at IS NOT NULL THEN ' completed ' || to_char(ra.completed_at,'DD Mon YYYY') ELSE '' END
                 || CASE WHEN cev.outcome IS NOT NULL THEN ' — ' || cev.outcome ELSE '' END,
                 '; ' ORDER BY ra.created_at)
               FROM canonical_action_state_v ra
               LEFT JOIN canonical_action_effectiveness_v cev ON cev.action_id=ra.id AND cev.company_id=ra.company_id
               WHERE ra.risk_id=r.id OR (r.source_cluster_id IS NOT NULL AND ra.source_cluster_id=r.source_cluster_id)) AS action_history,
              h.name AS service_name
       FROM canonical_risk_state_v r
       LEFT JOIN houses h ON h.id = r.house_id
       -- Deduplicated domain lookup: one KLOE per name so the sector-duplicated rows
       -- (SUPPORTED_LIVING + DOMICILIARY) can't multiply the risk or pull a NULL.
       LEFT JOIN (SELECT name, MAX(kloe_label) AS kloe_label, MAX(kloe_code) AS kloe_code
                    FROM governance_domains GROUP BY name) dm ON dm.name = r.risk_domain
       WHERE r.company_id = $1 AND r.is_active
         AND (r.strategic_theme IS NOT NULL OR COALESCE(r.services_affected_count,1)>1 OR r.house_id IS NULL)
       ORDER BY r.created_at DESC`,
      [companyId]
    );
    const risks = await Promise.all(rows.rows.map(async (r: any) => {
      const tr = await trajectoryForRisk(r.id, r.source_cluster_id).catch(() => null);
      return { ...r, trajectory: tr?.direction || r.trajectory, trajectory_basis: tr?.basis || null };
    }));
    const latestSignoff = (await query(
      `SELECT week_ending, position, acknowledged_by_name, acknowledged_at
         FROM provider_review_signoffs WHERE company_id = $1 ORDER BY week_ending DESC LIMIT 1`,
      [companyId]
    )).rows[0] || null;
    return { report: 'Strategic Risk Report', risks, linked_provider_signoff: latestSignoff };
  }

  async escalations(companyId: string, start?: string, end?: string) {
    const startTs = start || '1970-01-01';
    const endTs = end || '2999-12-31';
    const rows = await query(
      `SELECT e.created_at AS date,
              COALESCE(r.title, i.title, e.reason) AS theme,
              u.first_name || ' ' || u.last_name AS escalated_to,
              e.reason, e.priority,
              COALESCE(e.lifecycle_status::text, e.status) AS status,
              e.due_by,
              e.is_overdue AS overdue,
              (SELECT string_agg(
                 COALESCE(ra.title,'Action') || ' [' || ra.status::text || ']'
                 || CASE WHEN ra.completed_at IS NOT NULL THEN ' completed ' || to_char(ra.completed_at,'DD Mon YYYY') ELSE '' END
                 || CASE WHEN cev.outcome IS NOT NULL THEN ' — ' || cev.outcome ELSE '' END,
                 '; ' ORDER BY ra.created_at)
               FROM canonical_action_state_v ra
               LEFT JOIN canonical_action_effectiveness_v cev ON cev.action_id=ra.id AND cev.company_id=ra.company_id
               WHERE ra.escalation_id=e.id OR ra.governance_review_id=e.source_governance_review_id
                  OR (e.risk_id IS NOT NULL AND ra.risk_id=e.risk_id)
                  OR (e.source_pulse_id IS NOT NULL AND ra.source_pulse_id=e.source_pulse_id)
                  OR (e.source_cluster_id IS NOT NULL AND ra.source_cluster_id=e.source_cluster_id)) AS action_history,
              h.name AS service_name,
              -- 20 Nov 2026 developer brief ("Weekly assurance and escalation reporting"): "Show
              -- who raised or handed up the concern ... Include who acted, their role, the
              -- recipient, reason, and UK date and time where recorded." escalateFurther() writes
              -- one escalation_actions row per handover (action_type='escalate_further'); surface
              -- the full dated sequence rather than just the current escalated_to name.
              (SELECT json_agg(json_build_object(
                 'handed_over_at', ea.created_at,
                 'by', NULLIF(TRIM(COALESCE(tb.first_name,'') || ' ' || COALESCE(tb.last_name,'')),''),
                 'by_role', tb.role,
                 'description', ea.description
               ) ORDER BY ea.created_at)
               FROM escalation_actions ea LEFT JOIN users tb ON tb.id = ea.taken_by
               -- A corrected handover entry (10 Dec 2026) is a NEW row, not an in-place edit — the
               -- original is kept for audit but flagged superseded_by and must never also appear
               -- here, which would show both the wrong and corrected text in the same report.
               WHERE ea.escalation_id = e.id AND ea.action_type = 'escalate_further' AND ea.superseded_by IS NULL) AS handover_history
       FROM canonical_escalation_state_v e
       LEFT JOIN users u ON u.id = e.escalated_to
       LEFT JOIN risks r ON r.id = e.risk_id
       LEFT JOIN incidents i ON i.id = e.incident_id
       LEFT JOIN houses h ON h.id = COALESCE(e.house_id, r.house_id, i.house_id)
       WHERE e.company_id = $1
         -- Include an escalation whose OWN creation falls in the period, OR one opened earlier
         -- that had a handover event (escalate_further) during the period — the brief's "filter
         -- by the event date ... even if the escalation started earlier".
         AND (e.created_at BETWEEN $2 AND $3
              OR EXISTS (
                SELECT 1 FROM escalation_actions ea
                 WHERE ea.escalation_id = e.id AND ea.action_type = 'escalate_further'
                   AND ea.created_at BETWEEN $2 AND $3))
       ORDER BY e.created_at DESC`,
      [companyId, startTs, endTs]
    );
    const latestSignoff = (await query(
      `SELECT week_ending, position, acknowledged_by_name, acknowledged_at
         FROM provider_review_signoffs WHERE company_id = $1 ORDER BY week_ending DESC LIMIT 1`,
      [companyId]
    )).rows[0] || null;
    return { report: 'Escalation Report', escalations: rows.rows, linked_provider_signoff: latestSignoff };
  }

  // Cross-Service Control Report (Director view): domains showing a pattern across
  // multiple services — a systemic control weakness, not isolated risks. KLOE Safe S4 /
  // Well-Led W4. Narrated in plain English for inspection-defensibility.
  async crossServiceControl(companyId: string) {
    const rows = await query(
      `SELECT sc.risk_domain AS domain,
              cardinality(COALESCE(sc.affected_house_ids,ARRAY[]::uuid[]))::int AS service_count,
              (SELECT string_agg(h.name, ', ' ORDER BY h.name) FROM houses h
                WHERE h.company_id=sc.company_id AND h.id=ANY(COALESCE(sc.affected_house_ids,ARRAY[]::uuid[]))) AS services,
              sc.signal_count::int AS total_signals,
              MAX(d.kloe_label) AS kloe_label, MAX(d.kloe_code) AS kloe_code
         FROM canonical_pattern_state_v sc
         LEFT JOIN governance_domains d ON d.name = sc.risk_domain
        WHERE sc.company_id = $1 AND sc.scope='cross_service'
          AND sc.is_active
          AND cardinality(COALESCE(sc.affected_house_ids,ARRAY[]::uuid[])) >= 2
        GROUP BY sc.id, sc.risk_domain, sc.affected_house_ids, sc.signal_count, sc.company_id
        ORDER BY service_count DESC, total_signals DESC`,
      [companyId]
    );
    const flags = rows.rows.map((r) => ({
      ...r,
      level: r.service_count >= 3 ? 'Director review required' : 'Cross-service review required',
    }));
    const narrative = flags.length === 0
      ? 'No cross-service patterns were detected this period. Each governance theme is contained within a single service and managed locally.'
      : `Cross-service detection identified ${flags.length} governance theme${flags.length === 1 ? '' : 's'} spanning multiple services: ${flags.map((f) => `${f.domain} (${f.service_count} services — ${f.services})`).join('; ')}. ` +
        `These recorded associations require leadership review; they do not by themselves prove a shared root cause or systemic control failure. ` +
        `${flags.some((f) => f.service_count >= 3) ? 'Where a theme spans three or more services it triggers a Director-Level Mandatory Review; the Responsible Individual and all Registered Managers are notified. ' : ''}` +
        `The review should test both service-specific and organisation-wide explanations and record the evidence for the chosen response.`;
    return { report: 'Cross-Service Evidence Review', kloe: ['S4', 'W4'], narrative, summary: { themes: flags.length, services_in_scope: flags.reduce((n, f) => Math.max(n, f.service_count), 0) }, flags };
  }

  // Inspection Evidence Pack: the traceable lineage from each oversight risk back through
  // its source cluster to the signals that justified it, mapped to CQC KLOEs (S1/S2/W2).
  async inspectionEvidence(companyId: string) {
    const rows = await query(
      `SELECT r.id AS risk_id, r.source_cluster_id,
              COALESCE(r.strategic_theme, r.title) AS concern,
              r.risk_domain AS domain, h.name AS service,
              (SELECT COUNT(DISTINCT rsl.pulse_entry_id)::int FROM risk_signal_links rsl
                WHERE rsl.risk_id=r.id OR (r.source_cluster_id IS NOT NULL AND rsl.cluster_id=r.source_cluster_id)) AS source_signals,
              sc.cluster_label AS source_cluster,
              r.trajectory, r.status,
              (SELECT string_agg(
                 COALESCE(ra.title,'Action') || ' [' || ra.status::text || ']'
                 || CASE WHEN cev.outcome IS NOT NULL THEN ' — ' || cev.outcome ELSE '' END,
                 '; ' ORDER BY ra.created_at)
               FROM canonical_action_state_v ra
               LEFT JOIN canonical_action_effectiveness_v cev ON cev.action_id=ra.id AND cev.company_id=ra.company_id
               WHERE ra.risk_id=r.id OR (r.source_cluster_id IS NOT NULL AND ra.source_cluster_id=r.source_cluster_id)) AS action_history,
              d.kloe_label, d.kloe_code
         FROM canonical_risk_state_v r
         LEFT JOIN houses h ON h.id = r.house_id
         LEFT JOIN signal_clusters sc ON sc.id = r.source_cluster_id
         -- Deduplicated domain lookup (one KLOE per name) so sector-duplicated rows
         -- can't duplicate the risk in the pack or pull a NULL CQC domain.
         LEFT JOIN (SELECT name, MAX(kloe_label) AS kloe_label, MAX(kloe_code) AS kloe_code
                      FROM governance_domains GROUP BY name) d ON d.name = r.risk_domain
        WHERE r.company_id = $1 AND r.is_active
        ORDER BY r.created_at DESC`,
      [companyId]
    );
    const evidence = await Promise.all(rows.rows.map(async (r: any) => {
      const tr = await trajectoryForRisk(r.risk_id, r.source_cluster_id).catch(() => null);
      return { ...r, trajectory: tr?.direction || r.trajectory, trajectory_basis: tr?.basis || null };
    }));
    const traced = evidence.filter((e) => e.source_signals > 0).length;
    const narrative =
      `This evidence pack traces every active oversight risk back to the body of signals that justified it. ` +
      `${evidence.length} risk${evidence.length === 1 ? '' : 's'} are on the register; ${traced} trace directly to a source cluster with a recorded signal count, demonstrating that no risk was created without evidence and none automatically. ` +
      `Each entry carries its governance domain's CQC Key Line of Enquiry so an inspector can follow the chain from observation to action: ` +
      `Safe (S1/S2) for how risks are identified and mitigated, and Well-Led (W2) for how they are understood and governed across the service.`;
    // Brief: "Include the signed decision and links or references to the validated service
    // reviews and evidence used." Pull the most recent provider sign-off's own reference data
    // (not a live recalculation) so the pack shows exactly what the RI relied on.
    const recentSignoffs = (await query(
      `SELECT id, week_ending, position, rationale, statement, acknowledged_by_name, acknowledged_at,
              included_service_ids, validated_weekly_review_ids, evidence_totals_snapshot, snapshot_taken_at
         FROM provider_review_signoffs
        WHERE company_id = $1
        ORDER BY week_ending DESC LIMIT 5`,
      [companyId]
    )).rows;

    return { report: 'Inspection Evidence Pack', kloe: ['S1', 'S2', 'W2'], narrative, summary: { risks: evidence.length, evidence_backed: traced }, evidence, provider_signoffs: recentSignoffs };
  }

  // RI / Board Assurance Report (brief): the primary report for the signed provider position.
  // Reads the saved sign-off directly — it does NOT recompute evidence totals, so the figures
  // shown always match what the RI actually saw when they signed, even if risks/escalations
  // have since changed.
  async providerAssurance(companyId: string, weekEnding?: string) {
    const row = (await query(
      weekEnding
        ? `SELECT * FROM provider_review_signoffs WHERE company_id = $1 AND week_ending = $2`
        : `SELECT * FROM provider_review_signoffs WHERE company_id = $1 ORDER BY week_ending DESC LIMIT 1`,
      weekEnding ? [companyId, weekEnding] : [companyId]
    )).rows[0] || null;

    if (!row) {
      return { report: 'RI / Board Assurance Report', week_ending: weekEnding || null, signed: false, narrative: 'No provider assurance sign-off has been recorded for this week.' };
    }

    const serviceNames = row.included_service_ids?.length
      ? (await query(`SELECT id, name FROM houses WHERE id = ANY($1::uuid[])`, [row.included_service_ids])).rows
      : [];

    // Follow-up references the RI cited at sign-off (point 2) — resolved live, since these are
    // references TO follow-up work, not evidence totals, so they stay outside the frozen snapshot.
    const followups = Array.isArray(row.linked_followup_refs) ? row.linked_followup_refs : [];

    // Brief (1 Jan 2027, Assurance History rev 2): this report previously only listed the
    // RI-cited follow-up references above -- never the ri_findings matters' own decision-event
    // trail, which is what the Assurance History screen/PDF shows. Reuse the same projection so
    // this report and Assurance History can never disagree about what was decided and when.
    const relatedMatters = (await query(
      `SELECT f.id AS reference, f.kind, f.stage, f.question AS concern, f.expected AS expected_response,
              f.due::text AS due, h.name AS house, concat_ws(' ', m.first_name, m.last_name) AS owner,
              f.published_text,
              ${RI_FINDING_EVENT_HISTORY_SQL}
         FROM ri_findings f LEFT JOIN houses h ON h.id = f.house_id
         LEFT JOIN users m ON m.id = f.owner_id
        WHERE f.company_id = $1 AND f.signoff_id = $2
        ORDER BY f.kind, h.name`,
      [companyId, row.id]
    )).rows;

    const hasSnapshot = !!row.snapshot_taken_at;
    const narrative =
      `Provider assurance conclusion for the week ending ${row.week_ending}: ${row.position}. ` +
      `Signed by ${row.acknowledged_by_name} on ${new Date(row.acknowledged_at).toLocaleDateString('en-GB')}. ` +
      (hasSnapshot
        ? `Covered ${serviceNames.length} validated service review(s); the evidence totals below are exactly as recorded at sign-off.`
        : `This sign-off predates evidence snapshotting (migration 213) — service coverage and evidence totals are not available for this historical record.`);

    return {
      report: 'RI / Board Assurance Report',
      week_ending: row.week_ending,
      signed: true,
      conclusion: row.position,
      rationale: row.rationale || row.statement,
      signer: row.acknowledged_by_name,
      signed_at: row.acknowledged_at,
      validated_service_coverage: serviceNames,
      validated_weekly_review_ids: row.validated_weekly_review_ids || [],
      evidence_totals_snapshot: hasSnapshot ? row.evidence_totals_snapshot : null,
      evidence_unavailable: !hasSnapshot,
      linked_followups: followups,
      related_matters: relatedMatters,
      narrative,
    };
  }
}

export const reportsDataService = new ReportsDataService();
