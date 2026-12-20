import { Worker, Job, Queue } from 'bullmq';
import { redisConnection } from '../config/redis';
import { query } from '../config/database';
import { notificationsService } from '../services/notifications.service';
import { thresholdEventsRepo } from '../repositories/thresholdEvents.repo';
import { runImmediateDetection } from './immediateDetection';
import { trajectoryForCluster, trajectoryForRisk } from '../services/trajectory.service';
import logger from '../utils/logger';

// Cross-service detection uses this rule slot (rules 8–10 are descoped for the pilot).
const CROSS_SERVICE_RULE_NUMBER = 11;
const PATTERN_COHERENCE_V3 = process.env.PATTERN_COHERENCE_V3 !== 'false';

// Evidence-eligibility correction (17 Oct 2026 findings, P1 "count distinct genuine pulse IDs in
// formation"): a reminder row or a signal marked DUPLICATE/ENTERED_IN_ERROR/DISPROVED must not
// form or strengthen a pattern, trigger cross-service detection, or materialise as risk evidence.
// PENDING_VALIDATION still qualifies (it must not silently disappear). Applied additively to the
// existing evidence-selection queries below — the domain/theme-matching logic itself (risk_domain
// vs governance_domain) is a separate, larger change deferred to its own pass.
const QUALIFYING_PULSE = `COALESCE(gp.description,'') <> 'Scheduled Governance Pulse' AND gp.validity_status IN ('VALID','PENDING_VALIDATION')`;

// "Other" and missing labels are deliberately unique. They remain visible in the
// parent domain theme but cannot manufacture a coherent pattern merely by sharing
// a broad domain. Set PATTERN_COHERENCE_V3=false for an immediate code rollback.
function coherentSignals<T extends { id: string; signal_label?: string | null }>(signals: T[]): T[] {
    if (!PATTERN_COHERENCE_V3) return signals;
    const groups = new Map<string, T[]>();
    for (const signal of signals) {
        const raw = String(signal.signal_label || '').trim();
        const key = !raw || raw.toLowerCase() === 'other'
            ? `__unclassified__:${signal.id}`
            : raw.toLowerCase();
        groups.set(key, [...(groups.get(key) || []), signal]);
    }
    return [...groups.entries()]
        .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0]?.[1] || [];
}

function preserveLifecycle(existing: string | undefined, proposed: string): string {
    const rank: Record<string, number> = { Emerging: 1, Confirmed: 2, Escalated: 3 };
    if (!existing || !(existing in rank)) return proposed;
    return rank[existing] > (rank[proposed] || 0) ? existing : proposed;
}

// Recovery cap: after this many failed attempts, stop auto-retrying and leave the signal as FAILED
// for a human to see (surfaced to the RM via guidedWork.service.ts) rather than retrying forever.
const MAX_EVALUATION_ATTEMPTS = 5;
// A PROCESSING row with no completion past this long means the worker that claimed it died
// mid-job (crash, deploy, OOM) without reaching the catch block — the sweep reclaims it.
const STUCK_PROCESSING_MINUTES = 10;

// Same queue name pulse.service.ts enqueues to — used only by the recovery sweep to re-add a job
// built from governance_pulses' own columns, never by request-path code.
const patternDetectionQueueRef = new Queue('pattern-detection', { connection: redisConnection });

export const startPatternWorker = () => {
    const worker = new Worker('pattern-detection', async (job: Job) => {
        const { pulse_id, company_id, house_id, risk_domain, service_user_id } = job.data;
        logger.info(`Processing pattern detection for pulse ${pulse_id}`);

        // Evaluation recovery (17 Oct v3 findings, decision confirmed 21 Oct 2026): mark this signal
        // under active evaluation BEFORE doing any work, so a crash mid-job leaves a visible
        // PROCESSING trace (reclaimed by sweepStuckEvaluations below) instead of silently vanishing.
        await query(
            `UPDATE governance_pulses SET evaluation_status = 'PROCESSING', evaluation_started_at = NOW(),
                    evaluation_attempts = evaluation_attempts + 1, evaluation_last_error = NULL
              WHERE id = $1`,
            [pulse_id]
        );

        try {
            // Handle multiple domains if risk_domain is an array
            const domains = Array.isArray(risk_domain) ? risk_domain : [risk_domain];
            for (const domain of domains) {
                if (!domain) continue;
                // Bug fix, 20 Dec 2026 (user-reported: a house-wide theme pooled Tomasz's
                // bereavement, Luke's and Matt's unrelated care-plan signals into one "Moderate"
                // candidate because each is person-linked yet all still fed the same house/domain
                // 'service' cluster). A signal with an identified individual now ONLY strengthens
                // that person's own lens, never the shared house theme — house-wide clustering is
                // reserved for signals that are genuinely not about one resident (service_user_id
                // IS NULL), e.g. a shared environment/staffing concern. Cross-service/cross-house
                // detection (evaluateCrossServiceRisk, scope='service' only) is unaffected.
                // Fast-path safeguarding detection always runs, independent of which clustering
                // lens below applies to this signal.
                await runImmediateDetection(company_id, house_id, domain, pulse_id, job.data.related_person);
                if (service_user_id) {
                    await evaluateRules(company_id, house_id, domain, pulse_id, job.data.related_person, service_user_id, 'person');
                } else {
                    await evaluateRules(company_id, house_id, domain, pulse_id, job.data.related_person, null, 'service');
                }
            }
            await query(
                `UPDATE governance_pulses SET evaluation_status = 'EVALUATED', evaluation_completed_at = NOW() WHERE id = $1`,
                [pulse_id]
            );
        } catch (err: any) {
            // A failed/incomplete evaluation must never read as "no concerns found" -- record the
            // failure explicitly and rethrow so BullMQ's own retry/backoff (configured at enqueue
            // time) and the reconciliation sweep both still see this as unfinished work.
            await query(
                `UPDATE governance_pulses SET evaluation_status = 'FAILED', evaluation_last_error = $2 WHERE id = $1`,
                [pulse_id, String(err?.message || err).slice(0, 2000)]
            ).catch((e) => logger.error(`Failed to record evaluation failure for pulse ${pulse_id}`, e));
            throw err;
        }
    }, { connection: redisConnection });

    worker.on('completed', (job) => {
        logger.info(`Pattern detection job ${job.id} completed`);
    });

    worker.on('failed', (job, err) => {
        logger.error(`Pattern detection job ${job?.id} failed`, err);
    });

    // Recovery sweep: catches work a crashed process or a lost Redis job never finished -- signals
    // stuck PROCESSING past the stuck threshold, FAILED with retry budget left, or never queued at
    // all (PENDING past a grace period, e.g. the enqueue call itself threw). Rebuilds the job
    // payload from governance_pulses' own columns, so nothing extra needs to be stored to recover.
    // Idempotent: evaluateRules()'s own ON CONFLICT DO NOTHING / UPDATE clauses make re-running a
    // signal's evaluation safe -- it does not duplicate clusters, risk_candidates or escalations.
    const sweepStuckEvaluations = async () => {
        try {
            const stuck = await query(
                `SELECT id, company_id, house_id, risk_domain, governance_domain, related_person, service_user_id
                   FROM governance_pulses
                  WHERE (
                          (evaluation_status = 'PROCESSING' AND evaluation_started_at < NOW() - INTERVAL '${STUCK_PROCESSING_MINUTES} minutes')
                       OR (evaluation_status = 'FAILED' AND evaluation_attempts < ${MAX_EVALUATION_ATTEMPTS})
                       OR (evaluation_status = 'PENDING' AND created_at < NOW() - INTERVAL '5 minutes')
                        )
                    AND COALESCE(description,'') <> 'Scheduled Governance Pulse'
                    -- Defence in depth (2 Nov 2026, "Positive signal handling" brief): the
                    -- creation path marks a Positive signal EVALUATED instead of queueing it,
                    -- so it should never reach here regardless — excluded explicitly too.
                    AND signal_type IS DISTINCT FROM 'Positive signal'
                  LIMIT 200`
            );
            for (const row of stuck.rows) {
                const domains = Array.isArray(row.risk_domain) && row.risk_domain.length > 0
                    ? row.risk_domain
                    : (row.governance_domain ? [row.governance_domain] : []);
                if (domains.length === 0) continue;
                await patternDetectionQueueRef.add('pattern:check', {
                    pulse_id: row.id, company_id: row.company_id, house_id: row.house_id,
                    risk_domain: domains, related_person: row.related_person, service_user_id: row.service_user_id,
                });
                logger.info(`Recovery sweep re-queued stuck pattern evaluation for pulse ${row.id}`);
            }
        } catch (e) {
            logger.error('Pattern evaluation recovery sweep failed', e);
        }
    };
    sweepStuckEvaluations();
    setInterval(sweepStuckEvaluations, 5 * 60 * 1000);

    return worker;
};

async function evaluateRules(company_id: string, house_id: string, domain: string, pulse_id: string, related_person: string | null = null, service_user_id: string | null = null, scope: 'service' | 'person' = 'service') {
    // [ORDI CORE DOCTRINE] The primary "Pattern Emerging" threshold is data-driven:
    // it reads threshold_rules for THIS service's sector + domain, so admins can tune
    // it per sector without code changes. Falls back to the historical ≥3-in-7-days.
    const sectorRes = await query(`SELECT sector FROM houses WHERE id = $1 LIMIT 1`, [house_id]);
    const sector = sectorRes.rows[0]?.sector || 'SUPPORTED_LIVING';
    const thrRes = await query(
        `SELECT trigger_signal_count, window_days FROM threshold_rules
         WHERE sector = $1 AND domain_name = $2 AND is_active = true LIMIT 1`,
        [sector, domain]
    );
    const triggerCount: number = thrRes.rows[0]?.trigger_signal_count ?? 3;
    const windowDays: number = thrRes.rows[0]?.window_days ?? 7;
    // Memory window: at least 21 days (doctrine), widened if a rule's window is longer.
    const memoryDays = Math.max(21, windowDays);

    // Bug fix (confirmed live, 23 Oct 2026, user-reported): 100% of signals stuck at
    // "Pattern evaluation failed" after 5 retries had the identical saved error --
    // "could not determine data type of parameter $4" -- the exact same skipped-placeholder
    // bug fixed yesterday in scoped-report-data.service.ts. The old `personClause` string was
    // '' for scope==='service', so $4 (service_user_id) never appeared anywhere in the query
    // text for a service-lens evaluation (every signal runs a service-lens pass), and Postgres
    // cannot infer a type for a parameter index it never sees. Replaced with an always-present
    // clause gated on scope itself ($6) rather than string-building the clause in/out, so $4 is
    // referenced in every evaluation regardless of scope -- same person/service lens behaviour,
    // service lens still ignores person attribution entirely.
    const history21dRes = await query(
        `SELECT gp.*
         FROM governance_pulses gp
         WHERE gp.company_id = $1 AND gp.house_id = $2
         AND gp.entry_date >= CURRENT_DATE - (INTERVAL '1 day' * $5)
         -- Theme-matching fix (17 Oct v3 findings): a historical signal with an empty risk_domain
         -- array but a populated governance_domain still counts as evidence for this theme.
         AND ($3 = ANY(gp.risk_domain) OR $3 = gp.governance_domain)
         AND ${QUALIFYING_PULSE}
         AND ($6 <> 'person' OR gp.service_user_id = $4::uuid)
         -- Closed signals leave the live queue but remain historical pattern evidence.
         ORDER BY gp.entry_date DESC, gp.entry_time DESC`,
        [company_id, house_id, domain, service_user_id, memoryDays, scope]
    );
    const recentSignals = history21dRes.rows;

    // P1 correction (23 Oct developer corrections, "Incomplete ongoing risk updates" --
    // direct-signal route): a cluster-linked risk keeps absorbing new qualifying signals
    // automatically (via risk_signal_links on the cluster) and its trajectory stays current. A
    // risk created via DIRECT promotion (the Critical/Safeguarding bypass -- no cluster at all)
    // had no equivalent: nothing ever linked a later matching signal to it as ongoing evidence,
    // so its trajectory was frozen at whatever it was computed as on day one, however much the
    // person's situation changed afterwards. Scoped deliberately narrow to avoid linking evidence
    // to the wrong risk: only the person lens, only an exact match on company + house + risk
    // domain + the SAME stable service_user_id (never free-text name matching), and only a risk
    // that is still Open and was never cluster-promoted (source_cluster_id IS NULL -- a
    // cluster-linked risk already gets its evidence through the cluster itself, never duplicate).
    if (scope === 'person' && service_user_id) {
        try {
            const directRisk = await query(
                `SELECT id FROM risks
                  WHERE company_id = $1 AND house_id = $2 AND risk_domain = $3
                    AND service_user_id = $4 AND source_cluster_id IS NULL AND status = 'Open'
                  LIMIT 1`,
                [company_id, house_id, domain, service_user_id]
            );
            const directRiskId = directRisk.rows[0]?.id;
            if (directRiskId) {
                // linked_by is NOT NULL (it records who/what attributed this evidence) -- use the
                // signal's own author, same as the cross-service materialisation above.
                const authorRes = await query(`SELECT created_by FROM governance_pulses WHERE id = $1`, [pulse_id]);
                const linked = await query(
                    `INSERT INTO risk_signal_links (id, risk_id, pulse_entry_id, linked_by, link_note)
                     VALUES (uuid_generate_v4(), $1, $2, $3, 'Ongoing evidence — direct-promotion risk')
                     ON CONFLICT DO NOTHING RETURNING id`,
                    [directRiskId, pulse_id, authorRes.rows[0]?.created_by || null]
                );
                if (linked.rows[0]) {
                    const dtr = await trajectoryForRisk(directRiskId, null);
                    await query(`UPDATE risks SET trajectory = $1, updated_at = NOW() WHERE id = $2`, [dtr.direction, directRiskId]);
                }
            }
        } catch (e) { logger.error('Direct-promotion risk evidence link failed', e); }
    }

    if (recentSignals.length === 0) return;

    // Find/create exactly one active cluster for the selected lens. The migration's
    // partial unique indexes also protect this from concurrent worker races.
    let clusterRes = await query(
        `SELECT * FROM signal_clusters 
         WHERE company_id = $1 AND house_id = $2 AND risk_domain = $3 
         AND scope = $4
         AND (($4 = 'person' AND service_user_id = $5::uuid) OR ($4 = 'service' AND service_user_id IS NULL))
         AND cluster_status IN ('Emerging', 'Escalated', 'Confirmed')`,
        [company_id, house_id, domain, scope, service_user_id]
    );

    let cluster_id;
    let existingClusterStatus: string | undefined;
    if (clusterRes.rows.length > 0) {
        cluster_id = clusterRes.rows[0].id;
        existingClusterStatus = clusterRes.rows[0].cluster_status;
    } else {
        const houseNameRes = await query(`SELECT name FROM houses WHERE id = $1 LIMIT 1`, [house_id]);
        const houseName = houseNameRes.rows[0]?.name || house_id;
        const clusterLabel = scope === 'person' && related_person
            ? `${domain} Pattern for ${related_person} – ${houseName}`
            : `${domain} Service Theme – ${houseName}`;

        // Reassessment of a dismissed pattern (17 Oct v3 findings, fixed 21 Oct 2026): the lookup
        // above deliberately excludes Dismissed/Resolved clusters, so new evidence for the same
        // domain/house/person/scope always starts a fresh cluster -- correct, since a human closure
        // decision is never silently reopened. But that fresh cluster must carry the link back to
        // what was dismissed, so a reviewer sees "new evidence against a previously dismissed
        // concern" rather than an unrelated first-time pattern.
        const priorDismissed = await query(
            `SELECT id FROM signal_clusters
              WHERE company_id = $1 AND house_id = $2 AND risk_domain = $3 AND scope = $4
                AND (($4 = 'person' AND service_user_id = $5::uuid) OR ($4 = 'service' AND service_user_id IS NULL))
                AND cluster_status IN ('Dismissed', 'Resolved')
              ORDER BY updated_at DESC LIMIT 1`,
            [company_id, house_id, domain, scope, service_user_id]
        );
        const reassessedFromId = priorDismissed.rows[0]?.id || null;

        const newClusterRes = await query(
            `INSERT INTO signal_clusters (company_id, house_id, scope, risk_domain, linked_person, service_user_id, cluster_label, cluster_status, signal_count, first_signal_date, last_signal_date, trajectory, reassessed_from_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'Emerging', 0, NOW(), NOW(), 'Stable', $8)
             ON CONFLICT DO NOTHING RETURNING id`,
            [company_id, house_id, scope, domain, scope === 'person' ? related_person : null, scope === 'person' ? service_user_id : null, clusterLabel, reassessedFromId]
        );
        if (newClusterRes.rows[0]) cluster_id = newClusterRes.rows[0].id;
        else {
            const raced = await query(`SELECT id FROM signal_clusters WHERE company_id=$1 AND house_id=$2 AND risk_domain=$3 AND scope=$4 AND (($4='person' AND service_user_id=$5::uuid) OR ($4='service' AND service_user_id IS NULL)) AND cluster_status IN ('Emerging','Confirmed','Escalated') LIMIT 1`, [company_id, house_id, domain, scope, service_user_id]);
            cluster_id = raced.rows[0].id;
        }
    }

    // Link the current pulse to the cluster
    await query(
        `INSERT INTO risk_signal_links (cluster_id, pulse_entry_id, linked_by) 
         SELECT $1, $2, created_by FROM governance_pulses WHERE id = $2
         ON CONFLICT DO NOTHING`,
        [cluster_id, pulse_id]
    );

    // Refresh cluster count
    const linkRes = await query(`SELECT COUNT(*) FROM risk_signal_links WHERE cluster_id = $1`, [cluster_id]);
    const signal_count = parseInt(linkRes.rows[0].count);

    // Timing Filters
    const now = new Date();
    // Configurable window for the primary cluster threshold (from threshold_rules).
    const signalsWindow = recentSignals.filter(s => new Date(s.entry_date) >= new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000));
    const signals7d = recentSignals.filter(s => new Date(s.entry_date) >= new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
    const signals10d = recentSignals.filter(s => new Date(s.entry_date) >= new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000));
    const signals48h = recentSignals.filter(s => new Date(s.entry_date) >= new Date(now.getTime() - 48 * 60 * 60 * 1000));
    const qualifyingWindow = coherentSignals(signalsWindow);
    const qualifying10d = coherentSignals(signals10d);

    // Get RM user ID for notifications
    const rmRes = await query(`SELECT COALESCE(primary_rm_id, manager_id) as id FROM houses WHERE id = $1 LIMIT 1`, [house_id]);
    const rm_id = rmRes.rows[0]?.id;

    let cluster_status = 'Emerging';
    let trajectory = 'Stable';

    // 27 Nov 2026 fix (user-reported, confirmed live: a Medication risk candidate titled only
    // "Matt H" whose 3 underlying signals included one for Terry W, a different resident at the
    // same house): a 'service'-scope cluster is deliberately house-wide (any resident sharing the
    // domain feeds it — see the cluster-lookup query above, service_user_id IS NULL). Every
    // risk_candidates INSERT below unconditionally stamped linked_person from whichever signal
    // happened to be the one currently triggering the rule, so a house-wide candidate silently
    // read as one person's personal pattern the moment two different residents' signals landed in
    // the same service-scope cluster. Only a genuine 'person'-scope candidate (service_user_id-keyed,
    // never mixed across residents) may carry a single name.
    const candidateLinkedPerson = scope === 'person' ? related_person : null;

    // 1. Pattern Emerging: ≥{triggerCount} same-domain signals within {windowDays} days
    //    (both values come from threshold_rules for this service's sector + domain).
    if (qualifyingWindow.length >= triggerCount) {
        await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 1, rule_name: 'Pattern Emerging', output_type: 'Signal Flag', description: `≥${triggerCount} same-domain signals in ${windowDays} days` });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Pattern Emerging', $5, $6)
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, qualifyingWindow.map(s => s.id), candidateLinkedPerson]
        );
    }

    // 1b. Person-Level Pattern Emerging: same Related Person + same domain reaching the
    //     configured threshold within the configured window (higher priority).
    if (scope === 'person' && service_user_id && qualifyingWindow.length >= triggerCount) {
        // Bump cluster priority above a plain system-level emerging pattern
        if (cluster_status === 'Emerging') cluster_status = 'Escalated';
        await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 6, rule_name: 'Person-Level Pattern Emerging', output_type: 'Risk Review Required', description: `≥${triggerCount} ${domain} signals for ${related_person} within ${windowDays} days` });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Person-Level Pattern Emerging', $5, $6)
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, qualifyingWindow.map(s => s.id), candidateLinkedPerson]
        );
    }

    // 2. Risk Review Required: ≥5 signals in 10 days OR ≥2 Escalating flags
    const escalating = signals10d.filter(s => s.pattern_concern === 'Escalating');
    const coherentEscalating = coherentSignals(escalating);
    if (qualifying10d.length >= 5 || coherentEscalating.length >= 2) {
        cluster_status = 'Escalated';
        await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 2, rule_name: 'Risk Review Required', output_type: 'Risk Review Required', description: '≥5 in 10 days OR ≥2 escalating entries' });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Risk Review Required', $5, $6) 
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, qualifying10d.map(s => s.id), candidateLinkedPerson]
        );
    }

    // 3. Immediate Risk Consideration: 1 Critical OR 2 High in 48h
    const criticals = signals48h.filter(s => s.severity === 'Critical');
    const highs = signals48h.filter(s => s.severity === 'High');
    if (criticals.length >= 1 || highs.length >= 2) {
        cluster_status = 'Escalated';
        await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 3, rule_name: 'Immediate Risk', output_type: 'Mandatory Review', description: 'Critical/High severity threshold met in 48h' });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Immediate Risk', $5, $6) 
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, signals48h.map(s => s.id), candidateLinkedPerson]
        );
    }

    // 4. Deteriorating Trajectory: Severity progression Low→Moderate→High within 7 days
    const hasLow = signals7d.some(s => s.severity === 'Low');
    const hasMod = signals7d.some(s => s.severity === 'Moderate');
    const hasHigh = signals7d.some(s => s.severity === 'High');
    if (hasLow && hasMod && hasHigh) {
        trajectory = 'Deteriorating';
        await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 4, rule_name: 'Deteriorating Trajectory', output_type: 'Signal Flag', description: 'Severity progression Low→Moderate→High within 7 days' });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Deteriorating Trajectory', $5, $6) 
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, signals7d.map(s => s.id), candidateLinkedPerson]
        );
    }

    // [SAFETY] Severity must drive trajectory (Bug B4 / root cause C3). A single
    // High/Critical signal — or ANY Safeguarding signal — can never read as "Stable"
    // on the Oversight/Patterns boards; that would lull a manager into thinking a live
    // concern is calm. This is independent of the Low→Moderate→High progression rule.
    const hasHighCritical = signalsWindow.some(s => s.severity === 'High' || s.severity === 'Critical')
        || criticals.length > 0 || highs.length > 0;
    if (domain === 'Safeguarding' || hasHighCritical) {
        trajectory = 'Deteriorating';
    }

    // Reactivation Check (21-day rolling)
    if (recentSignals.length >= 3) {
        const reactivated = await query(
            `UPDATE signal_clusters SET cluster_status = 'Confirmed' WHERE id = $1 AND cluster_status = 'Emerging' RETURNING id`,
            [cluster_id]
        );
        // Lifecycle fix (17 Oct v3 findings): existingClusterStatus was captured BEFORE this write,
        // so the final preserveLifecycle(existingClusterStatus, cluster_status) call below compared
        // against stale state and could silently overwrite the Confirmed just set here back down to
        // Emerging. Keep the in-memory value in sync with what was actually just written.
        if (reactivated.rows[0]) existingClusterStatus = 'Confirmed';
    }

    // Domain-Specific Thresholds
    if (domain === 'Behaviour') {
        const aggression = signals7d.filter(s => s.description.toLowerCase().includes('aggression') || s.description.toLowerCase().includes('agitation'));
        if (aggression.length >= 1 && (aggression[0].severity === 'High' || aggression[0].severity === 'Critical')) {
            await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 6.1, rule_name: 'Behaviour: Physical Aggression', output_type: 'Mandatory Review', description: 'Physical aggression signal detected' });
        }
    } else if (domain === 'Medication') {
        const errors = signals7d.filter(s => s.signal_type === 'Medication');
        if (errors.length >= 3) {
            cluster_status = 'Escalated';
            await thresholdEventsRepo.create({ company_id, house_id, pulse_id, cluster_id, rule_number: 7, rule_name: 'Medication: Risk Review', output_type: 'Risk Review Required', description: '≥3 medication signals in 7 days' });
        }
    }

    // 5. Control Failure (recurrence): Same domain reappears within 14 days of risk closure for the SAME PERSON
    const recentClosedRisks = await query(
        `SELECT id, resolved_at FROM risks
         WHERE house_id = $1 AND company_id = $2 AND LOWER(status) IN ('closed', 'resolved')
         AND (risk_domain = $3 OR category_id IN (SELECT id FROM risk_categories WHERE name = $3))
         AND resolved_at >= CURRENT_DATE - INTERVAL '14 days'
         AND (linked_person = $4 OR (linked_person IS NULL AND $4 IS NULL))
         LIMIT 1`,
        [house_id, company_id, domain, related_person]
    );

    if (recentClosedRisks.rows.length > 0) {
        await thresholdEventsRepo.create({ 
            company_id, house_id, pulse_id, cluster_id, 
            rule_number: 5, rule_name: 'Control Failure (Recurrence)',
            output_type: 'Control Failure',
            description: `Domain ${domain} reappeared within 14 days of risk closure (${recentClosedRisks.rows[0].id})${related_person ? ' for ' + related_person : ''}` 
        });
        await query(
            `INSERT INTO risk_candidates (company_id, house_id, cluster_id, risk_domain, candidate_type, source_signals, linked_person)
             VALUES ($1, $2, $3, $4, 'Control Failure (Recurrence)', $5, $6) 
             ON CONFLICT (cluster_id) DO UPDATE SET status = 'New', updated_at = NOW(), candidate_type = EXCLUDED.candidate_type, source_signals = EXCLUDED.source_signals, linked_person = EXCLUDED.linked_person
             WHERE risk_candidates.status NOT IN ('Dismissed', 'Promoted')`,
            [company_id, house_id, cluster_id, domain, [pulse_id], candidateLinkedPerson]
        );
    }

    // Trajectory SSOT: store ONLY the one authoritative engine result so every stored-column
    // reader (Patterns list, risk candidates, oversight) matches the engine. Threshold rules
    // above still FLAG concerns for review, but they no longer force the displayed trajectory,
    // and the old Safeguarding/Critical deterioration floor is removed — severity is kept
    // separate from direction of travel. The local heuristic remains only as a fallback if the
    // engine read throws.
    let storedTrajectory = trajectory;
    try {
        const trc = await trajectoryForCluster(cluster_id);
        storedTrajectory = trc.direction;
    } catch (e) { logger.error('Cluster trajectory compute failed', e); }

    // Finalize Cluster Update
    await query(
        `UPDATE signal_clusters SET cluster_status = $1, trajectory = $2, signal_count = $3, last_signal_date = NOW()
         WHERE id = $4`,
        [preserveLifecycle(existingClusterStatus, cluster_status), storedTrajectory, signal_count, cluster_id]
    );

    // SSOT: if this cluster is already promoted to a risk, refresh that risk's cached
    // trajectory from the engine too — new signals change the series, and the register /
    // reports read the cache, so it must follow without waiting for the next effectiveness rating.
    try {
        const lr = await query(`SELECT linked_risk_id FROM signal_clusters WHERE id = $1`, [cluster_id]);
        const riskId = lr.rows[0]?.linked_risk_id;
        if (riskId) {
            const trr = await trajectoryForRisk(riskId, cluster_id);
            await query(`UPDATE risks SET trajectory = $1, updated_at = NOW() WHERE id = $2`, [trr.direction, riskId]);
        }
    } catch (e) { logger.error('Linked-risk trajectory refresh failed', e); }

    // FR3.5 / FR8.2 — Cross-service (System-Level) Risk, evaluated live in the sweep. Runs for
    // both lenses: its own queries are company+domain scoped across houses, independent of which
    // cluster (house-wide or person) triggered this pass — a person-linked signal must still be
    // able to surface a genuine cross-house recurrence of the same theme.
    await evaluateCrossServiceRisk(company_id, house_id, domain, pulse_id, cluster_id);
}

/**
 * Cross-service / System-Level Risk (FR3.5, FR8.2):
 * if the SAME domain (issue) appears in >=2 houses within 7 days, raise a
 * System-Level Risk Flag and notify Directors/RI in (near) real time — the sweep
 * runs every 15 minutes, well inside the "within 1 hour of detection" requirement.
 * De-duplicated: at most one flag per company+domain per rolling 7-day window.
 */
async function evaluateCrossServiceRisk(
    company_id: string,
    house_id: string,
    domain: string,
    pulse_id: string,
    cluster_id: string,
) {
    // A systemic concern requires the same canonical subtheme in multiple services.
    // Sharing only a broad governance domain is a watch, not a systemic pattern.
    const shared = (await query(
        `SELECT LOWER(BTRIM(gp.signal_label)) AS coherence_key,
                MIN(BTRIM(gp.signal_label)) AS signal_label,
                COUNT(DISTINCT gp.house_id)::int AS house_count,
                ARRAY_AGG(DISTINCT gp.house_id) AS house_ids,
                ARRAY_AGG(DISTINCT h.name) AS house_names,
                COUNT(*)::int AS total_signals,
                MIN(gp.entry_date) AS first_signal
           FROM governance_pulses gp JOIN houses h ON h.id=gp.house_id
          WHERE gp.company_id=$1 AND ($2=ANY(gp.risk_domain) OR $2=gp.governance_domain)
            AND gp.entry_date >= CURRENT_DATE-INTERVAL '28 days'
            AND ${QUALIFYING_PULSE}
            AND gp.signal_label IS NOT NULL AND BTRIM(gp.signal_label)<>''
            AND LOWER(BTRIM(gp.signal_label))<>'other'
          GROUP BY LOWER(BTRIM(gp.signal_label))
         HAVING COUNT(DISTINCT gp.house_id)>=2
          ORDER BY COUNT(*) DESC, LOWER(BTRIM(gp.signal_label))
          LIMIT 1`, [company_id, domain]
    )).rows[0];
    const affectedRes = await query(
        `SELECT COUNT(DISTINCT gp.house_id)::int AS house_count,
                ARRAY_AGG(DISTINCT h.name) AS house_names,
                ARRAY_AGG(DISTINCT gp.house_id) AS house_ids,
                COUNT(*)::int AS total_signals
           FROM governance_pulses gp
           JOIN houses h ON h.id = gp.house_id
          WHERE gp.company_id = $1
            AND ($2 = ANY(gp.risk_domain) OR $2 = gp.governance_domain)
            AND gp.entry_date >= CURRENT_DATE - INTERVAL '7 days'
            AND ${QUALIFYING_PULSE}
            `,
        [company_id, domain]
    );
    const houseCount: number = affectedRes.rows[0]?.house_count ?? 0;

    // Systemic Governance Pattern criteria (doctrine Ch8): a domain is systemic when ANY of
    //  - it spans >=2 services (now, or persistently over the last 4 weeks); OR
    //  - it has driven >=2 escalations (repeated escalations); OR
    //  - it persists (recurring signals across >=28 days).
    // We evaluate the wider windows here and pass the reason into the cluster label.
    const wide = (await query(
        `SELECT COUNT(DISTINCT gp.house_id)::int AS services_28d,
                ARRAY_AGG(DISTINCT gp.house_id) AS house_ids_28d,
                MIN(gp.entry_date) AS first_signal,
                COUNT(*)::int AS signals_28d
           FROM governance_pulses gp
          WHERE gp.company_id = $1 AND ($2 = ANY(gp.risk_domain) OR $2 = gp.governance_domain)
            AND gp.entry_date >= CURRENT_DATE - INTERVAL '28 days'
            AND ${QUALIFYING_PULSE}
            `,
        [company_id, domain]
    )).rows[0];
    const domainEsc: number = (await query(
        `SELECT COUNT(*)::int AS n FROM escalations e
           JOIN signal_clusters sc ON sc.id = e.source_cluster_id
          WHERE sc.company_id = $1 AND sc.risk_domain = $2
            AND e.created_at >= NOW() - INTERVAL '28 days'`,
        [company_id, domain]
    )).rows[0]?.n ?? 0;
    const services28: number = wide?.services_28d ?? 0;
    const persistDays: number = wide?.first_signal ? Math.round((Date.now() - new Date(wide.first_signal).getTime()) / 86400000) : 0;
    const persists = persistDays >= 28 && (wide?.signals_28d ?? 0) >= 3;
    const spans = PATTERN_COHERENCE_V3 ? Number(shared?.house_count || 0) >= 2 : (houseCount >= 2 || services28 >= 2);
    const repeatedEscalations = !PATTERN_COHERENCE_V3 && domainEsc >= 2;
    const isSystemic = spans || repeatedEscalations || (!PATTERN_COHERENCE_V3 && persists);
    const reasons = [
        spans ? `${PATTERN_COHERENCE_V3 ? shared.house_count : Math.max(houseCount, services28)} services${shared?.signal_label ? ` · ${shared.signal_label}` : ''}` : null,
        repeatedEscalations ? `${domainEsc} escalations` : null,
        (!PATTERN_COHERENCE_V3 && persists) ? `persists ${persistDays}d` : null,
    ].filter(Boolean).join(' · ');

    // Finding D: maintain ONE persistent cross-service cluster per company+domain so the
    // systemic pattern is queryable on Patterns (the Director/RI lens), not just a flag.
    // Retire it if none of the systemic criteria hold.
    try {
        const houseIds7: string[] = ((PATTERN_COHERENCE_V3 ? shared?.house_ids : affectedRes.rows[0]?.house_ids) || []).filter(Boolean);
        const houseIds: string[] = houseIds7.length ? houseIds7 : ((wide?.house_ids_28d || []).filter(Boolean));
        const totalSignals: number = PATTERN_COHERENCE_V3 ? Number(shared?.total_signals || 0) : (affectedRes.rows[0]?.total_signals ?? (wide?.signals_28d ?? houseCount));
        const csLabel = `${domain} — systemic (${reasons || `${houseCount} services`})`;
        // Lifecycle fix (17 Oct v3 findings, "dismissed concern returning"): this lookup previously
        // had no status filter, so a cross-service cluster an RM/Director had explicitly Dismissed
        // or Resolved could be found again here and silently flipped back to Emerging below once
        // fresh signals made isSystemic true again -- resurrecting a human closure decision with no
        // audit trail. A terminal cluster must stay closed; new evidence opens a NEW cluster instead.
        const existingCs = await query(
            `SELECT id FROM signal_clusters WHERE company_id = $1 AND risk_domain = $2 AND scope = 'cross_service'
               AND cluster_status NOT IN ('Dismissed', 'Resolved') LIMIT 1`,
            [company_id, domain]
        );
        if (isSystemic) {
            if (existingCs.rows[0]) {
                await query(
                    `UPDATE signal_clusters SET affected_house_ids = $1, signal_count = $2, cluster_label = $3,
                            cluster_status = CASE WHEN cluster_status IN ('Confirmed','Escalated') THEN cluster_status ELSE 'Emerging' END,
                            last_signal_date = CURRENT_DATE WHERE id = $4`,
                    [houseIds, totalSignals, csLabel, existingCs.rows[0].id]
                );
            } else {
                // Reassessment of a dismissed pattern (17 Oct v3 findings, fixed 21 Oct 2026): link
                // the fresh cross-service cluster back to whatever was previously Dismissed/Resolved
                // for this domain, same reasoning as the per-house/person path above -- new evidence
                // never silently reopens a closed decision, but the connection must be visible.
                const priorDismissedCs = await query(
                    `SELECT id FROM signal_clusters WHERE company_id = $1 AND risk_domain = $2 AND scope = 'cross_service'
                       AND cluster_status IN ('Dismissed', 'Resolved') ORDER BY updated_at DESC LIMIT 1`,
                    [company_id, domain]
                );
                const inserted = await query(
                    `INSERT INTO signal_clusters (company_id, house_id, scope, risk_domain, linked_person, cluster_label, cluster_status, signal_count, affected_house_ids, first_signal_date, last_signal_date, reassessed_from_id)
                     VALUES ($1, NULL, 'cross_service', $2, NULL, $3, 'Emerging', $4, $5, CURRENT_DATE, CURRENT_DATE, $6)
                     RETURNING id`,
                    [company_id, domain, csLabel, totalSignals, houseIds, priorDismissedCs.rows[0]?.id || null]
                );
                existingCs.rows[0] = inserted.rows[0];
            }
            // A systemic pattern must carry its evidence rows, not merely a count. Materialise every
            // qualifying signal through the same link table used by trajectory and risk promotion.
            const crossServiceClusterId = existingCs.rows[0]?.id;
            if (crossServiceClusterId) {
                await query(
                    `INSERT INTO risk_signal_links (id, cluster_id, pulse_entry_id, linked_by, link_note)
                     SELECT uuid_generate_v4(), $1, gp.id, gp.created_by,
                            'Contributing signal — cross-service pattern materialisation'
                       FROM governance_pulses gp
                      WHERE gp.company_id=$2 AND ($3=ANY(gp.risk_domain) OR $3=gp.governance_domain)
                        AND gp.house_id=ANY($4::uuid[])
                        AND ($5::text IS NULL OR LOWER(BTRIM(gp.signal_label))=$5)
                        AND COALESCE(gp.created_at, gp.entry_date::timestamptz) >= NOW()-INTERVAL '28 days'
                        AND gp.created_by IS NOT NULL
                        AND ${QUALIFYING_PULSE}
                     ON CONFLICT DO NOTHING`,
                    [crossServiceClusterId, company_id, domain, houseIds, PATTERN_COHERENCE_V3 ? shared?.coherence_key : null]
                );
                const tr = await trajectoryForCluster(crossServiceClusterId);
                await query(`UPDATE signal_clusters SET trajectory=$1, updated_at=NOW() WHERE id=$2`, [tr.direction, crossServiceClusterId]);

                // P1 correction (23 Oct developer corrections, "Incomplete ongoing risk updates"):
                // the per-service/person cluster update above already refreshes a linked risk's
                // cached trajectory when new evidence lands -- this cross-service block updated
                // only the cluster's own trajectory, so a systemic risk's displayed trajectory went
                // stale the moment new signals arrived after promotion. Same refresh, same reason.
                try {
                    const csLinked = await query(`SELECT linked_risk_id FROM signal_clusters WHERE id = $1`, [crossServiceClusterId]);
                    const csRiskId = csLinked.rows[0]?.linked_risk_id;
                    if (csRiskId) {
                        const csTr = await trajectoryForRisk(csRiskId, crossServiceClusterId);
                        await query(`UPDATE risks SET trajectory = $1, updated_at = NOW() WHERE id = $2`, [csTr.direction, csRiskId]);
                    }
                } catch (e) { logger.error('Cross-service linked-risk trajectory refresh failed', e); }
            }
        } else if (existingCs.rows[0]) {
            await query(`UPDATE signal_clusters SET cluster_status = 'Dismissed' WHERE id = $1`, [existingCs.rows[0].id]);
        }
    } catch (e) { logger.error('Cross-service cluster upsert failed', e); }

    if (houseCount < 2) return;

    const houseNames: string[] = (affectedRes.rows[0]?.house_names || []).filter(Boolean);

    // De-dupe: skip if we already flagged this company+domain in the last 7 days.
    const existing = await query(
        `SELECT 1 FROM threshold_events
          WHERE company_id = $1
            AND rule_number = $2
            AND description ILIKE $3
            AND fired_at >= NOW() - INTERVAL '7 days'
          LIMIT 1`,
        [company_id, CROSS_SERVICE_RULE_NUMBER, `%[${domain}]%`]
    );
    if (existing.rows.length > 0) return;

    const description = `[${domain}] Potential cross-service pattern: recorded "${domain}" concerns across ${houseCount} services in 7 days (${houseNames.join(', ')}). Leadership review is required; this does not prove a shared cause.`;
    await thresholdEventsRepo.create({
        company_id,
        house_id,
        pulse_id,
        cluster_id,
        rule_number: CROSS_SERVICE_RULE_NUMBER,
        rule_name: 'Cross-Service Evidence Review',
        output_type: 'Potential Cross-Service Pattern Flag',
        description,
    });

    // Notify Directors / Responsible Individuals so it surfaces within the SLA window.
    try {
        const directors = await query(
            `SELECT id FROM users
              WHERE company_id = $1 AND role IN ('DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'RI')`,
            [company_id]
        );
        for (const d of directors.rows) {
            await notificationsService.create({
                company_id,
                user_id: d.id,
                type: 'system_level_risk',
                title: 'Potential cross-service pattern requires review',
                body: description,
                link: '/patterns',
            });
        }
    } catch (err) {
        logger.error('Cross-service notification failed', err);
    }
}

if (process.env.RUN_ONCE === 'true') {
    logger.info('Starting pattern worker in RUN_ONCE mode (this will listen to jobs until manually stopped)...');
    startPatternWorker();
    setTimeout(() => {
        logger.info('Exiting pattern worker after 3 seconds for RUN_ONCE...');
        process.exit(0);
    }, 3000);
}
