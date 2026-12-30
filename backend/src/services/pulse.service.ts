import { pulsesRepo, PulseDto } from '../repositories/pulses.repo';
import { Queue } from 'bullmq';
import { redis } from '../config/redis';
import logger from '../utils/logger';
import { eventBus, EVENTS } from '../events/eventBus';
import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { PROMOTION_THRESHOLD } from '../config/governance.constants';
import { OTHER_SIGNAL_LABEL } from '../config/signalLibrary.constants';


const patternQueue = new Queue('pattern-detection', { connection: redis });

export class PulseService {
    async createPulse(company_id: string, user_id: string, dto: PulseDto) {
        const pulse = await pulsesRepo.create(company_id, user_id, dto);

        // An "Other" capture is still processed immediately under its selected
        // governance theme. The wording is merely queued for periodic taxonomy
        // review; it never becomes a new pattern key automatically.
        if (pulse.signal_label === OTHER_SIGNAL_LABEL && dto.suggested_signal_label) {
            await query(
                `INSERT INTO signal_label_suggestions
                   (company_id, house_id, pulse_id, sector, domain_name, suggested_label)
                 SELECT $1, $2, $3, h.sector, $4, $5
                   FROM houses h WHERE h.id=$2 AND h.company_id=$1
                 ON CONFLICT (pulse_id) DO NOTHING`,
                [company_id, pulse.house_id, pulse.id, pulse.governance_domain,
                 dto.suggested_signal_label.trim().slice(0, 120)]
            );
        }
        
        // [GOVERNANCE] Safeguarding Absence Override Rule (§5)
        // Match the safeguarding THEME (governance_domain), not the legacy signal_type —
        // under the v2 taxonomy the theme is "Safeguarding & Protection".
        const isSafeguarding = pulse.signal_type === 'Safeguarding'
            || /safeguard/i.test(String(pulse.governance_domain || ''));
        // Organisation-wide signals (29 Dec 2026 brief) have no house, so there is no per-house
        // daily review to check an RM's absence against -- the check below does not apply to them.
        if (isSafeguarding && pulse.house_id) {
            const today = new Date().toISOString().split('T')[0];
            const govLog = await query(
                'SELECT id FROM daily_governance_log WHERE house_id = $1 AND review_date = $2 AND completed = true',
                [pulse.house_id, today]
            );

            if (govLog.rows.length === 0) {
                logger.warn(`RM ABSENCE DETECTED: Safeguarding signal ${pulse.id} received for house ${pulse.house_id} without completed daily review.`);
                
                // Fetch escalation targets
                const houseInfo = await query('SELECT name, deputy_rm_id FROM houses WHERE id = $1', [pulse.house_id]);
                const houseName = houseInfo.rows[0]?.name || 'Unknown';
                const deputyId = houseInfo.rows[0]?.deputy_rm_id;

                const directorRes = await query("SELECT id FROM users WHERE company_id = $1 AND role = 'DIRECTOR' LIMIT 1", [company_id]);
                const directorId = directorRes.rows[0]?.id;

                // Create Mandatory Review event
                await query(
                    `INSERT INTO threshold_events (id, company_id, house_id, pulse_id, output_type, rule_number, rule_name, description, status)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending')`,
                    [uuidv4(), company_id, pulse.house_id, pulse.id, 'Mandatory Review', 5, 'Safeguarding During Absence', `Immediate escalation: Safeguarding signal submitted while RM daily review is NOT complete.`]
                );

                // Notifications (Multi-channel simulated)
                const targets = [deputyId, directorId].filter(id => id);
                for (const targetId of targets) {
                    await eventBus.emitEvent(EVENTS.GOVERNANCE_CONCERN, {
                        pulse_id: pulse.id,
                        company_id,
                        user_id: targetId,
                        message: `URGENT: Safeguarding signal received for ${houseName} during RM absence. Action Required within 4h.`
                    });
                }
                
                // Deputy + Director are already notified via the GOVERNANCE_CONCERN events
                // emitted above. (Previous code used an inline require() and a sendSMS()
                // stub that only console.logged — removed to avoid a misleading "SMS sent"
                // impression. A real SMS provider can be wired into notifications.service.)

                // Set 4h acknowledgment timer via Queue
                const escalationQueue = new Queue('safeguarding-escalation', { connection: redis });
                await escalationQueue.add('check:acknowledgment', {
                    pulse_id: pulse.id,
                    company_id,
                    house_id: pulse.house_id
                }, { delay: 4 * 60 * 60 * 1000 }); // 4 hours
            }
        }

        // [GOVERNANCE] Immediate Escalation — Single Critical Signal (doctrine: two pathways).
        // Some signals are serious enough that ONE occurrence must trigger action — they must not
        // wait for a pattern to form. A Critical signal opens an escalation the moment it is
        // recorded, assigned to the Registered Manager (or Director if none), linked to the signal
        // itself (source_pulse_id) with no risk yet. Pattern-based governance still runs in
        // parallel for everything else. Best-effort: a failure here never blocks recording.
        try {
            if (String(pulse.severity) === 'Critical' || pulse.requires_immediate_action === true) {
                const already = await query(
                    `SELECT 1 FROM escalations WHERE source_pulse_id = $1 LIMIT 1`, [pulse.id]
                );
                if (already.rows.length === 0) {
                    const target = (await query(
                        `SELECT id FROM users WHERE company_id = $1 AND status = 'active'
                          AND role = ANY(ARRAY['REGISTERED_MANAGER','DIRECTOR','RESPONSIBLE_INDIVIDUAL'])
                          ORDER BY CASE role WHEN 'REGISTERED_MANAGER' THEN 0 WHEN 'DIRECTOR' THEN 1 ELSE 2 END
                          LIMIT 1`,
                        [company_id]
                    )).rows[0]?.id;
                    if (target) {
                        const reason = `Immediate escalation — Critical signal recorded${pulse.related_person ? ` (${pulse.related_person})` : ''}: ${pulse.description || ''}`.slice(0, 1000);
                        await query(
                            `INSERT INTO escalations (id, company_id, risk_id, source_pulse_id, house_id, escalated_by, escalated_to, reason, status, lifecycle_status, priority, due_by)
                             VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,'Pending','Open','Urgent', NOW() + INTERVAL '24 hours')`,
                            [uuidv4(), company_id, pulse.id, pulse.house_id, user_id, target, reason]
                        );
                        // Take the Critical signal off the daily triage queue — it now lives on an
                        // open escalation, exactly like a promoted signal leaves the pipeline.
                        // 'Monitoring' is the valid enum label for "on an escalation, being watched"
                        // (New/Reviewed/Closed/Monitoring/Linked) — 'Escalated' is not a member.
                        await query(
                            `UPDATE governance_pulses SET review_status = 'Monitoring', updated_at = NOW() WHERE id = $1`,
                            [pulse.id]
                        );
                        await eventBus.emitEvent(EVENTS.GOVERNANCE_CONCERN, {
                            pulse_id: pulse.id, company_id, user_id: target,
                            message: `URGENT: Critical signal recorded — immediate escalation opened. Action required within 24h.`,
                        });
                    }
                }
            }
        } catch (err) {
            logger.error(`Failed to open immediate escalation for Critical pulse ${pulse.id}`, err);
        }

        // [GOVERNANCE] Per-signal immediate escalation (taxonomy v2).
        // Every signal type carries a flag in signal_library: IMMEDIATE (escalate on
        // capture, any severity), CONDITIONAL ("Depends" — escalate now only when the
        // recorder marks it High or Critical), or NONE (cluster only). This is the
        // frontline safety net that means a single "Suicide Attempt" or "Sexual abuse"
        // never has to wait for a pattern to form. Critical severity is already handled
        // above, so we only look at the flag when it isn't Critical. Best-effort.
        try {
            const sev = String(pulse.severity);
            if (pulse.signal_label && pulse.governance_domain && sev !== 'Critical') {
                const flagRes = await query(
                    `SELECT escalation FROM signal_library
                      WHERE domain_name = $1 AND signal_label = $2 AND is_active = true
                      ORDER BY (sector = (SELECT sector FROM houses WHERE id = $3)) DESC
                      LIMIT 1`,
                    [pulse.governance_domain, pulse.signal_label, pulse.house_id]
                );
                const esc = flagRes.rows[0]?.escalation;
                const isHigh = sev === 'High';
                const fires = esc === 'IMMEDIATE' || (esc === 'CONDITIONAL' && isHigh) || pulse.requires_immediate_action === true;
                if (fires) {
                    const already = await query(
                        `SELECT 1 FROM escalations WHERE source_pulse_id = $1 LIMIT 1`, [pulse.id]
                    );
                    if (already.rows.length === 0) {
                        const target = (await query(
                            `SELECT id FROM users WHERE company_id = $1 AND status = 'active'
                              AND role = ANY(ARRAY['REGISTERED_MANAGER','DIRECTOR','RESPONSIBLE_INDIVIDUAL'])
                              ORDER BY CASE role WHEN 'REGISTERED_MANAGER' THEN 0 WHEN 'DIRECTOR' THEN 1 ELSE 2 END
                              LIMIT 1`,
                            [company_id]
                        )).rows[0]?.id;
                        if (target) {
                            const priority = esc === 'IMMEDIATE' || isHigh ? 'Urgent' : 'High';
                            const dueHours = esc === 'IMMEDIATE' ? 24 : 48;
                            const reason = `Immediate escalation — ${pulse.signal_label} (${pulse.governance_domain})${pulse.related_person ? ` for ${pulse.related_person}` : ''}: ${pulse.description || ''}`.slice(0, 1000);
                            await query(
                                `INSERT INTO escalations (id, company_id, risk_id, source_pulse_id, house_id, escalated_by, escalated_to, reason, status, lifecycle_status, priority, due_by, trigger_type)
                                 VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,'Pending','Open',$8, NOW() + ($9 || ' hours')::interval, 'SIGNAL_FLAG')`,
                                [uuidv4(), company_id, pulse.id, pulse.house_id, user_id, target, reason, priority, String(dueHours)]
                            );
                            await query(
                                `UPDATE governance_pulses SET review_status = 'Monitoring', updated_at = NOW() WHERE id = $1`,
                                [pulse.id]
                            );
                            await eventBus.emitEvent(EVENTS.GOVERNANCE_CONCERN, {
                                pulse_id: pulse.id, company_id, user_id: target,
                                message: `Immediate escalation opened — ${pulse.signal_label}. Action required within ${dueHours}h.`,
                            });
                        }
                    }
                }
            }
        } catch (err) {
            logger.error(`Failed per-signal escalation for pulse ${pulse.id}`, err);
        }

        // Emit Signal Created Event
        await eventBus.emitEvent(EVENTS.SIGNAL_CREATED, {
            pulse_id: pulse.id,
            company_id,
            house_id: pulse.house_id,
            signal_type: pulse.signal_type,
            risk_domain: pulse.risk_domain
        });

        // Trigger Pattern Detection Job
        // 30 Oct 2026 developer requirements ("Positive signal handling"), §3 "Separate
        // calculations": a purely positive observation must never feed adverse-pattern
        // formation, recurrence thresholds or automatic risk-candidate promotion. Confirmed:
        // every new pulse was queued into this same pipeline regardless of signal_type -- a
        // Positive signal entry would have contributed to cluster thresholds and could spawn
        // a risk_candidate exactly like an adverse Concern/Incident. Skip the queue entirely
        // for this type; the record itself is still saved and fully retrievable above.
        // Bug fix (2 Nov 2026): skipping the enqueue alone left evaluation_status at its insert
        // default ('PENDING') forever, since nothing else ever advances it for a signal that was
        // never queued. pattern.worker.ts's recovery sweep re-queues any pulse still PENDING
        // after 5 minutes — confirmed by reading sweepStuckEvaluations() — which would have put
        // every Positive signal back into full pattern/cluster evaluation 5 minutes after
        // creation, silently undoing the exclusion above. Mark it EVALUATED (a real terminal
        // state already used elsewhere — migration 191) so the sweep's own WHERE clause leaves
        // it alone, with an explicit exclusion on the sweep query itself as defence in depth.
        if (pulse.signal_type === 'Positive signal') {
            await query(`UPDATE governance_pulses SET evaluation_status = 'EVALUATED', evaluation_completed_at = NOW() WHERE id = $1`, [pulse.id])
                .catch((err) => logger.error(`Failed to mark Positive signal pulse ${pulse.id} as evaluated`, err));
        }
        if (pulse.signal_type !== 'Positive signal') try {
            // Domain/theme-matching fix (17 Oct v3 findings): capture writes BOTH risk_domain (array)
            // and governance_domain (single canonical value), but some signals end up with an empty
            // risk_domain while governance_domain IS populated (same gap reports.service.ts's
            // summary() already works around). pattern.worker.ts matches only on risk_domain, so
            // those signals were invisible to pattern/cluster detection entirely -- never
            // contributing to a threshold, cluster or systemic pattern. Fall back the same way.
            const patternDomains = Array.isArray(pulse.risk_domain) && pulse.risk_domain.length > 0
                ? pulse.risk_domain
                : (pulse.governance_domain ? [pulse.governance_domain] : []);
            await patternQueue.add('pattern:check', {
                pulse_id: pulse.id,
                company_id,
                house_id: pulse.house_id,
                risk_domain: patternDomains,
                related_person: pulse.related_person,
                service_user_id: pulse.service_user_id
            }, {
                // Evaluation recovery (17 Oct v3 findings): BullMQ's own retry layer on top of the
                // reconciliation sweep in pattern.worker.ts -- a transient failure (e.g. a brief DB
                // hiccup) gets retried quickly without waiting for the 5-minute sweep interval.
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
            });
            logger.info(`Pattern detection job queued for pulse ${pulse.id}`);
        } catch (err) {
            // The job never reached the queue at all -- governance_pulses defaults to PENDING, which
            // the worker's recovery sweep will re-queue after its grace period, but mark it FAILED
            // with the real reason now so it is visible immediately rather than waiting that out.
            logger.error(`Failed to queue pattern detection for pulse ${pulse.id}`, err);
            await query(
                `UPDATE governance_pulses SET evaluation_status = 'FAILED', evaluation_last_error = $2 WHERE id = $1`,
                [pulse.id, String((err as any)?.message || err).slice(0, 2000)]
            ).catch(() => { /* best-effort */ });
        }

        return pulse;
    }

    async getPulses(company_id: string, filters: any, page = 1, limit = 50) {
        const offset = (page - 1) * limit;
        const pulses = await pulsesRepo.findAll(company_id, filters, limit, offset);
        return pulses;
    }

    async getPulseById(id: string, company_id: string) {
        const pulse = await pulsesRepo.findById(id, company_id);
        if (!pulse) throw new Error('Pulse not found');
        return pulse;
    }

    async reviewPulse(id: string, company_id: string, user_id: string, data: any) {
        return pulsesRepo.updateReview(id, company_id, user_id, data);
    }

    // Cancel a signal raised in error. It leaves every work queue (Cancelled is not an active
    // status) but is preserved in the record and audit trail — never deleted. Only an undecided
    // signal can be cancelled; once it has been reviewed/linked/monitored/closed it has governance
    // consequences and must follow the normal lifecycle instead.
    async cancelPulse(id: string, company_id: string, user_id: string, reason?: string) {
        const p = (await query(
            `SELECT id, COALESCE(review_status::text,'New') AS review_status FROM governance_pulses WHERE id = $1 AND company_id = $2`,
            [id, company_id]
        )).rows[0];
        if (!p) throw new Error('Signal not found');
        if (p.review_status !== 'New') {
            throw new Error('Only an undecided (New) signal can be cancelled. This signal already has a governance decision and must follow its lifecycle.');
        }
        if (!reason || !String(reason).trim()) throw new Error('Give a brief reason for cancelling this signal.');
        const updated = (await query(
            `UPDATE governance_pulses SET review_status = 'Cancelled', updated_at = NOW()
              WHERE id = $1 AND company_id = $2 RETURNING *`,
            [id, company_id]
        )).rows[0];
        try {
            await query(
                `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, new_values)
                 VALUES ($1,$2,$3,'SIGNAL_CANCELLED','governance_pulse',$4,$5)`,
                [uuidv4(), company_id, user_id, id, JSON.stringify({ reason: String(reason).trim() })]
            );
        } catch { /* audit is best-effort; the Cancelled status itself records the change */ }
        return updated;
    }

    // A Support Worker (or TL) raises a signal to their Team Leader for attention. Creates an
    // escalation targeting a Team Leader on the signal's house (falling back to the RM if no TL is
    // mapped), linked to the signal. The TL then manages it from Escalations.
    async escalateToTeamLeader(pulse_id: string, company_id: string, user_id: string, reason?: string) {
        const p = (await query(
            `SELECT id, house_id, description, related_person, severity::text AS severity FROM governance_pulses WHERE id = $1 AND company_id = $2`,
            [pulse_id, company_id]
        )).rows[0];
        if (!p) throw new Error('Signal not found');

        // Prefer a Team Leader mapped to the signal's house; else any active TL; else the RM.
        const target = (await query(
            `SELECT u.id FROM users u
               LEFT JOIN user_houses uh ON uh.user_id = u.id AND uh.house_id = $2
              WHERE u.company_id = $1 AND u.status = 'active'
                AND u.role = ANY(ARRAY['TEAM_LEADER','REGISTERED_MANAGER'])
              ORDER BY (uh.house_id IS NOT NULL) DESC,
                       CASE u.role WHEN 'TEAM_LEADER' THEN 0 ELSE 1 END
              LIMIT 1`,
            [company_id, p.house_id]
        )).rows[0]?.id;
        if (!target) throw new Error('No Team Leader or Registered Manager is available to escalate to.');

        // Don't raise a second escalation for the same signal.
        const existing = await query(`SELECT id FROM escalations WHERE source_pulse_id = $1 LIMIT 1`, [pulse_id]);
        if (existing.rows[0]) throw new Error('This signal has already been escalated.');

        const priority = /critical/i.test(p.severity) ? 'Critical' : /high/i.test(p.severity) ? 'Urgent' : 'Normal';
        const text = (reason && reason.trim())
            ? reason.trim()
            : `Escalated to Team Leader${p.related_person ? ` (${p.related_person})` : ''}: ${p.description || ''}`.slice(0, 1000);
        await query(
            `INSERT INTO escalations (id, company_id, risk_id, source_pulse_id, house_id, escalated_by, escalated_to, reason, status, lifecycle_status, priority, due_by)
             VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,'Pending','Open',$8, NOW() + INTERVAL '48 hours')`,
            [uuidv4(), company_id, pulse_id, p.house_id, user_id, target, text, priority]
        );
        await eventBus.emitEvent(EVENTS.GOVERNANCE_CONCERN, {
            pulse_id, company_id, user_id: target,
            message: `A signal has been escalated to you for attention.`,
        });
        return { escalated: true };
    }

    // Update a signal's observation note. The edit is APPENDED as a new version (who + when)
    // and becomes the current observation; earlier versions are preserved for the trail.
    // Only the reporter who logged it, or a Registered Manager / admin, may edit.
    async updateNote(pulse_id: string, company_id: string, user_id: string, role: string, note: string) {
        if (!note || !note.trim()) throw new Error('The note cannot be empty.');
        const cur = await query('SELECT created_by, assigned_to FROM governance_pulses WHERE id = $1 AND company_id = $2', [pulse_id, company_id]);
        if (!cur.rows[0]) throw new Error('Signal not found');
        const r = String(role || '').toUpperCase();
        const isPrivileged = ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(r);
        const isOwner = cur.rows[0].created_by === user_id || cur.rows[0].assigned_to === user_id;
        if (!isPrivileged && !isOwner) throw new Error('You can only edit a note you logged.');

        await query(
            `INSERT INTO governance_pulse_notes (pulse_id, company_id, note, edited_by) VALUES ($1, $2, $3, $4)`,
            [pulse_id, company_id, note.trim(), user_id]
        );
        await query(
            `UPDATE governance_pulses SET description = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
            [note.trim(), pulse_id, company_id]
        );
        return pulsesRepo.findById(pulse_id, company_id);
    }

    // Typing-error correction (Nov 2026 brief: "Monitored signals: history access and typing
    // corrections") — a lighter, explicitly-reasoned, append-only pathway for non-substantive
    // text fixes (spelling/punctuation/grammar), distinct from updateNote's free-text rewrite.
    // The original text, corrected text, reason, actor and timestamp are kept together and never
    // overwritten; only `description` can be touched here — a field/person/severity/date change
    // is a substantive amendment and must go through its own existing pathway, not this one.
    async correctTyping(
        pulse_id: string, company_id: string, user_id: string, role: string,
        field: string, corrected_text: string, reason: string,
        expected_updated_at: string | undefined, client_correction_id: string | undefined
    ) {
        const ALLOWED_FIELDS = ['description'];
        if (!ALLOWED_FIELDS.includes(field)) {
            throw new Error('This field cannot be corrected through typing-error correction. Material facts (person, date, severity, category) need the separate amendment pathway.');
        }
        if (!corrected_text || !corrected_text.trim()) throw new Error('The corrected text cannot be empty.');
        if (!reason || !reason.trim()) throw new Error('Give a brief reason for this correction.');

        const cur = (await query(
            `SELECT created_by, assigned_to, description, updated_at FROM governance_pulses WHERE id = $1 AND company_id = $2`,
            [pulse_id, company_id]
        )).rows[0];
        if (!cur) throw new Error('Signal not found');
        const r = String(role || '').toUpperCase();
        const isPrivileged = ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(r);
        const isOwner = cur.created_by === user_id || cur.assigned_to === user_id;
        if (!isPrivileged && !isOwner) throw new Error('You can only correct a signal you logged, or have oversight permission for.');

        // Optimistic concurrency: reject a correction based on a stale view of the signal rather
        // than silently overwriting a change another manager made in between.
        if (expected_updated_at && cur.updated_at && new Date(expected_updated_at).getTime() !== new Date(cur.updated_at).getTime()) {
            const err: any = new Error('This signal has changed since you opened it — reload and reapply your correction.');
            err.statusCode = 409;
            throw err;
        }

        const originalText = String(cur.description || '');
        if (originalText.trim() === corrected_text.trim()) {
            throw new Error('The corrected text is identical to the current text.');
        }

        // Idempotent replay: the SAME client-generated attempt (e.g. retried after a dropped
        // connection) must resolve to the one row it already created, not duplicate it.
        if (client_correction_id) {
            const existing = (await query(
                `SELECT id FROM pulse_typing_corrections WHERE pulse_id = $1 AND client_correction_id = $2`,
                [pulse_id, client_correction_id]
            )).rows[0];
            if (existing) return pulsesRepo.findById(pulse_id, company_id);
        }

        await query(
            `INSERT INTO pulse_typing_corrections (pulse_id, company_id, field, original_text, corrected_text, reason, corrected_by, client_correction_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [pulse_id, company_id, field, originalText, corrected_text.trim(), reason.trim(), user_id, client_correction_id || null]
        );
        await query(
            `UPDATE governance_pulses SET description = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
            [corrected_text.trim(), pulse_id, company_id]
        );
        await query(
            `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, old_values, new_values)
             VALUES ($1, $2, $3, 'SIGNAL_TYPING_CORRECTED', 'governance_pulse', $4, $5, $6)`,
            [uuidv4(), company_id, user_id, pulse_id,
             JSON.stringify({ field, text: originalText }),
             JSON.stringify({ field, text: corrected_text.trim(), reason: reason.trim() })]
        );
        return pulsesRepo.findById(pulse_id, company_id);
    }

    // Substantive amendment to a material fact — incident date/time, severity or category (risk
    // domain). Nov 2026 brief §4: these change what happened/what it means, so they must NEVER go
    // through correctTyping's typing-error pathway. Append-only (pulse_amendments, migration 207):
    // original value, new value, reason, actor and timestamp are kept together; the earlier
    // signed-off decision is untouched. Flags the service's RM so evidence affecting an open
    // decision is seen, and nudges a trajectory recalculation if the signal belongs to an active
    // pattern/risk whose trajectory depends on severity/domain — without creating a duplicate
    // incident or assuming a closed risk must reopen.
    async amendSignal(
        pulse_id: string, company_id: string, user_id: string, role: string,
        field: 'entry_date' | 'entry_time' | 'severity' | 'risk_domain', newValue: string, reason: string
    ) {
        const r = String(role || '').toUpperCase();
        if (!['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'].includes(r)) {
            throw new Error('Only oversight roles can amend a material fact on a signal.');
        }
        if (!reason || !reason.trim()) throw new Error('Give a clear reason for this amendment — this is a material-fact change, not a typing fix.');

        const cur = (await query(
            `SELECT entry_date, entry_time, severity::text AS severity, risk_domain, house_id FROM governance_pulses WHERE id = $1 AND company_id = $2`,
            [pulse_id, company_id]
        )).rows[0];
        if (!cur) throw new Error('Signal not found');

        let originalText: string; let column: string; let param: any;
        if (field === 'entry_date') {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(newValue)) throw new Error('Enter a valid date (YYYY-MM-DD).');
            originalText = new Date(cur.entry_date).toISOString().slice(0, 10);
            column = 'entry_date'; param = newValue;
        } else if (field === 'entry_time') {
            if (!/^\d{2}:\d{2}(:\d{2})?$/.test(newValue)) throw new Error('Enter a valid time (HH:MM).');
            originalText = String(cur.entry_time).slice(0, 5);
            column = 'entry_time'; param = newValue;
        } else if (field === 'severity') {
            if (!['Low', 'Moderate', 'High', 'Critical'].includes(newValue)) throw new Error('Invalid severity.');
            originalText = cur.severity;
            column = `severity`; param = newValue;
        } else if (field === 'risk_domain') {
            if (!newValue.trim()) throw new Error('Enter a category.');
            originalText = Array.isArray(cur.risk_domain) ? cur.risk_domain.join(', ') : String(cur.risk_domain || '');
            column = 'risk_domain'; param = [newValue.trim()];
        } else {
            throw new Error('Unsupported field for amendment.');
        }
        if (originalText === (Array.isArray(param) ? param.join(', ') : param)) {
            throw new Error('The new value is identical to the current value.');
        }

        const castSuffix = field === 'severity' ? '::severity_level' : field === 'risk_domain' ? '::text[]' : '';
        await query(
            `UPDATE governance_pulses SET ${column} = $1${castSuffix}, updated_at = NOW() WHERE id = $2 AND company_id = $3`,
            [param, pulse_id, company_id]
        );
        await query(
            `INSERT INTO pulse_amendments (pulse_id, company_id, field, original_value, new_value, reason, amended_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [pulse_id, company_id, field, originalText, Array.isArray(param) ? param.join(', ') : param, reason.trim(), user_id]
        );
        await query(
            `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, old_values, new_values)
             VALUES ($1, $2, $3, 'SIGNAL_AMENDED', 'governance_pulse', $4, $5, $6)`,
            [uuidv4(), company_id, user_id, pulse_id,
             JSON.stringify({ field, value: originalText }),
             JSON.stringify({ field, value: Array.isArray(param) ? param.join(', ') : param, reason: reason.trim() })]
        );

        // Flag the service's RM — this evidence may affect an open decision they own. Best-effort:
        // the amendment itself is already committed, so a notification failure must not read as if
        // nothing was saved.
        try {
            const rm = (await query(`SELECT COALESCE(primary_rm_id, manager_id) AS id FROM houses WHERE id = $1`, [cur.house_id])).rows[0];
            if (rm?.id) {
                const { notificationsService } = await import('./notifications.service');
                await notificationsService.create({
                    company_id, user_id: rm.id, type: 'SIGNAL_AMENDED',
                    title: 'A signal you reviewed has an amended material fact',
                    body: `${field.replace(/_/g, ' ')} changed from "${originalText}" to "${Array.isArray(param) ? param.join(', ') : param}" — ${reason.trim()}`,
                    link: `/signals/${pulse_id}`,
                });
            }
        } catch (err) { logger.warn('Failed to notify RM of signal amendment', err); }

        // Recalculate: if this signal belongs to an active pattern, nudge its trajectory to
        // recompute against the corrected evidence — reuses the existing trajectory service rather
        // than inventing a new calculation, and never reopens a closed risk by itself.
        if (field === 'severity' || field === 'risk_domain') {
            try {
                const clusters = (await query(
                    `SELECT DISTINCT sc.id FROM risk_signal_links rsl
                       JOIN signal_clusters sc ON sc.id = rsl.cluster_id
                      WHERE rsl.pulse_entry_id = $1 AND sc.cluster_status NOT IN ('Dismissed','Resolved')`,
                    [pulse_id]
                )).rows;
                if (clusters.length) {
                    const { trajectoryForCluster } = await import('./trajectory.service');
                    for (const c of clusters) {
                        const tr = await trajectoryForCluster(c.id);
                        await query(`UPDATE signal_clusters SET trajectory = $1, updated_at = NOW() WHERE id = $2`, [tr.direction, c.id]);
                    }
                }
            } catch (err) { logger.warn('Failed to recalculate trajectory after signal amendment', err); }
        }

        return pulsesRepo.findById(pulse_id, company_id);
    }

    // Set or change the person a signal concerns — e.g. when it was recorded without a name, or
    // the wrong person was selected. Same permission as editing the note (owner or privileged).
    // The person must be a service user AT the signal's service; passing null clears the person.
    async updatePerson(pulse_id: string, company_id: string, user_id: string, role: string, service_user_id: string | null) {
        const cur = await query(
            `SELECT created_by, assigned_to, house_id, service_user_id, related_person, signal_type, risk_domain, governance_domain
               FROM governance_pulses WHERE id = $1 AND company_id = $2`,
            [pulse_id, company_id]
        );
        if (!cur.rows[0]) throw new Error('Signal not found');
        const r = String(role || '').toUpperCase();
        const isPrivileged = ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(r);
        const isOwner = cur.rows[0].created_by === user_id || cur.rows[0].assigned_to === user_id;
        if (!isPrivileged && !isOwner) throw new Error('You can only edit a signal you logged.');

        let suId: string | null = null;
        let name: string | null = null;
        if (service_user_id) {
            const su = await query('SELECT id, display_name FROM service_users WHERE id = $1 AND house_id = $2 AND is_active = true', [service_user_id, cur.rows[0].house_id]);
            if (!su.rows[0]) throw new Error('That person is not an active service user at this service.');
            suId = su.rows[0].id;
            name = su.rows[0].display_name;
        }
        await query(
            `UPDATE governance_pulses SET service_user_id = $1, related_person = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
            [suId, name, pulse_id, company_id]
        );
        await query(
            `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, old_values, new_values)
             VALUES ($1, $2, $3, 'SIGNAL_PERSON_UPDATED', 'governance_pulse', $4, $5, $6)`,
            [uuidv4(), company_id, user_id, pulse_id,
             JSON.stringify({ service_user_id: cur.rows[0].service_user_id, related_person: cur.rows[0].related_person }),
             JSON.stringify({ service_user_id: suId, related_person: name })]
        );

        // Duplication fix (13 Dec 2026, user-reported "Matt"/"Matthew" split pattern): pattern
        // detection only ever reads service_user_id at the moment a signal is first evaluated
        // (pattern.worker.ts's person-scope lens is keyed strictly on service_user_id, never
        // free-text name matching). Linking a mistyped/misspelled signal to the correct service
        // user here used to just rename the row — the signal stayed stuck in whatever cluster it
        // was first evaluated into (typically the service-wide lens, since it had no
        // service_user_id yet), while every later correctly-tagged signal for the same person
        // built up a SEPARATE person-scope cluster. Two clusters for one person is exactly the
        // "duplicate pattern" a reviewer sees. Re-queuing evaluation after a person correction
        // lets this signal also land in the right person-scope cluster going forward; linking is
        // idempotent (ON CONFLICT DO NOTHING on risk_signal_links/signal_clusters), so this is
        // safe even if the pulse was already evaluated.
        if (suId && suId !== cur.rows[0].service_user_id && cur.rows[0].signal_type !== 'Positive signal') {
            const patternDomains = Array.isArray(cur.rows[0].risk_domain) && cur.rows[0].risk_domain.length > 0
                ? cur.rows[0].risk_domain
                : (cur.rows[0].governance_domain ? [cur.rows[0].governance_domain] : []);
            try {
                await patternQueue.add('pattern:check', {
                    pulse_id, company_id, house_id: cur.rows[0].house_id,
                    risk_domain: patternDomains, related_person: name, service_user_id: suId,
                }, { jobId: `person-correction:${pulse_id}:${suId}` });
            } catch (err) {
                logger.error(`Failed to queue re-evaluation after person correction for pulse ${pulse_id}`, err);
            }
        }
        return pulsesRepo.findById(pulse_id, company_id);
    }

    // Reassign a signal to a different Team Leader (deliberate human allocation).
    // Validates the target is an active staff member in the same company, logs the
    // change, and notifies the new owner.
    async reassignSignal(pulse_id: string, company_id: string, new_assignee: string, acting_user_id: string) {
        if (!new_assignee) throw new Error('A target user (assigned_to) is required');
        const target = await query(
            `SELECT id, role FROM users WHERE id = $1 AND company_id = $2 AND status = 'active'`,
            [new_assignee, company_id]
        );
        if (!target.rows[0]) throw new Error('Target user not found in this organisation');

        const updated = await pulsesRepo.reassign(pulse_id, company_id, new_assignee, acting_user_id);
        if (!updated) throw new Error('Signal not found');

        await query(
            `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, new_values)
             VALUES ($1, $2, $3, 'SIGNAL_REALLOCATED', 'governance_pulse', $4, $5)`,
            [uuidv4(), company_id, acting_user_id, pulse_id, JSON.stringify({ assigned_to: new_assignee })]
        );

        try {
            const { notificationsService } = await import('./notifications.service');
            await notificationsService.create({
                company_id, user_id: new_assignee, type: 'signal_allocated',
                title: 'Signal allocated to you',
                body: 'A signal has been allocated to you for follow-up.',
                link: `/signals/${pulse_id}`, metadata: { pulse_id },
            });
        } catch (err) {
            logger.error('Failed to notify new signal assignee', err);
        }

        return updated;
    }

    async linkToRisk(pulse_id: string, company_id: string, user_id: string, risk_id: string, note?: string) {
        return pulsesRepo.linkRisk(pulse_id, risk_id, user_id, note);
    }

    async getDashboardFeed(company_id: string, house_ids: string[]) {
        // Single source of truth for the promotion gate (≥ this many signals, or one
        // Critical). Exposed in the payload so the board's meter and the backend agree.
        // SSOT: shared constant (config/governance.constants).
        if (house_ids.length === 0) return { highPriority: [], pattern_signals: [], risk_candidates: [], actions: [], promotion_threshold: PROMOTION_THRESHOLD, open_escalations: 0 };

        // 1. High Priority Signals: severity=High/Critical or escalation!=None, last 48h.
        // Once a signal is Linked (promoted to a risk), Closed, or Reviewed (triaged and not
        // promoted) it has been dealt with — it drops off the live board instead of looping.
        const highPriority = await pulsesRepo.findAll(company_id, {
            house_id: house_ids,
            start_date: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString().split('T')[0],
            severity: ['High', 'Critical'],
            exclude_review_status: ['Linked', 'Closed', 'Reviewed', 'Monitoring']
        });

        // 2. Pattern Signals: Active clusters (Emerging, Confirmed, Escalated).
        // has_critical lets the gate open on a single Critical signal without waiting
        // for the cluster to reach the threshold (matching the promote rule).
        const placeholderIds = house_ids.map((_, i) => `$${i + 2}`).join(', ');
        const patternSignals = await query(
            `SELECT sc.*, h.name as house_name,
                    COALESCE(pf.qualifying_count,sc.signal_count) AS qualifying_count,
                    COALESCE(pf.historical_evidence_count,sc.signal_count) AS historical_evidence_count,
                    pf.threshold AS configured_threshold, pf.window_days, pf.formation_basis,
                    EXISTS (
                      SELECT 1 FROM governance_pulses gp
                       WHERE gp.house_id = sc.house_id AND gp.company_id = sc.company_id
                         AND gp.severity = 'Critical'
                         AND (sc.risk_domain = ANY(gp.risk_domain) OR sc.risk_domain = gp.governance_domain)
                         AND gp.entry_date BETWEEN sc.first_signal_date AND sc.last_signal_date
                    ) AS has_critical
             FROM canonical_pattern_state_v sc
             JOIN canonical_house_state_v h ON h.id = sc.house_id AND h.is_active
             LEFT JOIN canonical_pattern_formation_v pf ON pf.cluster_id=sc.id
             WHERE sc.company_id = $1 AND sc.house_id IN (${placeholderIds})
             AND sc.is_active
             ORDER BY sc.last_signal_date DESC`,
            [company_id, ...house_ids]
        );

        // 3. Risk Candidates: clusters at/over threshold OR carrying a Critical, not yet promoted.
        const riskCandidates = patternSignals.rows.filter((c: any) => (c.qualifying_count >= (Number(c.configured_threshold) || PROMOTION_THRESHOLD) || c.has_critical) && !c.linked_risk_id);

        // Open escalations across these houses (for the shape-of-day strip).
        let openEscalations = 0;
        try {
            const escRes = await query(
                `SELECT COUNT(*)::int AS n FROM canonical_escalation_state_v e
                  LEFT JOIN risks er ON er.id=e.risk_id AND er.company_id=e.company_id
                  WHERE e.company_id = $1 AND COALESCE(e.house_id,er.house_id) IN (${placeholderIds})
                    AND e.is_open`,
                [company_id, ...house_ids]
            );
            openEscalations = escRes.rows[0]?.n || 0;
        } catch { openEscalations = 0; }

        // 4. All open actions for the selected services.  The client derives the
        // due/overdue subset from this same canonical collection; returning only
        // late work made the "Open actions" total factually incorrect.
        const actions = await query(
            `SELECT ra.*, h.name as house_name, r.title as risk_title,
                    (au.first_name || ' ' || au.last_name) AS assigned_to_name
             FROM canonical_action_state_v ra
             LEFT JOIN canonical_risk_state_v r ON r.id = ra.risk_id AND r.company_id=ra.company_id
             LEFT JOIN canonical_house_state_v h ON h.id = COALESCE(ra.house_id, r.house_id) AND h.is_active
             LEFT JOIN users au ON au.id = ra.assigned_to
             WHERE ra.company_id = $1 AND ra.is_open
             AND COALESCE(ra.house_id, r.house_id) IN (${placeholderIds})
             ORDER BY ra.due_date ASC NULLS LAST, ra.created_at ASC`,
            [company_id, ...house_ids]
        );

        return {
            highPriority,
            pattern_signals: patternSignals.rows,
            risk_candidates: riskCandidates,
            actions: actions.rows,
            promotion_threshold: PROMOTION_THRESHOLD,
            open_escalations: openEscalations
        };
    }
}

export const pulseService = new PulseService();
