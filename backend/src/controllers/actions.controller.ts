import { Request, Response } from 'express';
import { risksService } from '../services/risks.service';
import { notificationsService } from '../services/notifications.service';
import { query } from '../config/database';
import logger from '../utils/logger';
import { emitToCompany } from '../websocket/socket.server';
import { reviewObligationsService } from '../services/reviewObligations.service';
import { escalationLifecycleService } from '../services/escalationLifecycle.service';
import { canonicalGovernanceActionService } from '../services/canonicalGovernanceAction.service';

export class ActionsController {
  async complete(req: Request, res: Response) {
    const { id } = req.params;
    const { completion_note, completion_outcome, completion_rationale } = req.body;
    const { company_id, user_id } = (req as any).user;

    try {
      // 1. Validation
      if (!completion_outcome || !completion_rationale) {
        return res.status(400).json({ success: false, message: 'Outcome and Rationale are mandatory for action completion.' });
      }

      const allowedOutcomes = ['No change', 'Partial improvement', 'Risk reduced', 'Risk escalated'];
      const confirmation = ['Work confirmed','Work confirmed with findings'].includes(completion_outcome);
      if (!confirmation && !allowedOutcomes.includes(completion_outcome)) {
        return res.status(400).json({ success: false, message: 'Invalid completion outcome.' });
      }

      // 2. Check action status
      const action = await query('SELECT * FROM risk_actions WHERE id = $1 AND company_id = $2', [id, company_id]);
      if (action.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Action not found.' });
      }

      if (confirmation) {
        const row=action.rows[0];
        if(row.review_requirement!=='COMPLETION_ONLY' || !row.governance_review_id || !row.house_id ||
           row.risk_id || row.source_pulse_id || row.source_cluster_id || row.escalation_id || row.incident_id)
          return res.status(400).json({success:false,message:'Confirmation requires a completion-only service task.'});
        if(row.assigned_to!==user_id)
          return res.status(403).json({success:false,message:'Only the assigned owner can confirm this work.'});
        if(typeof completion_rationale!=='string' || completion_rationale.trim().length<10 ||
          (completion_outcome==='Work confirmed with findings' &&
           (typeof completion_note!=='string' || !completion_note.trim())))
          return res.status(400).json({success:false,message:'Describe the completed work and any follow-up.'});
      }
      // Only the assigned owner may complete their own action. Oversight roles (RM/Director/Admin)
      // can view and remind another owner's action from "All service actions", but completion is
      // the named owner's own responsibility (29 Dec 2026 corrective plan: "RM allocated actions:
      // workflow defect" — the completion controller previously only expressly restricted Support
      // Workers, leaving every other role able to complete someone else's action).
      if (action.rows[0].assigned_to !== user_id) {
        return res.status(403).json({ success: false, message: 'You can only complete actions assigned to you.' });
      }

      if (action.rows[0].status === 'Completed') {
        return res.status(400).json({ success: false, message: 'Action is already completed.' });
      }

      if (action.rows[0].activity_type === 'recurring_governance') {
        return res.status(400).json({ success: false, message: 'Recurring governance activities are recorded via Record Outcome, not generic action completion.' });
      }

      // 3. One canonical completion contract for every risk_actions origin.
      const riskId = action.rows[0].risk_id || null;
      let completedAction = await canonicalGovernanceActionService.complete({
        companyId: company_id, actionId: id, completedBy: user_id,
        completionNote: completion_note || null, completionOutcome: completion_outcome,
        completionRationale: completion_rationale,
      });

      emitToCompany(company_id, 'intervention.updated', {
        reason: 'linked_action_completed', action_id: id, risk_id: riskId,
      });
      emitToCompany(company_id, 'governance.case.updated', {
        reason: 'action_completed', action_id: id, risk_id: riskId,
      });

      // Risk-linked actions also update the risk trajectory + write a lineage event.
      if (riskId) {
        try {
          const updated = await risksService.updateActionStatus(id, riskId, company_id, user_id, 'Completed');
          completedAction = completedAction || updated;
        } catch (e) { logger.warn('Risk side-effects on action completion failed (non-fatal):', e); }
      }

      // 4. Notification to RM (the one who assigned it)
      const manager_id = action.rows[0].created_by; // The assigner (usually RM)

      if (manager_id) {
        await notificationsService.create({
          company_id,
          user_id: manager_id,
          type: 'action_completed',
          title: action.rows[0].review_requirement === 'EFFECTIVENESS_REQUIRED' ? 'Action completed — review & rate effectiveness' : 'Action completed — review completion',
          body: action.rows[0].review_requirement === 'EFFECTIVENESS_REQUIRED' ? `"${action.rows[0].title || action.rows[0].description}" was completed (${completion_outcome}). Review the completion evidence and rate effectiveness when due.` : `"${action.rows[0].title || action.rows[0].description}" was completed (${completion_outcome}). Review the completion evidence.`,
          // Open the risk record (correct route is /risk-register/:id) where effectiveness + impact
          // are rated and the risk is closed. Risk-less actions go to the Action Effectiveness page.
          link: riskId ? `/risk-register/${riskId}` : '/effectiveness',
          metadata: { action_id: id, risk_id: riskId }
        });
      }

      // A14/A15 return flow: notify the finding's current owner that the supporting work they
      // delegated is back, so it isn't only visible as a silent timestamp on the finding.
      if (action.rows[0].ri_finding_id) {
        const finding = (await query('SELECT id, owner_id, house_id FROM ri_findings WHERE id = $1 AND company_id = $2', [action.rows[0].ri_finding_id, company_id])).rows[0];
        if (finding?.owner_id && finding.owner_id !== user_id) {
          await notificationsService.create({
            company_id,
            user_id: finding.owner_id,
            type: 'ri_assurance_update',
            title: 'Weekly assurance: supporting action returned',
            body: `The delegated task "${action.rows[0].title}" is complete. Review it on the assurance matter.`,
            link: `/my-work?assuranceFocus=${finding.id}`,
            metadata: { finding_id: finding.id },
          });
        }
      }

      res.json({ success: true, data: completedAction });
    } catch (err: any) {
      logger.error('Error completing action', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  async remediateLegacyEvidence(req: Request, res: Response) {
    try {
      const { company_id, user_id } = (req as any).user;
      const data = await canonicalGovernanceActionService.remediateLegacyEvidence({
        companyId: company_id, actionId: req.params.id, userId: user_id,
        evidence: req.body.evidence, reason: req.body.reason, source: req.body.source,
        intendedOutcome: req.body.intended_outcome || null,
        reviewRequirement: req.body.review_requirement,
      });
      return res.json({success:true,data,meta:{historical_remediation:true,audit_preserved:true}});
    } catch(err:any) { return res.status(400).json({success:false,message:err.message}); }
  }

  async rmReview(req: Request, res: Response) {
    const { id } = req.params;
    const { rm_decision, rm_comment } = req.body;
    const { company_id, user_id } = (req as any).user;

    // Doctrine: this is a COMPLETION review, not an effectiveness judgement. The RM either accepts
    // the completed work or returns it for rework. It must NOT set effectiveness or move trajectory —
    // effectiveness is a separate, later, human-reviewed stage. Where effectiveness is warranted the
    // RM schedules it (effectiveness_due_at); the effectiveness verdict is recorded elsewhere.
    const { effectiveness_due_at } = req.body;
    try {
      const allowedDecisions = ['Accept Completion', 'Return for Rework'];
      if (!allowedDecisions.includes(rm_decision)) {
        return res.status(400).json({ success: false, message: 'Choose Accept Completion or Return for Rework.' });
      }

      const actionRes = await query('SELECT * FROM risk_actions WHERE id = $1 AND company_id = $2', [id, company_id]);
      if (actionRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Action not found.' });
      }

      const action = actionRes.rows[0];
      if (action.status !== 'Completed') {
        return res.status(400).json({ success: false, message: 'Action must be completed before it can be reviewed.' });
      }

      const link = action.risk_id ? `/risk-register/${action.risk_id}` : '/my-actions';

      if (rm_decision === 'Return for Rework') {
        // Send it back: reopen the action and clear the completion so the assignee re-does and
        // re-records it. Nothing about effectiveness or trajectory is touched.
        await query(
          `UPDATE risk_actions
              SET status = 'In Progress', completed_at = NULL, completion_outcome = NULL,
                  completion_rationale = NULL, rm_decision = $1, rm_decision_comment = $2, rm_decision_at = NOW()
            WHERE id = $3 AND company_id = $4`,
          [rm_decision, rm_comment || null, id, company_id]
        );
        await escalationLifecycleService.syncForAction(id, company_id);
        if (action.assigned_to) {
          await notificationsService.create({
            company_id, user_id: action.assigned_to, type: 'action_returned',
            title: 'Action returned for rework',
            body: `Your completed action "${action.title || action.description}" was returned by the RM${rm_comment ? `: ${rm_comment}` : '.'} Please action and re-submit it.`,
            link: '/my-actions', metadata: { action_id: id, risk_id: action.risk_id, decision: rm_decision },
          });
        }
        return res.json({ success: true, message: 'Action returned for rework.', data: { status: 'In Progress' } });
      }

      // Accept Completion — record acceptance only. Optionally schedule an effectiveness review
      // (a future date) where the action was intended to change/control a concern.
      const schedule = effectiveness_due_at ? new Date(effectiveness_due_at) : null;
      await query(
        `UPDATE risk_actions
            SET rm_decision = $1, rm_decision_comment = $2, rm_decision_at = NOW(),
                effectiveness_due_at = COALESCE($3, effectiveness_due_at)
          WHERE id = $4 AND company_id = $5`,
        [rm_decision, rm_comment || null, schedule, id, company_id]
      );
      if (action.review_requirement === 'EFFECTIVENESS_REQUIRED') {
        await reviewObligationsService.open({
          companyId: company_id,
          type: 'ACTION_EFFECTIVENESS', subjectType: 'ACTION', subjectId: id,
          actionId: id, riskId: action.risk_id || null,
          dueAt: schedule || action.completed_at || new Date(),
          ownerRole: 'REGISTERED_MANAGER',
          reason: schedule ? 'Effectiveness review scheduled when completion was accepted.' : 'Accepted effectiveness-bearing action requires an effectiveness decision.',
        });
      }

      if (action.assigned_to) {
        await notificationsService.create({
          company_id, user_id: action.assigned_to, type: 'action_accepted',
          title: 'Action completion accepted',
          body: `The RM accepted your completed action "${action.title || action.description}".${schedule ? ` An effectiveness review is scheduled for ${schedule.toLocaleDateString('en-GB')}.` : ''}`,
          link, metadata: { action_id: id, risk_id: action.risk_id, decision: rm_decision },
        });
      }

      return res.json({ success: true, message: schedule ? 'Completion accepted; effectiveness review scheduled.' : 'Completion accepted.', data: { effectiveness_due_at: schedule } });
    } catch (err: any) {
      logger.error('Error in RM action review', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }
  // Remind the person an action is assigned to — creates a notification for them (RM chases work
  // from the Daily Oversight board). Does not change the action; it is a nudge only.
  async remind(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    const { id } = req.params;
    try {
      const r = await query(
        `SELECT ra.id, ra.title, ra.description, ra.assigned_to, ra.due_date, r.title AS risk_title
           FROM risk_actions ra LEFT JOIN risks r ON r.id = ra.risk_id
          WHERE ra.id = $1 AND ra.company_id = $2`,
        [id, company_id]
      );
      const action = r.rows[0];
      if (!action) return res.status(404).json({ success: false, message: 'Action not found', errors: [] });
      if (!action.assigned_to) return res.status(400).json({ success: false, message: 'This action has no assignee to remind.', errors: [] });
      await notificationsService.create({
        company_id,
        user_id: action.assigned_to,
        type: 'action_reminder',
        title: 'Reminder: action needs attention',
        body: `${action.title || action.description || 'An action'}${action.due_date ? ` · due ${new Date(action.due_date).toLocaleDateString('en-GB')}` : ''}`,
        link: '/my-actions',
        metadata: { action_id: id, reminded_by: user_id },
      });
      return res.json({ success: true, message: 'Reminder sent.' });
    } catch (err: any) {
      logger.error('Error reminding action assignee', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  async getMyActions(req: Request, res: Response) {
    const { company_id, user_id } = (req as any).user;
    try {
      const actions = await query(
        `SELECT ra.*, r.title as risk_title, u.first_name || ' ' || u.last_name as assigned_by_name,
                -- The originating signal (for Daily Governance actions that carry no risk) so the
                -- assignee can open what the action relates to.
                p.description AS signal_label, p.related_person AS signal_person,
                -- 30 Nov 2026 field report: "should pull all related info" -- a case-linked
                -- action (incident_id) had no way back to the case it belongs to.
                i.reference AS incident_reference, i.title AS incident_title
         FROM risk_actions ra
         LEFT JOIN risks r ON ra.risk_id = r.id
         LEFT JOIN users u ON ra.created_by = u.id
         LEFT JOIN governance_pulses p ON p.id = ra.source_pulse_id
         LEFT JOIN incidents i ON i.id = ra.incident_id
         WHERE ra.company_id = $1 AND ra.assigned_to = $2
         ORDER BY ra.due_date ASC`,
        [company_id, user_id]
      );
      res.json({ success: true, data: actions.rows });
    } catch (err: any) {
      logger.error('Error fetching my actions', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  // Service-scoped oversight: ALL open actions across the RM/Director's house(s),
  // regardless of assignee — so the RM dashboard's "Actions Due" agrees with the risk
  // register (which counts open actions per risk, not per person). This is the correct
  // lens for the oversight role; /actions/my stays as the Team Leader's personal queue.
  async getOversightActions(req: Request, res: Response) {
    const u = (req as any).user;
    try {
      const role = String(u.role || '').toUpperCase();
      const scoped = ['REGISTERED_MANAGER', 'TEAM_LEADER'].includes(role);
      const params: any[] = [u.company_id];
      let houseClause = '';
      if (scoped) {
        const houseIds = (u.assigned_house_ids || []);
        params.push(houseIds.length ? houseIds : ['00000000-0000-0000-0000-000000000000']);
        // Include the RM/TL's own houses PLUS house-less strategic/systemic actions (an action on a
        // cross-service risk has no single house). Excluding null-house actions hid, e.g., the
        // "review this risk" action on a systemic risk, so a deep-link to it fell through to an
        // unrelated action. Strategic oversight is part of the RM's remit, and it stays company-scoped.
        houseClause = ` AND (COALESCE(ra.house_id,r.house_id) = ANY($${params.length}::uuid[]) OR COALESCE(ra.house_id,r.house_id) IS NULL)`;
      }
      const actions = await query(
        `SELECT ra.*, r.title AS risk_title, COALESCE(ra.house_id,r.house_id) AS house_id,
                au.first_name || ' ' || au.last_name AS assigned_to_name,
                cb.first_name || ' ' || cb.last_name AS assigned_by_name,
                h.name AS house_name,
                -- 30 Nov 2026 field report: same case-linkage gap as getMyActions above --
                -- canonical_action_state_v only started exposing incident_id in migration 222.
                i.reference AS incident_reference, i.title AS incident_title
           FROM canonical_action_state_v ra
           LEFT JOIN canonical_risk_state_v r ON r.id = ra.risk_id AND r.company_id=ra.company_id
           LEFT JOIN users au ON au.id = ra.assigned_to
           LEFT JOIN users cb ON cb.id = ra.created_by
           LEFT JOIN canonical_house_state_v h ON h.id = COALESCE(ra.house_id,r.house_id)
           LEFT JOIN incidents i ON i.id = ra.incident_id
          WHERE ra.company_id = $1
            AND ra.is_open${houseClause}
          ORDER BY ra.due_date ASC NULLS LAST`,
        params
      );
      res.json({ success: true, data: actions.rows });
    } catch (err: any) {
      logger.error('Error fetching oversight actions', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  // Gap #10: the "cite an existing control" picker for escalation closure with no linked
  // action — only actions with a FINAL effectiveness verdict qualify, so the closer can point
  // at a genuinely verified control rather than typing free text that claims one exists.
  async getEffectiveControls(req: Request, res: Response) {
    const u = (req as any).user;
    try {
      const result = await query(
        `SELECT ra.id, ra.title, ra.effectiveness_outcome, ra.effectiveness_reviewed_at,
                r.title AS risk_title
           FROM risk_actions ra
           LEFT JOIN risks r ON r.id = ra.risk_id AND r.company_id = ra.company_id
          WHERE ra.company_id = $1
            AND ra.effectiveness_outcome IN ('Effective', 'Partially Effective')
            AND ra.effectiveness_reviewed_at IS NOT NULL
          ORDER BY ra.effectiveness_reviewed_at DESC
          LIMIT 200`,
        [u.company_id]
      );
      res.json({ success: true, data: result.rows });
    } catch (err: any) {
      logger.error('Error fetching effective controls', err);
      res.status(500).json({ success: false, message: err.message });
    }
  }

  // Link an existing (sourceless) action to a risk or a signal, so it can be reviewed in context.
  // Only an open action with no current source can be linked, and the target must be in the same
  // company. Linking never changes the action's lifecycle — it only attaches provenance.
  async linkAction(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { id } = req.params;
      const risk_id = req.body?.risk_id || null;
      const source_pulse_id = req.body?.source_pulse_id || null;
      if (!risk_id && !source_pulse_id) return res.status(400).json({ success: false, message: 'Provide a risk or a signal to link.' });
      if (risk_id && source_pulse_id) return res.status(400).json({ success: false, message: 'Link to a risk or a signal, not both.' });

      const act = (await query(`SELECT id, risk_id, source_pulse_id, source_cluster_id, escalation_id FROM risk_actions WHERE id=$1 AND company_id=$2`, [id, company_id])).rows[0];
      if (!act) return res.status(404).json({ success: false, message: 'Action not found.' });
      if (act.risk_id || act.source_pulse_id || act.source_cluster_id || act.escalation_id) {
        return res.status(400).json({ success: false, message: 'This action is already linked to a record.' });
      }

      if (risk_id) {
        const r = (await query(`SELECT id, house_id FROM risks WHERE id=$1 AND company_id=$2`, [risk_id, company_id])).rows[0];
        if (!r) return res.status(404).json({ success: false, message: 'Risk not found.' });
        const upd = (await query(`UPDATE risk_actions SET risk_id=$1, house_id=COALESCE(house_id,$2), updated_at=NOW() WHERE id=$3 AND company_id=$4 RETURNING *`, [risk_id, r.house_id, id, company_id])).rows[0];
        return res.json({ success: true, data: upd });
      }
      const p = (await query(`SELECT id, house_id FROM governance_pulses WHERE id=$1 AND company_id=$2`, [source_pulse_id, company_id])).rows[0];
      if (!p) return res.status(404).json({ success: false, message: 'Signal not found.' });
      const upd = (await query(`UPDATE risk_actions SET source_pulse_id=$1, house_id=COALESCE(house_id,$2), updated_at=NOW() WHERE id=$3 AND company_id=$4 RETURNING *`, [source_pulse_id, p.house_id, id, company_id])).rows[0];
      return res.json({ success: true, data: upd });
    } catch (err: any) {
      logger.error('Failed to link action', err);
      return res.status(400).json({ success: false, message: err.message });
    }
  }
}

export const actionsController = new ActionsController();
