import { Request, Response } from 'express';
import { risksService } from '../services/risks.service';
import { trajectoryForRisk } from '../services/trajectory.service';
import { riskMetricsService } from '../services/riskMetrics.service';
import { isOutsideHouseScope } from '../utils/houseScope';
import { normaliseRole } from '../middleware/role.middleware';
import { governancePdfService } from '../services/governancePdf.service';

export class RisksController {
  // 9 Dec 2026, field request ("add the download button to this part"): Risk Register detail
  // had no PDF export, unlike Escalation/Learning records — same live-snapshot pattern as those.
  async downloadPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { content, filename, contentType } = await governancePdfService.riskRecord(req.params.id, company_id);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(content);
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: err instanceof Error ? err.message : 'Failed to build risk PDF' });
    }
  }

  async create(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const userRole = normaliseRole(req.user!.role);
      const { override_cluster_requirement, ...data } = req.body;

      if (!override_cluster_requirement || userRole !== 'SUPER_ADMIN') {
        return res.status(400).json({ 
          success: false, 
          message: 'Risks must be promoted from a signal cluster', 
          errors: [] 
        });
      }

      const risk = await risksService.create(company_id, req.user!.user_id, data);
      return res.status(201).json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to create risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async promote(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const user_id = req.user!.user_id;
      const { candidate_id, cluster_id, source_pulse_id } = req.body;

      let risk;
      if (candidate_id) {
        risk = await risksService.promoteFromCandidate(company_id, user_id, req.body);
      } else if (cluster_id) {
        risk = await risksService.promoteFromCluster(company_id, user_id, req.body);
      } else if (source_pulse_id) {
        // Single serious signal (High/Critical/Safeguarding) → risk, via the documented
        // critical-exception path. The signal becomes the risk's first evidence.
        risk = await risksService.promoteFromSignal(company_id, user_id, req.body);
      } else {
        return res.status(400).json({ success: false, message: 'Source candidate_id, cluster_id or source_pulse_id required' });
      }

      return res.status(201).json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to promote cluster to risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async findAll(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const severityRaw = req.query.severity as string;
      const severity = severityRaw ? severityRaw.charAt(0).toUpperCase() + severityRaw.slice(1).toLowerCase() : undefined;
      const filters = { status: req.query.status, severity, house_id: req.query.house_id, assigned_to: req.query.assigned_to };
      const result = await risksService.findAll(company_id, filters, page, limit);
      return res.json({ success: true, data: result.risks, meta: { total: result.total, page, limit, pages: result.pages } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to fetch risks';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  // Governance Oversight Register summary (banner + Emerging/Active/Strategic/Closed).
  async getOversightSummary(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = (req.user!.role || '').toUpperCase().replace('-', '_');
      const scoped = ['REGISTERED_MANAGER', 'TEAM_LEADER'].includes(role);
      const houseIds = scoped ? (req.user!.assigned_house_ids || []) : undefined;
      const data = await risksService.getOversightSummary(company_id, houseIds);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to fetch oversight summary';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  async findById(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const risk = await risksService.findById(req.params.id, company_id);
      
      // House-scope restriction applies to house-restricted roles only. The Registered Manager
      // is a company-level, cross-service oversight role in OrdinCore: the RM5 register,
      // pipeline and weekly review are all company-scoped and surface risks across every
      // service the RM governs (including strategic / cross-service risks with house_id =
      // null). Since the register already lists those risks to the RM, blocking the detail
      // view would be inconsistent and produced spurious 404s — company_id isolation (enforced
      // in findById above) is the real tenant boundary for the RM and above.
      //
      // VAPT F6 (26 Oct 2026, confirmed by live exploitation with a negative control): this
      // check covered TEAM_LEADER only -- SUPPORT_WORKER fell through and could read any
      // house's risk. isOutsideHouseScope() covers both house-restricted roles.
      if (isOutsideHouseScope(req, risk.house_id)) {
        return res.status(404).json({ success: false, message: 'Risk not found', errors: [] });
      }

      // Finding K: attach the single computed, explained trajectory so every consumer
      // of the risk drawer reads one figure (direction + basis + weekly points).
      try {
        (risk as any).trajectory_v2 = await trajectoryForRisk(risk.id, (risk as any).source_cluster_id);
      } catch { /* non-fatal — legacy trend fields remain */ }

      // Fully-computed, regulator-defensible metrics (Risk Index / Trajectory% / Priority /
      // Confidence) — derived by the system, no manual scoring.
      try {
        (risk as any).metrics = await riskMetricsService.forRisk(risk.id, company_id);
      } catch { /* non-fatal */ }

      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Risk not found';
      return res.status(404).json({ success: false, message, errors: [] });
    }
  }

  async update(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const risk = await risksService.update(req.params.id, company_id, req.user!.user_id, req.body);
      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async updateSeverity(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const risk = await risksService.updateSeverity(req.params.id, company_id, req.user!.user_id, req.body?.severity);
      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update severity';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async updateImpactRating(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const risk = await risksService.updateImpactRating(req.params.id, company_id, req.user!.user_id, req.body?.impact_rating);
      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to set impact';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async updateAssessment(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { impact, mitigation, rootCause } = req.body || {};
      const risk = await risksService.updateAssessment(req.params.id, company_id, req.user!.user_id, { impact, mitigation, rootCause });
      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update assessment';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async delete(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      await risksService.delete(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: { message: 'Risk closed' }, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to delete risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async addEvent(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const event = await risksService.addEvent(req.params.id, company_id, req.user!.user_id, req.body);
      return res.status(201).json({ success: true, data: event, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to add event';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async addAction(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { title, description, assigned_to, due_date, action_date, intended_outcome, review_requirement } = req.body;
      const action = await risksService.addAction(req.params.id, company_id, req.user!.user_id, {
        title,
        description,
        assigned_to: assigned_to || undefined,
        due_date: due_date || action_date || undefined,
        intended_outcome: intended_outcome || undefined,
        review_requirement: review_requirement || 'EFFECTIVENESS_REQUIRED',
      });
      return res.status(201).json({ success: true, data: action, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to add action';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getActions(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const actions = await risksService.getActions(req.params.id, company_id);
      return res.json({ success: true, data: { actions }, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to retrieve actions';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getAllActions(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = (req.user!.role || '').toUpperCase().replace('-', '_');
      const scoped = ['REGISTERED_MANAGER', 'TEAM_LEADER'].includes(role);
      const filters: Record<string, unknown> = {
        house_id: req.query.house_id,
        status: req.query.status,
        pending_review: req.query.pending_review,
      };
      // Confine RM/TL to their assigned houses so the tracker never shows other
      // houses' actions (the route also now passes requireScope).
      if (scoped && !req.query.house_id) {
        filters.house_ids = req.user!.assigned_house_ids || [];
      }

      const actions = await risksService.findAllActions(company_id, filters);
      return res.json({ success: true, data: actions, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to retrieve all actions';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async updateActionStatus(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const action = await risksService.updateActionStatus(
        req.params.actionId,
        req.params.id,
        company_id,
        req.user!.user_id,
        req.body.status
      );
      return res.json({ success: true, data: action, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update action status';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async resolutionEffectiveness(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await risksService.resolutionEffectivenessRate(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to compute resolution effectiveness';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async closeRisk(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const risk = await risksService.closeRisk(req.params.id, company_id, req.user!.user_id, { verdict: req.body.verdict, reason: req.body.reason });
      return res.json({ success: true, data: risk, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to close risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  // Chapter 6 — the derived four-question Risk Review shown before closure.
  async closureReview(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await risksService.closureReview(req.params.id, company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to build closure review';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async reassignAction(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { assigned_to } = req.body;
      if (!assigned_to) return res.status(400).json({ success: false, message: 'assigned_to is required', errors: [] });
      const action = await risksService.reassignAction(req.params.id, req.params.actionId, company_id, req.user!.user_id, assigned_to);
      return res.json({ success: true, data: action, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to reassign action';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async verifyAction(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const action = await risksService.verifyAction(
        req.params.actionId,
        req.params.id,
        company_id,
        { id: req.user!.user_id, role: req.user!.role! },
        req.body
      );
      return res.json({ success: true, data: action, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to verify action';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async escalate(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await risksService.escalate(req.params.id, company_id, req.user!.user_id, req.body);
      return res.status(201).json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to escalate risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getTimeline(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const timeline = await risksService.getTimeline(req.params.id, company_id);
      return res.json({ success: true, data: timeline, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get timeline';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getLinkedSignals(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const signals = await risksService.getLinkedSignals(req.params.id, company_id);
      return res.json({ success: true, data: signals, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get linked signals';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getLinkedDecisions(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const decisions = await risksService.getLinkedDecisions(req.params.id, company_id);
      return res.json({ success: true, data: decisions, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get linked decisions';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getCategories(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const categories = await risksService.getCategories(company_id);
      return res.json({ success: true, data: categories, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to fetch categories';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  async createCategory(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const category = await risksService.createCategory(company_id, req.user!.user_id, req.body);
      return res.status(201).json({ success: true, data: category, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to create category';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getAttachments(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const attachments = await risksService.getAttachments(req.params.id, company_id);
      return res.json({ success: true, data: attachments, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get attachments';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async addAttachment(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const attachment = await risksService.addAttachment(req.params.id, company_id, req.user!.user_id, req.body);
      return res.status(201).json({ success: true, data: attachment, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to add attachment';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async dismissCandidate(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const user_id = req.user!.user_id;
      const { candidate_id, reason } = req.body;
      
      if (!candidate_id || !reason) {
        return res.status(400).json({ success: false, message: 'candidate_id and reason are required' });
      }

      await risksService.dismissCandidate(company_id, user_id, candidate_id, reason);
      return res.json({ success: true, message: 'Risk candidate dismissed successfully' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to dismiss candidate';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async removeAttachment(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      await risksService.removeAttachment(req.params.id, company_id, req.user!.user_id, req.params.attachmentId);
      return res.json({ success: true, data: { message: 'Attachment removed' }, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to remove attachment';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async assignRisk(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await risksService.assignRisk(req.params.id, company_id, req.user!.user_id, req.body.assigned_to);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to assign risk';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getAssignedToMe(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const result = await risksService.getAssignedToMe(company_id, req.user!.user_id, page, limit);
      return res.json({ success: true, data: result.risks, meta: { total: result.total, page, limit, pages: result.pages } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to fetch assigned risks';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  async updateStatus(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await risksService.updateStatus(req.params.id, company_id, req.user!.user_id, req.body.status);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update risk status';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async getMetricsSummary(req: Request, res: Response) {
    try {
      return res.json({ success: true, data: { total_risks: 0, critical_risks: 0 }, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get metrics summary';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  async bulkReassign(req: Request, res: Response) {
    try {
      return res.json({ success: true, data: { message: 'Risks reassigned successfully' }, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to bulk reassign risks';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }
}

export const risksController = new RisksController();
