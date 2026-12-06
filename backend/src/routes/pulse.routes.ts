import { Router } from 'express';
import { pulseController } from '../controllers/pulse.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireRole } from '../middleware/role.middleware';
import { requireTenant } from '../middleware/tenant.middleware';

const router = Router();

/**
 * @openapi
 * /api/v1/pulses:
 *   post:
 *     tags: [Pulses]
 *     summary: Submit a new signal capture (Daily Pulse)
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER'), pulseController.createPulse.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/media:
 *   post:
 *     tags: [Pulses]
 *     summary: Upload signal evidence media (photo / voice) and get a hosted URL
 *     security: [{ BearerAuth: [] }]
 */
router.post('/media', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), pulseController.uploadMedia.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses:
 *   get:
 *     tags: [Pulses]
 *     summary: List signals
 */
router.get('/', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), pulseController.getPulses.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/dashboard:
 *   get:
 *     tags: [Pulses]
 *     summary: Get Daily Oversight Board feed
 */
router.get('/dashboard', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER'), pulseController.getDashboardFeed.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/{id}:
 *   get:
 *     tags: [Pulses]
 *     summary: Get single pulse detail
 */
router.get('/:id', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), pulseController.getPulseById.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/{id}/review:
 *   patch:
 *     tags: [Pulses]
 *     summary: RM triage of a signal
 */
router.patch('/:id/review', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER'), pulseController.reviewPulse.bind(pulseController));
router.patch('/:id/status', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER'), pulseController.reviewPulse.bind(pulseController));
router.patch('/:id/cancel', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'TEAM_LEADER'), pulseController.cancelPulse.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/{id}/link-risk:
 *   post:
 *     tags: [Pulses]
 *     summary: Link pulse to an existing risk
 */
router.post('/:id/link-risk', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER'), pulseController.linkToRisk.bind(pulseController));

/**
 * @openapi
 * /api/v1/pulses/{id}/assignee:
 *   patch:
 *     tags: [Pulses]
 *     summary: Reassign a signal to a different Team Leader
 */
router.patch('/:id/assignee', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), pulseController.reassignSignal.bind(pulseController));
// Edit the observation note — appended as a new attributed version (TL who logged it, or RM/admin).
router.patch('/:id/note', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'), pulseController.updateNote.bind(pulseController));

// Typing-error correction (Nov 2026): non-substantive spelling/punctuation/grammar fix with a
// required reason, kept as its own append-only event. Same permission as editing the note.
router.post('/:id/correct-typing', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'), pulseController.correctTyping.bind(pulseController));

// Substantive amendment (Nov 2026 brief §4): material-fact change (date/time/severity/category),
// distinct from correct-typing. Oversight roles only — a workflow/delivery role must not be able
// to retroactively change what happened or how severe it was.
router.post('/:id/amend', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'), pulseController.amendSignal.bind(pulseController));

// Set/change the person the signal concerns (e.g. recorded without a name). Owner or RM/admin/director.
router.patch('/:id/person', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'), pulseController.updatePerson.bind(pulseController));

// Support Worker / Team Leader escalate a signal up to their Team Leader (or RM).
router.post('/:id/escalate', requireAuth, requireTenant, requireRole('SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER'), pulseController.escalateToTeamLeader.bind(pulseController));
// Chapter 4 — leadership-attention marker + the signal's Linked Governance Activity.
router.post('/:id/leadership-attention', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'), pulseController.markLeadershipAttention.bind(pulseController));
router.get('/:id/linked-activity', requireAuth, requireTenant, pulseController.linkedActivity.bind(pulseController));

// Evidence-validity correction (17 Oct 2026): mark a signal VALID/DUPLICATE/ENTERED_IN_ERROR/
// DISPROVED/PENDING_VALIDATION. Restricted to oversight roles — a workflow/delivery role recording
// the signal must not also be able to invalidate it as evidence.
router.post('/:id/validity', requireAuth, requireTenant, requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'), pulseController.setValidity.bind(pulseController));

// Signal Monitoring correction (16 Oct 2026): the named monitoring owner records a factual update
// on the signal they were asked to monitor; RM/Admin/SuperAdmin oversight can also add one.
router.post('/:id/monitoring-update', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), pulseController.addMonitoringUpdate.bind(pulseController));
router.get('/:id/monitoring-history', requireAuth, requireTenant, pulseController.monitoringHistory.bind(pulseController));
// 5 Dec 2026: monitoring hand-over. Anyone in the tenant can SEE who holds the task; handing it over
// is RM/Admin or a Team Leader assigned to the signal's service (enforced in the service layer).
router.get('/:id/monitoring-owner', requireAuth, requireTenant, pulseController.monitoringOwner.bind(pulseController));
router.patch('/:id/monitoring-owner', requireAuth, requireTenant, requireRole('TEAM_LEADER', 'REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'), pulseController.reassignMonitoringOwner.bind(pulseController));

// Alias for singular /pulse to reuse existing /pulses logic
router.get('/pulse', requireAuth, requireTenant, pulseController.getPulses.bind(pulseController));

export default router;
