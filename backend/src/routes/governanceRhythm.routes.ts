import { Router } from 'express';
import { governanceRhythmController } from '../controllers/governanceRhythm.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireRole } from '../middleware/role.middleware';
import { requireTenant } from '../middleware/tenant.middleware';

const router = Router();

router.post('/schedules', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.createSchedule.bind(governanceRhythmController));

router.post('/schedules/bulk-person', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.bulkCreatePersonSchedules.bind(governanceRhythmController));

router.get('/schedules', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.listSchedules.bind(governanceRhythmController));

router.patch('/schedules/:id/pause', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.pauseSchedule.bind(governanceRhythmController));

router.patch('/schedules/:id/resume', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.resumeSchedule.bind(governanceRhythmController));

router.patch('/schedules/:id/transfer', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.transferSchedule.bind(governanceRhythmController));

router.patch('/occurrences/:actionId/outcome', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'TEAM_LEADER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.recordOutcome.bind(governanceRhythmController));

router.patch('/occurrences/:actionId/takeover', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.takeoverOccurrence.bind(governanceRhythmController));

router.get('/reporting', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.reporting.bind(governanceRhythmController));

router.get('/occurrences', requireAuth, requireTenant,
  requireRole('REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'),
  governanceRhythmController.occurrenceHistory.bind(governanceRhythmController));

export default router;
