import { Request, Response } from 'express';
import { analyticsService } from '../services/analytics.service';
import { getCrossServiceRiskTrajectory } from '../services/crossServiceRiskTrajectory.service';
import logger from '../utils/logger';

export class AnalyticsController {
  async crossServiceRiskTrajectory(req: Request, res: Response) {
    const companyId = req.user?.company_id;
    if (!companyId) return res.status(403).json({ success: false, message: 'Company context required' });
    const raw = req.query.days ?? '30';
    if (raw !== '30' && raw !== '60' && raw !== '90') {
      return res.status(400).json({ success: false, message: 'days must be 30, 60 or 90' });
    }
    try {
      const data = await getCrossServiceRiskTrajectory(companyId, Number(raw) as 30 | 60 | 90);
      return res.json({ success: true, data, meta: {} });
    } catch (err) {
      logger.error('Cross-service risk trajectory read failed', err);
      return res.status(500).json({ success: false, message: 'Risk trajectory history unavailable' });
    }
  }

  async riskTrends(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const days = parseInt(req.query.days as string) || 30;
      const data = await analyticsService.getRiskTrends(company_id, days);
      return res.json({ success: true, data, meta: { days } });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get risk trends', errors: [] });
    }
  }

  async multiHouseRiskTrends(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const days = parseInt(req.query.days as string) || 42;
      const data = await analyticsService.getMultiHouseRiskTrends(company_id, days);
      return res.json({ success: true, data, meta: { days } });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get multi-house risk trends', errors: [] });
    }
  }

  async sitePerformance(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await analyticsService.getSitePerformance(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get site performance', errors: [] });
    }
  }

  async governanceCompliance(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const days = parseInt(req.query.days as string) || 90;
      const data = await analyticsService.getGovernanceCompliance(company_id, days);
      return res.json({ success: true, data, meta: { days } });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get governance compliance', errors: [] });
    }
  }

  async escalationRate(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const days = parseInt(req.query.days as string) || 30;
      const data = await analyticsService.getEscalationRate(company_id, days);
      return res.json({ success: true, data, meta: { days } });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get escalation rate', errors: [] });
    }
  }

  async dashboard(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await analyticsService.getDashboardSummary(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get dashboard', errors: [] });
    }
  }

  async trends(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await analyticsService.getTrends(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get trends', errors: [] });
    }
  }

  async directorIntelligence(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await analyticsService.getDirectorIntelligence(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to get director intelligence', errors: [] });
    }
  }
}

export const analyticsController = new AnalyticsController();
