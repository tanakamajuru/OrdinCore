import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';
import { OTHER_SIGNAL_LABEL } from '../config/signalLibrary.constants';

export interface PulseDto {
    scope?: string;                // SERVICE (default) or ORGANISATION -- 29 Dec 2026 brief
    house_id?: string;
    service_id?: string;          // simplified form alias for house_id
    entry_date?: string;
    entry_time?: string;
    occurred_at?: string;         // simplified form: ISO datetime
    related_person?: string;
    client_id?: string;           // simplified form alias for related_person
    service_user_id?: string;     // controlled service-user identifier (preferred over free text)
    signal_type?: string;
    category?: string;            // simplified form: single theme -> risk_domain[0]
    governance_domain?: string;   // 12-domain clustering key (Supported Living / Domiciliary)
    signal_label?: string;        // specific signal chosen within the domain
    suggested_signal_label?: string; // proposed reusable label when virtual Other is selected
    risk_domain?: string[];
    description: string;
    immediate_action?: string;
    severity?: string;
    requires_immediate_action?: boolean;
    client_submission_id?: string;
    has_happened_before?: string;
    pattern_concern?: string;
    escalation_required?: string;
    evidence_url?: string;
    medication_error_type?: string;
}

// Resolve the default Team Leader a freshly captured signal should be allocated to.
// 1. If the creator is a TL for this house, keep ownership with them.
// 2. Otherwise the house's designated Team Leader (user_houses.role_in_house preferred).
// 3. Otherwise the house manager (houses.manager_id).
// 4. Otherwise null — surfaces in the UI as "Allocate to a Team Leader" (never silently ownerless).
async function resolveDefaultAssignee(house_id: string, created_by: string): Promise<string | null> {
    if (!house_id) return null;
    const isTL = await query(
        `SELECT 1 FROM user_houses uh JOIN users u ON u.id = uh.user_id
          WHERE uh.user_id = $1 AND uh.house_id = $2 AND u.role = 'TEAM_LEADER'`,
        [created_by, house_id]
    );
    if (isTL.rows.length) return created_by;

    const tl = await query(
        `SELECT uh.user_id FROM user_houses uh JOIN users u ON u.id = uh.user_id
          WHERE uh.house_id = $1 AND u.role = 'TEAM_LEADER' AND u.status = 'active'
          ORDER BY (uh.role_in_house = 'team_leader') DESC LIMIT 1`,
        [house_id]
    );
    if (tl.rows[0]) return tl.rows[0].user_id;

    const mgr = await query(`SELECT manager_id FROM houses WHERE id = $1`, [house_id]);
    const managerId = mgr.rows[0]?.manager_id || null;
    if (!managerId) return null;
    // Guard: only return the manager if they still exist as an active user. A stale
    // manager_id (deleted/disabled user) would otherwise cause an assigned_to
    // foreign-key violation and block signal capture entirely.
    const mgrValid = await query(`SELECT 1 FROM users WHERE id = $1 AND status = 'active'`, [managerId]);
    return mgrValid.rows.length ? managerId : null;
}

export const pulsesRepo = {
    async create(company_id: string, user_id: string, dto: PulseDto) {
        if (dto.client_submission_id) {
            const existing = await query('SELECT * FROM governance_pulses WHERE company_id = $1 AND client_submission_id = $2 LIMIT 1', [company_id, dto.client_submission_id]);
            if (existing.rows[0]) return existing.rows[0];
        }
        const id = uuidv4();

        // Organisation-wide signals (29 Dec 2026 brief): "not a physical service or client
        // record" -- no house, no mandatory client/service-user linkage. scope_house_check on the
        // table enforces house_id IS NULL for ORGANISATION at the DB layer too.
        const scope = String(dto.scope || '').toUpperCase() === 'ORGANISATION' ? 'ORGANISATION' : 'SERVICE';
        // Normalise the simplified signal payload (spec module 1) into the
        // underlying governance_pulses shape. Legacy fields are now nullable.
        const houseId = scope === 'ORGANISATION' ? null : (dto.house_id || dto.service_id);
        const occurred = dto.occurred_at ? new Date(dto.occurred_at) : null;
        const entryDate = dto.entry_date || (occurred ? occurred.toISOString().split('T')[0] : new Date().toISOString().split('T')[0]);
        const entryTime = dto.entry_time || (occurred ? occurred.toTimeString().slice(0, 8) : new Date().toTimeString().slice(0, 8));
        // The 12-domain governance clustering key. Prefer the explicit governance_domain,
        // fall back to legacy category. Clustering groups signals by this value, so it
        // also drives risk_domain.
        const requestedDomain = dto.governance_domain || dto.category || dto.risk_domain?.[0] || null;
        if (scope === 'SERVICE' && !houseId) throw new Error('A service is required.');
        if (!requestedDomain) throw new Error('A governance theme is required.');
        // The taxonomy (governance_domains/signal_library) is sector-keyed, not company-keyed, and
        // an organisation-wide signal has no single house to read a sector from. Match against any
        // sector actually used by one of this company's houses instead of one specific house's.
        const canonical = houseId
            ? await query(
                `SELECT gd.name FROM governance_domains gd JOIN houses h ON h.sector=gd.sector
                  WHERE h.id=$1 AND h.company_id=$2 AND gd.is_active=true AND LOWER(gd.name)=LOWER($3)
                  LIMIT 1`, [houseId, company_id, String(requestedDomain).trim()]
              )
            : await query(
                `SELECT gd.name FROM governance_domains gd
                  WHERE gd.is_active=true AND LOWER(gd.name)=LOWER($2)
                    AND gd.sector IN (SELECT DISTINCT sector FROM houses WHERE company_id=$1)
                  LIMIT 1`, [company_id, String(requestedDomain).trim()]
              );
        if (!canonical.rows[0]) throw new Error('Select an active governance theme from the service signal library.');
        const governanceDomain = canonical.rows[0].name;
        const requestedLabel = String(dto.signal_label || '').trim();
        // User-reported (15 Dec 2026): "Area of progress" (signal_type='Positive signal') has no
        // signal-library picker in the UI — SignalCaptureForm.tsx's isValid deliberately doesn't
        // require signal_label for a positive entry (there's no adverse signal to name), but this
        // repo unconditionally demanded one, so every positive submission was rejected with
        // "Select a signal within the governance theme." Positive signals fall back to the
        // governance theme itself as the label; only a Concern/adverse signal still requires a
        // genuine library pick.
        const isPositiveSignal = dto.signal_type === 'Positive signal';
        if(isPositiveSignal && (dto.requires_immediate_action || /safeguard/i.test(governanceDomain)
            || (requestedLabel)
            || (dto.severity && String(dto.severity)!=='Unrated')
            || (dto.escalation_required && !/^(none|no escalation)$/i.test(String(dto.escalation_required))))) {
            throw new Error('Record a concern through its own route. Positive progress cannot carry an adverse label, severity or urgent flag.');
        }
        if (!requestedLabel && !isPositiveSignal) throw new Error('Select a signal within the governance theme.');
        let signalLabel = requestedLabel || governanceDomain;
        if (requestedLabel && requestedLabel !== OTHER_SIGNAL_LABEL) {
            const canonicalLabel = houseId
                ? await query(
                    `SELECT sl.signal_label FROM signal_library sl JOIN houses h ON h.sector=sl.sector
                      WHERE h.id=$1 AND h.company_id=$2 AND sl.domain_name=$3
                        AND sl.is_active=true AND LOWER(sl.signal_label)=LOWER($4)
                      LIMIT 1`,
                    [houseId, company_id, governanceDomain, requestedLabel]
                  )
                : await query(
                    `SELECT sl.signal_label FROM signal_library sl
                      WHERE sl.domain_name=$2 AND sl.is_active=true AND LOWER(sl.signal_label)=LOWER($3)
                        AND sl.sector IN (SELECT DISTINCT sector FROM houses WHERE company_id=$1)
                      LIMIT 1`,
                    [company_id, governanceDomain, requestedLabel]
                  );
            if (!canonicalLabel.rows[0]) throw new Error('Select an active signal from the service signal library, or use Other.');
            signalLabel = canonicalLabel.rows[0].signal_label;
        } else if (requestedLabel === OTHER_SIGNAL_LABEL) {
            const proposal = String(dto.suggested_signal_label || '').trim();
            if (!proposal || proposal.length > 120)
                throw new Error('When using Other, suggest a short reusable signal label (up to 120 characters).');
        }
        // One canonical primary theme per signal prevents one event being counted into
        // several unrelated patterns. Specific meaning remains in signal_label.
        const riskDomain = [governanceDomain];
        // signal_type is a constrained enum; the free-text category lives in
        // risk_domain. Never put the category into signal_type.
        const signalType = dto.signal_type || 'Concern';
        let relatedPerson = dto.related_person || dto.client_id || null;

        // Controlled person attribution: store the service-user's system identifier, not just a
        // typed name. If a service_user_id was selected, keep the readable name in sync; if only a
        // name was typed (legacy/free text), resolve it to a known service user for this house.
        let serviceUserId = dto.service_user_id || null;
        if (houseId) {
            if (serviceUserId) {
                const su = await query(`SELECT display_name FROM service_users WHERE id = $1 AND house_id = $2`, [serviceUserId, houseId]);
                if (su.rows[0]) relatedPerson = su.rows[0].display_name;
                else serviceUserId = null; // id didn't belong to this house — drop it rather than store a bad link
            } else if (relatedPerson) {
                const su = await query(`SELECT id FROM service_users WHERE house_id = $1 AND LOWER(display_name) = LOWER($2) AND is_active = true LIMIT 1`, [houseId, relatedPerson.trim()]);
                serviceUserId = su.rows[0]?.id || null;
            }
        }

        // Auto-allocate the signal to the house's responsible Team Leader on capture.
        const assignedTo = houseId ? await resolveDefaultAssignee(houseId, user_id) : null;

        const result = await query(
            `INSERT INTO governance_pulses (
                id, company_id, house_id, created_by, entry_date, entry_time, related_person,
                signal_type, risk_domain, governance_domain, signal_label, description, immediate_action, severity,
                has_happened_before, pattern_concern, escalation_required, evidence_url, review_status, medication_error_type,
                assigned_to, assigned_at, assigned_by, allocation_is_auto, service_user_id, requires_immediate_action, client_submission_id, scope
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'New', $19,
                $20, ${'CASE WHEN $20::uuid IS NULL THEN NULL ELSE NOW() END'}, $21, TRUE, $22, $23, $24, $25)
            RETURNING *`,
            [
                id, company_id, houseId, user_id, entryDate, entryTime, relatedPerson,
                signalType, riskDomain, governanceDomain, signalLabel, dto.description, dto.immediate_action || null, dto.severity || 'Unrated',
                dto.has_happened_before || null, dto.pattern_concern || null, dto.escalation_required || null, dto.evidence_url || null,
                dto.medication_error_type || null,
                assignedTo, assignedTo ? user_id : null, serviceUserId, !!dto.requires_immediate_action, dto.client_submission_id || null, scope
            ]
        );
        return result.rows[0];
    },

    // Reassign a signal to a different Team Leader. Flips allocation_is_auto=false
    // (now a deliberate human choice). The caller logs + notifies the new owner.
    async reassign(pulse_id: string, company_id: string, new_assignee: string, acting_user_id: string) {
        const result = await query(
            `UPDATE governance_pulses
                SET assigned_to = $1, assigned_at = NOW(), assigned_by = $2,
                    allocation_is_auto = false, updated_at = NOW()
              WHERE id = $3 AND company_id = $4
              RETURNING *`,
            [new_assignee, acting_user_id, pulse_id, company_id]
        );
        return result.rows[0] || null;
    },

    async findAll(company_id: string, filters: any = {}, limit = 50, offset = 0) {
        // Auto-generated scheduled-pulse placeholders are reminders, not recorded signals — never
        // list them as signals (they flooded the mobile signal queue and web lists).
        const conditions: string[] = ['gp.company_id = $1', "COALESCE(gp.description,'') <> 'Scheduled Governance Pulse'"];
        const params: unknown[] = [company_id];
        let idx = 2;

        if (filters.house_id) { 
            conditions.push(Array.isArray(filters.house_id) ? `gp.house_id = ANY($${idx++}::uuid[])` : `gp.house_id = $${idx++}`); 
            params.push(filters.house_id); 
        }
        if (filters.review_status) {
            conditions.push(Array.isArray(filters.review_status) ? `gp.review_status = ANY($${idx++}::review_status[])` : `gp.review_status = $${idx++}`);
            params.push(filters.review_status);
        }
        // Exclude terminal / already-decided states so a signal that has been linked to a
        // risk, closed, or reviewed-and-not-promoted stops re-appearing on the live queues.
        // NULL-safe: a NULL review_status is treated as still-active. (Signal-flow closure.)
        if (filters.exclude_review_status) {
            const arr = Array.isArray(filters.exclude_review_status) ? filters.exclude_review_status : [filters.exclude_review_status];
            conditions.push(`(gp.review_status IS NULL OR gp.review_status <> ALL($${idx++}::review_status[]))`);
            params.push(arr);
        }
        if (filters.severity) {
            let severityValues = filters.severity;
            if (typeof severityValues === 'string' && severityValues.includes(',')) {
                severityValues = severityValues.split(',');
            }
            conditions.push(Array.isArray(severityValues) ? `gp.severity = ANY($${idx++}::severity_level[])` : `gp.severity = $${idx++}`); 
            params.push(severityValues); 
        }
        if (filters.start_date) { conditions.push(`gp.entry_date >= $${idx++}`); params.push(filters.start_date); }
        if (filters.end_date) { conditions.push(`gp.entry_date <= $${idx++}`); params.push(filters.end_date); }
        if (filters.created_by) { conditions.push(`gp.created_by = $${idx++}`); params.push(filters.created_by); }
        if (filters.assigned_to) { conditions.push(`gp.assigned_to = $${idx++}`); params.push(filters.assigned_to); }

        const where = conditions.join(' AND ');
        const result = await query(
            `SELECT gp.*, h.sector AS review_sector, gp.review_status as status, (gp.entry_date + gp.entry_time) as pulse_date, h.name as house_name,
                    u.first_name || ' ' || u.last_name as created_by_name,
                    au.first_name || ' ' || au.last_name as assigned_to_name,
                    ru.first_name || ' ' || ru.last_name as reviewed_by_name,
                    -- Return entry_date as a plain calendar-date string (overrides the DATE from
                    -- gp.*, which node-pg hands back as a JS Date at server-local midnight). Serialised
                    -- to JSON that Date becomes a UTC timestamp and, in any positive-offset zone (e.g.
                    -- BST), slices back to the PREVIOUS day — which was dropping same-day signals from
                    -- the daily decision panel and the Team Brief. As text it is timezone-proof.
                    to_char(gp.entry_date, 'YYYY-MM-DD') as entry_date
             FROM governance_pulses gp
             LEFT JOIN houses h ON h.id = gp.house_id
             JOIN users u ON u.id = gp.created_by
             LEFT JOIN users au ON au.id = gp.assigned_to
             LEFT JOIN users ru ON ru.id = gp.reviewed_by
             WHERE ${where}
             ORDER BY gp.entry_date DESC, gp.entry_time DESC, gp.id DESC
             LIMIT ${limit} OFFSET ${offset}`,
            params
        );
        return result.rows;
    },

    async findById(id: string, company_id: string) {
        const result = await query(
            `SELECT gp.*, (gp.entry_date + gp.entry_time) as pulse_date, h.name as house_name, u.first_name || ' ' || u.last_name as created_by_name,
                    rb.first_name || ' ' || rb.last_name as reviewed_by_name,
                    au.first_name || ' ' || au.last_name as assigned_to_name,
                    -- Whether this concern has ACTUALLY happened before: earlier signals for the
                    -- same person on an overlapping risk domain. Lets the UI show the truth from
                    -- history, not only the reporter's manual yes/no answer.
                    (SELECT COUNT(*) FROM governance_pulses p2
                       WHERE p2.company_id = gp.company_id
                         AND p2.id <> gp.id
                         AND gp.related_person IS NOT NULL
                         AND COALESCE(p2.related_person,'') = COALESCE(gp.related_person,'')
                         AND p2.risk_domain && gp.risk_domain
                         AND COALESCE(p2.created_at, p2.entry_date::timestamptz) < COALESCE(gp.created_at, gp.entry_date::timestamptz)
                    )::int AS prior_occurrences,
                    -- The forming pattern (cluster) this signal belongs to, if any — lets the UI
                    -- show the real pattern concern rather than only the reporter's yes/no.
                    (SELECT c.signal_count FROM risk_signal_links rsl JOIN signal_clusters c ON c.id = rsl.cluster_id
                       WHERE rsl.pulse_entry_id = gp.id ORDER BY c.signal_count DESC NULLS LAST LIMIT 1)::int AS cluster_signal_count,
                    (SELECT c.cluster_label FROM risk_signal_links rsl JOIN signal_clusters c ON c.id = rsl.cluster_id
                       WHERE rsl.pulse_entry_id = gp.id ORDER BY c.signal_count DESC NULLS LAST LIMIT 1) AS cluster_label,
                    -- If the pattern this signal belongs to has ALREADY been promoted, the signal is
                    -- evidence on a live risk, not a pattern still awaiting a decision. Surface the risk
                    -- id so the UI says "already a registered risk — view it" instead of "part of a
                    -- 6-signal pattern" (which wrongly implies it still needs promoting).
                    (SELECT c.linked_risk_id FROM risk_signal_links rsl JOIN signal_clusters c ON c.id = rsl.cluster_id
                       WHERE rsl.pulse_entry_id = gp.id AND c.linked_risk_id IS NOT NULL LIMIT 1) AS cluster_promoted_risk_id
             FROM governance_pulses gp
             LEFT JOIN houses h ON h.id = gp.house_id
             LEFT JOIN users u ON u.id = gp.created_by
             LEFT JOIN users rb ON rb.id = gp.reviewed_by
             LEFT JOIN users au ON au.id = gp.assigned_to
             WHERE gp.id = $1 AND gp.company_id = $2`,
            [id, company_id]
        );
        const pulse = result.rows[0] || null;
        if (pulse) {
            // Full version trail for the observation note (newest first), each attributed.
            const notes = await query(
                `SELECT n.id, n.note, n.created_at,
                        COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Unknown') AS edited_by_name
                   FROM governance_pulse_notes n LEFT JOIN users u ON u.id = n.edited_by
                  WHERE n.pulse_id = $1 ORDER BY n.created_at DESC`,
                [id]
            );
            pulse.note_versions = notes.rows;

            // Typing-error correction trail (newest first) — distinct from the note-edit versions
            // above: these are reasoned, explicitly-flagged non-substantive fixes (migration 205).
            const corrections = await query(
                `SELECT c.id, c.field, c.original_text, c.corrected_text, c.reason, c.created_at,
                        COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Unknown') AS corrected_by_name
                   FROM pulse_typing_corrections c LEFT JOIN users u ON u.id = c.corrected_by
                  WHERE c.pulse_id = $1 ORDER BY c.created_at DESC`,
                [id]
            );
            pulse.typing_corrections = corrections.rows;

            // Substantive-amendment trail (newest first) — material-fact changes (date/time/
            // severity/category), distinct from both note_versions and typing_corrections above.
            const amendments = await query(
                `SELECT a.id, a.field, a.original_value, a.new_value, a.reason, a.created_at,
                        COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Unknown') AS amended_by_name
                   FROM pulse_amendments a LEFT JOIN users u ON u.id = a.amended_by
                  WHERE a.pulse_id = $1 ORDER BY a.created_at DESC`,
                [id]
            );
            pulse.amendments = amendments.rows;
        }
        return pulse;
    },

    async updateReview(id: string, company_id: string, user_id: string, data: any) {
        const allowed = ['severity', 'escalation_required', 'review_status'];
        const updates: string[] = ['reviewed_by = $3', 'reviewed_at = NOW()'];
        const values: unknown[] = [id, company_id, user_id];
        let idx = 4;

        for (const key of allowed) {
            if (key in data) {
                updates.push(`${key} = $${idx++}`);
                values.push(data[key]);
            }
        }

        const result = await query(
            `UPDATE governance_pulses SET ${updates.join(', ')} 
             WHERE id = $1 AND company_id = $2 
             RETURNING *`,
            values
        );
        return result.rows[0];
    },

    async linkRisk(pulse_id: string, risk_id: string, user_id: string, note?: string) {
        const id = uuidv4();
        await query(
            `INSERT INTO risk_signal_links (id, risk_id, pulse_entry_id, linked_by, link_note)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, risk_id, pulse_id, user_id, note || null]
        );
        // Also update pulse status to 'Linked'
        await query(
            `UPDATE governance_pulses SET review_status = 'Linked' WHERE id = $1`,
            [pulse_id]
        );
        return { id };
    }
};
