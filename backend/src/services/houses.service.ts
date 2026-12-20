import { query } from '../config/database';
import { housesRepo } from '../repositories/houses.repo';
import { billingEntitlementService } from './billingEntitlement.service';

const BILLABLE_SECTORS = new Set(['SUPPORTED_LIVING', 'MIXED']);

// Billing developer handoff v1, 16 Dec 2026, §4/§6: every price-affecting write gets an
// append-only audit row, computed server-side from the same engine the price notice previewed --
// never trusting a client-supplied band/amount. Best-effort: a logging failure must never block
// the address change itself.
async function logCapacityChange(
  company_id: string, house_id: string, sector: string | undefined,
  oldCapacity: number | null, newCapacity: number, requestedBy?: string,
) {
  if (!sector || !BILLABLE_SECTORS.has(sector) || oldCapacity === newCapacity) return;
  try {
    const preview = await billingEntitlementService.previewSupportedLivingChange(company_id, newCapacity, oldCapacity !== null ? house_id : undefined);
    const needsApproval = oldCapacity !== null && newCapacity < oldCapacity;
    await query(
      `INSERT INTO billing_change_log (company_id, entity_type, entity_id, field, old_value, new_value, old_band, new_band, monthly_effect_pence, status, requested_by, effective_from)
       VALUES ($1, 'address', $2, 'capacity', $3, $4, $5, $6, $7, $8, $9, (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date)`,
      [company_id, house_id, oldCapacity !== null ? String(oldCapacity) : null, String(newCapacity),
       preview.oldBand, preview.newBand, preview.monthlyEffectPence, needsApproval ? 'pending' : 'applied', requestedBy || null]
    );
  } catch { /* evidence-only: never blocks the write it describes */ }
}

export class HousesService {
  async create(company_id: string, data: { name: string; address?: string; postcode?: string; city?: string; capacity?: number; manager_id?: string; sector?: string }, requestedBy?: string) {
    const house = await housesRepo.create({ company_id, ...data });
    await logCapacityChange(company_id, house.id, data.sector, null, Math.max(1, Number(data.capacity) || 1), requestedBy);
    return house;
  }

  async findAll(company_id: string, filters: Record<string, unknown> = {}, page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const [houses, total] = await Promise.all([
      housesRepo.findByCompany(company_id, filters, limit, offset),
      housesRepo.countByCompany(company_id, filters),
    ]);
    return { houses, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async findById(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const users = await housesRepo.getUsers(id, company_id);
    return { ...house, users };
  }

  async update(id: string, company_id: string, data: any, requestedBy?: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const updated = await housesRepo.update(id, company_id, data);
    if (data && data.capacity !== undefined) {
      const sector = data.sector || house.sector;
      const oldCapacity = Math.max(1, Number(house.capacity) || 1);
      const newCapacity = Math.max(1, Number(data.capacity) || 1);
      await logCapacityChange(company_id, id, sector, oldCapacity, newCapacity, requestedBy);
    }
    return updated;
  }

  async delete(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    await housesRepo.delete(id, company_id);
  }

  async getStaff(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    return housesRepo.getUsers(id, company_id);
  }

  async assignStaff(id: string, company_id: string, user_id: string, role_in_house?: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    return housesRepo.assignStaff(id, company_id, user_id, role_in_house);
  }

  async removeStaff(id: string, company_id: string, user_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    await housesRepo.removeStaff(id, company_id, user_id);
  }

  async getSettings(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    return housesRepo.getSettings(id, company_id);
  }

  async updateSettings(id: string, company_id: string, settings: any) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    return housesRepo.updateSettings(id, company_id, settings);
  }

  async getRisks(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const { query } = await import('../config/database');
    const result = await query(`SELECT * FROM risks WHERE house_id = $1 AND company_id = $2`, [id, company_id]);
    return result.rows;
  }

  async getIncidents(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const { query } = await import('../config/database');
    const result = await query(`SELECT * FROM incidents WHERE house_id = $1 AND company_id = $2`, [id, company_id]);
    return result.rows;
  }

  async getGovernancePulses(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const { query } = await import('../config/database');
    const result = await query(`SELECT * FROM governance_pulses WHERE house_id = $1 AND company_id = $2`, [id, company_id]);
    return result.rows;
  }

  async getServiceUsers(id: string, company_id: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const { query } = await import('../config/database');
    const result = await query(
      `SELECT * FROM service_users WHERE house_id = $1 AND is_active = true ORDER BY display_name`, 
      [id]
    );
    return result.rows;
  }

  async addServiceUser(id: string, company_id: string, data: { first_name: string; last_name: string }) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const { query } = await import('../config/database');
    const result = await query(
      `INSERT INTO service_users (house_id, first_name, last_name) VALUES ($1, $2, $3) RETURNING *`, 
      [id, data.first_name, data.last_name]
    );
    return result.rows[0];
  }

  async validatePatient(id: string, company_id: string, name: string) {
    const house = await housesRepo.findById(id, company_id);
    if (!house) throw new Error('House not found');
    const cleanName = name.trim().replace(/\s+/g, ' ');
    const { query } = await import('../config/database');
    const result = await query(
      `SELECT id FROM service_users WHERE house_id = $1 AND LOWER(display_name) = LOWER($2) AND is_active = true LIMIT 1`, 
      [id, cleanName]
    );
    return result.rows.length > 0;
  }
}

export const housesService = new HousesService();
