import { Request, Response } from 'express';
import { pilotApplicationService } from '../services/pilotApplication.service';

export class PilotApplicationController {
  /** P1 (Register): restricted platform-admin list with search/status/delivery-status filters. */
  async list(req: Request, res: Response) {
    try {
      const { search, status, delivery_status } = req.query;
      const rows = await pilotApplicationService.list({
        search: typeof search === 'string' ? search : undefined,
        status: typeof status === 'string' ? status : undefined,
        deliveryStatus: typeof delivery_status === 'string' ? (delivery_status as any) : undefined,
      });
      return res.json({ success: true, data: rows, meta: { count: rows.length } });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Failed to load pilot applications.', errors: [] });
    }
  }

  /** P1 (Notifications): resend a specific failed/queued notification, audited via its own row. */
  async resend(req: Request, res: Response) {
    try {
      const { notificationId } = req.params;
      const result = await pilotApplicationService.resendNotification(notificationId);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: any) {
      return res.status(400).json({ success: false, message: err?.message || 'Failed to resend notification.', errors: [] });
    }
  }
}

export const pilotApplicationController = new PilotApplicationController();
