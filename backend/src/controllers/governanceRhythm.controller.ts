import { Request, Response } from 'express';
import { governanceRhythmService } from '../services/governanceRhythm.service';

export class GovernanceRhythmController {
  async createSchedule(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const row = await governanceRhythmService.createSchedule({
        companyId: company_id, createdBy: user_id,
        activityType: req.body.activity_type, scopeType: req.body.scope_type,
        houseId: req.body.house_id, subjectUserId: req.body.subject_user_id || null,
        title: req.body.title,
        recurrenceUnit: req.body.recurrence_unit || undefined,
        recurrenceInterval: req.body.recurrence_interval != null ? Number(req.body.recurrence_interval) : undefined,
        frequencyDays: req.body.frequency_days != null ? Number(req.body.frequency_days) : undefined,
        ownerUserId: req.body.owner_user_id, startDate: req.body.start_date,
      });
      res.json({ success: true, schedule: row });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async bulkCreatePersonSchedules(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const result = await governanceRhythmService.bulkCreatePersonSchedules({
        companyId: company_id, createdBy: user_id,
        activityType: req.body.activity_type, houseId: req.body.house_id,
        subjectUserIds: Array.isArray(req.body.subject_user_ids) ? req.body.subject_user_ids : [],
        title: req.body.title,
        recurrenceUnit: req.body.recurrence_unit || undefined,
        recurrenceInterval: req.body.recurrence_interval != null ? Number(req.body.recurrence_interval) : undefined,
        frequencyDays: req.body.frequency_days != null ? Number(req.body.frequency_days) : undefined,
        ownerUserId: req.body.owner_user_id, startDate: req.body.start_date,
      });
      res.json({ success: true, ...result });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async listSchedules(req: Request, res: Response) {
    const { company_id } = (req as any).user;
    try {
      const houseId = (req.query.house_id as string) || null;
      const schedules = await governanceRhythmService.listSchedules(company_id, houseId);
      res.json({ success: true, schedules });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async pauseSchedule(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const row = await governanceRhythmService.pauseSchedule(company_id, req.params.id, user_id, req.body.reason);
      res.json({ success: true, schedule: row });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async resumeSchedule(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const row = await governanceRhythmService.resumeSchedule(company_id, req.params.id, user_id);
      res.json({ success: true, schedule: row });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async transferSchedule(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const row = await governanceRhythmService.transferSchedule(company_id, req.params.id, user_id, req.body.new_owner_id, req.body.reason);
      res.json({ success: true, schedule: row });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async recordOutcome(req: Request, res: Response) {
    const { company_id, user_id, role, assigned_house_ids } = (req as any).user;
    try {
      const result = await governanceRhythmService.recordSupervisionOutcome(
        company_id, { id: user_id, role, houseIds: assigned_house_ids || [] }, req.params.actionId, req.body
      );
      res.json({ success: true, ...result });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async takeoverOccurrence(req: Request, res: Response) {
    const { company_id, user_id, role, assigned_house_ids } = (req as any).user;
    try {
      const row = await governanceRhythmService.takeoverOccurrence(
        company_id, { id: user_id, role, houseIds: assigned_house_ids || [] }, req.params.actionId, req.body.reason
      );
      res.json({ success: true, action: row });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  async reporting(req: Request, res: Response) {
    const { company_id } = (req as any).user;
    try {
      const { house_id, period_start, period_end, activity_type, outcome } = req.query as Record<string, string>;
      if (!period_start || !period_end)
        return res.status(400).json({ success: false, message: 'period_start and period_end are required.' });
      const result = await governanceRhythmService.reporting(company_id, house_id || null, period_start, period_end,
        { activityType: activity_type || null, outcome: outcome || null });
      res.json({ success: true, ...result });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }

  // G07: dedicated read-only occurrence history (not an aggregate summary) -- every occurrence
  // for a schedule/service with its evidence and follow-ups.
  async occurrenceHistory(req: Request, res: Response) {
    const { company_id } = (req as any).user;
    try {
      const { house_id, schedule_id, activity_type, outcome, period_start, period_end } = req.query as Record<string, string>;
      const rows = await governanceRhythmService.occurrenceHistory(company_id, {
        houseId: house_id || null, scheduleId: schedule_id || null,
        activityType: activity_type || null, outcome: outcome || null,
        periodStart: period_start || null, periodEnd: period_end || null,
      });
      res.json({ success: true, occurrences: rows });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }
}

export const governanceRhythmController = new GovernanceRhythmController();
