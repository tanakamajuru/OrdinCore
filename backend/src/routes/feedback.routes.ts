/**
 * routes/feedback.routes.ts
 * In-app "send us feedback" form (3 Dec 2026 field report: the logout feedback prompt redirected
 * to the user's own email client via mailto:, which they found disruptive and unreliable on a
 * shared/locked-down work PC. Submits straight from the app instead, via the same SMTP contact
 * routes already use, to reviews@ordincore.co.uk.
 */
import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { sendMail } from '../utils/mailer';
import { requireAuth } from '../middleware/auth.middleware';
import logger from '../utils/logger';

const router = Router();
const FEEDBACK_EMAIL = process.env.FEEDBACK_EMAIL || 'reviews@ordincore.co.uk';

const feedbackLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  handler: (_req: Request, res: Response) =>
    res.status(429).json({ success: false, message: 'Too many submissions — please try again later.', errors: [] }),
});

const esc = (s: unknown) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));

router.post('/', requireAuth, feedbackLimit, async (req: Request, res: Response) => {
  try {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ success: false, message: 'Please enter some feedback first.', errors: [] });

    const user = req.user!;
    const name = user.email || 'Unknown user';
    const text = `Feedback submitted from OrdinCore\n\nFrom: ${name}\nRole: ${user.role || 'unknown'}\n\n${message}`;
    const html = `<h2 style="font-family:system-ui,sans-serif;color:#0f1b2d">OrdinCore feedback</h2>`
      + `<p style="font-family:system-ui,sans-serif;font-size:14px;color:#667085">From: <b>${esc(name)}</b> · ${esc(user.role)}</p>`
      + `<p style="font-family:system-ui,sans-serif;font-size:14px;color:#0f1b2d;white-space:pre-wrap">${esc(message)}</p>`;

    const result = await sendMail({ to: FEEDBACK_EMAIL, subject: `OrdinCore feedback — ${name}`, text, html, replyTo: user.email || undefined });
    logger.info(`[feedback] submitted by ${user.email || user.user_id} (sent=${result.sent})`);
    return res.json({ success: true, data: { received: true }, meta: {} });
  } catch (err) {
    logger.error('[feedback] failed to send', err);
    return res.status(500).json({ success: false, message: 'Could not send your feedback. Please try again later.', errors: [] });
  }
});

export default router;
