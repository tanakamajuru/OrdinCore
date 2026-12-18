import { Request, Response } from 'express';
import { escalationsService } from '../services/escalations.service';
import { governancePdfService } from '../services/governancePdf.service';
import { emitToCompany } from '../websocket/socket.server';

// Role-based authority on one canonical escalation record (Escalation Screen Doctrine, 29 Sep 2026).
// Both roles read the same evidence; the active role decides which mutations are permitted. The Team
// Leader contributes evidence and completes assigned work; the RM owns the governance decision.
const OVERSIGHT_ROLES = ['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'];
// RI is senior leadership, but the corrective plan (18 Dec 2026) draws a hard line: RI may
// contribute factual monitoring updates like the other oversight roles, but must NOT gain
// governance-decision, action-creation, escalate-further or closure authority through this
// grant -- those remain decided by the RM/Director lifecycle as before.
const RI_ROLES = ['RESPONSIBLE_INDIVIDUAL', 'RI'];
export function escalationCapabilities(roleRaw: string) {
  const role = String(roleRaw || '').toUpperCase().replace(/-/g, '_');
  const isOversight = OVERSIGHT_ROLES.includes(role);
  const isDelivery = ['TEAM_LEADER', 'SUPPORT_WORKER'].includes(role);
  const isRi = RI_ROLES.includes(role);
  return {
    active_role: role,
    can_view: true,
    can_add_update: isDelivery || isOversight || isRi,  // factual progress / evidence
    can_complete_assigned_action: isDelivery || isOversight,
    can_flag_urgent: isDelivery || isOversight || isRi,  // TL/RI: urgent-flag only
    can_make_governance_decision: isOversight,           // continue monitoring / allocate action
    can_create_action: isOversight,
    can_escalate_further: isOversight,
    can_start_closure: isOversight,
    can_close: isOversight,                              // still subject to the closure gate
  };
}

export class EscalationsController {
  // "Is there already an open escalation for this signal/pattern/risk?" — used by the Review
  // Signal form to offer View/update existing escalation before the RM fills in a new one.
  async openForSource(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { pulse_entry_id, cluster_id, risk_id } = req.query as Record<string, string | undefined>;
      const existing = await escalationsService.openEscalationForSource(company_id, { pulse_entry_id, cluster_id, risk_id });
      return res.json({ success: true, data: existing });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to check for an existing escalation' });
    }
  }

  async downloadPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { content, filename, contentType } = await governancePdfService.escalationRecord(req.params.id, company_id);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(content);
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: err instanceof Error ? err.message : 'Failed to build escalation PDF' });
    }
  }

  async downloadSummaryPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const filters = {
        status: req.query.status as string | undefined,
        house_id: req.query.house_id as string | string[] | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        client: req.query.client as string | undefined,
      };
      const { content, filename, contentType } = await governancePdfService.escalationSummary(company_id, filters);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(content);
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to build escalation summary PDF' });
    }
  }

  async findAll(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const filters = { status: req.query.status, risk_id: req.query.risk_id, house_id: req.query.house_id };
      const result = await escalationsService.findAll(company_id, filters, page, limit, req.user!.user_id);
      return res.json({ success: true, data: result.escalations, meta: { total: result.total, page, limit, pages: result.pages } });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to fetch escalations', errors: [] });
    }
  }

  async findById(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const escalation = await escalationsService.findById(req.params.id, company_id, req.user!.user_id);
      const role = String(req.user!.role || '').toUpperCase();
      if (['TEAM_LEADER', 'SUPPORT_WORKER'].includes(role)) {
        const allowed = req.user!.assigned_house_ids || [];
        if (!escalation.house_id || !allowed.includes(escalation.house_id)) {
          return res.status(404).json({ success: false, message: 'Escalation not found', errors: [] });
        }
      }
      escalation.capabilities = escalationCapabilities(role);
      return res.json({ success: true, data: escalation, meta: {} });
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: err instanceof Error ? err.message : 'Escalation not found', errors: [] });
    }
  }

  // Append-only TL/RM progress or evidence entry — NOT a governance decision (Escalation Doctrine
  // §2/§7). Permitted for delivery + oversight roles; the escalation stays open with no action-count
  // change. An urgent flag raises RM attention.
  async addProgress(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = String(req.user!.role || '').toUpperCase().replace(/-/g, '_');
      const result = await escalationsService.addProgress(req.params.id, company_id, req.user!.user_id, role, req.body);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_progress_added', escalation_id: req.params.id });
      return res.status(201).json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to add progress update', errors: [] });
    }
  }

  // 10 Dec 2026 field report: a progress/update entry logged against the wrong person. Never
  // mutates the original row — inserts a corrected replacement and flags the original superseded
  // so it stays available for audit/investigation but is excluded from PDF/report rendering.
  async correctProgress(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = String(req.user!.role || '').toUpperCase().replace(/-/g, '_');
      const { text, reason } = req.body || {};
      const result = await escalationsService.correctProgress(req.params.id, company_id, req.params.actionId, req.user!.user_id, role, text, reason);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_entry_corrected', escalation_id: req.params.id });
      return res.status(201).json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to correct entry', errors: [] });
    }
  }

  async acknowledgeUpdate(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = String(req.user!.role || '').toUpperCase().replace(/-/g, '_');
      const ackIds = Array.isArray(req.body?.ackIds) ? req.body.ackIds.filter((v: unknown) => typeof v === 'string') : undefined;
      const result = await escalationsService.acknowledgeUpdate(req.params.id, company_id, req.user!.user_id, role, ackIds);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_update_acknowledged', escalation_id: req.params.id });
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to acknowledge update', errors: [] });
    }
  }

  async resolve(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.resolve(req.params.id, company_id, req.user!.user_id, req.body.resolution_notes || '');
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_resolved', escalation_id: req.params.id });
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to resolve escalation', errors: [] });
    }
  }

  async postClosureRiskReview(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.postClosureRiskReview(req.params.id, company_id, req.user!.user_id, {
        outcome: req.body.outcome,
        // Spec field names are rationale/nextReviewDate; keep note/due_at for back-compat.
        note: req.body.rationale ?? req.body.note,
        due_at: req.body.nextReviewDate ?? req.body.due_at,
        intended_outcome: req.body.intended_outcome,
      });
      emitToCompany(company_id, 'governance.case.updated', { reason: 'post_closure_reviewed', escalation_id: req.params.id, risk_id: result?.linked_risk_id || null });
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to record post-escalation risk review', errors: [] });
    }
  }

  async acknowledge(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = String(req.user!.role || '').toUpperCase();
      if (['TEAM_LEADER', 'SUPPORT_WORKER'].includes(role)) {
        const escalation = await escalationsService.findById(req.params.id, company_id);
        const allowed = req.user!.assigned_house_ids || [];
        if (!escalation.house_id || !allowed.includes(escalation.house_id)) {
          return res.status(404).json({ success: false, message: 'Escalation not found', errors: [] });
        }
      }
      const result = await escalationsService.acknowledge(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to acknowledge escalation', errors: [] });
    }
  }

  async escalateFurther(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.escalateFurther(req.params.id, company_id, req.user!.user_id, req.body?.reason);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to escalate further', errors: [] });
    }
  }

  async addAction(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const action = await escalationsService.addAction(req.params.id, company_id, req.user!.user_id, req.body);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_action_added', escalation_id: req.params.id, action_id: action?.id || null });
      return res.status(201).json({ success: true, data: action, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to add escalation action';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async addTask(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const task = await escalationsService.addTask(req.params.id, company_id, req.user!.user_id, req.body);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_task_added', escalation_id: req.params.id, action_id: task?.id || null });
      return res.status(201).json({ success: true, data: task, meta: {} });
    } catch (err: any) {
      // Duplicate-candidate (409): a similar open task already exists — carry its details so the
      // UI can offer View existing / Reassign / Create separate instead of a plain error toast.
      if (err?.code === 'DUPLICATE_CANDIDATE') {
        return res.status(409).json({ success: false, message: err.message, code: 'DUPLICATE_CANDIDATE', existing: err.existing, errors: [] });
      }
      const message = err instanceof Error ? err.message : 'Failed to add task';
      return res.status(err?.statusCode ?? 400).json({ success: false, message, errors: [] });
    }
  }

  async getActions(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const actions = await escalationsService.getActions(req.params.id, company_id);
      return res.json({ success: true, data: actions, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get escalation actions';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async assignEscalation(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.assignEscalation(req.params.id, company_id, req.user!.user_id, req.body.assigned_to, req.body.reason);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to assign escalation';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async returnToRegisteredManager(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.returnToRegisteredManager(
        req.params.id, company_id, req.user!.user_id, req.body.assigned_to, req.body.reason, req.body.instructions
      );
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to return escalation to Registered Manager';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async updatePriority(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.updatePriority(req.params.id, company_id, req.user!.user_id, req.body.priority);
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update escalation priority';
      return res.status(400).json({ success: false, message, errors: [] });
    }
  }

  async transition(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.transition(req.params.id, company_id, req.user!.user_id, req.body.lifecycle_status, req.body.rationale);
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_transitioned', escalation_id: req.params.id, lifecycle_status: req.body.lifecycle_status });
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to transition escalation', errors: [] });
    }
  }

  async reopen(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await escalationsService.reopen(req.params.id, company_id, req.user!.user_id, req.body.reopened_reason || req.body.reason || '');
      emitToCompany(company_id, 'governance.case.updated', { reason: 'escalation_reopened', escalation_id: req.params.id });
      return res.json({ success: true, data: result, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to reopen escalation', errors: [] });
    }
  }

  async getStats(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await escalationsService.getEscalationStats(company_id);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to get escalation stats';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }
}

export const escalationsController = new EscalationsController();
