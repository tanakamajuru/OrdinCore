/**
 * Pilot weekly feedback surveys (5 Dec 2026 brief). Participant side: work out the user's pilot
 * week and ACTIVE role, serve that week's questions, save one response per user/role/week, and log
 * shown / remind-later. Pilot-team side (SUPER_ADMIN): set up programmes and participants, and read
 * the inbox — responses, response rate per role per week, and serious faults first.
 */
import { query } from '../config/database';
import { normaliseRole, pilotWeekFor, resolveSurvey, validateAnswers, PILOT_ROLES } from './pilotFeedback.logic';

export const REMIND_LATER_CAP = 2;

type Caller = { user_id: string; company_id: string | null; role: string };

const httpError = (status: number, message: string) => Object.assign(new Error(message), { statusCode: status });

async function participantProgramme(company_id: string, user_id: string) {
  const r = await query(
    `SELECT p.* FROM pilot_programmes p
       JOIN pilot_participants pp ON pp.programme_id = p.id AND pp.user_id = $2
      WHERE p.company_id = $1 AND p.active
      LIMIT 1`,
    [company_id, user_id]
  );
  return r.rows[0] || null;
}

export const pilotFeedbackService = {
  /** This week's survey for the caller, or null (not a participant, not a pilot role, outside the
   *  pilot window, or already submitted this week). */
  async current(caller: Caller) {
    const role = normaliseRole(caller.role);
    if (!caller.company_id || !role) return null;
    const programme = await participantProgramme(caller.company_id, caller.user_id);
    if (!programme) return null;
    const week = pilotWeekFor(programme.start_date, programme.weeks);
    if (!week) return null;
    const survey = resolveSurvey(role, week, programme.survey_version);
    if (!survey) return null;

    const done = await query(
      `SELECT 1 FROM pilot_feedback_responses WHERE programme_id=$1 AND user_id=$2 AND role=$3 AND pilot_week=$4 LIMIT 1`,
      [programme.id, caller.user_id, role, week]
    );
    if (done.rows[0]) return null;

    const reminds = await query(
      `SELECT COUNT(*)::int AS n FROM pilot_feedback_events
        WHERE programme_id=$1 AND user_id=$2 AND role=$3 AND pilot_week=$4 AND event='remind_later'`,
      [programme.id, caller.user_id, role, week]
    );
    const remindersUsed = reminds.rows[0]?.n || 0;
    return {
      programme_id: programme.id, week, weeks: programme.weeks, role, survey,
      reminders_used: remindersUsed,
      // Brief: after two "Remind me later" taps, keep the card on the dashboard but stop popping it up.
      popup: remindersUsed < REMIND_LATER_CAP,
      can_remind_later: remindersUsed < REMIND_LATER_CAP,
    };
  },

  async submit(caller: Caller, body: { answers?: any; pilot_week?: number }) {
    const cur = await this.current(caller);
    if (!cur) {
      // Already submitted → return the same "received" reply a first submit gets (retry-safe).
      const role = normaliseRole(caller.role);
      if (caller.company_id && role) {
        const programme = await participantProgramme(caller.company_id, caller.user_id);
        const week = programme ? pilotWeekFor(programme.start_date, programme.weeks) : null;
        if (programme && week) {
          const prior = await query(
            `SELECT id, submitted_at FROM pilot_feedback_responses WHERE programme_id=$1 AND user_id=$2 AND role=$3 AND pilot_week=$4`,
            [programme.id, caller.user_id, role, week]
          );
          if (prior.rows[0]) return { received: true, duplicate: true, id: prior.rows[0].id, week };
        }
      }
      throw httpError(404, 'There is no pilot feedback survey for you this week.');
    }
    if (body.pilot_week != null && Number(body.pilot_week) !== cur.week) {
      throw httpError(409, 'The pilot week has changed since this survey was opened — please reopen it.');
    }
    const check = validateAnswers(cur.survey, body.answers || {});
    if (!check.ok) throw httpError(400, check.errors.join(' '));

    const ins = await query(
      `INSERT INTO pilot_feedback_responses (programme_id, company_id, user_id, role, pilot_week, answers, survey_version, flagged)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (programme_id, user_id, role, pilot_week) DO NOTHING
       RETURNING id`,
      [cur.programme_id, caller.company_id, caller.user_id, cur.role, cur.week, JSON.stringify(check.clean), cur.survey.version, check.flagged]
    );
    if (ins.rows[0]) {
      await query(
        `INSERT INTO pilot_feedback_events (programme_id, user_id, role, pilot_week, event) VALUES ($1,$2,$3,$4,'submitted')`,
        [cur.programme_id, caller.user_id, cur.role, cur.week]
      );
      return { received: true, duplicate: false, id: ins.rows[0].id, week: cur.week };
    }
    const prior = await query(
      `SELECT id FROM pilot_feedback_responses WHERE programme_id=$1 AND user_id=$2 AND role=$3 AND pilot_week=$4`,
      [cur.programme_id, caller.user_id, cur.role, cur.week]
    );
    return { received: true, duplicate: true, id: prior.rows[0]?.id, week: cur.week };
  },

  async logEvent(caller: Caller, event: string) {
    if (!['shown', 'remind_later'].includes(event)) throw httpError(400, 'Unknown event.');
    const cur = await this.current(caller);
    if (!cur) return { logged: false };
    if (event === 'remind_later' && !cur.can_remind_later) return { logged: false, popup: false };
    await query(
      `INSERT INTO pilot_feedback_events (programme_id, user_id, role, pilot_week, event) VALUES ($1,$2,$3,$4,$5)`,
      [cur.programme_id, caller.user_id, cur.role, cur.week, event]
    );
    const used = cur.reminders_used + (event === 'remind_later' ? 1 : 0);
    return { logged: true, reminders_used: used, popup: used < REMIND_LATER_CAP };
  },

  // ---------------- Pilot team (SUPER_ADMIN) ----------------

  async listProgrammes() {
    await this.purgeExpired();
    const r = await query(
      `SELECT p.*, c.name AS company_name,
              (SELECT COUNT(*)::int FROM pilot_participants pp WHERE pp.programme_id = p.id) AS participants
         FROM pilot_programmes p JOIN companies c ON c.id = p.company_id
        ORDER BY p.active DESC, p.start_date DESC`
    );
    return r.rows.map((p: any) => ({ ...p, current_week: p.active ? pilotWeekFor(p.start_date, p.weeks) : null }));
  },

  async createProgramme(created_by: string, body: { company_id?: string; start_date?: string; weeks?: number; name?: string; delete_responses_after?: string }) {
    if (!body.company_id) throw httpError(400, 'Choose the company running the pilot.');
    if (!body.start_date || !/^\d{4}-\d{2}-\d{2}$/.test(body.start_date)) throw httpError(400, 'Give a start date (YYYY-MM-DD).');
    const weeks = Number(body.weeks || 6);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52) throw httpError(400, 'Weeks must be between 1 and 52.');
    const existing = await query(`SELECT 1 FROM pilot_programmes WHERE company_id=$1 AND active LIMIT 1`, [body.company_id]);
    if (existing.rows[0]) throw httpError(409, 'This company already has an active pilot. End it first.');
    // Default delete date (brief §8): 12 months after the pilot's last week.
    const r = await query(
      `INSERT INTO pilot_programmes (company_id, name, start_date, weeks, created_by, delete_responses_after)
       VALUES ($1, $2, $3::date, $4, $5, COALESCE($6::date, ($3::date + ($4 * 7) * INTERVAL '1 day' + INTERVAL '12 months')::date))
       RETURNING *`,
      [body.company_id, (body.name || 'Pilot').trim().slice(0, 120), body.start_date, weeks, created_by, body.delete_responses_after || null]
    );
    return r.rows[0];
  },

  async setProgrammeActive(id: string, active: boolean) {
    if (active) {
      const p = (await query(`SELECT company_id FROM pilot_programmes WHERE id=$1`, [id])).rows[0];
      if (!p) throw httpError(404, 'Pilot not found.');
      const other = await query(`SELECT 1 FROM pilot_programmes WHERE company_id=$1 AND active AND id<>$2 LIMIT 1`, [p.company_id, id]);
      if (other.rows[0]) throw httpError(409, 'This company already has another active pilot.');
    }
    const r = await query(`UPDATE pilot_programmes SET active=$2 WHERE id=$1 RETURNING *`, [id, active]);
    if (!r.rows[0]) throw httpError(404, 'Pilot not found.');
    return r.rows[0];
  },

  async listParticipants(programme_id: string) {
    const r = await query(
      `SELECT pp.id, pp.user_id, COALESCE(pp.role, u.role) AS role, pp.added_at, u.email,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS name
         FROM pilot_participants pp JOIN users u ON u.id = pp.user_id
        WHERE pp.programme_id = $1 ORDER BY role, name`,
      [programme_id]
    );
    return r.rows;
  },

  /** Candidate users for a programme's company (pilot roles only), flagged if already added. */
  async candidateUsers(programme_id: string) {
    const r = await query(
      `SELECT u.id, u.email, u.role,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS name,
              EXISTS (SELECT 1 FROM pilot_participants pp WHERE pp.programme_id = p.id AND pp.user_id = u.id) AS added
         FROM pilot_programmes p JOIN users u ON u.company_id = p.company_id
        WHERE p.id = $1 AND u.status = 'active' AND u.role = ANY($2::text[])
        ORDER BY u.role, name`,
      [programme_id, PILOT_ROLES]
    );
    return r.rows;
  },

  async addParticipants(programme_id: string, user_ids: string[]) {
    if (!Array.isArray(user_ids) || !user_ids.length) throw httpError(400, 'Choose at least one user.');
    const r = await query(
      `INSERT INTO pilot_participants (programme_id, user_id, role)
       SELECT p.id, u.id, u.role FROM pilot_programmes p JOIN users u ON u.company_id = p.company_id
        WHERE p.id = $1 AND u.id = ANY($2::uuid[])
       ON CONFLICT (programme_id, user_id) DO NOTHING
       RETURNING id`,
      [programme_id, user_ids]
    );
    return { added: r.rowCount || 0 };
  },

  async removeParticipant(programme_id: string, user_id: string) {
    await query(`DELETE FROM pilot_participants WHERE programme_id=$1 AND user_id=$2`, [programme_id, user_id]);
    return { removed: true };
  },

  /** Inbox: responses (serious faults first), and participation per role per week. */
  async inbox(programme_id: string, filters: { role?: string; week?: number }) {
    await this.purgeExpired();
    const programme = (await query(
      `SELECT p.*, c.name AS company_name FROM pilot_programmes p JOIN companies c ON c.id=p.company_id WHERE p.id=$1`,
      [programme_id]
    )).rows[0];
    if (!programme) throw httpError(404, 'Pilot not found.');
    const role = filters.role ? normaliseRole(filters.role) : null;
    const week = filters.week ? Number(filters.week) : null;

    const responses = (await query(
      `SELECT r.id, r.role, r.pilot_week, r.answers, r.flagged, r.submitted_at, r.survey_version,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS name, u.email
         FROM pilot_feedback_responses r JOIN users u ON u.id = r.user_id
        WHERE r.programme_id = $1
          AND ($2::text IS NULL OR r.role = $2)
          AND ($3::int IS NULL OR r.pilot_week = $3)
        ORDER BY r.flagged DESC, r.pilot_week DESC, r.submitted_at DESC`,
      [programme_id, role, week]
    )).rows;

    // Response rate per role per week: participants in that role vs. distinct submitters, plus how
    // many were shown the card and how many reminder taps there were.
    const participation = (await query(
      `WITH weeks AS (SELECT generate_series(1, $2::int) AS w),
            parts AS (SELECT pp.user_id, COALESCE(pp.role, u.role) AS role
                        FROM pilot_participants pp JOIN users u ON u.id = pp.user_id WHERE pp.programme_id = $1)
       SELECT weeks.w AS pilot_week, roles.role,
              (SELECT COUNT(*)::int FROM parts WHERE parts.role = roles.role) AS participants,
              (SELECT COUNT(DISTINCT user_id)::int FROM pilot_feedback_responses r WHERE r.programme_id=$1 AND r.role=roles.role AND r.pilot_week=weeks.w) AS submitted,
              (SELECT COUNT(DISTINCT user_id)::int FROM pilot_feedback_events e WHERE e.programme_id=$1 AND e.role=roles.role AND e.pilot_week=weeks.w AND e.event='shown') AS shown,
              (SELECT COUNT(*)::int FROM pilot_feedback_events e WHERE e.programme_id=$1 AND e.role=roles.role AND e.pilot_week=weeks.w AND e.event='remind_later') AS remind_later
         FROM weeks CROSS JOIN (SELECT unnest($3::text[]) AS role) roles
        ORDER BY weeks.w, roles.role`,
      [programme_id, programme.weeks, PILOT_ROLES]
    )).rows;

    const notSubmitted = week ? (await query(
      `SELECT pp.user_id, COALESCE(pp.role, u.role) AS role,
              NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')),'') AS name
         FROM pilot_participants pp JOIN users u ON u.id = pp.user_id
        WHERE pp.programme_id = $1
          AND ($2::text IS NULL OR COALESCE(pp.role, u.role) = $2)
          AND NOT EXISTS (SELECT 1 FROM pilot_feedback_responses r WHERE r.programme_id=$1 AND r.user_id=pp.user_id AND r.pilot_week=$3)
        ORDER BY role, name`,
      [programme_id, role, week]
    )).rows : [];

    return {
      programme: { ...programme, current_week: programme.active ? pilotWeekFor(programme.start_date, programme.weeks) : null },
      responses, participation, not_submitted: notSubmitted,
    };
  },

  /** Brief §8: delete responses (and the participation log) after the programme's delete date. */
  async purgeExpired() {
    try {
      await query(
        `DELETE FROM pilot_feedback_responses r USING pilot_programmes p
          WHERE r.programme_id = p.id AND p.delete_responses_after IS NOT NULL AND p.delete_responses_after < CURRENT_DATE`
      );
      await query(
        `DELETE FROM pilot_feedback_events e USING pilot_programmes p
          WHERE e.programme_id = p.id AND p.delete_responses_after IS NOT NULL AND p.delete_responses_after < CURRENT_DATE`
      );
    } catch { /* never block the inbox on housekeeping */ }
  },
};
