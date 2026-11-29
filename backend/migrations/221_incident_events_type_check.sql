-- The incident_events.event_type CHECK constraint (006b) only ever allowed
-- 'created','updated','assigned','resolved','closed','attachment_added','comment_added','escalated'.
-- incidents.service.ts and incidentReviews.service.ts have since grown to write
-- 'reassigned', 'follow_up_incomplete', 'follow_up_retried' (incidents.service.ts) and
-- 'review_assigned', 'review_completed' (incidentReviews.service.ts, the Case Review workflow)
-- -- every one of those writes has been failing in production with
-- "new row for relation incident_events violates check constraint incident_events_event_type_check",
-- silently aborting incident reassignment, follow-up retry, and the entire Case Review assign/complete
-- flow (discovered live-testing the Case Management acceptance checks against the QA tenant).
ALTER TABLE incident_events DROP CONSTRAINT IF EXISTS incident_events_event_type_check;
ALTER TABLE incident_events ADD CONSTRAINT incident_events_event_type_check
  CHECK (event_type IN (
    'created', 'updated', 'assigned', 'resolved', 'closed', 'attachment_added', 'comment_added', 'escalated',
    'reassigned', 'follow_up_incomplete', 'follow_up_retried', 'review_assigned', 'review_completed'
  ));
