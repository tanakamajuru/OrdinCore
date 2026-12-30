-- Fix: canonical_action_state_v's SELECT list is written explicitly (migrations 147/152/222), so
-- migration 236's new risk_actions columns (activity_type, schedule_id, occurrence_period,
-- supervision_outcome, rearranged_date, recovery_owner_id, incomplete_reason) were never exposed
-- through it -- guidedWork.service.ts's queries against canonical_action_state_v that select
-- ra.activity_type then fail with "column does not exist", which surfaces in My Work as "Work
-- list incomplete -- data unavailable" (user-reported, 30 Dec 2026, screenshot of RM My Work).
-- Pure trailing-column addition, same pattern as migration 222.
CREATE OR REPLACE VIEW canonical_action_state_v AS
SELECT ra.id, ra.risk_id, ra.company_id, ra.title, ra.description, ra.status, ra.verified_by_rm, ra.verified_at_rm, ra.verified_by_ri, ra.verified_at_ri, ra.verification_notes, ra.assigned_to, ra.due_date, ra.completed_at, ra.created_by, ra.created_at, ra.updated_at, ra.linked_review_id, ra.effectiveness_reviewed_at, ra.effectiveness_reviewed_by, ra.effectiveness_measured_at, ra.effectiveness, ra.calculated_outcome, ra.rm_override_outcome, ra.director_override_outcome, ra.effectiveness_outcome, ra.effectiveness_evidence, ra.effectiveness_due_at, ra.completion_note, ra.completion_outcome, ra.completion_rationale, ra.rm_decision, ra.rm_decision_at, ra.rm_decision_comment, ra.trajectory_updated, ra.acted_as_role, ra.completed_by, ra.escalation_stage, ra.escalation_stage_at, ra.service_user_id, ra.governance_review_id, ra.source_pulse_id, ra.source_cluster_id, ra.intended_outcome, ra.completion_evidence, ra.house_id, ra.escalation_id, ra.governance_domain, ra.source_type, ra.source_id,
       CASE
         WHEN ra.completed_at IS NOT NULL
           OR LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('complete','completed','closed','resolved') THEN 'COMPLETED'
         WHEN LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('cancelled','canceled') THEN 'CANCELLED'
         WHEN LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('in progress','in_progress','ongoing') THEN 'IN_PROGRESS'
         ELSE 'OPEN'
       END AS canonical_status,
       NOT (
         ra.completed_at IS NOT NULL
         OR LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('complete','completed','closed','resolved','cancelled','canceled')
       ) AS is_open,
       (
         ra.completed_at IS NOT NULL
         OR LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('complete','completed','closed','resolved')
       ) AS is_completed,
       (
         ra.review_requirement='EFFECTIVENESS_REQUIRED'
         AND (ra.completed_at IS NOT NULL OR LOWER(BTRIM(COALESCE(ra.status::text,''))) IN ('complete','completed','closed','resolved'))
         AND (
           ra.effectiveness_outcome IS NULL
           OR LOWER(BTRIM(COALESCE(ra.effectiveness_outcome::text,''))) = 'too early to assess'
         )
       ) AS requires_effectiveness_review,
       ra.review_requirement, ra.evidence_contract_version, ra.evidence_remediated_at,
       ra.evidence_remediated_by, ra.evidence_remediation_reason, ra.evidence_remediation_source,
       ra.incident_id,
       ra.activity_type, ra.schedule_id, ra.occurrence_period, ra.supervision_outcome,
       ra.rearranged_date, ra.recovery_owner_id, ra.incomplete_reason
  FROM risk_actions ra;
