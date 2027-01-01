/**
 * Pilot application intake (P0 fix, Developer Corrections Rev 2): a submission is saved durably
 * FIRST, with a unique reference, before any email is attempted. Two notification rows (internal
 * + applicant acknowledgement) are tracked independently of each other and of the application
 * record, so a failed send never loses the application and never silently claims delivery.
 */
import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { sendMail } from '../utils/mailer';
import logger from '../utils/logger';

const PILOT_CONTACT_EMAIL = process.env.PILOT_CONTACT_EMAIL || 'pilot@ordincore.co.uk';
const RESPONSE_TIMEFRAME = process.env.PILOT_RESPONSE_TIMEFRAME || '2 working days';

export interface PilotApplicationInput {
  name: string;
  email: string;
  phone?: string;
  organisation?: string;
  role?: string;
  numberOfServicesSites?: string;
  typeOfService?: string;
  preferredContactMethod?: string;
  message?: string;
  currentGovernanceChallenge?: string;
  whatOrdinCoreCanHelpWith?: string;
  consentToBeContacted: boolean;
}

function generateReference(): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `PILOT-${stamp}-${rand}`;
}

const esc = (s: unknown) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));

function internalEmailBody(app: { reference: string } & PilotApplicationInput) {
  const fields: [string, unknown][] = ([
    ['Reference', app.reference], ['Name', app.name], ['Email', app.email], ['Phone', app.phone],
    ['Organisation', app.organisation], ['Role', app.role],
    ['Services / sites', app.numberOfServicesSites], ['Type of service', app.typeOfService],
    ['Preferred contact', app.preferredContactMethod], ['Message', app.message],
    ['Current governance challenge', app.currentGovernanceChallenge],
    ['How Ordin Core can help', app.whatOrdinCoreCanHelpWith],
    ['Consent to be contacted', app.consentToBeContacted ? 'Yes' : 'No'],
  ] as [string, unknown][]).filter(([, v]) => v != null && String(v).trim() !== '');

  const text = `Pilot Programme application — submitted via the Ordin Core website\n\n`
    + fields.map(([k, v]) => `${k}: ${v}`).join('\n');
  const html = `<h2 style="font-family:system-ui,sans-serif;color:#0f1b2d">Pilot Programme application</h2>`
    + `<table style="font-family:system-ui,sans-serif;font-size:14px;border-collapse:collapse">`
    + fields.map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#667085;vertical-align:top"><b>${esc(k)}</b></td><td style="padding:4px 0;color:#0f1b2d">${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')
    + `</table>`;
  return { text, html };
}

function applicantAckBody(app: { reference: string; name: string }) {
  const firstName = app.name.trim().split(/\s+/)[0] || app.name;
  const text = `Dear ${firstName},\n\nThank you for registering your interest in the Ordin Core pilot programme. `
    + `We have received your application. Your reference is ${app.reference}. A member of our team will be in `
    + `touch within ${RESPONSE_TIMEFRAME} to discuss the next steps.\n\nKind regards,\nThe Ordin Core Team`;
  const html = `<p style="font-family:system-ui,sans-serif">Dear ${esc(firstName)},</p>`
    + `<p style="font-family:system-ui,sans-serif">Thank you for registering your interest in the Ordin Core pilot `
    + `programme. We have received your application. Your reference is <b>${esc(app.reference)}</b>. A member of `
    + `our team will be in touch within ${esc(RESPONSE_TIMEFRAME)} to discuss the next steps.</p>`
    + `<p style="font-family:system-ui,sans-serif">Kind regards,<br>The Ordin Core Team</p>`;
  return { text, html };
}

async function attemptNotification(notificationId: string, to: string, subject: string, body: { text: string; html: string }) {
  try {
    const result = await sendMail({ to, subject, text: body.text, html: body.html });
    if (result.sent) {
      await query(
        `UPDATE pilot_application_notifications SET status='sent', attempts=attempts+1, sent_at=NOW(), last_error=NULL WHERE id=$1`,
        [notificationId]
      );
    } else {
      await query(
        `UPDATE pilot_application_notifications SET status='failed', attempts=attempts+1, last_error=$2 WHERE id=$1`,
        [notificationId, 'SMTP not configured or send returned unsent']
      );
    }
    return result.sent;
  } catch (err: any) {
    await query(
      `UPDATE pilot_application_notifications SET status='failed', attempts=attempts+1, last_error=$2 WHERE id=$1`,
      [notificationId, String(err?.message || err).slice(0, 500)]
    );
    logger.error(`[pilotApplication] notification ${notificationId} failed`, err);
    return false;
  }
}

export interface PilotApplicationRegisterFilters {
  search?: string;
  status?: string;
  deliveryStatus?: 'delivered' | 'pending' | 'failed';
}

export const pilotApplicationService = {
  /**
   * P1 (Register): restricted platform-admin view — search, ownership/status, follow-up date
   * proxy (submitted_at), delivery status derived from the notification rows, resend + audit
   * history. Not tenant-scoped (pilot applications predate any company/tenant).
   */
  async list(filters: PilotApplicationRegisterFilters = {}) {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters.search?.trim()) {
      params.push(`%${filters.search.trim().toLowerCase()}%`);
      clauses.push(`(LOWER(a.name) LIKE $${params.length} OR LOWER(a.email) LIKE $${params.length} OR LOWER(a.reference) LIKE $${params.length} OR LOWER(COALESCE(a.organisation,'')) LIKE $${params.length})`);
    }
    if (filters.status?.trim()) {
      params.push(filters.status.trim());
      clauses.push(`a.status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = (await query(
      `SELECT a.*,
              COALESCE(json_agg(json_build_object(
                'id', n.id, 'kind', n.kind, 'to_email', n.to_email, 'status', n.status,
                'attempts', n.attempts, 'last_error', n.last_error, 'sent_at', n.sent_at
              ) ORDER BY n.created_at) FILTER (WHERE n.id IS NOT NULL), '[]') AS notifications
         FROM pilot_applications a
         LEFT JOIN pilot_application_notifications n ON n.application_id = a.id
         ${where}
        GROUP BY a.id
        ORDER BY a.submitted_at DESC`,
      params
    )).rows;

    const withDelivery = rows.map((r: any) => {
      const notifs = r.notifications as Array<{ status: string }>;
      const deliveryStatus = notifs.length === 0 ? 'pending'
        : notifs.every((n) => n.status === 'sent') ? 'delivered'
        : notifs.some((n) => n.status === 'failed') ? 'failed'
        : 'pending';
      return { ...r, delivery_status: deliveryStatus };
    });

    return filters.deliveryStatus
      ? withDelivery.filter((r) => r.delivery_status === filters.deliveryStatus)
      : withDelivery;
  },

  /** Resend one failed/queued notification, re-rendering its content from the stored application. */
  async resendNotification(notificationId: string) {
    const notif = (await query(
      `SELECT n.*, a.reference, a.name, a.email, a.phone, a.organisation, a.role,
              a.number_of_services_sites, a.type_of_service, a.preferred_contact_method, a.message,
              a.current_governance_challenge, a.what_ordin_core_can_help_with, a.consent_to_be_contacted
         FROM pilot_application_notifications n
         JOIN pilot_applications a ON a.id = n.application_id
        WHERE n.id = $1`,
      [notificationId]
    )).rows[0];
    if (!notif) throw new Error('Notification not found.');

    const body = notif.kind === 'internal'
      ? internalEmailBody({
          reference: notif.reference, name: notif.name, email: notif.email, phone: notif.phone,
          organisation: notif.organisation, role: notif.role,
          numberOfServicesSites: notif.number_of_services_sites, typeOfService: notif.type_of_service,
          preferredContactMethod: notif.preferred_contact_method, message: notif.message,
          currentGovernanceChallenge: notif.current_governance_challenge,
          whatOrdinCoreCanHelpWith: notif.what_ordin_core_can_help_with,
          consentToBeContacted: notif.consent_to_be_contacted,
        })
      : applicantAckBody({ reference: notif.reference, name: notif.name });

    const sent = await attemptNotification(notificationId, notif.to_email, notif.subject, body);
    logger.info(`[pilotApplication] resend of ${notif.kind} notification ${notificationId} (${notif.reference}) sent=${sent}`);
    return { sent };
  },

  /**
   * Durable-first: saves the application and two queued notification rows in one place, then
   * attempts both sends. The caller always gets the application back with a reference, whether or
   * not either email succeeded — delivery status never blocks "is the application safe".
   */
  async submit(input: PilotApplicationInput) {
    if (!input.name?.trim() || !input.email?.trim()) {
      throw new Error('Name and a valid email are required.');
    }

    // Idempotency (P1, "duplicate click / retry"): a double-submit of the same form within a
    // short window must not create a second application or a second pair of notifications --
    // it returns the existing one's reference instead.
    const existing = (await query(
      `SELECT id, reference FROM pilot_applications
        WHERE LOWER(email) = LOWER($1) AND LOWER(name) = LOWER($2) AND COALESCE(message,'') = COALESCE($3,'')
          AND submitted_at > NOW() - INTERVAL '5 minutes'
        ORDER BY submitted_at DESC LIMIT 1`,
      [input.email.trim(), input.name.trim(), input.message || null]
    )).rows[0];
    if (existing) {
      const notifs = (await query(
        `SELECT kind, status FROM pilot_application_notifications WHERE application_id = $1`,
        [existing.id]
      )).rows;
      return {
        reference: existing.reference,
        applicationId: existing.id,
        internalSent: notifs.find((n) => n.kind === 'internal')?.status === 'sent',
        ackSent: notifs.find((n) => n.kind === 'applicant_ack')?.status === 'sent',
      };
    }

    let reference = generateReference();
    let applicationId = uuidv4();
    // Reference collisions are astronomically unlikely, but retry once rather than fail a real
    // applicant's submission on a freak collision.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await query(
          `INSERT INTO pilot_applications
             (id, reference, name, email, phone, organisation, role, number_of_services_sites,
              type_of_service, preferred_contact_method, message, current_governance_challenge,
              what_ordin_core_can_help_with, consent_to_be_contacted, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'received')`,
          [applicationId, reference, input.name.trim(), input.email.trim(), input.phone || null,
           input.organisation || null, input.role || null, input.numberOfServicesSites || null,
           input.typeOfService || null, input.preferredContactMethod || null, input.message || null,
           input.currentGovernanceChallenge || null, input.whatOrdinCoreCanHelpWith || null,
           !!input.consentToBeContacted]
        );
        break;
      } catch (err: any) {
        if (err?.code === '23505' && attempt < 2) {
          reference = generateReference();
          applicationId = uuidv4();
          continue;
        }
        throw err;
      }
    }

    const internalSubject = `Ordin Core — Pilot Programme application — ${input.name.trim()} (${reference})`;
    const ackSubject = `Ordin Core - Pilot application received`;
    const internalId = uuidv4();
    const ackId = uuidv4();

    await query(
      `INSERT INTO pilot_application_notifications (id, application_id, kind, to_email, subject, status)
       VALUES ($1,$2,'internal',$3,$4,'queued'), ($5,$2,'applicant_ack',$6,$7,'queued')`,
      [internalId, applicationId, PILOT_CONTACT_EMAIL, internalSubject, ackId, input.email.trim(), ackSubject]
    );

    const internalBody = internalEmailBody({ reference, ...input });
    const ackBody = applicantAckBody({ reference, name: input.name.trim() });

    const [internalSent, ackSent] = await Promise.all([
      attemptNotification(internalId, PILOT_CONTACT_EMAIL, internalSubject, internalBody),
      attemptNotification(ackId, input.email.trim(), ackSubject, ackBody),
    ]);

    logger.info(`[pilotApplication] ${reference} from ${input.email.trim()} saved (internal sent=${internalSent}, ack sent=${ackSent})`);

    return { reference, applicationId, internalSent, ackSent };
  },
};
