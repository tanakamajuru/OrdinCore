import { Router } from 'express';
import { weeklyReviewsController } from '../controllers/weeklyReviews.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireTenant } from '../middleware/tenant.middleware';

import { requireRole } from '../middleware/role.middleware';

import { getClient } from '../config/database';
import { normaliseRole } from '../middleware/role.middleware';
import { changeFinding, listFindings, FindingError } from '../services/riFindings';
import type { RequestHandler } from 'express';
const router = Router();
const findingsHandler: RequestHandler = async (req,res) => {
  const auth=req.user!;
  if(!auth.company_id){res.status(403).json({success:false,message:'Provider required'});return}
  const actor={...auth,company_id:auth.company_id,role:normaliseRole(auth.role)};
  let client;
  try {
    client=await getClient();
    await client.query('BEGIN');
    const data=req.method==='GET'?await listFindings(client,actor):await changeFinding(client,actor,String(req.params.id),req.body);
    await client.query('COMMIT');
    res.json({success:true,data:data??{}});
  }catch(error){
    if(client)await client.query('ROLLBACK').catch(()=>{});
    res.status(error instanceof FindingError?400:500).json({success:false,message:error instanceof FindingError?error.message:'Assurance operation failed.'});
  }finally{client?.release()}
};
router.get('/assurance-items',requireAuth,requireTenant,findingsHandler);
router.post('/assurance-items/:id',requireAuth,requireTenant,requireRole('DIRECTOR','RESPONSIBLE_INDIVIDUAL','REGISTERED_MANAGER'),findingsHandler);


// "Show the work first" — every service's status for the current reporting period. Registered
// before the /:id routes so the static path is not captured as an id.
router.get('/overview', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.overview.bind(weeklyReviewsController));

router.post('/', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.save);
router.patch('/:id', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.update);
router.post('/:id/complete', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.complete);
router.post('/:id/finalise', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER'), weeklyReviewsController.finalise.bind(weeklyReviewsController));
router.post('/:id/validate', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.validate.bind(weeklyReviewsController));
// Publish a validated review to the house team (gated behind validation in the service).
router.post('/:id/publish', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.publish.bind(weeklyReviewsController));
// Any authenticated team member can mark a published review as read.
router.post('/:id/acknowledge', requireAuth, requireTenant, weeklyReviewsController.acknowledge.bind(weeklyReviewsController));
router.get('/:id/acknowledgements', requireAuth, requireTenant, weeklyReviewsController.getAcknowledgements.bind(weeklyReviewsController));
// Finding M: read status (who has/hasn't read) + a targeted reminder to the unread.
router.get('/:id/read-status', requireAuth, requireTenant, weeklyReviewsController.getReadStatus.bind(weeklyReviewsController));
router.post('/:id/remind', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.remind.bind(weeklyReviewsController));
// H02 (31 Dec 2026 outstanding corrections): '/:id/pdf' used to be registered here, BEFORE
// '/signoff-history/pdf' further down -- Express matched it first with id literally bound to the
// string "signoff-history", so a consolidated export request silently hit the single-review
// downloadPdf handler instead. Moved below the '/signoff-history/*' routes (and every other
// literal path that could collide with a 2-segment '/:xxx/pdf' pattern) so the specific routes
// always win.
router.get('/preview', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.prepareReview.bind(weeklyReviewsController));
// AI-drafted narrative (grounded in the week's data) — manager edits & signs off.
router.post('/ai-draft', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.aiDraft.bind(weeklyReviewsController));
// Published reviews the caller may READ (their houses) — view by date & house.
router.get('/for-me', requireAuth, requireTenant, weeklyReviewsController.publishedForMe.bind(weeklyReviewsController));

// Weekly-review ageing metric (overdue count + missed-this-month + per-house), for dashboards.
router.get('/ageing', requireAuth, requireTenant, weeklyReviewsController.ageing.bind(weeklyReviewsController));

// Validation queue for Director/RI (must precede '/:id' so 'awaiting-validation' isn't read as an id).
router.get('/awaiting-validation', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.awaitingValidation.bind(weeklyReviewsController));
// Director/RI read-only service-level roll-up (defined before '/:id' so it isn't swallowed).
router.get('/service-rollup', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.serviceRollup.bind(weeklyReviewsController));
// Finding O: provider-level roll-up + Director/RI sign-off (defined before '/:id').
router.get('/rollup', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.providerRollup.bind(weeklyReviewsController));
router.post('/rollup/sign', requireAuth, requireTenant, requireRole('RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.signProviderRollup.bind(weeklyReviewsController));

// Weekly assurance history (29 Dec 2026 brief): direct retrieval, exact-week open, and 1-4 week
// consolidated export -- same leadership roles as the rollup/sign endpoints above.
router.get('/signoff-history', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.signoffHistory.bind(weeklyReviewsController));
router.get('/signoff-history/pdf', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.downloadConsolidatedSignoffsPdf.bind(weeklyReviewsController));
router.get('/signoff-history/preview', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.previewConsolidatedSignoffs.bind(weeklyReviewsController));
router.get('/signoff/:id', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.getSignoff.bind(weeklyReviewsController));
router.get('/signoff/:id/pdf', requireAuth, requireTenant, requireRole('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), weeklyReviewsController.downloadSignoffPdf.bind(weeklyReviewsController));
router.get('/:id/pdf', requireAuth, requireTenant, weeklyReviewsController.downloadPdf.bind(weeklyReviewsController));
router.get('/house/:houseId', requireAuth, requireTenant, weeklyReviewsController.findByHouse);
router.get('/:id', requireAuth, requireTenant, weeklyReviewsController.findById);

export default router;
