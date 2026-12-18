import { Router } from 'express';
import { incidentsController } from '../controllers/incidents.controller';
import { incidentReviewsController } from '../controllers/incidentReviews.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireTenant } from '../middleware/tenant.middleware';
import { requireRole } from '../middleware/role.middleware';
import { requireScope } from '../middleware/scope.middleware';

const router = Router();

// 22 Nov 2026 brief -> Serious Incident workflow, Steps 3-4: incident-scoped review endpoints.
// Review-id-scoped endpoints (draft/waiting/actions/link-learning/complete/pdf) live under
// incidentReviews.routes.ts (mounted at /incident-reviews); these stay here alongside the other
// incident sub-resources (attachments/timeline/assign) for the same discoverability.
const reviewWriters = requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN');
const reviewReaders = requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN');
router.get('/:id/review', requireAuth, requireTenant, reviewReaders, incidentReviewsController.getActive.bind(incidentReviewsController));
router.get('/:id/review/case-summary', requireAuth, requireTenant, reviewReaders, incidentReviewsController.getCaseSummary.bind(incidentReviewsController));
router.get('/:id/review/eligible-reviewers', requireAuth, requireTenant, reviewWriters, incidentReviewsController.listEligibleReviewers.bind(incidentReviewsController));
router.post('/:id/review/assign', requireAuth, requireTenant, reviewWriters, incidentReviewsController.assign.bind(incidentReviewsController));
// Proposed design ("Case Detail / View completed review"): /incidents/:id/review?reviewId=:reviewId.
router.get('/:id/review/:reviewId', requireAuth, requireTenant, reviewReaders, incidentReviewsController.getById.bind(incidentReviewsController));

/**
 * @openapi
 * /api/v1/incidents/categories:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents/categories
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/categories', requireAuth, requireTenant, incidentsController.getCategories.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/categories:
 *   post:
 *     tags:
 *       - Incidents
 *     summary: POST /api/v1/incidents/categories
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/categories', requireAuth, requireTenant, requireRole('SUPER_ADMIN', 'ADMIN'), incidentsController.createCategory.bind(incidentsController));

/**
 * @openapi
 * /api/v1/incidents:
 *   post:
 *     tags:
 *       - Incidents
 *     summary: POST /api/v1/incidents
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/', requireAuth, requireTenant, requireScope, requireRole('REGISTERED_MANAGER', 'TEAM_LEADER'), incidentsController.create.bind(incidentsController));

// Pattern detection for the capture form: prior related incidents + recent signals
// for the people involved, plus type-aware recommended actions.
router.post('/detect-patterns', requireAuth, requireTenant, incidentsController.detectPatterns.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/', requireAuth, requireTenant, requireScope, incidentsController.findAll.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/{id}:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents/{id}
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/:id', requireAuth, requireTenant, requireScope, incidentsController.findById.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/{id}:
 *   patch:
 *     tags:
 *       - Incidents
 *     summary: PATCH /api/v1/incidents/{id}
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.patch('/:id', requireAuth, requireTenant, requireScope, requireRole('REGISTERED_MANAGER', 'TEAM_LEADER'), incidentsController.update.bind(incidentsController));


/**
 * @openapi
 * /api/v1/incidents/{id}/attachments:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents/{id}/attachments
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/:id/attachments', requireAuth, requireTenant, incidentsController.getAttachments.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/{id}/attachments:
 *   post:
 *     tags:
 *       - Incidents
 *     summary: POST /api/v1/incidents/{id}/attachments
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
// Adding an attachment writes incident evidence — an operational action. Restrict to the
// operational/admin roles so oversight roles (RI, Director) cannot alter incident evidence
// (doctrine §8.1: oversight acknowledgement must not change operational incident state).
router.post('/:id/attachments', requireAuth, requireTenant, requireRole('SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER', 'TEAM_LEADER'), incidentsController.addAttachment.bind(incidentsController));


/**
 * @openapi
 * /api/v1/incidents/{id}/assign:
 *   post:
 *     tags:
 *       - Incidents
 *     summary: POST /api/v1/incidents/{id}/assign
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/:id/assign', requireAuth, requireTenant, requireRole('SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER'), incidentsController.assignIncident.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/{id}/resolve:
 *   patch:
 *     tags:
 *       - Incidents
 *     summary: PATCH /api/v1/incidents/{id}/resolve
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.patch('/:id/resolve', requireAuth, requireTenant, requireRole('SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER'), incidentsController.resolveIncident.bind(incidentsController));
router.get('/:id/resolution-eligibility', requireAuth, requireTenant, incidentsController.getResolutionEligibility.bind(incidentsController));
/**
 * @openapi
 * /api/v1/incidents/{id}/timeline:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents/{id}/timeline
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/:id/timeline', requireAuth, requireTenant, incidentsController.getTimeline.bind(incidentsController));

/**
 * @openapi
 * /api/v1/incidents/{id}/governance-timeline:
 *   get:
 *     tags:
 *       - Incidents
 *     summary: GET /api/v1/incidents/{id}/governance-timeline
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/:id/governance-timeline', requireAuth, requireTenant, incidentsController.getGovernanceTimeline.bind(incidentsController));

// C2 correction (21 Oct 2026): "Surface/retry failed required tasks or reconstruction creation
// without duplicating the case." Required investigation/notification tasks and the reconstruction
// snapshot are created best-effort at incident creation time; if that step partially failed, this
// lets an RM/TL retry it safely (both halves are idempotent by incident_id, so this can never
// create a duplicate).
router.post('/:id/retry-followup', requireAuth, requireTenant, requireScope, requireRole('SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER', 'TEAM_LEADER'), incidentsController.retryFollowUp.bind(incidentsController));

// Extra utility endpoints
/**
 * @openapi
 * /api/v1/incidents/bulk/resolve:
 *   post:
 *     tags:
 *       - Incidents
 *     summary: POST /api/v1/incidents/bulk/resolve
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/bulk/resolve', requireAuth, requireTenant, requireRole('SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER'), incidentsController.bulkResolve.bind(incidentsController));

export default router;
