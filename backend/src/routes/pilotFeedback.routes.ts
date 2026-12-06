/**
 * routes/pilotFeedback.routes.ts — pilot weekly feedback surveys (5 Dec 2026 brief).
 * Participant routes use the caller's own login, tenant and ACTIVE role. Pilot-team routes
 * (programmes, participants, inbox) are SUPER_ADMIN only, so ordinary users never see anyone
 * else's answers.
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { requireRole } from '../middleware/role.middleware';
import { requireTenant } from '../middleware/tenant.middleware';
import { pilotFeedbackService } from '../services/pilotFeedback.service';

const router = Router();

const caller = (req: Request) => ({ user_id: req.user!.user_id, company_id: req.user!.company_id, role: req.user!.role });
const fail = (res: Response, err: any) =>
  res.status(err?.statusCode ?? 400).json({ success: false, message: err?.message || 'Request failed', errors: [] });

// ---- Participant ----
router.get('/current', requireAuth, requireTenant, async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.current(caller(req)) }); }
  catch (err) { fail(res, err); }
});
router.post('/responses', requireAuth, requireTenant, async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.submit(caller(req), req.body || {}) }); }
  catch (err) { fail(res, err); }
});
router.post('/events', requireAuth, requireTenant, async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.logEvent(caller(req), String(req.body?.event || '')) }); }
  catch (err) { fail(res, err); }
});

// ---- Pilot team (SUPER_ADMIN). No requireTenant: a platform super admin spans companies. ----
router.get('/programmes', requireAuth, requireRole('SUPER_ADMIN'), async (_req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.listProgrammes() }); }
  catch (err) { fail(res, err); }
});
router.post('/programmes', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.createProgramme(req.user!.user_id, req.body || {}) }); }
  catch (err) { fail(res, err); }
});
router.patch('/programmes/:id', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.setProgrammeActive(req.params.id, !!req.body?.active) }); }
  catch (err) { fail(res, err); }
});
router.get('/programmes/:id/participants', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const [participants, candidates] = await Promise.all([
      pilotFeedbackService.listParticipants(req.params.id),
      pilotFeedbackService.candidateUsers(req.params.id),
    ]);
    res.json({ success: true, data: { participants, candidates } });
  } catch (err) { fail(res, err); }
});
router.post('/programmes/:id/participants', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.addParticipants(req.params.id, req.body?.user_ids) }); }
  catch (err) { fail(res, err); }
});
router.delete('/programmes/:id/participants/:userId', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try { res.json({ success: true, data: await pilotFeedbackService.removeParticipant(req.params.id, req.params.userId) }); }
  catch (err) { fail(res, err); }
});
router.get('/inbox', requireAuth, requireRole('SUPER_ADMIN'), async (req, res) => {
  try {
    const programme_id = String(req.query.programme_id || '');
    if (!programme_id) return res.status(400).json({ success: false, message: 'programme_id is required', errors: [] });
    const week = req.query.week ? Number(req.query.week) : undefined;
    const data = await pilotFeedbackService.inbox(programme_id, { role: req.query.role ? String(req.query.role) : undefined, week });
    return res.json({ success: true, data });
  } catch (err) { return fail(res, err); }
});

export default router;
