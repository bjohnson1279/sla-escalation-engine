#!/usr/bin/env node
import Fastify from 'fastify';
import { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { createMetricsRegistry } from '../http/metrics.js';
import { registerWorkerApi } from './api.js';
import { loadConfig, loadPolicies } from './config.js';
import { EscalationWorker } from './escalation-worker.js';
import { startLoop } from './loop.js';
import { registerWorkerMetrics } from './metrics.js';
import { WorkerStore } from './store.js';
import { createWebhookSender } from './webhook.js';

const WEBHOOK_TIMEOUT_MS = 15_000;
const CLEANUP_INTERVAL_MS = 3_600_000;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const engine = new EvaluateSlaUseCase(loadPolicies(config.WORKER_POLICIES_FILE));
  const store = new WorkerStore(config.WORKER_DB_PATH);
  const app = Fastify({ logger: true });
  const registry = createMetricsRegistry();
  const worker = new EscalationWorker({
    store,
    engine,
    logger: app.log,
    onAttempt: registerWorkerMetrics(registry, store),
    maxLateMs: config.WORKER_MAX_LATE_HOURS * 3_600_000,
    ...(config.WORKER_REMINDER_MINUTES > 0 && {
      reminders: {
        everyMinutes: config.WORKER_REMINDER_MINUTES,
        limit: config.WORKER_REMINDER_LIMIT,
      },
    }),
    ...(config.WORKER_RETENTION_DAYS > 0 && {
      retentionMs: config.WORKER_RETENTION_DAYS * 86_400_000,
    }),
    send: createWebhookSender({
      url: config.WEBHOOK_URL,
      secret: config.WEBHOOK_SECRET,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
    }),
  });
  registerWorkerApi(app, { worker, store, apiToken: config.WORKER_API_TOKEN, registry });

  // Policies may have changed while the worker was down.
  store.scheduleAllOpenTickets(Date.now());
  await app.listen({ host: config.WORKER_HOST, port: config.WORKER_PORT });

  // Separate loops, so a slow receiver never delays checking tickets.
  const stopChecks = startLoop(
    () => worker.checkDueTickets(),
    config.WORKER_POLL_MS,
    (err) => app.log.error({ err }, 'Checking tickets failed'),
  );
  const stopDeliveries = startLoop(
    () => worker.deliverDue(),
    config.WORKER_POLL_MS,
    (err) => app.log.error({ err }, 'Delivering webhooks failed'),
  );

  const stopCleanup = startLoop(
    () => worker.deleteOldTickets(),
    CLEANUP_INTERVAL_MS,
    (err) => app.log.error({ err }, 'Deleting old tickets failed'),
  );

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    await Promise.all([app.close(), stopChecks(), stopDeliveries(), stopCleanup()]);
    store.close();
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
