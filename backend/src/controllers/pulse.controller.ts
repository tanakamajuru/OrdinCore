import { Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { pulseService } from '../services/pulse.service';
import { query } from '../config/database';
import logger from '../utils/logger';
import { isOutsideHouseScope } from '../utils/houseScope';

// Signal evidence (photos, voice notes) is stored OUTSIDE the public web root (C-01) and served
// only through the authenticated download endpoint below — never as a public static file. It is
// referenced by the same evidence_url the pulse already stores, but retrieval now verifies the
// requester's company (tenant isolation) and, for frontline roles, their assigned service.
const UPLOAD_DIR = path.join(__dirname, '../../storage/uploads');
const EXT_BY_MIME: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/webp': 'webp',
    'audio/m4a': 'm4a', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/webm': 'webm',
    // D2 correction: incident evidence is often a scanned document (police reference letter,
    // safeguarding referral), not just a photo/voice note -- this endpoint is now reused for
    // incident attachments too.
    'application/pdf': 'pdf',
};
// Cap raw media at 6MB: base64 inflates ~1.37x, keeping the request under the app's 10mb JSON limit.
const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

/** Narrows company_id from string|null → string, throwing a 403-tagged error if absent. */
function requireCompany(req: Request): string {
    const company_id = req.user!.company_id;
    if (!company_id) {
        const err = new Error('Access denied: no company associated with this account') as any;
        err.statusCode = 403;
        throw err;
    }
    return company_id;
}

export class PulseController {
    async createPulse(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            const user_id = req.user!.user_id;

            // Fallback: if the form omitted the house/service, resolve it from the
            // recorder's own assignment. This prevents the "some TLs can't record"
            // failure where a Team Leader with a single assigned house submits without
            // an explicit service_id. house_id is NOT NULL on governance_pulses, so a
            // missing value must be resolved or rejected with a clear message — never a
            // raw database constraint error.
            const body = { ...req.body };
            // Organisation-wide signals (29 Dec 2026 brief): not a physical service or client
            // record -- house_id/service_id and client linkage are never required, and must stay
            // unset (the scope_house_check constraint enforces this at the DB too).
            if (String(body.scope || '').toUpperCase() === 'ORGANISATION') {
                body.scope = 'ORGANISATION';
                body.house_id = null;
                body.service_id = null;
                body.service_user_id = null;
            } else {
                body.scope = 'SERVICE';
            }
            if (body.scope === 'SERVICE' && !body.house_id && !body.service_id) {
                const assigned = (req.user!.assigned_house_ids || []).filter(
                    (h: string) => h && h !== '00000000-0000-0000-0000-000000000000'
                );
                if (assigned.length === 1) {
                    body.house_id = assigned[0];
                } else if (assigned.length === 0) {
                    return res.status(422).json({
                        success: false,
                        message: 'You are not assigned to a service, so this signal cannot be recorded against a house. Ask an administrator to assign you to a service before recording signals.'
                    });
                } else {
                    return res.status(422).json({
                        success: false,
                        message: 'Please choose which service this signal relates to before recording it.'
                    });
                }
            }

            const pulse = await pulseService.createPulse(company_id, user_id, body);
            res.status(201).json({ success: true, data: pulse });
        } catch (err: any) {
            logger.error('Error creating pulse', err);
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async getPulses(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            // page/limit are pagination controls, not signal filters — pull them out and honour
            // them (previously the caller's `limit` was ignored, so getPulses always returned the
            // newest 50; a house with >50 signals silently hid its oldest, undecided backlog and
            // the daily sign-off gate — which counts EVERY unreviewed signal — could never clear).
            const { page: pageRaw, limit: limitRaw, ...filterQuery } = req.query as any;
            const filters: any = { ...filterQuery };
            const page = Math.max(1, parseInt(String(pageRaw ?? '1'), 10) || 1);
            const limit = Math.min(500, Math.max(1, parseInt(String(limitRaw ?? '50'), 10) || 50));
            if (typeof filters.review_status === 'string' && filters.review_status.includes(',')) {
                filters.review_status = filters.review_status.split(',');
            }
            if (typeof filters.severity === 'string' && filters.severity.includes(',')) {
                filters.severity = filters.severity.split(',');
            }
            // A Team Leader's (and Support Worker's) signal list is always scoped to the
            // house(s) they can see (assigned_house_ids — already widened if granted all-site
            // visibility), so the "All site signals" view never leaks cross-site signals.
            if (['TEAM_LEADER', 'SUPPORT_WORKER'].includes((req.user!.role || '').toUpperCase()) && !filters.house_id) {
                const houseIds = req.user!.assigned_house_ids || [];
                filters.house_id = houseIds.length > 0 ? houseIds : ['00000000-0000-0000-0000-000000000000'];
            }
            const pulses = await pulseService.getPulses(company_id, filters, page, limit);
            res.json({ success: true, data: pulses });
        } catch (err: any) {
            res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
        }
    }

    async getPulseById(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const pulse = await pulseService.getPulseById(id, company_id);
            // VAPT F5 (26 Oct 2026, confirmed by live exploitation): this endpoint scoped only
            // by company_id, with no house check for any role, even though this same
            // controller's downloadMedia() already implements the correct check below.
            if (isOutsideHouseScope(req, (pulse as any).house_id)) {
                return res.status(404).json({ success: false, message: 'Signal not found' });
            }
            res.json({ success: true, data: pulse });
        } catch (err: any) {
            res.status(err.statusCode ?? 404).json({ success: false, message: err.message });
        }
    }

    async reviewPulse(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const user_id = req.user!.user_id;
            // VAPT F5 follow-up: same house-scope gap as getPulseById, on the write side.
            const existing = await pulseService.getPulseById(id, company_id);
            if (isOutsideHouseScope(req, (existing as any).house_id)) {
                return res.status(404).json({ success: false, message: 'Signal not found' });
            }
            const updated = await pulseService.reviewPulse(id, company_id, user_id, req.body);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async cancelPulse(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const user_id = req.user!.user_id;
            const existing = await pulseService.getPulseById(id, company_id);
            if (isOutsideHouseScope(req, (existing as any).house_id)) {
                return res.status(404).json({ success: false, message: 'Signal not found' });
            }
            const updated = await pulseService.cancelPulse(id, company_id, user_id, req.body?.reason);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async linkToRisk(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const { risk_id, link_note } = req.body;
            const company_id = requireCompany(req);
            const user_id = req.user!.user_id;
            const result = await pulseService.linkToRisk(id, company_id, user_id, risk_id, link_note);
            res.json({ success: true, data: result });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async escalateToTeamLeader(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { reason } = req.body || {};
            const result = await pulseService.escalateToTeamLeader(id, company_id, req.user!.user_id, reason);
            res.status(201).json({ success: true, data: result });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Chapter 4 — mark a signal for leadership attention (a visibility marker, not severity).
    async markLeadershipAttention(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { reason } = req.body || {};
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const updated = await governanceWorkflowService.markLeadershipAttention(company_id, id, req.user!.user_id, reason);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Evidence-validity correction (17 Oct 2026) — mark a signal VALID/DUPLICATE/ENTERED_IN_ERROR/
    // DISPROVED/PENDING_VALIDATION. Route-level role gate restricts this to oversight roles.
    async setValidity(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const updated = await governanceWorkflowService.setSignalValidity(company_id, id, req.user!.user_id, req.body || {});
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Signal Monitoring correction (16 Oct 2026) — the monitoring owner records a factual update.
    async addMonitoringUpdate(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const updated = await governanceWorkflowService.addMonitoringUpdate(company_id, id, req.user!.user_id, req.user!.role, req.body || {});
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // 5 Dec 2026: who holds a signal's live monitoring task, its hand-over history, and hand-over.
    async monitoringOwner(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const data = await governanceWorkflowService.monitoringOwner(company_id, req.params.id, req.user!.user_id, req.user!.role);
            res.json({ success: true, data });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async reassignMonitoringOwner(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const data = await governanceWorkflowService.reassignMonitoringOwner(company_id, req.params.id, req.user!.user_id, req.user!.role, req.body || {});
            res.json({ success: true, data });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async monitoringHistory(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { governanceWorkflowService } = await import('../services/governanceWorkflow.service');
            const history = await governanceWorkflowService.monitoringHistory(company_id, id);
            res.json({ success: true, data: history });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Chapter 4 — the Linked Governance Activity for a signal (its permanent history).
    async linkedActivity(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { governanceCaseService } = await import('../services/governanceCase.service');
            const direct = await governanceCaseService.directSignalTimeline(company_id, id);
            res.json({ success: true, data: direct.timeline, meta: {
                wider_context: direct.context,
                current_escalation: direct.current_escalation,
                lineage_scope: 'DIRECT_SIGNAL_ONLY'
            } });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async reassignSignal(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { assigned_to } = req.body || {};
            const updated = await pulseService.reassignSignal(id, company_id, assigned_to, req.user!.user_id);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async updateNote(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { note } = req.body || {};
            const updated = await pulseService.updateNote(id, company_id, req.user!.user_id, req.user!.role || '', note);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Typing-error correction — non-substantive text fix with a required reason, kept as an
    // append-only event distinct from updateNote's substantive rewrite.
    async correctTyping(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { field, corrected_text, reason, expected_updated_at, client_correction_id } = req.body || {};
            const updated = await pulseService.correctTyping(
                id, company_id, req.user!.user_id, req.user!.role || '',
                field, corrected_text, reason, expected_updated_at, client_correction_id
            );
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Substantive amendment — material fact (date/time/severity/category), distinct from
    // correctTyping's non-substantive text fix. Oversight roles only, reason required.
    async amendSignal(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { field, value, reason } = req.body || {};
            const updated = await pulseService.amendSignal(id, company_id, req.user!.user_id, req.user!.role || '', field, value, reason);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    async updatePerson(req: Request, res: Response) {
        try {
            const { id } = req.params;
            const company_id = requireCompany(req);
            const { service_user_id } = req.body || {};
            const updated = await pulseService.updatePerson(id, company_id, req.user!.user_id, req.user!.role || '', service_user_id || null);
            res.json({ success: true, data: updated });
        } catch (err: any) {
            res.status(err.statusCode ?? 400).json({ success: false, message: err.message });
        }
    }

    // Accepts base64-encoded media captured on the mobile app and returns a hosted URL to store
    // as a signal's evidence_url. Body: { data: "<base64>", mime: "image/jpeg", kind?: "photo"|"voice" }.
    async uploadMedia(req: Request, res: Response) {
        try {
            requireCompany(req); // authenticated + tenant-scoped
            const { data, mime } = req.body || {};
            if (!data || typeof data !== 'string') {
                return res.status(400).json({ success: false, message: 'No media data provided.' });
            }
            const ext = EXT_BY_MIME[String(mime || '').toLowerCase()];
            if (!ext) {
                return res.status(415).json({ success: false, message: 'Unsupported media type.' });
            }
            // Strip an optional data-URI prefix ("data:image/jpeg;base64,").
            const base64 = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data;
            const buffer = Buffer.from(base64, 'base64');
            if (!buffer.length) return res.status(400).json({ success: false, message: 'Media could not be decoded.' });
            if (buffer.length > MAX_UPLOAD_BYTES) {
                return res.status(413).json({ success: false, message: 'Media is too large (max 6MB).' });
            }

            fs.mkdirSync(UPLOAD_DIR, { recursive: true });
            const filename = `${randomUUID()}.${ext}`;
            fs.writeFileSync(path.join(UPLOAD_DIR, filename), buffer);

            // Honour the proxy's forwarded protocol so the URL is https in production (behind nginx).
            const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0] || req.protocol;
            const url = `${proto}://${req.get('host')}/api/v1/uploads/${filename}`;
            return res.status(201).json({ success: true, data: { url, filename } });
        } catch (err: any) {
            logger.error('Error uploading signal media', err);
            return res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
        }
    }

    // C-01 — authenticated evidence download. Streams a stored media file only when the requester's
    // company owns a signal that references it (tenant isolation) and, for frontline roles, the
    // signal is in one of their assigned services (site scope). Every not-permitted case is a 404 so
    // existence is never disclosed; unauthenticated requests are rejected by requireAuth (401).
    async downloadMedia(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            const user = (req as any).user || {};
            const role = String(user.role || '').toUpperCase().replace(/-/g, '_');
            const filename = String(req.params.filename || '');
            // Only a bare "<uuid>.<ext>" basename — never a path — so traversal is impossible.
            if (!/^[A-Za-z0-9][A-Za-z0-9-]*\.[A-Za-z0-9]+$/.test(filename)) {
                return res.status(404).json({ success: false, message: 'Not found.' });
            }
            // The file must be referenced by a signal OR an incident attachment in THIS company.
            // D2 correction (21 Oct 2026): "Storage, retrieval." Confirmed: incident_attachments
            // has a full insert/list/remove API, but this is the ONLY authenticated file-serving
            // route in the app (incident_attachments.file_url points here the same way
            // governance_pulses.evidence_url does) and it only ever checked governance_pulses --
            // so a stored incident attachment could never actually be retrieved; every download
            // attempt 404'd regardless of who asked.
            const pulse = (await query(
                `SELECT house_id FROM governance_pulses
                  WHERE company_id = $1 AND evidence_url LIKE '%' || $2 || '%' LIMIT 1`,
                [company_id, filename]
            )).rows[0];
            const incidentAttachment = pulse ? null : (await query(
                `SELECT i.house_id FROM incident_attachments a
                   JOIN incidents i ON i.id = a.incident_id
                  WHERE a.company_id = $1 AND a.file_url LIKE '%' || $2 || '%' LIMIT 1`,
                [company_id, filename]
            )).rows[0];
            // Help & Guidelines media (17 Dec 2026): the admin screen could upload via this same
            // endpoint but every resulting URL 404'd, because this is the only authenticated file
            // route and it never recognised help_articles as a valid reference -- same gap D2
            // already fixed once for incident_attachments. Help content isn't house-scoped (it's
            // role-targeted, already filtered at the article-list level), so a match here skips
            // the frontline house check below rather than failing it for lack of a house_id.
            const helpArticle = (pulse || incidentAttachment) ? null : (await query(
                `SELECT 1 FROM help_articles h
                  WHERE h.company_id = $1
                    AND EXISTS (SELECT 1 FROM jsonb_array_elements(h.media) m WHERE m->>'url' LIKE '%' || $2 || '%')
                  LIMIT 1`,
                [company_id, filename]
            )).rows[0];
            const record = pulse || incidentAttachment;
            if (!record && !helpArticle) return res.status(404).json({ success: false, message: 'Not found.' });
            // Frontline roles are confined to their assigned service — not applicable to help content.
            if (record && ['SUPPORT_WORKER', 'TEAM_LEADER'].includes(role)) {
                const allowed = (user.assigned_house_ids || []).map(String);
                if (!record.house_id || !allowed.includes(String(record.house_id))) {
                    return res.status(404).json({ success: false, message: 'Not found.' });
                }
            }
            const filePath = path.join(UPLOAD_DIR, filename);
            if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, message: 'Not found.' });
            logger.info(`[evidence-access] user=${user.user_id} role=${role} company=${company_id} file=${filename}`);
            return res.sendFile(filePath);
        } catch (err: any) {
            logger.error('Error downloading signal media', err);
            return res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
        }
    }

    async getDashboardFeed(req: Request, res: Response) {
        try {
            const company_id = requireCompany(req);
            const assigned = (req.user!.assigned_house_ids || []).map(String);
            let houseIds = [...assigned];
            if (req.query.house_id) {
                const requested = String(req.query.house_id);
                if (!assigned.includes(requested)) {
                    return res.status(404).json({ success: false, message: 'Service not found.' });
                }
                houseIds = [requested];
            }

            const feed = await pulseService.getDashboardFeed(company_id, houseIds);
            res.json({ success: true, data: feed });
        } catch (err: any) {
            res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
        }
    }
}

export const pulseController = new PulseController();
