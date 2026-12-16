import { Queue, Worker, Job } from 'bullmq';
import { redisConnection } from '../config/redis';
import { query } from '../config/database';
import { trajectoryForCluster, trajectoryForRisk } from '../services/trajectory.service';
import logger from '../utils/logger';
import { captureCrossServiceRiskTrajectory, toObservation, type Observation } from '../services/crossServiceRiskTrajectory.service';

export const startTrajectoryRefreshWorker = () => {
  const name = 'trajectory-refresh';
  const queue = new Queue(name, { connection: redisConnection });
  queue.upsertJobScheduler(
    'refresh',
    { every: 60 * 60 * 1000 },
    { name: 'refresh', data: {}, opts: { removeOnComplete: true, removeOnFail: true } }
  ).catch((e) => logger.error('Failed to schedule trajectory refresh', e));
  return new Worker(name, async (_job: Job) => {
    const clusters = (await query(`SELECT id FROM canonical_pattern_state_v WHERE is_active`)).rows;
    for (const c of clusters) {
      const tr = await trajectoryForCluster(c.id);
      await query(`UPDATE signal_clusters SET trajectory=$1, updated_at=NOW() WHERE id=$2 AND trajectory::text IS DISTINCT FROM $1`, [tr.direction, c.id]);
    }
    const risks = (await query(`SELECT id, source_cluster_id FROM canonical_risk_state_v WHERE is_active`)).rows;
    const observations: Observation[] = [];
    for (const r of risks) {
      const tr = await trajectoryForRisk(r.id, r.source_cluster_id);
      observations.push(toObservation(r.id, tr));
      await query(`UPDATE risks SET trajectory=$1, updated_at=NOW() WHERE id=$2 AND trajectory::text IS DISTINCT FROM $1`, [tr.direction, r.id]);
    }
    // Reporting failures must not interrupt the canonical trajectory refresh.
    try { await captureCrossServiceRiskTrajectory(observations); }
    catch (e) { logger.error('Cross-service risk trajectory snapshot failed', e); }
    return { clusters: clusters.length, risks: risks.length, calculationVersion: 'trajectory-v3' };
  }, { connection: redisConnection });
};
