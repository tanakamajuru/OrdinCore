import './config/env';
import http from 'http';
import app from './app';
import { getPool } from './config/database';
import { redis } from './config/redis';
import { initSocketServer } from './websocket/socket.server';
import { refreshEscalationSLAs } from './services/escalations.service';
import { startReportWorker } from './workers/report.worker';
import { startAnalyticsWorker } from './workers/analytics.worker';
import { startNotificationWorker } from './workers/notification.worker';
import { startPatternWorker } from './workers/pattern.worker';
import { startDailyGovernanceWorker, scheduleDailyGovernanceCheck } from './workers/dailyGovernanceCheck.worker';
import { startActionEffectivenessPromptWorker } from './workers/actionEffectivenessPrompt.worker';
import { startSafeguardingEscalationWorker } from './workers/safeguardingEscalation.worker';
import { startEffectivenessReminderWorker } from './workers/effectivenessReminder.worker';
import { startRecurrenceWatchWorker } from './workers/recurrenceWatch.worker';
import { startNoSignalPromptWorker } from './workers/noSignalPrompt.worker';
import { startActionEffectivenessWorker } from './workers/actionEffectiveness.worker';
import { startRiAssuranceWorker } from './workers/riAssurance.worker';
import { startDirectorGovernanceWorker } from './workers/directorGovernance.worker';
import { startEscalationOverdueWorker } from './workers/escalationOverdue.worker';
import { startActionOverdueWorker } from './workers/actionOverdue.worker';
import { startActionAdvanceReminderWorker } from './workers/actionAdvanceReminder.worker';
import { startActionPatternWorker } from './workers/actionPattern.worker';
import { startTrajectoryRefreshWorker } from './workers/trajectoryRefresh.worker';
import { startSignalReconciliationWorker } from './workers/signalReconciliation.worker';
import { startGovernanceRhythmWorker } from './workers/governanceRhythm.worker';
import { startPilotNotificationRetryWorker, schedulePilotNotificationRetry } from './workers/pilotNotificationRetry.worker';
import { Queue } from 'bullmq';
import { redisConnection } from './config/redis';
import { eventBus, EVENTS } from './events/eventBus';
import logger from './utils/logger';

const PORT = parseInt(process.env.PORT || '3001', 10);

// ─── Create HTTP Server ───────────────────────────────────────────────────────
const httpServer = http.createServer(app);

// ─── Initialize Socket.IO ────────────────────────────────────────────────────
initSocketServer(httpServer);

// ─── Start BullMQ Workers ────────────────────────────────────────────────────
logger.info('Initializing Background Worker Engines...');
const startSafeWorker = (name: string, starter: Function) => {
  try {
    return starter();
  } catch (err) {
    logger.warn(`Failed to start ${name} worker. It will retry automatically when Redis is available.`);
    return { close: () => Promise.resolve(), stop: () => Promise.resolve() };
  }
};

const reportWorker = startSafeWorker('Report', startReportWorker);
const analyticsWorker = startSafeWorker('Analytics', startAnalyticsWorker);
const notificationWorker = startSafeWorker('Notification', startNotificationWorker);
const patternWorker = startSafeWorker('Pattern', startPatternWorker);
const dailyGovWorker = startSafeWorker('DailyGov', startDailyGovernanceWorker);
scheduleDailyGovernanceCheck();
const effortWorker = startSafeWorker('Effort', startActionEffectivenessPromptWorker);
const safeguardingWorker = startSafeWorker('Safeguarding', startSafeguardingEscalationWorker);
const effectivenessReminderWorker = startSafeWorker('Effectiveness', startEffectivenessReminderWorker);
const recurrenceWatchWorker = startSafeWorker('Recurrence', startRecurrenceWatchWorker);
const noSignalPromptWorker = startSafeWorker('NoSignal', startNoSignalPromptWorker);
const actionEffectivenessWorker = startSafeWorker('ActionEffectiveness', startActionEffectivenessWorker);
const riAssuranceWorker = startSafeWorker('RIAssurance', startRiAssuranceWorker);
const directorGovernanceWorker = startSafeWorker('DirectorGov', startDirectorGovernanceWorker);
// Overdue-escalation sweep + action-pattern rules (11/12/13) were previously only
// started by the separate run_workers.ts entrypoint, so they never ran in production.
const escalationOverdueWorker = startSafeWorker('EscalationOverdue', startEscalationOverdueWorker);
const actionOverdueWorker = startSafeWorker('ActionOverdue', startActionOverdueWorker);
const actionAdvanceReminderWorker = startSafeWorker('ActionAdvanceReminder', startActionAdvanceReminderWorker);
const actionPatternWorker = startSafeWorker('ActionPattern', startActionPatternWorker);
const governanceRhythmWorker = startSafeWorker('GovernanceRhythm', startGovernanceRhythmWorker);
const trajectoryRefreshWorker = startSafeWorker('TrajectoryRefresh', startTrajectoryRefreshWorker);
const signalReconciliationWorker = startSafeWorker('SignalReconciliation', startSignalReconciliationWorker);
const pilotNotificationRetryWorker = startSafeWorker('PilotNotificationRetry', startPilotNotificationRetryWorker);
schedulePilotNotificationRetry();


// Simple schedule triggers for daily jobs
// bullmq v6: Queue.add's `repeat` option was removed — recurring jobs now go through
// Queue.upsertJobScheduler(schedulerId, repeatOpts, jobTemplate).
const riQueue = new Queue('ri-assurance', { connection: redisConnection });
riQueue.upsertJobScheduler('osp-delta', { pattern: '0 1 * * *' }, { name: 'osp-delta', data: {} }); // 1 AM daily
riQueue.upsertJobScheduler('deputy-cover', { pattern: '0 */6 * * *' }, { name: 'deputy-cover', data: {} }); // Every 6h
riQueue.upsertJobScheduler('unacknowledged-reminders', { pattern: '0 */6 * * *' }, { name: 'unacknowledged-reminders', data: {} }); // Every 6h
riQueue.upsertJobScheduler('heatmap-refresh', { pattern: '0 * * * *' }, { name: 'heatmap-refresh', data: {} }); // Hourly

new Queue('effectiveness-reminder', { connection: redisConnection }).upsertJobScheduler('run', { pattern: '0 */6 * * *' }, { name: 'run', data: {} });
new Queue('recurrence-watch', { connection: redisConnection }).upsertJobScheduler('run', { pattern: '0 1 * * *' }, { name: 'run', data: {} });
new Queue('no-signal-prompt', { connection: redisConnection }).upsertJobScheduler('run', { pattern: '0 9 * * *' }, { name: 'run', data: {} });
// Simple schedule trigger for the prompt worker
new Queue('action-effectiveness-prompt', { connection: redisConnection }).upsertJobScheduler('action-effectiveness-prompt', { pattern: '0 * * * *' }, { name: 'action-effectiveness-prompt', data: {} });
new Queue('action-effectiveness', { connection: redisConnection }).upsertJobScheduler('run', { pattern: '0 */6 * * *' }, { name: 'run', data: {} });
// Signal durability net — re-enqueue any persisted-but-unevaluated signal for pattern detection.
new Queue('signal-reconciliation', { connection: redisConnection }).upsertJobScheduler('run', { pattern: '0 * * * *' }, { name: 'run', data: {} }); // hourly

// Director Governance Scheduling
const directorQueue = new Queue('director-governance', { connection: redisConnection });
directorQueue.upsertJobScheduler('detect-control-failures', { pattern: '0 */6 * * *' }, { name: 'detect-control-failures', data: {} }); // Every 6h
directorQueue.upsertJobScheduler('publish-monthly-reports', { pattern: '0 2 1 * *' }, { name: 'publish-monthly-reports', data: {} }); // 2 AM on 1st of month


// ─── Event Bus: Wire up global listeners ─────────────────────────────────────
eventBus.on(EVENTS.RISK_ESCALATED, (payload) => {
  logger.info('Risk escalated event received', payload);
  // Additional side effects can go here (e.g. push notification to escalated_to user)
});

eventBus.on(EVENTS.GOVERNANCE_OVERDUE, (payload) => {
  logger.warn('Governance pulse overdue', payload);
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────────
const shutdown = async (signal: string) => {
  logger.info(`${signal} received. Starting graceful shutdown...`);
  httpServer.close(async () => {
    logger.info('HTTP server closed');
    try {
      await reportWorker.close();
      await analyticsWorker.close();
      await notificationWorker.close();
      await patternWorker.close();
      await dailyGovWorker.close();
      await effortWorker.stop();
      await safeguardingWorker.stop();
      await effectivenessReminderWorker.close();
      await recurrenceWatchWorker.close();
      await noSignalPromptWorker.close();
      await actionEffectivenessWorker.close();
      await riAssuranceWorker.close();
      await directorGovernanceWorker.close();
      await escalationOverdueWorker.close();
      await actionOverdueWorker.close();
      await actionAdvanceReminderWorker.close();
      await actionPatternWorker.close();
      await governanceRhythmWorker.close();
      await trajectoryRefreshWorker.close();
      await getPool().end();

      await redis.quit();
      logger.info('All connections closed. Exiting.');
      process.exit(0);
    } catch (err) {
      logger.error('Error during shutdown', err);
      process.exit(1);
    }
  });
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection', reason);
  process.exit(1);
});

// ─── Start Server ─────────────────────────────────────────────────────────────
httpServer.listen(PORT, () => {
  // Load the editable escalation SLAs into cache (falls back to defaults if pre-migration).
  refreshEscalationSLAs().catch(() => { /* non-fatal */ });
  logger.info(`
  ╔═══════════════════════════════════════════════════════╗
  ║            🏥  Ordin Core Backend v1.0.0              ║
  ╠═══════════════════════════════════════════════════════╣
  ║  Server:   http://localhost:${PORT}                      ║
  ║  API:      http://localhost:${PORT}/api/v1               ║
  ║  Swagger:  http://localhost:${PORT}/api-docs             ║
  ║  Health:   http://localhost:${PORT}/health               ║
  ║  Env:      ${process.env.NODE_ENV || 'development'}                          ║
  ╚═══════════════════════════════════════════════════════╝
  `);
});

export default httpServer;
