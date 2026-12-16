import { query } from '../config/database';
import type { Trajectory } from './trajectory.service';

export type Direction = 'Improving' | 'Stable' | 'Deteriorating' | 'Insufficient evidence';
export type Observation = { id: string; direction: Direction };
export function toObservation(id: string, tr: Trajectory): Observation {
  return { id, direction: tr.evidence?.sufficientHistory ? tr.direction : 'Insufficient evidence' };
}

// First successful hourly refresh of each UK date; never reconstruct earlier dates.
// All companies are captured in one statement. No client/person names are stored.
export async function captureCrossServiceRiskTrajectory(observations: Observation[]) {
  await query(`
    WITH stamp AS (
      SELECT statement_timestamp() AS captured_at,
             (statement_timestamp() AT TIME ZONE 'Europe/London')::date AS snapshot_date
    ), observations AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, direction text)
    ), scopes AS (
      SELECT company_id, id::text AS service_id, name AS service_name
        FROM canonical_house_state_v WHERE is_active
      UNION ALL
      SELECT DISTINCT company_id, 'strategic', 'Organisation-wide / strategic'
        FROM canonical_house_state_v WHERE is_active
      UNION
      SELECT DISTINCT company_id, 'strategic', 'Organisation-wide / strategic'
        FROM canonical_risk_state_v WHERE is_active
    ), active_risks AS (
      SELECT r.company_id, r.id, r.severity::text AS severity, r.risk_domain::text AS domain,
             CASE WHEN COALESCE(r.services_affected_count,0)>1 OR NULLIF(BTRIM(r.strategic_theme),'') IS NOT NULL
                        OR h.id IS NULL
                  THEN 'strategic' ELSE h.id::text END AS service_id,
             COALESCE(o.direction,'Insufficient evidence') AS direction
        FROM canonical_risk_state_v r
        LEFT JOIN canonical_house_state_v h ON h.id=r.house_id AND h.company_id=r.company_id AND h.is_active
        LEFT JOIN observations o ON o.id=r.id
       WHERE r.is_active
    ), service_rows AS (
      SELECT s.company_id,s.service_id,s.service_name,
        COALESCE(jsonb_agg(jsonb_build_object('id',r.id,'severity',r.severity,
                    'domain',r.domain,'direction',r.direction) ORDER BY r.id)
                    FILTER (WHERE r.id IS NOT NULL),'[]'::jsonb) AS risks
        FROM scopes s LEFT JOIN active_risks r
          ON r.company_id=s.company_id AND r.service_id=s.service_id
       GROUP BY s.company_id,s.service_id,s.service_name
    )
    INSERT INTO cross_service_risk_trajectory_snapshots(company_id,snapshot_date,captured_at,services)
    SELECT s.company_id,t.snapshot_date,t.captured_at,
      jsonb_agg(jsonb_build_object('id',s.service_id,'name',s.service_name,'risks',s.risks) ORDER BY s.service_id)
      FROM service_rows s CROSS JOIN stamp t
      GROUP BY s.company_id,t.snapshot_date,t.captured_at
      ON CONFLICT (company_id,snapshot_date) DO NOTHING
  `, [JSON.stringify(observations)]);
}

export async function getCrossServiceRiskTrajectory(companyId: string, days: 30 | 60 | 90) {
  const result = await query(`
    WITH dates AS (
      SELECT generate_series(
        (NOW() AT TIME ZONE 'Europe/London')::date - ($2::int-1),
        (NOW() AT TIME ZONE 'Europe/London')::date, INTERVAL '1 day'
      )::date AS d
    )
    SELECT d::text AS date, s.captured_at AS "capturedAt", s.services
      FROM dates LEFT JOIN cross_service_risk_trajectory_snapshots s
        ON s.company_id=$1 AND s.snapshot_date=d
      ORDER BY d
  `, [companyId, days]);
  return { days, timezone: 'Europe/London', measure: 'recorded_active_risk_direction_counts', observations: result.rows };
}
