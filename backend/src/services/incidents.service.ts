import { incidentsRepo } from '../repositories/incidents.repo';
import { pulsesRepo } from '../repositories/pulses.repo';
import { incidentReconstructionService } from './incidentReconstruction.service';
import { canonicalGovernanceActionService } from './canonicalGovernanceAction.service';
import { notificationsService } from './notifications.service';
import { eventBus, EVENTS } from '../events/eventBus';
import { query } from '../config/database';
import logger from '../utils/logger';

// Type-aware recommended follow-up actions. Kept server-side so the capture form,
// the auto-created actions, and any report all draw on one list.
export function recommendedActionsFor(type?: string, severity?: string): string[] {
  const t = (type || '').toLowerCase();
  const out: string[] = [];
  if ((severity || '').toLowerCase() === 'critical') out.push('Assess the CQC statutory notification requirement immediately');
  if (t.includes('safeguard')) out.push('Raise a safeguarding alert to the Local Authority', 'Preserve evidence and complete a safeguarding record');
  if (t.includes('medication')) out.push('Complete a medication error report and MAR review', 'Arrange a medication competency re-check for the staff involved');
  if (t.includes('abscond')) out.push('Review the missing-person / absence protocol and risk assessment', 'Confirm police notification and record the reference');
  if (t.includes('injury') || t.includes('behav')) out.push('Arrange a physical / clinical review for the person', 'Review the positive behaviour support plan');
  if (t.includes('environ')) out.push('Complete a health & safety / environmental check', 'Log a maintenance job and re-inspect the area');
  if (t.includes('staff')) out.push('Consider an HR / disciplinary review for the staff involved');
  out.push('Complete a structured incident reconstruction', 'Capture lessons learned and share them with the team');
  return Array.from(new Set(out));
}

// D1 correction (21 Oct 2026): "Case ownership and lifecycle." Confirmed against production: the
// incidents.status CHECK constraint stores 'Open'/'In Progress'/'Resolved'/'Closed' (title case --
// matching what the frontend's status buttons send), but both lock checks below compared against
// the lowercase literals 'resolved'/'closed', which can never equal the actual stored value. "Locked
// Means Locked" (Governance Integrity Rule §7.2) was therefore dead code: a resolved or closed
// incident could still be edited or re-resolved through the API.
function isLockedStatus(status: string | undefined | null): boolean {
  const s = (status || '').toLowerCase();
  return s === 'resolved' || s === 'closed';
}

// Governance Case Management Review directive (17 Dec 2026), defect #2/#3: "Resolve"/"Close &
// Archive" were reachable as independent status buttons with no server-side check that a review
// had actually signed the case off. A completed review is not a closed case -- only a review whose
// decision_outcome is 'Ready for resolution' may unlock resolution, and open blocking actions must
// be cleared first. Returns the blockers so the UI can explain why resolution is unavailable rather
// than just rejecting the request.
async function resolutionEligibility(incident_id: string, company_id: string): Promise<{ eligible: boolean; blockers: string[] }> {
  const blockers: string[] = [];
  const latestReview = (await query(
    `SELECT decision_outcome, decision_rationale, facts, impact, evidence_gaps
       FROM incident_reviews
      WHERE incident_id = $1 AND company_id = $2 AND status = 'Completed'
      ORDER BY version DESC LIMIT 1`,
    [incident_id, company_id]
  )).rows[0];
  if (!latestReview || latestReview.decision_outcome !== 'Ready for resolution') {
    blockers.push('No signed review has reached the outcome "Ready for resolution" yet.');
  } else if (!String(latestReview.facts || '').trim() && !String(latestReview.impact || '').trim() && !String(latestReview.evidence_gaps || '').trim()) {
    blockers.push('The signed review did not record findings or an evidence assessment.');
  }
  const openActions = (await query(
    `SELECT COUNT(*)::int AS n FROM risk_actions WHERE company_id = $1 AND incident_id = $2 AND status NOT IN ('Completed', 'Cancelled')`,
    [company_id, incident_id]
  )).rows[0];
  if (openActions && openActions.n > 0) {
    blockers.push(`${openActions.n} action(s) linked to this case are still open.`);
  }
  return { eligible: blockers.length === 0, blockers };
}

export class IncidentsService {
  // Pattern detection: surface prior related incidents (same service and/or the same
  // people) and recent signals for the people involved, so the recorder sees at a
  // glance whether "this has happened before".
  //
  // 22 Nov 2026 brief (Serious Incident workflow, Step 1 "fix 0 Items"): root-caused against the
  // live code. Two separate defects both returned nothing even when matching records existed:
  //  1. Person matching was NAME-TEXT ONLY (`persons_involved: string[]`, lower-cased string
  //     equality). A service user selected from the directory now carries a stable id
  //     (service_user_id on governance_pulses/risks) -- matching on that id first means a
  //     renamed/retyped/differently-cased name no longer silently drops the match. Legacy
  //     pulses/incidents that predate id-based linking (service_user_id IS NULL, or a plain
  //     string in a legacy incidents.persons_involved array) still fall back to name matching
  //     instead of being excluded.
  //  2. Both windows were anchored on NOW() ("the last 365/180 days from today"), not on the
  //     incident actually being reported. A backdated report -- or any report completed a day or
  //     more after the event -- would (a) miss genuinely-prior evidence that had aged out of the
  //     NOW()-anchored window, and (b) could surface evidence recorded AFTER the incident's own
  //     occurred_at as if it were a prior warning sign. Anchoring on the incident's own
  //     occurred_at (falling back to NOW() only when none was supplied yet) fixes both.
  async detectPatterns(company_id: string, params: {
    house_id?: string;
    persons_involved?: Array<{ id?: string; name: string; type?: string }>;
    occurred_at?: string;
    type?: string;
    severity?: string;
  }) {
    const persons = (params.persons_involved || []).filter(p => p && p.name);
    const names = persons.map(p => String(p.name).trim()).filter(Boolean);
    const lowerNames = new Set(names.map(n => n.toLowerCase()));
    // Only service users carry a stable id on governance_pulses/risks today -- a 'staff' or
    // 'external'/'unknown' person has no equivalent column to match on yet, so those still rely
    // on name matching (documented limitation, not silently dropped).
    const serviceUserIds = persons.filter(p => p.id && p.type === 'client').map(p => p.id as string);

    const cutoffDate = params.occurred_at ? new Date(params.occurred_at) : new Date();
    const cutoff = isNaN(cutoffDate.getTime()) ? new Date() : cutoffDate;

    const incRes = await query(
      `SELECT id, reference, title, severity, occurred_at, house_id, persons_involved
         FROM incidents
        WHERE company_id = $1
          AND ($2::uuid IS NULL OR house_id = $2)
          AND occurred_at < $3::timestamptz
          AND occurred_at >= $3::timestamptz - INTERVAL '365 days'
        ORDER BY occurred_at DESC LIMIT 25`,
      [company_id, params.house_id || null, cutoff.toISOString()]
    );
    const similar_incidents = incRes.rows.map((r: any) => {
      let ppl: any[] = [];
      try { ppl = Array.isArray(r.persons_involved) ? r.persons_involved : JSON.parse(r.persons_involved || '[]'); } catch { ppl = []; }
      // Handle both the current structured shape ({name,type,roles,id?}) and legacy plain-name
      // strings from before id-based linking existed -- neither crashes nor is silently excluded.
      const person_match = ppl.some((entry: any) => {
        if (entry && typeof entry === 'object') {
          if (entry.id && serviceUserIds.includes(entry.id)) return true;
          return !!entry.name && lowerNames.has(String(entry.name).trim().toLowerCase());
        }
        return typeof entry === 'string' && lowerNames.has(entry.trim().toLowerCase());
      });
      return { ...r, person_match };
    });

    let related_signals: any[] = [];
    let patterns_unavailable = false;
    if (names.length || serviceUserIds.length) {
      try {
        const sigRes = await query(
          `SELECT id, governance_domain, signal_label, severity, entry_date, related_person, service_user_id
             FROM governance_pulses
            WHERE company_id = $1
              AND entry_date <= $4::date
              AND entry_date >= ($4::date - INTERVAL '180 days')
              AND (
                service_user_id = ANY($2::uuid[])
                OR (service_user_id IS NULL AND related_person = ANY($3::text[]))
              )
            ORDER BY entry_date DESC LIMIT 30`,
          [company_id, serviceUserIds, names, cutoff.toISOString()]
        );
        related_signals = sigRes.rows;
      } catch (e: any) {
        // Case Management Review directive, defect #4: a failed lookup must be declared unknown,
        // never silently read back as "zero signals, so no pattern" -- that is a false negative,
        // not evidence of absence.
        logger.error(`detectPatterns: related_signals query failed: ${e?.message || e}`);
        patterns_unavailable = true;
      }
    }
    // Defect #4 (false pattern/recurrence claims): "recurring" previously fired on ANY 3 signals
    // for the whole service in the window, regardless of whose they were -- a volume heuristic,
    // not an actual recurrence. It now requires an actual person-matched prior incident, or at
    // least 3 of the person-matched signals specifically (service_user_id in serviceUserIds, i.e.
    // matched on a stable id, not just service-wide noise).
    const personMatchedSignalCount = related_signals.filter((s: any) => s.service_user_id && serviceUserIds.includes(s.service_user_id)).length;
    return {
      similar_incidents,
      related_signals,
      recurring: !patterns_unavailable && (similar_incidents.some((s: any) => s.person_match) || personMatchedSignalCount >= 3),
      patterns_unavailable,
      recommended_actions: recommendedActionsFor(params.type, params.severity),
    };
  }

  async create(company_id: string, created_by: string, data: any) {
    // Governance Case Management (29 Nov 2026 brief, "Open Case" §4): a Complex Ongoing Concern
    // case must record why it needs case management now — the brief marks this field required (*).
    if (data.case_type === 'Complex Ongoing Concern' && !String(data.case_management_reason || '').trim()) {
      throw new Error('Explain why this concern needs case management now.');
    }
    // case_lead_id is kept equal to assigned_to (see migration 220's rationale) so both the
    // existing ownership code and the new "case lead" field on Open Case/Case Detail agree.
    if (data.case_lead_id && !data.assigned_to) data.assigned_to = data.case_lead_id;
    if (data.assigned_to && !data.case_lead_id) data.case_lead_id = data.assigned_to;

    // C2 correction (21 Oct 2026): "Standardise severity: UI High currently represents Serious
    // while task logic checks serious. Validate server-side." Confirmed: the incidents.severity
    // column's CHECK constraint only ever permits Low/Moderate/High/Critical -- the literal string
    // "serious" can never be stored, so `severity === 'serious'` below was dead code that could
    // never match. The UI's "High" option is what a reviewer means by "serious", so the cross-check
    // now matches that instead of a value that structurally cannot exist.
    const severity = (data.severity || '').toString().toLowerCase();
    const isSeriousOrCritical = severity === 'high' || severity === 'critical';

    // C2 correction: "Permit direct reports without a qualifying signal/promoted risk." A High/
    // Critical incident with NO source_pulse_id is allowed -- this only cross-validates when one
    // IS supplied, so a genuinely direct report (the incident itself is the first record of the
    // concern, no prior signal existed) is never blocked.
    if (isSeriousOrCritical && data.source_pulse_id) {
      const pulse = await pulsesRepo.findById(data.source_pulse_id, company_id);
      const pulseSeverity = pulse?.severity?.toString().toLowerCase();
      if (!pulse || !(pulseSeverity === 'critical' || pulse?.is_fatal || pulse?.serious_injury)) {
        throw new Error('Serious incidents can only be linked to a Critical severity signal, or one indicating fatality/serious injury.');
      }
    }

    const incident = await incidentsRepo.create({ company_id, created_by, ...data });

    // Add creation event to timeline
    await incidentsRepo.addEvent(incident.id, company_id, {
      event_type: 'created',
      title: 'Incident Reported',
      description: `Incident "${incident.title}" was reported and logged`,
      metadata: { severity: incident.severity, status: incident.status, category: incident.category_id },
      created_by
    });

    // C2 correction: the required-tasks/reconstruction block below previously re-checked the
    // same dead 'serious' literal (never stored by the DB) instead of reusing isSeriousOrCritical
    // computed above -- so for every High-severity incident (the UI's "Serious" option) NONE of
    // the mandatory follow-up work (investigation task, regulatory-notification task,
    // reconstruction) was ever created, only for 'critical'. Extracted into a standalone,
    // retry-safe method so a failed attempt can be surfaced and retried without duplicating work.
    if (isSeriousOrCritical) {
      await this.createFollowUpWork(company_id, created_by, incident, data);

      // C3 correction: "Notifications and improvement." Confirmed against production: the
      // `notifications` table has never once held an incident-related row (type counts show
      // GOVERNANCE_ABSENCE_72H, ESCALATION_*, ACTION_* etc. in the thousands, but nothing for
      // incidents) -- INCIDENT_CREATED is emitted on the event bus but nothing has ever listened
      // for it, so oversight (RI/Director) learned of a serious incident only by noticing it in
      // a list. Best-effort, never blocks incident creation.
      try {
        const oversight = await query(
          `SELECT id FROM users WHERE company_id = $1 AND status = 'active' AND role = ANY(ARRAY['DIRECTOR','RESPONSIBLE_INDIVIDUAL']) AND id <> $2`,
          [company_id, created_by]
        );
        for (const row of oversight.rows) {
          await notificationsService.create({
            company_id, user_id: row.id, type: 'INCIDENT_REPORTED',
            title: `${incident.severity} incident reported`,
            body: `"${incident.title}" was reported and requires oversight review.`,
            link: `/incidents/${incident.id}`,
          });
        }
      } catch (e: any) {
        logger.error(`Failed to notify oversight of incident ${incident.id}: ${e?.message || e}`);
      }
    }

    await eventBus.emitEvent(EVENTS.INCIDENT_CREATED,
      { incident_id: incident.id, company_id, created_by, severity: incident.severity },
      { idempotencyKey: `incident-created:${incident.id}` });
    return incident;
  }

  // [GOVERNANCE] Serious/critical incidents create their governance tasks on the ONE canonical
  // action spine (doctrine §8.2), carrying incident lineage — so they appear in My Work, the
  // Action Tracker, effectiveness, closure and reports like any other governance action. The
  // previous separate `incident_actions` path did not (its table does not even exist in prod, so
  // those INSERTs threw). Type-aware suggestions stay RECOMMENDATIONS (surfaced via
  // recommended_actions), not auto-created tasks, per the doctrine.
  //
  // C2 correction: "Surface/retry failed required tasks or reconstruction creation without
  // duplicating the case." This is called both at creation time and from retryFollowUp(). Both
  // halves are now idempotent -- canonicalGovernanceActionService.create() dedupes on
  // (company, title, incident_id) for any still-open action, and the reconstruction INSERT below
  // first checks for an existing row for this incident -- so a retry after a partial failure can
  // never create a second task or a second reconstruction for the same incident.
  async createFollowUpWork(company_id: string, created_by: string, incident: any, data: any) {
    const owner = data.assigned_to || incident.assigned_to || created_by;
    const failures: string[] = [];
    // 30 Nov 2026 field report: "I dont want to link manually, it should automatically pick all
    // entered related" -- the required investigation/notification/reconstruction tasks were
    // created with no risk/escalation lineage at all, so every one showed "Not linked to a risk
    // or signal" and needed the reviewer to link it by hand even though the reporter had already
    // selected the relevant risk/escalation/signal on the Open Case form. Carry the first
    // selected risk and escalation through as this task's own source lineage (a canonical action
    // row has one risk_id/escalation_id slot each, so the first of each already-chosen record is
    // used rather than leaving it unlinked).
    const firstLinkedRiskId = Array.isArray(data.linked_risks) && data.linked_risks.length > 0 ? data.linked_risks[0] : null;
    const firstLinkedEscalationId = Array.isArray(data.linked_escalations) && data.linked_escalations.length > 0 ? data.linked_escalations[0] : null;
    const fixedTasks = [
      { title: `Immediate Investigation Required: ${incident.title}`,
        description: `Formal investigation required for serious/critical incident. Source: ${data.source_pulse_id ? 'Promoted from signal' : 'Direct report'}`,
        dueDate: new Date(Date.now() + 24 * 60 * 60 * 1000) },
      { title: 'Notify Regulatory Bodies if Required',
        description: 'Assess whether notification to CQC, LA, or police is required for this serious/critical incident.',
        dueDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000) },
      { title: 'Complete Incident Reconstruction',
        description: 'Conduct structured incident reconstruction to identify contributing factors, control weaknesses, and learning points.',
        dueDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) },
    ];
    for (const t of fixedTasks) {
      try {
        // Checked up front (same still-open/title/incident_id match the shared create() uses
        // internally) so we know whether this call is inserting a fresh row or returning an
        // existing one -- only a fresh row should notify its owner, or a retry would re-notify
        // for work that was already assigned.
        const alreadyExisted = !!(await query(
          `SELECT 1 FROM risk_actions WHERE company_id=$1 AND incident_id=$2 AND LOWER(BTRIM(title))=$3
             AND completed_at IS NULL AND COALESCE(status,'') NOT IN ('Completed','Complete','Closed','Resolved','Cancelled') LIMIT 1`,
          [company_id, incident.id, t.title.trim().toLowerCase()]
        )).rows[0];
        await canonicalGovernanceActionService.create({
          companyId: company_id, createdBy: created_by, title: t.title, description: t.description,
          assignedTo: owner, dueDate: t.dueDate, houseId: incident.house_id || null,
          incidentId: incident.id, sourcePulseId: data.source_pulse_id || null,
          riskId: firstLinkedRiskId, escalationId: firstLinkedEscalationId,
          reviewRequirement: 'COMPLETION_ONLY',
        });
        if (!alreadyExisted) {
          // C3 correction: canonicalGovernanceActionService.create() never notifies the
          // assignee (confirmed -- no notificationsService reference in that file), so the
          // owner of a required incident task previously learned of it only by finding it
          // themselves in My Work/Action Tracker. Mirrors the pattern already used for
          // escalation-raised tasks (escalations.service.ts addTask()).
          try {
            await notificationsService.create({
              company_id, user_id: owner, type: 'task_assigned',
              title: 'Required incident task assigned to you',
              body: t.title, link: '/my-actions',
            });
          } catch { /* best-effort */ }
        }
      } catch (e: any) {
        logger.error(`Failed to create canonical incident action "${t.title}" for incident ${incident.id}: ${e?.message || e}`);
        failures.push(t.title);
      }
    }

    if (data.source_pulse_id) {
      try {
        const existingRecon = await incidentReconstructionService.findByIncident(incident.id, company_id);
        const reconstruction = existingRecon || await incidentReconstructionService.create(company_id, created_by, {
          incident_id: incident.id,
          house_id: incident.house_id,
          lead_investigator: created_by
        });
        await incidentReconstructionService.linkPulses(reconstruction.id, company_id, [data.source_pulse_id]);
      } catch (reconErr: any) {
        logger.error(`Failed to create incident reconstruction snapshot for incident ${incident.id}: ${reconErr?.message || reconErr}`);
        failures.push('Incident reconstruction');
      }
    }

    // Surface any failure on the incident's own timeline so it is visible to whoever is
    // reviewing the case (not just backend logs), with enough detail to know a retry is needed.
    if (failures.length) {
      try {
        await incidentsRepo.addEvent(incident.id, company_id, {
          event_type: 'follow_up_incomplete',
          title: 'Required follow-up work could not be created',
          description: `Failed to create: ${failures.join(', ')}. Use "Retry follow-up work" on this case to try again.`,
          metadata: { failures },
          created_by
        });
      } catch (e: any) {
        logger.error(`Failed to record follow_up_incomplete event for incident ${incident.id}: ${e?.message || e}`);
      }
    }
    return { failures };
  }

  async retryFollowUp(company_id: string, user_id: string, incident_id: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    const severity = (incident.severity || '').toString().toLowerCase();
    if (!(severity === 'high' || severity === 'critical')) {
      throw new Error('Follow-up work only applies to High or Critical incidents.');
    }
    const result = await this.createFollowUpWork(company_id, user_id, incident, { source_pulse_id: incident.source_pulse_id, assigned_to: incident.assigned_to });
    if (!result.failures.length) {
      await incidentsRepo.addEvent(incident.id, company_id, {
        event_type: 'follow_up_retried',
        title: 'Required follow-up work retried successfully',
        description: 'All required tasks and/or reconstruction are now in place.',
        metadata: {},
        created_by: user_id
      });
    }
    return result;
  }

  async findAll(company_id: string, filters: Record<string, unknown> = {}, page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const [incidents, total] = await Promise.all([
      incidentsRepo.findByCompany(company_id, filters, limit, offset),
      incidentsRepo.countByCompany(company_id, filters),
    ]);
    return { incidents, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async findById(id: string, company_id: string) {
    const incident = await incidentsRepo.findById(id, company_id);
    if (!incident) throw new Error('Incident not found');
    return incident;
  }

  async getResolutionEligibility(id: string, company_id: string) {
    await this.findById(id, company_id);
    return resolutionEligibility(id, company_id);
  }

  async update(id: string, company_id: string, data: Record<string, unknown>) {
    const incident = await incidentsRepo.findById(id, company_id);
    if (!incident) throw new Error('Incident not found');

    // [GOVERNANCE] Locked Means Locked
    if (isLockedStatus(incident.status)) {
      throw new Error('This incident is resolved/closed and cannot be modified (Governance Integrity Rule Section 7.2)');
    }

    // 22 Nov 2026 brief -> Serious Incident workflow: "Start Investigation" (Open -> In Progress)
    // previously only updated status/logged a generic timeline event -- no Review Incident item
    // ever appeared in the Registered Manager's My Work. Stamped once, on the first transition
    // into In Progress, so guidedWork.service.ts has a stable anchor for the review's default due
    // date (it must not drift on a later, unrelated edit the way incidents.updated_at would).
    if (data.status === 'In Progress' && !incident.investigation_started_at) {
      data = { ...data, investigation_started_at: new Date() };
    }

    // Case Management Review directive, defect #2: a case may only be terminated through the
    // dedicated resolve endpoint (resolveIncident(), which runs the eligibility gate below) --
    // never through this generic PATCH. "Closed" is only reachable from an already-Resolved case.
    if (data.status === 'Resolved') {
      throw new Error('Use the case review\'s Decision step to resolve a case -- resolution requires a signed review.');
    }
    if (data.status === 'Closed' && String(incident.status || '').toLowerCase() !== 'resolved') {
      throw new Error('A case can only be closed and archived once it has been resolved.');
    }

    // Incident reconstruction brief (27 Nov 2026), finding 02: the commentary was captured but
    // never attributed -- record who wrote it and when, each time it changes.
    if ('leadership_commentary' in data && data.leadership_commentary !== incident.leadership_commentary) {
      data = { ...data, leadership_commentary_by: data.updated_by || incident.created_by, leadership_commentary_at: new Date() };
    }

    // Governance Case Management: case_lead_id and assigned_to must never drift apart (migration
    // 220's rationale) — a generic PATCH that only sent one of them would otherwise desync them.
    if ('case_lead_id' in data && !('assigned_to' in data)) data = { ...data, assigned_to: data.case_lead_id };
    if ('assigned_to' in data && !('case_lead_id' in data)) data = { ...data, case_lead_id: data.assigned_to };

    const updated = await incidentsRepo.update(id, company_id, data);

    // Add update event to timeline
    await incidentsRepo.addEvent(id, company_id, {
      event_type: 'updated',
      title: 'Incident Updated',
      description: 'Incident details were updated',
      metadata: { updated_fields: Object.keys(data) },
      created_by: data.updated_by as string || incident.created_by
    });

    return updated;
  }

  async delete(id: string, company_id: string) {
    // [GOVERNANCE] No Deletion Implementation
    throw new Error('Hard deletion is prohibited for governance records (Governance Integrity Rule Section 7.1). Please resolve or close the incident instead.');
  }

  async getTimeline(incident_id: string, company_id: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    return incidentsRepo.getTimeline(incident_id, company_id);
  }

  async getGovernanceTimeline(incident_id: string, company_id: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    return incidentsRepo.getGovernanceTimeline(incident_id, company_id);
  }

  async getCategories(company_id: string) {
    return incidentsRepo.getCategories(company_id);
  }

  async createCategory(company_id: string, user_id: string, data: { name: string; description?: string; severity_level?: string }) {
    return incidentsRepo.createCategory(company_id, { ...data, created_by: user_id });
  }

  async getAttachments(incident_id: string, company_id: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    return incidentsRepo.getAttachments(incident_id, company_id);
  }

  async addAttachment(incident_id: string, company_id: string, user_id: string, data: { file_name: string; file_url: string; file_type?: string; file_size?: number }) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    // VAPT F8 (26 Oct 2026, confirmed by code trace): file_url was accepted with no validation
    // that it points at this app's own storage. The frontend's download handler attaches the
    // viewer's live bearer token to whatever URL is stored here (apiClient/axios does this
    // unconditionally, even for a full external URL) -- so an attacker-controlled file_url is a
    // session-token exfiltration vector for anyone who opens the attachment. The only
    // legitimate value is the exact path the app's own /pulses/media upload just returned:
    // .../api/v1/uploads/<uuid-or-safe-filename>.<ext> -- reusing the same filename-safety
    // regex already enforced on the authenticated download path (pulse.controller.ts).
    let pathname: string;
    try {
      pathname = new URL(data.file_url, 'http://placeholder.invalid').pathname;
    } catch {
      throw new Error('file_url is not a valid URL.');
    }
    const match = /^\/api\/v1\/uploads\/([A-Za-z0-9][A-Za-z0-9-]*\.[A-Za-z0-9]+)$/.exec(pathname);
    if (!match) {
      throw new Error('file_url must reference a file previously uploaded to this application.');
    }
    // Store only the validated path, discarding any attacker-supplied host (an external host
    // with this exact path would otherwise still pass the regex above).
    const attachment = await incidentsRepo.addAttachment(incident_id, company_id, { ...data, file_url: pathname, uploaded_by: user_id });
    return attachment;
  }

  async removeAttachment(incident_id: string, company_id: string, user_id: string, attachment_id: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    await incidentsRepo.removeAttachment(attachment_id, incident_id, company_id);
  }

  async assignIncident(incident_id: string, company_id: string, user_id: string, assigned_to: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');
    // D1 correction: ownership of a locked (resolved/closed) case must not change -- the same
    // "Locked Means Locked" rule applied to update()/resolveIncident() applied here too.
    if (isLockedStatus(incident.status)) {
      throw new Error('This incident is resolved/closed and its ownership cannot be changed (Governance Integrity Rule Section 7.2)');
    }
    const updated = await incidentsRepo.assignIncident(incident_id, company_id, assigned_to);

    // D1 correction: case reassignment previously had no timeline record and never notified
    // either party -- the new owner had no way to know a case was handed to them, and there was
    // no audit trail of who held ownership when.
    await incidentsRepo.addEvent(incident_id, company_id, {
      event_type: 'reassigned',
      title: 'Incident ownership changed',
      description: incident.assigned_to ? `Reassigned from the previous owner.` : 'Incident assigned.',
      metadata: { previous_owner: incident.assigned_to || null, new_owner: assigned_to },
      created_by: user_id
    });
    if (assigned_to && assigned_to !== user_id) {
      try {
        await notificationsService.create({
          company_id, user_id: assigned_to, type: 'INCIDENT_ASSIGNED',
          title: 'Incident case assigned to you',
          body: `"${incident.title}" has been assigned to you.`,
          link: `/incidents/${incident_id}`,
        });
      } catch { /* best-effort */ }
    }
    return updated;
  }

  async resolveIncident(incident_id: string, company_id: string, user_id: string, resolution_notes: string) {
    const incident = await incidentsRepo.findById(incident_id, company_id);
    if (!incident) throw new Error('Incident not found');

    // [GOVERNANCE] Locked Means Locked
    if (isLockedStatus(incident.status)) {
      throw new Error('This incident is already resolved/closed (Governance Integrity Rule Section 7.2)');
    }

    // Case Management Review directive, defect #2/#3 resolution gate: only an authorised
    // resolution with a signed, evidence-assessed review and no open blocking actions may
    // terminate a case -- "a completed review is not a closed case" on its own.
    const eligibility = await resolutionEligibility(incident_id, company_id);
    if (!eligibility.eligible) {
      throw new Error(`This case is not ready for resolution: ${eligibility.blockers.join(' ')}`);
    }

    const updated = await incidentsRepo.resolveIncident(incident_id, company_id, resolution_notes);

    // Add resolution event to timeline
    await incidentsRepo.addEvent(incident_id, company_id, {
      event_type: 'resolved',
      title: 'Incident Resolved',
      description: resolution_notes || 'Incident was resolved',
      metadata: { resolved_by: user_id, resolved_at: new Date() },
      created_by: user_id
    });

    await eventBus.emitEvent(EVENTS.INCIDENT_RESOLVED,
      { incident_id, company_id, resolved_by: user_id },
      { idempotencyKey: `incident-resolved:${incident_id}` });
    return updated;
  }
}

export const incidentsService = new IncidentsService();
