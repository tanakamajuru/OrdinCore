import { query } from '../config/database';
import { v4 as uuidv4 } from 'uuid';

export class CompanyService {
  async create(data: { name: string; domain?: string; plan?: string; email?: string; phone?: string; address?: string; sector?: string }) {
    const id = uuidv4();
    // A provider may run one sector or both. Sector is applied per-service (house);
    // MIXED means "this provider operates both libraries" and unlocks both when a
    // service or company-level view is loaded. Anything unrecognised defaults to SL.
    const ALLOWED_SECTORS = ['SUPPORTED_LIVING', 'DOMICILIARY', 'MIXED'];
    const sector = ALLOWED_SECTORS.includes(String(data.sector)) ? String(data.sector) : 'SUPPORTED_LIVING';
    const result = await query(
      `INSERT INTO companies (id, name, domain, plan, email, phone, address, sector)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, data.name, data.domain || null, data.plan || 'starter', data.email || null, data.phone || null, data.address || null, sector]
    );
    const company = result.rows[0];

    // Seed the standard risk categories (from the governance domains) so the Risk
    // Promotion form works immediately for this company — without categories the
    // Register button can never enable and nothing can be promoted (see migration 070).
    try {
      await query(
        `INSERT INTO risk_categories (id, company_id, name, description, color)
         SELECT uuid_generate_v4(), $1, d.name, d.description, '#ef4444'
         FROM (SELECT DISTINCT ON (LOWER(name)) name, description FROM governance_domains ORDER BY LOWER(name), name) d
         WHERE NOT EXISTS (SELECT 1 FROM risk_categories rc WHERE rc.company_id = $1 AND LOWER(rc.name) = LOWER(d.name))`,
        [company.id]
      );
    } catch (err) {
      console.error('Failed to seed risk categories for new company:', err);
    }

    // Initialize default Governance Template for the new company.
    // Each company gets its OWN template id — a shared hardcoded id with
    // ON CONFLICT DO NOTHING meant only the first-ever company received a
    // template and every later company silently got none (its default
    // questions then attached to the wrong template/company).
    try {
      const templateId = uuidv4();
      // Resolve a real SUPER_ADMIN at runtime. A stale hardcoded id here no longer
      // exists in the users table, so the FK on created_by rejected every insert and
      // no company ever received its default template. Fall back to NULL (nullable).
      const adminRes = await query(`SELECT id FROM users WHERE role='SUPER_ADMIN' ORDER BY created_at LIMIT 1`);
      const systemAdminId = adminRes.rows[0]?.id || null;

      await query(
        `INSERT INTO governance_templates (id, company_id, name, description, frequency, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
         ON CONFLICT (id) DO NOTHING`,
        [templateId, company.id, 'Standard Governance Pulse', 'Standard daily governance and risk check', 'daily', systemAdminId]
      );

      // Add default questions
      const questions = [
        { q: 'Have any new risks emerged since the last pulse?', t: 'yes_no' },
        { q: 'Are any existing risks increasing or deteriorating?', t: 'yes_no' },
        { q: 'Any safeguarding concerns or indicators this week?', t: 'yes_no' },
        { q: 'Any operational pressures affecting service stability?', t: 'multiple_choice' },
        { q: 'Does anything require leadership attention?', t: 'yes_no' }
      ];

      for (let i = 0; i < questions.length; i++) {
        await query(
          `INSERT INTO governance_questions (id, template_id, company_id, question, question_type, required, order_index, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT DO NOTHING`,
          [uuidv4(), templateId, company.id, questions[i].q, questions[i].t, true, i]
        );
      }
    } catch (err) {
      console.error('Failed to initialize default governance template for company:', company.id, err);
    }

    return company;
  }

  async findAll(limit = 50, offset = 0) {
    const result = await query(
      `SELECT c.*, 
        (SELECT COUNT(*) FROM users WHERE company_id = c.id) AS user_count,
        (SELECT COUNT(*) FROM houses WHERE company_id = c.id) AS house_count
       FROM companies c ORDER BY c.created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const total = await query('SELECT COUNT(*) FROM companies');
    return { companies: result.rows, total: parseInt(total.rows[0].count) };
  }

  async findById(id: string) {
    const result = await query(
      `SELECT c.*,
        (SELECT COUNT(*) FROM users WHERE company_id = c.id) AS user_count,
        (SELECT COUNT(*) FROM houses WHERE company_id = c.id) AS house_count
       FROM companies c WHERE c.id = $1`, [id]
    );
    return result.rows[0] || null;
  }

  async update(id: string, data: Partial<{ name: string; domain: string; status: string; plan: string; email: string; phone: string; address: string; logo_url: string; sector: string; care_model: string; is_pilot: boolean; founding_rate_expires_at: string | null }>) {
    const allowed = ['name', 'domain', 'status', 'plan', 'email', 'phone', 'address', 'logo_url', 'sector', 'care_model', 'is_pilot', 'founding_rate_expires_at'];
    const filteredData: Record<string, unknown> = {};
    for (const key of allowed) { if (key in data) filteredData[key] = (data as Record<string, unknown>)[key]; }
    // Founding-customer rate (Proposed Revision, 8 Dec 2026): converting a pilot to paid starts
    // its own 15%-off window automatically, unless the caller explicitly set the date itself.
    if (filteredData.is_pilot === false && !('founding_rate_expires_at' in filteredData)) {
      const current = await query('SELECT is_pilot FROM companies WHERE id = $1', [id]);
      if (current.rows[0]?.is_pilot) {
        const until = new Date(); until.setMonth(until.getMonth() + 3);
        filteredData.founding_rate_expires_at = until.toISOString().slice(0, 10);
      }
    }
    const fields = Object.keys(filteredData).map((k, i) => `${k} = $${i + 2}`).join(', ');
    const values = Object.values(filteredData);
    const result = await query(
      `UPDATE companies SET ${fields}, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, ...values]
    );
    return result.rows[0];
  }

  async delete(id: string) {
    await query("UPDATE companies SET status = 'suspended', updated_at = NOW() WHERE id = $1", [id]);
  }
}

export const companyService = new CompanyService();
