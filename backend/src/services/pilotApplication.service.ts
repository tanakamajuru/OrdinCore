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

export const pilotApplicationService = {
  /**
   * Durable-first: saves the application and two queued notification rows in one place, then
   * attempts both sends. The caller always gets the application back with a reference, whether or
   * not either email succeeded — delivery status never blocks "is the application safe".
   */
  async submit(input: PilotApplicationInput) {
    if (!input.name?.trim() || !input.email?.trim()) {
      throw new Error('Name and a valid email are required.');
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
