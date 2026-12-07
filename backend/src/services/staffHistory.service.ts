import { query } from '../config/database';
import { authService } from './auth.service';

/**
 * Staff site-assignment history, archive/reactivate, service-user deactivation and the
 * organisation retention policy. user_houses remains the "current allocation" table; every
 * change is mirrored into user_house_assignments so a former site's record is never lost.
 */
const RETENTION_STARTS = ['archived_date', 'last_activity', 'end_of_service'];

const audit = (companyId: string, actorId: string | null, action: string, resource: string, values: unknown) =>
  query(
    `INSERT INTO audit_logs (id, company_id, user_id, action, resource, new_values)
     VALUES (uuid_generate_v4(), $1, $2, $3, $4, $5)`,
    [companyId, actorId, action, resource, JSON.stringify(values)]
  ).catch(() => undefined);

export const staffHistoryService = {
  /** Bring the dated history in line with the user's current user_houses rows. */
  async syncFromCurrent(userId: string, companyId: string | null, actorId: string | null, reason?: string | null) {
    if (!companyId) return;
    const current = (await query('SELECT house_id FROM user_houses WHERE user_id = $1', [userId])).rows.map((r: any) => String(r.house_id));
    await query(
      `UPDATE user_house_assignments SET ended_at = now(), ended_by = $3, end_reason = COALESCE($4, end_reason, 'Allocation ended')
        WHERE user_id = $1 AND ended_at IS NULL AND NOT (house_id::text = ANY($2::text[]))`,
      [userId, current, actorId, reason || null]
    );
    for (const houseId of current) {
      await query(
        `INSERT INTO user_house_assignments (company_id, user_id, house_id, started_by)
         SELECT $1, $2, $3, $4
          WHERE NOT EXISTS (SELECT 1 FROM user_house_assignments WHERE user_id = $2 AND house_id = $3 AND ended_at IS NULL)`,
        [companyId, userId, houseId, actorId]
      );
    }
  },

  async setJobTitle(userId: string, jobTitle: string | null) {
    await query(
      `INSERT INTO user_profiles (user_id, job_title) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET job_title = EXCLUDED.job_title, updated_at = NOW()`,
      [userId, jobTitle ? String(jobTitle).trim().slice(0, 120) : null]
    );
  },

  async assertUser(userId: string, companyId: string) {
    const r = await query('SELECT id, status, company_id FROM users WHERE id = $1 AND company_id = $2', [userId, companyId]);
    if (!r.rows[0]) throw new Error('User not found');
    return r.rows[0];
  },

  async history(userId: string, companyId: string) {
    await this.assertUser(userId, companyId);
    const r = await query(
      `SELECT a.id, a.house_id, h.name AS house_name, a.started_at, a.ended_at, a.end_reason,
              NULLIF(TRIM(COALESCE(sb.first_name,'') || ' ' || COALESCE(sb.last_name,'')), '') AS started_by_name,
              NULLIF(TRIM(COALESCE(eb.first_name,'') || ' ' || COALESCE(eb.last_name,'')), '') AS ended_by_name
         FROM user_house_assignments a
         JOIN houses h ON h.id = a.house_id
         LEFT JOIN users sb ON sb.id = a.started_by
         LEFT JOIN users eb ON eb.id = a.ended_by
        WHERE a.user_id = $1 AND a.company_id = $2
        ORDER BY (a.ended_at IS NULL) DESC, a.started_at DESC`,
      [userId, companyId]
    );
    return r.rows;
  },

  /** Move a staff member from one site to another; the former site's assignment is closed, not removed. */
  async move(userId: string, companyId: string, fromHouseId: string, toHouseId: string, reason: string, actorId: string) {
    const user = await this.assertUser(userId, companyId);
    if (user.status !== 'active') throw new Error('Only active staff can be moved.');
    if (!toHouseId) throw new Error('Choose the destination service.');
    if (fromHouseId === toHouseId) throw new Error('Choose a different service.');
    const dest = await query('SELECT id FROM houses WHERE id = $1 AND company_id = $2', [toHouseId, companyId]);
    if (!dest.rows[0]) throw new Error('Service not found');
    if (fromHouseId) await query('DELETE FROM user_houses WHERE user_id = $1 AND house_id = $2', [userId, fromHouseId]);
    await query(
      `INSERT INTO user_houses (user_id, house_id, company_id) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, house_id) DO NOTHING`,
      [userId, toHouseId, companyId]
    );
    await this.syncFromCurrent(userId, companyId, actorId, reason ? `Moved: ${String(reason).trim()}` : 'Moved');
    await audit(companyId, actorId, 'user.moved', 'user', { user_id: userId, from_house_id: fromHouseId || null, to_house_id: toHouseId, reason: reason || null });
    return this.history(userId, companyId);
  },

  /** Archive a staff account: sign-in stops, allocations end, every record is kept. */
  async archiveUser(userId: string, companyId: string, actorId: string, reason?: string) {
    await this.assertUser(userId, companyId);
    if (userId === actorId) throw new Error('You cannot archive your own account.');
    await query(
      `UPDATE users SET status = 'archived', archived_at = now(), archived_by = $3, archive_reason = $4, updated_at = now()
        WHERE id = $1 AND company_id = $2`,
      [userId, companyId, actorId, reason ? String(reason).trim() : null]
    );
    await query('DELETE FROM user_houses WHERE user_id = $1', [userId]);
    await this.syncFromCurrent(userId, companyId, actorId, 'Archived');
    await authService.revokeAllForUser(userId);
    await audit(companyId, actorId, 'user.archived', 'user', { user_id: userId, reason: reason || null });
    return { id: userId, status: 'archived' };
  },

  async reactivateUser(userId: string, companyId: string, actorId: string | null = null) {
    await this.assertUser(userId, companyId);
    await query(
      `UPDATE users SET status = 'active', archived_at = NULL, archived_by = NULL, archive_reason = NULL, updated_at = now()
        WHERE id = $1 AND company_id = $2`,
      [userId, companyId]
    );
    await audit(companyId, actorId, 'user.reactivated', 'user', { user_id: userId });
    return { id: userId, status: 'active' };
  },

  async setServiceUserActive(serviceUserId: string, companyId: string, active: boolean, actorId: string, reason?: string) {
    const r = await query(
      `UPDATE service_users su
          SET is_active = $3,
              deactivated_at = CASE WHEN $3 THEN NULL ELSE now() END,
              deactivated_by = CASE WHEN $3 THEN NULL ELSE $4::uuid END,
              deactivation_reason = CASE WHEN $3 THEN NULL ELSE $5 END,
              updated_at = now()
         FROM houses h
        WHERE su.id = $1 AND h.id = su.house_id AND h.company_id = $2
        RETURNING su.id, su.is_active, su.deactivated_at, su.deactivation_reason`,
      [serviceUserId, companyId, active, actorId, reason ? String(reason).trim() : null]
    );
    if (!r.rows[0]) throw new Error('Service user not found');
    await audit(companyId, actorId, active ? 'service_user.reactivated' : 'service_user.deactivated', 'service_user', { service_user_id: serviceUserId, reason: reason || null });
    return r.rows[0];
  },

  async getRetention(companyId: string) {
    const r = await query('SELECT retention_years, retention_start FROM companies WHERE id = $1', [companyId]);
    return r.rows[0] || { retention_years: 5, retention_start: 'archived_date' };
  },

  async updateRetention(companyId: string, actorId: string, body: { retention_years?: number; retention_start?: string }) {
    const years = Math.round(Number(body.retention_years));
    if (!(years >= 1 && years <= 50)) throw new Error('Retention period must be between 1 and 50 years.');
    const start = String(body.retention_start || 'archived_date');
    if (!RETENTION_STARTS.includes(start)) throw new Error('Choose when the retention period starts.');
    await query('UPDATE companies SET retention_years = $2, retention_start = $3, updated_at = now() WHERE id = $1', [companyId, years, start]);
    await audit(companyId, actorId, 'retention_policy.updated', 'company', { retention_years: years, retention_start: start });
    return this.getRetention(companyId);
  },

  /** Archived staff and inactive service users, with the date each becomes due for review. */
  async archive(companyId: string) {
    const policy = await this.getRetention(companyId);
    const staff = await query(
      `SELECT u.id, (u.first_name || ' ' || u.last_name) AS name, u.email, u.role,
              (SELECT up.job_title FROM user_profiles up WHERE up.user_id = u.id) AS job_title,
              u.archived_at, u.archive_reason, u.last_login,
              (SELECT MAX(COALESCE(a.ended_at, a.started_at)) FROM user_house_assignments a WHERE a.user_id = u.id) AS last_assignment_at,
              (SELECT string_agg(DISTINCT h.name, ', ') FROM user_house_assignments a JOIN houses h ON h.id = a.house_id WHERE a.user_id = u.id) AS services
         FROM users u
        WHERE u.company_id = $1 AND u.status = 'archived'
        ORDER BY u.archived_at DESC NULLS LAST`,
      [companyId]
    );
    const people = await query(
      `SELECT su.id, su.display_name AS name, h.name AS house_name, su.deactivated_at, su.deactivation_reason, su.updated_at,
              (SELECT MAX(COALESCE(p.ended_at, p.started_at)) FROM service_user_placements p WHERE p.service_user_id = su.id) AS last_placement_at
         FROM service_users su JOIN houses h ON h.id = su.house_id
        WHERE h.company_id = $1 AND su.is_active = false
        ORDER BY COALESCE(su.deactivated_at, su.updated_at) DESC`,
      [companyId]
    );
    const due = (from: string | null) => {
      if (!from) return null;
      const d = new Date(from); d.setFullYear(d.getFullYear() + Number(policy.retention_years || 5));
      return d.toISOString();
    };
    const startOf = (archived: string | null, lastActivity: string | null, endOfService: string | null) =>
      policy.retention_start === 'last_activity' ? (lastActivity || archived)
        : policy.retention_start === 'end_of_service' ? (endOfService || archived) : archived;
    return {
      policy,
      staff: staff.rows.map((s: any) => ({ ...s, review_due_at: due(startOf(s.archived_at, s.last_login || s.archived_at, s.last_assignment_at)) })),
      service_users: people.rows.map((p: any) => {
        const archived = p.deactivated_at || p.updated_at;
        return { ...p, review_due_at: due(startOf(archived, p.updated_at, p.last_placement_at)) };
      }),
    };
  },
};
