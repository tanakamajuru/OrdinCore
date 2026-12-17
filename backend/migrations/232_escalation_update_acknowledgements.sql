-- Escalation updates and acknowledgement (developer brief, 16 Dec 2026).
--
-- Observed defect: the RM's Escalations screen showed two "Update to acknowledge" records that
-- never appeared in My Work. Root cause: the only existing mechanism (escalations.metadata's
-- 'update_pending_ack' key) can hold a single binary value ('RM' or 'TL'), so it can only ever
-- route to one side of a TL<->RM pathway -- it has no way to represent "RM updated, notify
-- Director + RI" or "Director updated, notify RM + RI", and guidedWork.service.ts's reader of
-- that flag only ever ran in the RM's own block (see its "This role only ever runs for the RM
-- side" comment), so even the one value it could hold never reached a Team Leader's My Work.
--
-- This table replaces that binary flag with one row per (update, recipient), so each of the
-- routing brief's five author/pathway rules can address any subset of the other three oversight
-- roles (TL, RM, Director, RI) without broadcasting to the role as a whole. action_id is the
-- escalation_actions row for the specific progress update being acknowledged -- "a unique key
-- equivalent to (update ID, recipient ID)", per the brief's own low-risk guidance.
CREATE TABLE IF NOT EXISTS escalation_update_acknowledgements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  escalation_id uuid NOT NULL REFERENCES escalations(id) ON DELETE CASCADE,
  action_id uuid NOT NULL REFERENCES escalation_actions(id) ON DELETE CASCADE,
  recipient_id uuid NOT NULL REFERENCES users(id),
  author_id uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  acknowledged_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (action_id, recipient_id)
);
CREATE INDEX IF NOT EXISTS escalation_update_acks_pending
  ON escalation_update_acknowledgements (company_id, recipient_id)
  WHERE acknowledged_at IS NULL;
CREATE INDEX IF NOT EXISTS escalation_update_acks_escalation
  ON escalation_update_acknowledgements (escalation_id);

-- Reconcile existing outstanding markers (brief §7): an escalation currently carrying
-- metadata->>'update_pending_ack' has a real, unacknowledged update that must not silently
-- disappear when the old binary flag stops being read. Attach it to the most recent 'progress'
-- escalation_actions row and route it to the same recipient the old flag already implied (the
-- house's RM for 'RM', or the TL currently handling it for 'TL') so nothing outstanding is lost.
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
