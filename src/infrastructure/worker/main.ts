#!/usr/bin/env node
import Fastify from 'fastify';
import { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { createMetricsRegistry } from '../http/metrics.js';
import { registerWorkerApi } from './api.js';
import {
  defaultTarget,
  findUnusedTargets,
  loadConfig,
  loadJira,
  loadPolicies,
  loadTargets,
  type WebhookTarget,
} from './config.js';
import { EscalationWorker } from './escalation-worker.js';
import { JiraConnector, registerJiraWebhook } from './jira.js';
import { startLoop } from './loop.js';
import { registerWorkerMetrics } from './metrics.js';
import { createSlackSender, SLACK_GAP_MS } from './slack.js';
import { WorkerStore } from './store.js';
import { createWebhookSender } from './webhook.js';

const WEBHOOK_TIMEOUT_MS = 15_000;
const CLEANUP_INTERVAL_MS = 3_600_000;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const policies = loadPolicies(config.WORKER_POLICIES_FILE);
  const targets = loadTargets(config.WORKER_TARGETS_FILE);
  const fallback = defaultTarget(config);
  const jira = loadJira(config, policies);
  const engine = new EvaluateSlaUseCase(policies);
  const store = new WorkerStore(config.WORKER_DB_PATH);
  const app = Fastify({ logger: true });
  const registry = createMetricsRegistry();
  const unused = findUnusedTargets(targets.keys(), policies);
  if (unused.length > 0) {
    app.log.warn({ targets: unused }, 'No policy notifies these webhook targets');
  }
  const sender = (target: WebhookTarget) =>
    target.type === 'slack'
      ? createSlackSender({ url: target.url, timeoutMs: WEBHOOK_TIMEOUT_MS })
      : createWebhookSender({ url: target.url, secret: target.secret, timeoutMs: WEBHOOK_TIMEOUT_MS });
  const worker = new EscalationWorker({
    store,
    engine,
    logger: app.log,
    onAttempt: registerWorkerMetrics(registry, store, [null, ...targets.keys()]),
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
    send: sender(fallback),
    targets: new Map([...targets].map(([name, target]) => [name, sender(target)])),
  });
  registerWorkerApi(app, { worker, store, apiToken: config.WORKER_API_TOKEN, registry });
  if (jira) {
    const connector = new JiraConnector({
      config: jira.config,
      policies,
      worker,
      store,
      logger: app.log,
    });
    registerJiraWebhook(app, { connector, secret: jira.secret });
  }

  // Policies may have changed while the worker was down.
  store.scheduleAllOpenTickets(Date.now());
  await app.listen({ host: config.WORKER_HOST, port: config.WORKER_PORT });

  // Separate loops, so a slow receiver never delays checking tickets or other receivers.
  const stopChecks = startLoop(
    () => worker.checkDueTickets(),
    config.WORKER_POLL_MS,
    (err) => app.log.error({ err }, 'Checking tickets failed'),
  );
  const stopDeliveries = worker.destinations().map((name) => {
    const slack = (name === null ? fallback : targets.get(name))?.type === 'slack';
    return startLoop(
      () => worker.deliverDue(name, slack ? 1 : undefined),
      slack ? Math.max(config.WORKER_POLL_MS, SLACK_GAP_MS) : config.WORKER_POLL_MS,
      (err) => app.log.error({ err, target: name }, 'Delivering webhooks failed'),
      slack ? SLACK_GAP_MS : 0,
    );
  });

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
    await Promise.all([app.close(), stopChecks(), stopCleanup(), ...stopDeliveries.map((stop) => stop())]);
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
