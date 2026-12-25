import { Counter, Gauge, type Registry } from 'prom-client';
import { DELIVERY_STATUSES, type WorkerStore } from './store.js';

/** What happened to one attempt: delivered, to be retried, or given up on. */
export type AttemptOutcome = 'delivered' | 'retry' | 'failed';

/** The `target` label of webhooks sent to WEBHOOK_URL. */
const DEFAULT_TARGET = '(default)';

/** Register the worker's own metrics. Returns the function that counts delivery attempts. */
export function registerWorkerMetrics(
  registry: Registry,
  store: WorkerStore,
  destinations: readonly (string | null)[] = [null],
  now: () => number = Date.now,
): (outcome: AttemptOutcome, target: string | null) => void {
  const registers = [registry];
  const secondsSince = (ms: number | null) => (ms === null ? 0 : Math.max(0, (now() - ms) / 1000));

  // Gauges are read from the database on each scrape, so they are right after a restart too.
  new Gauge({
    name: 'sla_worker_deliveries',
    help: 'Webhook deliveries in the database, by status.',
    labelNames: ['status'],
    registers,
    collect() {
      const counts = store.countDeliveries();
      for (const status of DELIVERY_STATUSES) {
        this.set({ status }, counts.get(status) ?? 0);
      }
    },
  });
  new Gauge({
    name: 'sla_worker_oldest_pending_delivery_age_seconds',
    help: 'Age of the oldest webhook still waiting to be delivered; 0 when there is none.',
    registers,
    collect() {
      this.set(secondsSince(store.oldestPendingDelivery()));
    },
  });
  new Gauge({
    name: 'sla_worker_check_lag_seconds',
    help: 'How long the most overdue ticket check has been waiting; 0 when none is due.',
    registers,
    collect() {
      this.set(secondsSince(store.earliestCheck()));
    },
  });
  new Gauge({
    name: 'sla_worker_ticket_errors',
    help: 'Tickets that could not be evaluated and are no longer checked.',
    registers,
    collect() {
      this.set(store.countTicketErrors());
    },
  });

  const attempts = new Counter({
    name: 'sla_worker_webhook_attempts_total',
    help: 'Webhook delivery attempts since the process started, by destination and outcome.',
    labelNames: ['target', 'outcome'],
    registers,
  });
  for (const target of destinations) {
    for (const outcome of ['delivered', 'retry', 'failed'] satisfies AttemptOutcome[]) {
      attempts.inc({ target: target ?? DEFAULT_TARGET, outcome }, 0);
    }
  }
  return (outcome, target) => attempts.inc({ target: target ?? DEFAULT_TARGET, outcome });
}
