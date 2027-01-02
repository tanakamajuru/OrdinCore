import { Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { weeklyReviewsService } from '../services/weeklyReviews.service';
import { query } from '../config/database';
import { drawReportHeader, govStatusColors, GOV_COLORS } from '../utils/pdfHelper';
import logger from '../utils/logger';

export class WeeklyReviewsController {
  async save(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.save(company_id, req.user!.user_id, req.body);
      return res.status(201).json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to save weekly review' });
    }
  }

  async findByHouse(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const reviews = await weeklyReviewsService.findByHouse(company_id, req.params.houseId);
      return res.json({ success: true, data: reviews });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to fetch weekly reviews' });
    }
  }

  // Every service's status for the current reporting period — the "show the work first" overview.
  async overview(req: Request, res: Response) {
    try {
      const data = await weeklyReviewsService.overview(req.user!.company_id!);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to fetch the weekly review overview' });
    }
  }

  async publishedForMe(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const reviews = await weeklyReviewsService.publishedForUser(company_id, req.user!.user_id);
      return res.json({ success: true, data: reviews });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to fetch published reviews' });
    }
  }

  async findById(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.findById(req.params.id, company_id);
      const role = String(req.user!.role || '').toUpperCase();
      if (['TEAM_LEADER', 'SUPPORT_WORKER'].includes(role)) {
        // A TL/SW may read a PUBLISHED review for a service they are assigned to.
        // Check the live user_houses table (not just the token's assigned_house_ids,
        // which is a login-time snapshot and can be stale after a later assignment) so
        // this stays consistent with the Guided Work list that surfaced the task.
        const tokenAllowed = req.user!.assigned_house_ids || [];
        let allowed = review?.status === 'published' && tokenAllowed.includes(review?.house_id);
        if (review?.status === 'published' && !allowed) {
          const uh = await query('SELECT 1 FROM user_houses WHERE user_id=$1 AND house_id=$2 LIMIT 1', [req.user!.user_id, review?.house_id]);
          allowed = uh.rows.length > 0;
        }
        if (!allowed) {
          return res.status(404).json({ success: false, message: 'Weekly review not found', errors: [] });
        }
      }
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: 'Weekly review not found' });
    }
  }

  async getReadStatus(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await weeklyReviewsService.getReadStatus(req.params.id, company_id);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load read status';
      return res.status(400).json({ success: false, message });
    }
  }

  async remind(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await weeklyReviewsService.remindUnacknowledged(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to send reminders';
      return res.status(400).json({ success: false, message });
    }
  }

  async providerRollup(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const week_ending = String(req.query.week_ending || '');
      if (!week_ending) return res.status(400).json({ success: false, message: 'week_ending is required' });
      const data = await weeklyReviewsService.providerRollup(company_id, week_ending);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load provider roll-up';
      return res.status(400).json({ success: false, message });
    }
  }

  async ageing(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const role = (req.user!.role || '').toUpperCase().replace('-', '_');
      const scoped = ['REGISTERED_MANAGER', 'TEAM_LEADER'].includes(role);
      const houseIds = scoped ? (req.user!.assigned_house_ids || []) : undefined;
      const data = await weeklyReviewsService.getAgeing(company_id, houseIds);
      return res.json({ success: true, data, meta: { read_model: true } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load weekly-review ageing';
      return res.status(500).json({ success: false, message, errors: [] });
    }
  }

  async signProviderRollup(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await weeklyReviewsService.signProviderRollup(company_id, String(req.body.week_ending || ''), req.user!.user_id, req.body, req.user!.role);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to sign provider roll-up';
      return res.status(400).json({ success: false, message });
    }
  }

  async prepareReview(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { house_id, week_ending } = req.query;

      // Validate house_id as UUID
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!house_id || !uuidRegex.test(house_id as string)) {
        return res.status(400).json({ success: false, message: 'Invalid or missing house_id. Please ensure a house is selected.' });
      }

      const data = await weeklyReviewsService.prepareReview(company_id, house_id as string, week_ending as string);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to prepare weekly review' });
    }
  }

  async aiDraft(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const { house_id, week_ending } = req.body || {};
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!house_id || !uuidRegex.test(String(house_id))) {
        return res.status(400).json({ success: false, message: 'A valid service (house_id) is required.' });
      }
      const data = await weeklyReviewsService.aiDraftNarrative(company_id, house_id, week_ending);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to generate AI draft' });
    }
  }

  async update(req: Request, res: Response) {

    try {
      const company_id = req.user!.company_id!;
      const { id } = req.params;
      const existing = await weeklyReviewsService.findById(id, company_id);
      if (!existing) return res.status(404).json({ success: false, message: 'Review not found' });

      const review = await weeklyReviewsService.save(company_id, req.user!.user_id, {
        house_id: existing.house_id,
        week_ending: existing.week_ending,
        ...req.body
      });
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to update weekly review' });
    }
  }

  async complete(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.complete(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to complete weekly review' });
    }
  }

  async finalise(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.finalise(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to finalise weekly review' });
    }
  }

  async validate(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.validate(req.params.id, company_id, req.user!.user_id, req.body);
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to validate weekly review' });
    }
  }

  async publish(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const review = await weeklyReviewsService.publish(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: review });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to publish weekly review' });
    }
  }

  async acknowledge(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await weeklyReviewsService.acknowledge(req.params.id, company_id, req.user!.user_id);
      return res.json({ success: true, data: result });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to acknowledge weekly review' });
    }
  }

  // Director/RI read-only service-level roll-up of the week's house reviews.
  async serviceRollup(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const data = await weeklyReviewsService.serviceRollup(company_id, req.query.week_ending as string);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(500).json({ success: false, message: err instanceof Error ? err.message : 'Failed to build service roll-up' });
    }
  }

  async getAcknowledgements(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const result = await weeklyReviewsService.getAcknowledgements(req.params.id, company_id);
      return res.json({ success: true, data: result });
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: err instanceof Error ? err.message : 'Failed to load acknowledgements' });
    }
  }

  // Server-rendered, locked PDF of the review — portable for supervision files /
  // handovers, and can't be quietly edited after the fact.
  async downloadPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const rev = await weeklyReviewsService.findById(req.params.id, company_id);
      if (!rev) return res.status(404).json({ success: false, message: 'Weekly review not found' });

      const c = rev.content || {};
      const houseName = rev.house_name || 'Service';
      const safe = `weekly-review-${houseName}-${rev.week_ending}`.replace(/[^a-z0-9-_]/gi, '').slice(0, 70) || 'weekly-review';

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);

      const doc = new PDFDocument({ margin: 51, size: 'A4', bufferPages: true });
      doc.pipe(res);

      // Render the SAME canonical report the screen and Team Leaders see (one document, one
      // format). Values come from the stored team_report + RM content so the PDF and the web view
      // can never diverge. Dated briefs are concise source lines, not the full daily dump.
      const tr = rev.team_report || {};
      const groups: any[] = Array.isArray(tr.domain_groups) ? tr.domain_groups : [];
      const normTraj = (t: any) => { const s = String(t || '').toUpperCase(); return s.includes('DETERIOR') ? 'Deteriorating' : s.includes('IMPROV') ? 'Improving' : s.includes('STAB') ? 'Stable' : 'Not assessed'; };
      const weekEndDirection = (() => { const ts = groups.map((g) => normTraj(g.trajectory)); return ts.includes('Deteriorating') ? 'Deteriorating' : ts.includes('Improving') ? 'Improving' : ts.includes('Stable') ? 'Stable' : 'Not assessed'; })();
      const firstLine = (s: any) => String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
      const overview = String(c.step15_narrative || c.step14_overall_position || rev.governance_narrative || 'This report is drawn from the governance record for the week; see the sections below.').trim();

      // Field report (12 Nov 2026): "report format need to be uniform with others" -- this was
      // the only one of the three report-generating systems with its own bespoke header (no
      // brand mark at all) instead of the shared masthead the other two already use.
      drawReportHeader(doc as any, 'Weekly Governance Team Report');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#005CF8').text('PUBLISHED WEEKLY GOVERNANCE REVIEW', { characterSpacing: 1 });
      doc.moveDown(0.3).font('Helvetica').fontSize(11).fillColor('#4A5876');
      doc.text(`${houseName} · week ending ${rev.week_ending}`);
      doc.text(`Prepared by ${rev.created_by_name || 'Registered Manager'}${rev.rm_finalised_at ? ' · finalised ' + new Date(rev.rm_finalised_at).toLocaleString('en-GB') : ''}`);
      if (rev.validation_status) doc.text(`Validation: ${rev.validation_status}${rev.validation_at ? ' · ' + new Date(rev.validation_at).toLocaleString('en-GB') : ''}`);
      if (rev.published_at) doc.text(`Published to team: ${new Date(rev.published_at).toLocaleString('en-GB')}`);
      doc.fillColor('#001038').moveDown(0.8);

      const section = (title: string) => {
        doc.moveDown(0.85).font('Helvetica-Bold').fontSize(12).fillColor('#005CF8').text(title.toUpperCase());
        // Thin separator under each heading (formatting-only; brief: "add thin separators").
        const y = doc.y + 2; doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y).lineWidth(0.5).strokeColor('#D6E0EE').stroke();
        doc.moveDown(0.3).font('Helvetica').fontSize(11).fillColor('#001038');
      };

      section('This week');
      doc.text(`Signals reviewed: ${tr.signals_reviewed ?? 0}   ·   High / critical: ${tr.high_critical ?? 0}   ·   Main domains: ${tr.main_domain_count ?? 0}   ·   Week-end direction: ${weekEndDirection}`);

      section('The week at a glance');
      doc.text(overview);

      section('Collective Daily Team Briefing');
      doc.text(c.collective_daily_brief_summary || 'No collective Daily Team Briefing summary was recorded by the Registered Manager.');
      doc.moveDown(0.3).font('Helvetica').fillColor('#4A5876')
        .text(`${tr.brief_days || 0} of 7 days contain a completed published Daily Team Brief.`)
        .font('Helvetica').fillColor('#001038');

      section('How events unfolded');
      if (Array.isArray(tr.events) && tr.events.length) {
        const fmtDay = (v: any) => { if (!v) return ''; const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB'); };
        tr.events.forEach((event: any) => {
          const date = event.date ? new Date(event.date).toLocaleDateString('en-GB') : 'Date not recorded';
          doc.font('Helvetica-Bold').text(date, { continued: true }).font('Helvetica').text(`  ${event.headline || firstLine(event.summary)}`);
          // Each recorded decision must explain itself, not state a status alone (briefs R1–R3).
          const sigs: any[] = Array.isArray(event.signals) ? event.signals : [];
          sigs.forEach((s: any) => {
            const who = s.person || 'Service-level';
            const domain = s.domain || 'Governance signal';
            const concern = s.concern || s.description || 'Source detail missing';
            doc.moveDown(0.15).font('Helvetica-Bold').fontSize(11).fillColor('#001038')
              .text(`   • ${who} · ${domain}`);
            doc.font('Helvetica').fontSize(11).fillColor('#4A5876')
              .text(`     ${concern}`);
            const decidedAt = fmtDay(s.decidedAt);
            doc.text(`     RM decision: ${s.decision || 'RM decision not recorded'}${s.reviewer ? ` · ${s.reviewer}` : ''}${decidedAt ? ` · ${decidedAt}` : ''}`);
            doc.text(`     Rationale: ${s.rationale || 'Rationale not recorded'}`);
            if (s.signalImmediateAction) doc.text(`     Immediate action taken: ${s.signalImmediateAction}`);
            if (s.intendedOutcome) doc.text(`     Intended outcome: ${s.intendedOutcome}`);
            if (s.immediateAction) doc.text(`     Immediate action (decision): ${s.immediateAction}`);
            if (s.monitoringTrigger) doc.text(`     Act sooner if: ${s.monitoringTrigger}`);
            if (s.decisionEvidence) doc.text(`     Evidence: ${s.decisionEvidence}`);
            const follow = fmtDay(s.followUpDue);
            if (follow) doc.text(`     Follow-up due: ${follow}`);
          });
          if (sigs.length) { doc.fontSize(11).fillColor('#001038'); doc.moveDown(0.2); }
        });
      } else {
        doc.font('Helvetica').fillColor('#4A5876').text('No dated briefing was recorded for this week.').font('Helvetica').fillColor('#001038');
      }

      if (groups.length) {
        section('Major issues and present position');
        groups.forEach((g: any) => doc.text(`• ${g.domain} — ${g.signal_count} signal(s)${g.trajectory ? ` · ${normTraj(g.trajectory)}` : ''}`));
      }

      const measures: any[] = Array.isArray(tr.measures) ? tr.measures : [];
      if (measures.length) {
        section('What has been done');
        measures.forEach((m: any) => {
          const review = m.effectiveness_review_date || m.due_date;
          doc.text(`• ${m.measure}${m.owner ? ` · ${m.owner}` : ' · Unassigned'}${review ? ` · review ${new Date(review).toLocaleDateString('en-GB')}` : ''} · ${m.status}`);
        });
      }

      const interventions: any[] = Array.isArray(tr.leadership_interventions) ? tr.leadership_interventions : [];
      if (interventions.length) {
        const fmtDay = (v: any) => { if (!v) return ''; const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB'); };
        section('Leadership interventions (improvement plans)');
        interventions.forEach((iv: any) => {
          const total = Number(iv.actions_total || 0); const done = Number(iv.actions_completed || 0);
          const eff = iv.latest_effectiveness ? String(iv.latest_effectiveness) : (total > 0 && done === total ? 'Implemented · effectiveness not yet reviewed' : 'Not yet reviewed');
          doc.font('Helvetica-Bold').fontSize(11).fillColor('#001038').text(`• ${iv.theme || 'Intervention'}${iv.org_wide ? ' · Organisation-wide' : ''} · ${iv.status || 'Planned'}`);
          doc.font('Helvetica').fontSize(11).fillColor('#4A5876');
          if (iv.plan) doc.text(`   Plan: ${iv.plan}`);
          doc.text(`   Accountable owner: ${iv.owner || 'Not recorded — required before activation'}`);
          doc.text(`   Expected outcome: ${iv.expected_outcome || 'Not recorded — required before activation'}`);
          doc.text(`   Delivery: ${done}/${total} relevant action(s) complete`);
          doc.text(`   Effectiveness: ${eff}`);
          doc.text(`   Next review: ${fmtDay(iv.review_date) || 'Not recorded'}`);
          doc.moveDown(0.2);
        });
        doc.fontSize(11).fillColor('#001038');
      }

      const monitoringReviews: any[] = Array.isArray(tr.monitoring_reviews) ? tr.monitoring_reviews : [];
      if (monitoringReviews.length) {
        const fmtDay = (v: any) => { if (!v) return ''; const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB'); };
        section('Monitoring reviews this week');
        monitoringReviews.forEach((mr: any) => {
          const when = fmtDay(mr.reviewed_at);
          doc.font('Helvetica-Bold').fontSize(11).fillColor('#001038').text(`• ${mr.concern || 'Escalation'}${when ? ` · ${when}` : ''}${mr.reviewed_by ? ` · ${mr.reviewed_by}` : ''}`);
          doc.font('Helvetica').fontSize(11).fillColor('#4A5876');
          if (mr.note) doc.text(`   ${mr.note}`);
          doc.text(`   Monitoring owner: ${mr.monitoring_owner || 'Not recorded'}`);
          doc.text(`   Evidence to watch: ${mr.evidence_to_observe || 'Not recorded'}`);
          doc.text(`   Trigger for action/escalation: ${mr.monitoring_trigger || 'Not recorded'}`);
          doc.text(`   Next review: ${fmtDay(mr.next_review_at) || 'Not recorded'}`);
          doc.moveDown(0.2);
        });
        doc.fontSize(11).fillColor('#001038');
      }

      if (c.unresolved_concerns_text) { section('What remains a concern'); doc.text(c.unresolved_concerns_text); }
      if (Array.isArray(tr.evidence_gaps) && tr.evidence_gaps.length) {
        section('Information still required');
        tr.evidence_gaps.forEach((gap: string) => doc.text(`- ${gap}`));
      }
      if (c.lessons_learnt) { section('What we are learning'); doc.text(c.lessons_learnt); }

      const learningRecords: any[] = Array.isArray(tr.learning_records) ? tr.learning_records : [];
      if (learningRecords.length) {
        const fmtDay = (v: any) => { if (!v) return ''; const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB'); };
        const stateLabel: Record<string, string> = { IDENTIFIED: 'Learning identified', NONE_IDENTIFIED: 'No learning identified', NOT_YET_ASSESSED: 'Not yet assessed' };
        const progressLabel: Record<string, string> = { RECORDED: 'Learning recorded', CHANGE_IMPLEMENTED: 'Change implemented', IMPROVEMENT_VERIFIED: 'Improvement verified' };
        section('Recorded learning');
        learningRecords.forEach((lr: any) => {
          const prov = lr.is_ai_suggested ? ' · AI suggestion (not approved learning)' : (lr.approved ? '' : ' · unapproved');
          doc.font('Helvetica-Bold').fontSize(11).fillColor('#001038').text(`• ${stateLabel[lr.state] || lr.state}${lr.org_wide ? ' · Organisation-wide' : ''}${lr.author ? ` · ${lr.author}` : ''}${prov}`);
          doc.font('Helvetica').fontSize(11).fillColor('#4A5876');
          if (lr.state === 'NONE_IDENTIFIED') { if (lr.no_learning_reason) doc.text(`   Reason: ${lr.no_learning_reason}`); }
          else if (lr.state === 'NOT_YET_ASSESSED') { doc.text(`   Assessment due: ${fmtDay(lr.review_date) || 'Not recorded'}`); }
          else {
            if (lr.what_happened) doc.text(`   What happened: ${lr.what_happened}`);
            if (lr.what_learnt) doc.text(`   What was learnt: ${lr.what_learnt}`);
            if (lr.change_needed) doc.text(`   Change needed: ${lr.change_needed}`);
            if (lr.linked_action_title) doc.text(`   Improvement action: ${lr.linked_action_title} (${lr.linked_action_status || 'open'})`);
            doc.text(`   Progress: ${progressLabel[lr.progress] || lr.progress}`);
          }
          doc.moveDown(0.2);
        });
        doc.fontSize(11).fillColor('#001038');
      }
      // 25 Nov 2026 field-mapping fix: this previously rendered only the free-text rm_note, while
      // the Team Leader screen (mapWeeklyReviewToTeamReport.ts) builds its "Next week" section from
      // the itemised anticipated_risks.items (theme/reason) and never reads rm_note at all -- so
      // the PDF and the screen could show completely different "what's coming next" content from
      // the same review. Render both: the itemised list (same source the screen uses) first, with
      // the RM's free-text note as an additional closing line when recorded.
      const nextWeekItems: any[] = Array.isArray(c.anticipated_risks?.items) ? c.anticipated_risks.items : [];
      if (nextWeekItems.length || c.anticipated_risks?.rm_note) {
        section('What to expect next week');
        nextWeekItems.forEach((item: any) => {
          const priority = item.theme || 'Priority';
          const expectation = item.reason || '';
          doc.text(expectation ? `• ${priority}: ${expectation}` : `• ${priority}`);
        });
        if (c.anticipated_risks?.rm_note) doc.text(c.anticipated_risks.rm_note);
      }

      doc.moveDown(1).font('Helvetica').fontSize(8).fillColor('#4A5876')
        .text(`Generated ${new Date().toLocaleString('en-GB')} · OrdinCore governance record${rev.status === 'published' || rev.status === 'LOCKED' ? ' · locked' : ''}`);

      doc.end();
    } catch (err: unknown) {
      if (!res.headersSent) return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to render PDF' });
    }
  }

  // Queue of finalised reviews awaiting a Director/RI validation decision.
  async awaitingValidation(req: Request, res: Response) {
    try {
      const data = await weeklyReviewsService.awaitingValidation(req.user!.company_id!);
      return res.json({ success: true, data, meta: {} });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to list reviews awaiting validation' });
    }
  }

  // Weekly assurance history (29 Dec 2026 brief) -- direct, paginated retrieval of every signed
  // provider position, no fixed navigation limit.
  async signoffHistory(req: Request, res: Response) {
    try {
      const data = await weeklyReviewsService.signoffHistory(req.user!.company_id!, {
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        offset: req.query.offset ? Number(req.query.offset) : undefined,
        conclusion: req.query.conclusion ? String(req.query.conclusion) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
      });
      return res.json({ success: true, data });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to load assurance history' });
    }
  }

  async getSignoff(req: Request, res: Response) {
    try {
      const data = await weeklyReviewsService.getSignoff(req.user!.company_id!, req.params.id);
      return res.json({ success: true, data });
    } catch (err: unknown) {
      return res.status(404).json({ success: false, message: err instanceof Error ? err.message : 'Signed assurance record not found' });
    }
  }

  async downloadSignoffPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const signoff = await weeklyReviewsService.getSignoff(company_id, req.params.id);
      const company = (await query('SELECT name FROM companies WHERE id = $1', [company_id])).rows[0] || {};
      const safe = `weekly-assurance-${signoff.week_ending}`.replace(/[^a-z0-9-_]/gi, '').slice(0, 70);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);
      const doc = new PDFDocument({ margin: 51, size: 'A4', bufferPages: true });
      doc.pipe(res);
      drawReportHeader(doc as any, 'Signed Provider Weekly Assurance');
      this.renderSignoffSection(doc, company.name, signoff);
      doc.end();
    } catch (err: unknown) {
      if (!res.headersSent) return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to render PDF' });
    }
  }

  // Brief (30 Dec 2026, P2): "period preview" -- let the user see which weeks are signed vs
  // missing, and how many carried-forward matters will be included, before committing to a
  // download. Same service call the PDF itself uses, so the preview can never disagree with it.
  async previewConsolidatedSignoffs(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const week_ending = String(req.query.week_ending || '');
      const weeks = Number(req.query.weeks || 1);
      if (!week_ending) return res.status(400).json({ success: false, message: 'week_ending is required' });
      const { weeks: results, carried_forward, carried_forward_as_of } = await weeklyReviewsService.getConsolidatedSignoffs(company_id, week_ending, weeks);
      return res.json({
        success: true,
        data: {
          weeks: results.map((w: any) => ({ week_ending: w.week_ending, signed: !!w.signed, position: w.position || null })),
          carried_forward_count: (carried_forward || []).length,
          carried_forward_as_of,
        },
      });
    } catch (err: unknown) {
      return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to preview this period' });
    }
  }

  async downloadConsolidatedSignoffsPdf(req: Request, res: Response) {
    try {
      const company_id = req.user!.company_id!;
      const week_ending = String(req.query.week_ending || '');
      const weeks = Number(req.query.weeks || 1);
      if (!week_ending) return res.status(400).json({ success: false, message: 'week_ending is required' });
      const { weeks: results, carried_forward: priorMatters } = await weeklyReviewsService.getConsolidatedSignoffs(company_id, week_ending, weeks);
      const company = (await query('SELECT name FROM companies WHERE id = $1', [company_id])).rows[0] || {};
      const safe = `consolidated-weekly-assurance-${week_ending}-${weeks}w`.replace(/[^a-z0-9-_]/gi, '').slice(0, 80);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);
      const doc = new PDFDocument({ margin: 51, size: 'A4', bufferPages: true });
      doc.pipe(res);
      drawReportHeader(doc as any, 'Consolidated Provider Weekly Assurance');
      doc.font('Helvetica').fontSize(11).fillColor('#4A5876')
        .text(`${company.name || ''} · ${results.length} week(s) ending ${week_ending} · generated ${new Date().toLocaleString('en-GB')}`);
      doc.fillColor('#001038').moveDown(0.5);

      // Chronology, oldest to newest (brief §6: "Show oldest to newest. No new aggregated
      // assurance rating; highlight gaps and material exceptions.")
      // Seed with matters carried forward from BEFORE this period's earliest week, so a still-open
      // matter is never invisible just because it originated outside the requested range.
      const unresolvedByMatter = new Map<string, any>();
      for (const m of priorMatters || []) unresolvedByMatter.set(m.id, { ...m, week_ending: `before period (raised ${m.origin_week_ending})` });
      for (const wk of results) {
        // PDF layout brief (1 Jan 2027): a week's header must never be left stranded at the
        // bottom of a page, separated from its own content -- start a fresh page first if the
        // header plus a reasonable first slice of content won't fit.
        const minSpace = 140;
        if (doc.y + minSpace > doc.page.height - (doc.page.margins as any).bottom) doc.addPage();
        doc.moveDown(0.6);
        if (!wk.signed) {
          doc.font('Helvetica-Bold').fontSize(12).fillColor(GOV_COLORS.DANGER).text(`Week ending ${wk.week_ending} — no signed record`);
          doc.font('Helvetica').fontSize(10).fillColor(GOV_COLORS.SUPPORT_TEXT).text('Missing or unsigned week. Excluded from signed totals below.');
          doc.fillColor(GOV_COLORS.INK);
          continue;
        }
        this.renderSignoffSection(doc, company.name, wk, true);
        // Count each unique carried-forward matter once across the whole export period, not once
        // per week it appears in (brief §6 "Continuity": never sum weekly open-stock as unique events).
        for (const m of wk.related_matters || []) unresolvedByMatter.set(m.id, { ...m, week_ending: wk.week_ending });
      }

      doc.x = doc.page.margins.left;
      doc.moveDown(0.8).font('Helvetica-Bold').fontSize(12).fillColor('#005CF8').text('CONTINUITY — UNIQUE CARRIED-FORWARD MATTERS');
      doc.font('Helvetica').fontSize(10).fillColor('#001038');
      if (unresolvedByMatter.size) {
        for (const m of unresolvedByMatter.values()) {
          doc.text(`• ${m.house || 'Provider-wide'} · ${m.kind} · ${m.stage}${m.due ? ` · due ${m.due}` : ''} (as of ${m.week_ending})`);
        }
      } else {
        doc.text('No continuing matters across this period.');
      }
      doc.moveDown(1).font('Helvetica').fontSize(8).fillColor('#4A5876')
        .text(`Generated ${new Date().toLocaleString('en-GB')} · OrdinCore governance record`);

      // PDF layout brief: "Allow 1-4 weeks and longer history to flow across pages... add Page X
      // of Y." bufferPages:true (set above) lets us go back and stamp every page now that the
      // total count is known, without guessing it up front.
      // Writing into the footer zone (below the bottom margin) otherwise trips PDFKit's own
      // auto-page-break check, which silently adds a spurious blank extra page instead of
      // stamping the footer on the page we just switched to.
      const pageRange = doc.bufferedPageRange();
      const savedBottomMargin = doc.page.margins.bottom;
      for (let i = 0; i < pageRange.count; i++) {
        doc.switchToPage(pageRange.start + i);
        doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor(GOV_COLORS.SUPPORT_TEXT)
          .text(`Page ${i + 1} of ${pageRange.count}`, doc.page.margins.left, doc.page.height - 32,
            { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, align: 'center' });
        doc.page.margins.bottom = savedBottomMargin;
      }
      doc.end();
    } catch (err: unknown) {
      // H03: log the real server-side cause (stack, query params) for diagnosis, but only ever
      // send the user-facing message to the client -- never a stack trace or raw DB error.
      logger.error('Consolidated assurance PDF export failed', { error: err, query: req.query, company_id: req.user?.company_id });
      if (!res.headersSent) return res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Failed to render PDF' });
    }
  }

  // Shared single-week rendering for both the single-record and consolidated PDFs, so the two
  // exports can never disagree on what a signed week's figures were (brief §6 export constraints).
  private renderSignoffSection(doc: any, companyName: string, signoff: any, compact = false) {
    const leftMargin = doc.page.margins.left;
    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // PDF layout brief (1 Jan 2027): "Give each week a separated header... Apply meaningful
    // status colour with text." A shaded band (not just coloured text) makes each week's
    // boundary and conclusion legible at a glance, matching the approved mockup.
    const status = govStatusColors(signoff.position);
    const headerTop = doc.y;
    const headerHeight = compact ? 22 : 24;
    doc.rect(leftMargin, headerTop, contentWidth, headerHeight).fill(status.bg);
    doc.fillColor(GOV_COLORS.INK).font('Helvetica-Bold').fontSize(compact ? 12 : 13)
      .text(`Week ending ${signoff.week_ending}`, leftMargin + 8, headerTop + 5, { width: contentWidth * 0.6, continued: false });
    doc.fillColor(status.fg).font('Helvetica-Bold').fontSize(10)
      .text(signoff.position || '', leftMargin, headerTop + 7, { width: contentWidth - 8, align: 'right' });
    // Both calls above pass an explicit x/y, which leaves PDFKit's cursor sitting at that last
    // absolute position rather than the left margin -- every following plain .text() call (no
    // explicit x) then starts from there, rendering as a narrow clipped column instead of the
    // full content width. Reset both axes before continuing.
    doc.x = leftMargin;
    doc.y = headerTop + headerHeight + 6;
    doc.fillColor(GOV_COLORS.INK);

    doc.font('Helvetica').fontSize(10).fillColor(GOV_COLORS.SUPPORT_TEXT)
      .text(`${companyName || ''} · Signed ${new Date(signoff.acknowledged_at).toLocaleString('en-GB')} by ${signoff.acknowledged_by_name}`);
    doc.fillColor(GOV_COLORS.INK).moveDown(0.3).font('Helvetica-Bold').fontSize(10).text('Leadership rationale');
    doc.font('Helvetica').fontSize(11).text(signoff.rationale || '', { width: contentWidth });
    // H05: the single-signoff PDF (governancePdf.service.ts) already states how many Director-
    // validated weekly reviews backed this sign-off; the consolidated export never carried that
    // reference across, leaving a reader unable to tell how thoroughly a given week was validated.
    const reviewCount = Array.isArray(signoff.validated_weekly_review_ids) ? signoff.validated_weekly_review_ids.length : 0;
    if (reviewCount) {
      doc.moveDown(0.2).font('Helvetica').fontSize(10).fillColor(GOV_COLORS.SUPPORT_TEXT)
        .text(`${reviewCount} Director-validated weekly review${reviewCount === 1 ? '' : 's'} were examined for this sign-off.`);
      doc.fillColor(GOV_COLORS.INK);
    }

    // Evidence metrics as labelled blocks (brief: "Display frozen signals, open risks, open
    // escalations and overdue actions as labelled blocks"), not one line of running text.
    doc.moveDown(0.4);
    if (signoff.evidence_is_historical) {
      const ev = signoff.evidence_totals || {};
      const metrics = [
        { label: 'Signals', value: ev.signals ?? 0 },
        { label: 'Open risks', value: ev.open_risks ?? 0 },
        { label: 'Open escalations', value: ev.open_escalations ?? 0 },
        { label: 'Overdue actions', value: ev.overdue_actions ?? 0 },
      ];
      const boxW = contentWidth / metrics.length - 6;
      const boxTop = doc.y;
      metrics.forEach((m, i) => {
        const x = leftMargin + i * (boxW + 8);
        doc.rect(x, boxTop, boxW, 34).fill(GOV_COLORS.NEUTRAL_SOFT);
        doc.fillColor(GOV_COLORS.INK).font('Helvetica-Bold').fontSize(14).text(String(m.value), x + 6, boxTop + 4, { width: boxW - 12 });
        doc.fillColor(GOV_COLORS.SUPPORT_TEXT).font('Helvetica').fontSize(8).text(m.label, x + 6, boxTop + 21, { width: boxW - 12 });
      });
      // Same cursor-reset issue as the header band: each box above was drawn at an explicit x,
      // so the last one leaves doc.x parked at the rightmost box instead of the left margin.
      doc.x = leftMargin;
      doc.y = boxTop + 34 + 8;
      doc.fillColor(GOV_COLORS.INK);
    } else {
      doc.font('Helvetica-Oblique').fontSize(10).fillColor(GOV_COLORS.DANGER)
        .text('Historical evidence unavailable for this record (signed before snapshots were captured).');
      doc.fillColor(GOV_COLORS.INK);
    }
    if ((signoff.related_matters || []).length) {
      // H06: stage here is read live at export time, not frozen at sign-off -- say so explicitly.
      doc.moveDown(0.1).font('Helvetica-Bold').fontSize(10).text('Associated assurance matters (current status, not frozen at sign-off):');
      doc.font('Helvetica').fontSize(10);
      signoff.related_matters.forEach((m: any) => doc.text(`  • ${m.house || 'Provider-wide'} · ${m.kind} · ${m.stage}${m.due ? ` · due ${m.due}` : ''}`, { width: contentWidth }));
    }
  }
}


export const weeklyReviewsController = new WeeklyReviewsController();
