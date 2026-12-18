-- Corrective plan (18 Dec 2026, item 5): migration 232 already reconciled every escalation
-- carrying the legacy metadata.update_pending_ack flag into the canonical
-- escalation_update_acknowledgements table at the time it ran. guidedWork.service.ts no longer
-- reads the legacy flag at all (it now derives "pending ack for me" purely from that canonical
-- table), so this migration is a safety net for two cases: (a) any escalation that picked up the
-- legacy flag between 232 running and this deploy, and (b) legacy flags 232 could not resolve a
-- recipient for (no RM/TL found), which must be surfaced for manual review, not silently dropped.

-- Re-run the same reconciliation, idempotently (ON CONFLICT DO NOTHING), to catch stragglers.
INSERT INTO escalation_update_acknowledgements (company_id, escalation_id, action_id, recipient_id, author_id, created_at)
SELECT b.company_id, b.id, b.action_id, b.recipient_id, b.author_id, b.created_at
  FROM (
    SELECT e.company_id, e.id, la.id AS action_id,
           COALESCE(
             (CASE WHEN e.metadata->>'update_pending_ack' = 'RM'
                   THEN (SELECT h.manager_id FROM houses h WHERE h.id = COALESCE(e.house_id, (SELECT r.house_id FROM risks r WHERE r.id = e.risk_id)))
                   ELSE NULL END),
             (CASE WHEN e.metadata->>'update_pending_ack' = 'TL'
                   THEN (SELECT uh.user_id FROM user_houses uh
                          JOIN users u ON u.id = uh.user_id AND u.role = 'TEAM_LEADER'
                          WHERE uh.house_id = COALESCE(e.house_id, (SELECT r.house_id FROM risks r WHERE r.id = e.risk_id))
                          LIMIT 1)
                   ELSE NULL END)
           ) AS recipient_id,
           NULLIF(e.metadata->>'update_pending_ack_by', '')::uuid AS author_id,
           COALESCE(NULLIF(e.metadata->>'update_pending_ack_at', '')::timestamptz, NOW()) AS created_at
      FROM escalations e
      LEFT JOIN LATERAL (
        SELECT a.id FROM escalation_actions a
         WHERE a.escalation_id = e.id AND a.action_type = 'progress'
         ORDER BY a.created_at DESC LIMIT 1
      ) la ON TRUE
     WHERE e.metadata ? 'update_pending_ack' AND la.id IS NOT NULL
  ) b
 WHERE b.recipient_id IS NOT NULL
ON CONFLICT (action_id, recipient_id) DO NOTHING;

-- Visible routing exception (not a silent drop) for any legacy flag that still has no resolvable
-- recipient (no RM assigned to the service, or no active Team Leader on the house) -- flagged the
-- same way resolveUpdateRecipients() flags a live routing exception, so it surfaces for manual
-- review rather than disappearing once the old flag stops being read.
UPDATE escalations e
   SET metadata = metadata || jsonb_build_object(
         'routing_exception', true,
         'routing_exception_at', NOW()::text,
         'routing_exception_detail', 'Legacy update-acknowledgement flag ("' || (e.metadata->>'update_pending_ack') || '") could not be resolved to a named recipient during migration 233 — needs manual review.'
       )
 WHERE e.metadata ? 'update_pending_ack'
   AND NOT EXISTS (
     SELECT 1 FROM escalation_update_acknowledgements a WHERE a.escalation_id = e.id
   );
