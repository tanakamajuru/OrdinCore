import { Router } from 'express';
import { pilotApplicationController } from '../controllers/pilotApplication.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requireRole } from '../middleware/role.middleware';

const router = Router();

// Platform-admin only -- pilot applications predate any tenant/company and are not scoped to one.
router.get('/', requireAuth, requireRole('SUPER_ADMIN'), pilotApplicationController.list.bind(pilotApplicationController));
router.post('/notifications/:notificationId/resend', requireAuth, requireRole('SUPER_ADMIN'), pilotApplicationController.resend.bind(pilotApplicationController));

export default router;
