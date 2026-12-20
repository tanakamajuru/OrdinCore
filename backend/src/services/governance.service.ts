import { auditChecklistService } from './auditChecklist.service';
import { query } from '../config/database';
import { PROMOTION_THRESHOLD } from '../config/governance.constants';

export class GovernanceService {
  async createPulse(company_id: string, data: any) {
    return auditChecklistService.createPulse(company_id, data);
  }

  async findAllPulses(company_id: string, filters: any, page = 1, limit = 50) {
    return auditChecklistService.findAllPulses(company_id, filters, page, limit);
  }

  async findPulseById(id: string, company_id: string) {
    return auditChecklistService.findPulseById(id, company_id);
  }

  async submitAnswers(pulse_id: string, company_id: string, user_id: string, answers: any[]) {
    return auditChecklistService.submitAnswers(pulse_id, company_id, user_id, answers);
  }

  async createTemplate(company_id: string, user_id: string, data: any) {
    return auditChecklistService.createTemplate(company_id, user_id, data);
  }

  async getTemplates(company_id: string) {
    return auditChecklistService.getTemplates(company_id);
  }

  async getTemplateQuestions(template_id: string, company_id: string) {
    return auditChecklistService.getTemplateQuestions(template_id, company_id);
  }

  async addTemplateQuestion(template_id: string, company_id: string, data: any) {
    return auditChecklistService.addTemplateQuestion(template_id, company_id, data);
  }

  async updateTemplateQuestion(question_id: string, template_id: string, company_id: string, data: any) {
    return auditChecklistService.updateTemplateQuestion(question_id, template_id, company_id, data);
  }

  async removeTemplateQuestion(question_id: string, template_id: string, company_id: string) {
    return auditChecklistService.removeTemplateQuestion(question_id, template_id, company_id);
  }

  async getPulseAnswers(pulse_id: string, company_id: string) {
    return auditChecklistService.getPulseAnswers(pulse_id, company_id);
  }

  async updatePulseStatus(pulse_id: string, company_id: string, status: string) {
    return auditChecklistService.updatePulseStatus(pulse_id, company_id, status);
  }

  async checkPulseCompliance(company_id: string) {
    return auditChecklistService.checkPulseCompliance(company_id);
  }

  async generateMissingPulses(company_id: string, house_id?: string, user_id?: string) {
    return auditChecklistService.generateMissingPulses(company_id, house_id, user_id);
  }

  // The signals linked to a cluster (via risk_signal_links) — the evidence behind a pattern.
  async getClusterSignals(company_id: string, clusterId: string) {
    const r = await query(
      `SELECT gp.id, gp.entry_date, gp.entry_time, gp.severity, gp.signal_type, gp.signal_label, gp.risk_domain,
              gp.related_person, gp.description, gp.pattern_concern, gp.created_at,
              h.name AS house_name,
              NULLIF(TRIM(COALESCE(cu.first_name,'') || ' ' || COALESCE(cu.last_name,'')),'') AS raised_by_name
         FROM risk_signal_links rsl
         JOIN governance_pulses gp ON gp.id = rsl.pulse_entry_id
         LEFT JOIN houses h ON h.id = gp.house_id
         LEFT JOIN users cu ON cu.id = gp.created_by
        WHERE rsl.cluster_id = $1 AND gp.company_id = $2
        ORDER BY gp.entry_date DESC, gp.entry_time DESC`,
      [clusterId, company_id]
    );
    return r.rows;
  }

  async getClusters(company_id: string, filters: any, userRole?: string) {
    // Promotion threshold (≥ this many signals, or one Critical) — exposed on each row
    // so the Patterns view's readiness states and the backend promote guard never disagree.
    // SSOT: shared constant (config/governance.constants).
    let q = `SELECT sc.*, h.name AS house_name,
                    pf.current_window_count, pf.qualifying_count, pf.historical_evidence_count,
                    pf.window_days, pf.threshold AS configured_threshold, pf.subthemes, pf.formation_basis,
                    (SELECT array_agg(hh.name ORDER BY hh.name) FROM houses hh WHERE hh.id = ANY(sc.affected_house_ids)) AS affected_house_names,
                    -- Reassessment of a dismissed pattern (17 Oct v3 findings, fixed 21 Oct 2026):
                    -- resolve who dismissed the prior cluster and why, so the UI can say "new
                    -- evidence against a previously dismissed concern" with real context, not a bare id.
                    rfc.dismiss_reason AS reassessed_from_reason, rfc.closed_at AS reassessed_from_closed_at,
                    rfu.first_name || ' ' || rfu.last_name AS reassessed_from_dismissed_by_name,
                    EXISTS (
                      SELECT 1 FROM governance_pulses gp
                       WHERE gp.house_id = sc.house_id AND gp.company_id = sc.company_id
                         AND gp.severity = 'Critical'
                         AND (sc.risk_domain = ANY(gp.risk_domain) OR sc.risk_domain = gp.governance_domain)
                         AND gp.entry_date BETWEEN sc.first_signal_date AND sc.last_signal_date
                    ) AS has_critical,
                    -- A pattern closes LAST: flag when its linked risk is already resolved so the UI
                    -- can show it is ready for its final closure review (no auto-close).
                    (sc.linked_risk_id IS NOT NULL AND EXISTS (
                      SELECT 1 FROM canonical_risk_state_v r
                       WHERE r.id = sc.linked_risk_id AND r.company_id = sc.company_id AND r.is_closed
                    )) AS linked_risk_closed
             FROM canonical_pattern_state_v sc
             LEFT JOIN houses h ON h.id = sc.house_id
             LEFT JOIN canonical_pattern_formation_v pf ON pf.cluster_id=sc.id
             LEFT JOIN signal_clusters rfc ON rfc.id = sc.reassessed_from_id
             LEFT JOIN users rfu ON rfu.id = rfc.dismissed_by
             WHERE sc.company_id = $1`;
    const params: any[] = [company_id];
    // Default to the service-theme lens: this prevents several person patterns hiding the
    // combined service picture. Person and cross-service lenses remain explicit drill-downs.
    const requestedScope = ['person','service','cross_service'].includes(filters.scope) ? filters.scope : 'service';
    params.push(requestedScope);
    q += ` AND sc.scope = $${params.length}`;
    if (filters.house_id) {
      const houseIds = Array.isArray(filters.house_id) ? filters.house_id : (typeof filters.house_id === 'string' && filters.house_id.includes(',') ? filters.house_id.split(',') : [filters.house_id]);
      params.push(houseIds);
      q += ` AND sc.house_id = ANY($${params.length}::uuid[])`;
    }
    if (filters.status) {
      params.push(filters.status);
      q += ` AND sc.cluster_status = $${params.length}`;
    }
    q += ' ORDER BY sc.last_signal_date DESC';
    const res = await query(q, params);

    // Anonymization for RI/Director roles (§7 Visibility Rule)
    const anonymize = userRole === 'RESPONSIBLE_INDIVIDUAL' || userRole === 'DIRECTOR';
    return res.rows.map(cluster => {
      const c = { ...cluster, promotion_threshold: Number(cluster.configured_threshold) || PROMOTION_THRESHOLD };
      // Finding D (display floor): a single-signal cluster is a "watch", not yet a pattern —
      // let the UI badge/soften it so the board isn't crowded with one-signal cards.
      c.is_watch = (Number(cluster.qualifying_count) || 0) < 2;
      if (anonymize && c.linked_person) {
        c.linked_person = 'Service user (Redacted)';
      }
      return c;
    });
  }

  // The signals behind a risk candidate (source_signals), for review before promote/dismiss —
  // without this, the "Governance Description" only carries a statistical summary ("7
  // Environment & Property signals detected"), not the actual evidence an RM needs to judge it.
  async getRiskCandidateSignals(company_id: string, candidateId: string) {
    // Bug fix (5 Nov 2026): source_signals only ever holds whichever threshold rule's
    // subset fired LAST for this cluster (e.g. rule 3 "Immediate Risk" writes just the
    // 48h-window signals), so it can shrink to 1 even though the cluster's real signal
    // count (shown in the candidate's "reason"/card text) is much higher. Union it with
    // every signal actually linked to the cluster via risk_signal_links — the same source
    // the card's own count comes from — so the evidence panel always matches what's claimed.
    const r = await query(
      `WITH ids AS (
         SELECT unnest(rc.source_signals) AS pulse_id FROM risk_candidates rc WHERE rc.id = $1 AND rc.company_id = $2
         UNION
         SELECT rsl.pulse_entry_id FROM risk_candidates rc
           JOIN risk_signal_links rsl ON rsl.cluster_id = rc.cluster_id
          WHERE rc.id = $1 AND rc.company_id = $2 AND rc.cluster_id IS NOT NULL
       )
       SELECT gp.id, gp.entry_date, gp.entry_time, gp.severity, gp.signal_type, gp.signal_label, gp.risk_domain,
              gp.related_person, gp.description, gp.pattern_concern, gp.created_at,
              h.name AS house_name,
              NULLIF(TRIM(COALESCE(cu.first_name,'') || ' ' || COALESCE(cu.last_name,'')),'') AS raised_by_name
         FROM ids
         JOIN governance_pulses gp ON gp.id = ids.pulse_id
         LEFT JOIN houses h ON h.id = gp.house_id
         LEFT JOIN users cu ON cu.id = gp.created_by
        WHERE gp.company_id = $2
        ORDER BY gp.entry_date DESC, gp.entry_time DESC`,
      [candidateId, company_id]
    );
    return r.rows;
  }

  async getRiskCandidates(company_id: string, filters: any, page = 1, limit = 5, userRole?: string) {
    let q = `
      SELECT rc.*, h.name AS house_name,
             sc.trajectory as pattern_trajectory,
             COALESCE(sc.signal_count::text, '0') || ' ' || sc.risk_domain || ' signals detected in last period' as reason
      FROM risk_candidates rc
      LEFT JOIN houses h ON h.id = rc.house_id
      LEFT JOIN canonical_pattern_state_v sc ON rc.cluster_id = sc.id
      WHERE rc.company_id = $1
      -- [DEDUP] An item must appear in exactly one queue. When a person-level
      -- candidate exists for the same house+domain, suppress the redundant
      -- system-level (linked_person IS NULL) candidate. (RM Bug #4.)
      AND NOT (
        rc.linked_person IS NULL AND EXISTS (
          SELECT 1 FROM risk_candidates rc2
           WHERE rc2.company_id = rc.company_id
             AND rc2.house_id = rc.house_id
             AND rc2.risk_domain = rc.risk_domain
             AND rc2.linked_person IS NOT NULL
             AND rc2.status = rc.status
        )
      )
    `;
    const params: any[] = [company_id];
    if (filters.id) {
      params.push(filters.id);
      q += ` AND rc.id = $${params.length}`;
    }
    if (filters.house_id) {
      const houseIds = Array.isArray(filters.house_id) ? filters.house_id : (typeof filters.house_id === 'string' && filters.house_id.includes(',') ? filters.house_id.split(',') : [filters.house_id]);
      params.push(houseIds);
      q += ` AND rc.house_id = ANY($${params.length}::uuid[])`;
    }
    if (filters.status) {
      params.push(filters.status);
      q += ` AND rc.status = $${params.length}`;
    }

    // Count query
    const countRes = await query(`SELECT COUNT(*) FROM (${q}) as sub`, params);
    const total = parseInt(countRes.rows[0].count);

    q += ' ORDER BY rc.created_at DESC';
    
    // Pagination
    params.push(limit);
    q += ` LIMIT $${params.length}`;
    params.push((page - 1) * limit);
    q += ` OFFSET $${params.length}`;

    const res = await query(q, params);

    // Anonymization for RI/Director roles (§7 Visibility Rule)
    const anonymize = userRole === 'RESPONSIBLE_INDIVIDUAL' || userRole === 'DIRECTOR';
    const candidates = res.rows.map(rc => {
      if (anonymize && rc.linked_person) {
        return { ...rc, linked_person: 'Service user (Redacted)' };
      }
      return rc;
    });

    return { candidates, total };
  }

  async getActionEffectiveness(company_id: string, filters: any) {
    try {
      let q = 'SELECT * FROM action_effectiveness WHERE company_id = $1';
      const params: any[] = [company_id];
      if (filters.house_id) {
        const houseIds = Array.isArray(filters.house_id) ? filters.house_id : (typeof filters.house_id === 'string' && filters.house_id.includes(',') ? filters.house_id.split(',') : [filters.house_id]);
        params.push(houseIds);
        q += ` AND house_id = ANY($${params.length}::uuid[])`;
      }
      q += ' ORDER BY calculated_at DESC';
      const res = await query(q, params);
      return res.rows;
    } catch (err) {
      // action_effectiveness table may not exist in all environments
      return [];
    }
  }
}

export const governanceService = new GovernanceService();
