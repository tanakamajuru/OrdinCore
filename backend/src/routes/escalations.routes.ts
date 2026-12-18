import { Router } from 'express';
import { escalationsController } from '../controllers/escalations.controller';
import { closureController } from '../controllers/closure.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireTenant } from '../middleware/tenant.middleware';
import { requireMinRole, requireRole, blockOversightRole } from '../middleware/role.middleware';
import { requireScope } from '../middleware/scope.middleware';

const router = Router();

/**
 * @openapi
 * /api/v1/escalations:
 *   get:
 *     tags:
 *       - Escalations
 *     summary: GET /api/v1/escalations
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/', requireAuth, requireTenant, requireScope, escalationsController.findAll.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/stats:
 *   get:
 *     tags:
 *       - Escalations
 *     summary: GET /api/v1/escalations/stats
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/stats', requireAuth, requireTenant, escalationsController.getStats.bind(escalationsController));
// Must come before /:id — "is there already an open escalation for this signal/pattern/risk?"
router.get('/open-for-source', requireAuth, requireTenant, escalationsController.openForSource.bind(escalationsController));
// Declared before '/:id' so 'summary/pdf' is not swallowed as an escalation id.
router.get('/summary/pdf', requireAuth, requireTenant, requireScope, escalationsController.downloadSummaryPdf.bind(escalationsController));
router.get('/:id/pdf', requireAuth, requireTenant, escalationsController.downloadPdf.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}:
 *   get:
 *     tags:
 *       - Escalations
 *     summary: GET /api/v1/escalations/{id}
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
router.get('/:id', requireAuth, requireTenant, escalationsController.findById.bind(escalationsController));

// Actions
/**
 * @openapi
 * /api/v1/escalations/{id}/actions:
 *   post:
 *     tags:
 *       - Escalations
 *     summary: POST /api/v1/escalations/{id}/actions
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
router.post('/:id/actions', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.addAction.bind(escalationsController));
// Append-only progress/evidence — permitted for delivery roles (Team Leader/Support Worker) too.
// This is NOT a governance decision (Escalation Doctrine): it never changes status or creates actions.
router.post('/:id/progress', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'SUPPORT_WORKER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.addProgress.bind(escalationsController));
// Clears the "needs acknowledgement" flag a progress update set on the other side (7 Dec 2026).
router.post('/:id/acknowledge-update', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'SUPPORT_WORKER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.acknowledgeUpdate.bind(escalationsController));
router.post('/:id/actions/:actionId/correct', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'SUPPORT_WORKER', 'REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'), escalationsController.correctProgress.bind(escalationsController));
// Assign a task from an escalation (works with or without a linked risk).
router.post('/:id/task', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.addTask.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/actions:
 *   get:
 *     tags:
 *       - Escalations
 *     summary: GET /api/v1/escalations/{id}/actions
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
router.get('/:id/actions', requireAuth, requireTenant, escalationsController.getActions.bind(escalationsController));

// Assignment and State updates
/**
 * @openapi
 * /api/v1/escalations/{id}/assign:
 *   post:
 *     tags:
 *       - Escalations
 *     summary: POST /api/v1/escalations/{id}/assign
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
router.post('/:id/assign', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.assignEscalation.bind(escalationsController));
// "Escalation SLA and RI handback" brief: the explicit RI return decision, distinct from generic
// /assign -- only the RI (or an admin) may issue it, since it starts a fresh SLA and persists the
// case on the RI oversight list.
router.post('/:id/return-to-rm', requireAuth, requireTenant, requireRole('RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.returnToRegisteredManager.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/priority:
 *   patch:
 *     tags:
 *       - Escalations
 *     summary: PATCH /api/v1/escalations/{id}/priority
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
router.patch('/:id/priority', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.updatePriority.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/resolve:
 *   post:
 *     tags:
 *       - Escalations
 *     summary: POST /api/v1/escalations/{id}/resolve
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
router.post('/:id/resolve', requireAuth, requireTenant, blockOversightRole, escalationsController.resolve.bind(escalationsController));
// §4 — mandatory post-closure risk review (Keep Open / Add Controls / Re-escalate / Request Risk Closure).
router.post('/:id/post-closure-risk-review', requireAuth, requireTenant, requireMinRole('REGISTERED_MANAGER'), blockOversightRole, escalationsController.postClosureRiskReview.bind(escalationsController));
router.post('/:id/escalate-further', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.escalateFurther.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/acknowledge:
 *   post:
 *     tags:
 *       - Escalations
 *     summary: POST /api/v1/escalations/{id}/acknowledge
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
router.post('/:id/acknowledge', requireAuth, requireTenant, escalationsController.acknowledge.bind(escalationsController));

// Time-bound lifecycle transitions (spec module 4)
/**
 * @openapi
 * /api/v1/escalations/{id}/transition:
 *   post:
 *     tags: [Escalations]
 *     summary: Move an escalation through its lifecycle (Open -> Under Review -> Actions Implemented -> Monitoring Effectiveness)
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Success }
 */
router.post('/:id/transition', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.transition.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/reopen:
 *   post:
 *     tags: [Escalations]
 *     summary: Reopen a closed/monitoring escalation with a reason
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Success }
 */
router.post('/:id/reopen', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), escalationsController.reopen.bind(escalationsController));
/**
 * @openapi
 * /api/v1/escalations/{id}/closure-review:
 *   post:
 *     tags: [Escalations]
 *     summary: Evidence-based closure of an escalation (spec module 8)
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Success }
 */
router.post('/:id/closure-review', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), closureController.closeEscalation.bind(closureController));

export default router;
