import { Worker, Queue, Job } from 'bullmq';
import { redisConnection } from '../config/redis';
import { query } from '../config/database';
import { governanceRhythmService } from '../services/governanceRhythm.service';
import logger from '../utils/logger';

// Governance Rhythm brief (30 Dec 2026): a daily sweep that generates the next due occurrence for
// every active recurring governance schedule, company by company. Generation itself is idempotent
// (governanceRhythmService.generateOccurrences / risk_actions' schedule+period unique index), so a
// missed run, a retry, or two overlapping sweeps never create duplicate occurrences.
export const startGovernanceRhythmWorker = () => {
  const queueName = 'governance-rhythm-sweep';
  const queue = new Queue(queueName, { connection: redisConnection });

  queue.upsertJobScheduler(
    'sweep',
    { every: 24 * 60 * 60 * 1000 },
    { name: 'sweep', data: {}, opts: { removeOnComplete: true, removeOnFail: true } }
  ).catch((err) => logger.error('Failed to schedule governance-rhythm sweep', err));

  const worker = new Worker(
    queueName,
    async (_job: Job) => {
      const companies = (await query(
        `SELECT DISTINCT company_id FROM governance_schedules WHERE active=true`
      )).rows;
      let created = 0;
      let signalsRetried = 0;
      for (const c of companies) {
        try {
          const rows = await governanceRhythmService.generateOccurrences(c.company_id);
          created += rows.length;
        } catch (err) {
          logger.warn(`Governance Rhythm sweep failed for company ${c.company_id}`, err);
        }
        // G04: retry any material-concern signal that failed (or never ran) to be created when its
        // supervision outcome was originally recorded -- the occurrence itself is never lost, but
        // without this the signal behind it could stay stranded indefinitely.
        try {
          const retried = await governanceRhythmService.retryPendingSignals(c.company_id);
          signalsRetried += retried.created;
        } catch (err) {
          logger.warn(`Governance Rhythm signal retry failed for company ${c.company_id}`, err);
        }
      }
      logger.info(`Governance Rhythm sweep: ${companies.length} company(ies), ${created} occurrence(s) created, ${signalsRetried} pending signal(s) created`);
      return { companies: companies.length, created, signalsRetried };
    },
    { connection: redisConnection }
  );

  worker.on('failed', (job, err) => logger.error(`Governance Rhythm sweep job ${job?.id} failed`, err));
  return worker;
};
