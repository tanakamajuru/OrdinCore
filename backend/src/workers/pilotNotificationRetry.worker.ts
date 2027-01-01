/**
 * P1 (Developer Corrections Rev 2, Notifications): retries failed pilot-application notifications
 * with bounded backoff, and alerts administrators once a notification gives up permanently
 * instead of failing silently forever.
 */
import { Worker, Job, Queue } from 'bullmq';
import { redisConnection } from '../config/redis';
import { query } from '../config/database';
import { pilotApplicationService } from '../services/pilotApplication.service';
import { sendMail } from '../utils/mailer';
import logger from '../utils/logger';

const ADMIN_ALERT_EMAIL = process.env.CONTACT_EMAIL || 'support@ordincore.co.uk';
const MAX_ATTEMPTS = 5;
// Exponential backoff in minutes between attempts: 5, 15, 45, 135 (then permanent-failure alert).
const BACKOFF_MINUTES = [5, 15, 45, 135];

const retryQueue = new Queue('pilot-notification-retry', { connection: redisConnection });

export async function schedulePilotNotificationRetry() {
  await retryQueue.upsertJobScheduler(
    'retry-pilot-notifications',
    { pattern: '*/5 * * * *' },
    { name: 'retry-pilot-notifications', data: {} }
  );
  logger.info('Scheduled pilot notification retry every 5 minutes');
}

async function alertAdminOfPermanentFailure(notif: { id: string; kind: string; to_email: string; reference: string; last_error: string | null }) {
  const subject = `Ordin Core — pilot notification permanently failed (${notif.reference})`;
  const text = `A ${notif.kind} notification for pilot application ${notif.reference} (to ${notif.to_email}) `
    + `has failed ${MAX_ATTEMPTS} times and will not be retried automatically.\n\n`
    + `Last error: ${notif.last_error || 'unknown'}\n\n`
    + `Resend manually from the pilot application register once the underlying issue is fixed.`;
  try {
    await sendMail({ to: ADMIN_ALERT_EMAIL, subject, text, html: `<p>${text.replace(/\n/g, '<br>')}</p>` });
  } catch (err) {
    logger.error('[pilotNotificationRetry] failed to send admin permanent-failure alert', err);
  }
  await query(`UPDATE pilot_application_notifications SET last_error = $2 WHERE id = $1`,
    [notif.id, `${notif.last_error || ''} [admin alerted, no further automatic retries]`.trim()]);
}

export function startPilotNotificationRetryWorker() {
  const worker = new Worker('pilot-notification-retry', async (_job: Job) => {
    const due = (await query(
      `SELECT n.id, n.kind, n.to_email, n.attempts, n.last_error, n.sent_at, a.reference
         FROM pilot_application_notifications n
         JOIN pilot_applications a ON a.id = n.application_id
        WHERE n.status = 'failed' AND n.attempts < $1
          AND n.created_at < NOW() - ($2 || ' minutes')::interval`,
      [MAX_ATTEMPTS, String(BACKOFF_MINUTES[0])]
    )).rows;

    for (const notif of due) {
      const backoffMinutes = BACKOFF_MINUTES[Math.min(notif.attempts, BACKOFF_MINUTES.length - 1)];
      const lastAttemptAt = notif.sent_at ? new Date(notif.sent_at) : new Date(0);
      const dueAt = new Date(lastAttemptAt.getTime() + backoffMinutes * 60_000);
      if (notif.attempts > 0 && dueAt > new Date()) continue;

      try {
        const result = await pilotApplicationService.resendNotification(notif.id);
        if (!result.sent) {
          const updated = (await query(`SELECT attempts, last_error FROM pilot_application_notifications WHERE id=$1`, [notif.id])).rows[0];
          if (updated.attempts >= MAX_ATTEMPTS) {
            await alertAdminOfPermanentFailure({ id: notif.id, kind: notif.kind, to_email: notif.to_email, reference: notif.reference, last_error: updated.last_error });
          }
        }
      } catch (err) {
        logger.error(`[pilotNotificationRetry] retry of notification ${notif.id} threw`, err);
      }
    }
  }, { connection: redisConnection });

  worker.on('failed', (job, err) => logger.error(`[pilotNotificationRetry] job ${job?.id} failed`, err));
  return worker;
}
