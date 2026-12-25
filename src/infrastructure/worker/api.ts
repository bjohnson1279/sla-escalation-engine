import Fastify, { type FastifyInstance } from 'fastify';
import type { Registry } from 'prom-client';
import { z } from 'zod';
import { TicketEventSchema } from '../../application/schemas.js';
import { createClientIdentifier, requireApiKey } from '../http/auth.js';
import { recordHttpMetrics, serveMetrics } from '../http/metrics.js';
import { registerProblemHandler, sendProblem } from '../http/problem-details.js';
import type { EscalationWorker } from './escalation-worker.js';
import { DELIVERY_STATUSES, type Delivery, type WorkerStore } from './store.js';

const IngestRequestSchema = z
  .object({
    /** Required the first time a ticket is sent; later it switches the ticket's policy. */
    policyId: z.string().min(1).optional(),
    events: z.array(TicketEventSchema).min(1).max(1_000),
  })
  .strict();

const AcknowledgeRequestSchema = z
  .object({ by: z.string().trim().min(1).max(200).optional() })
  .strict();

const DeliveryQuerySchema = z.object({
  status: z.enum(DELIVERY_STATUSES).optional(),
  ticketId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export interface WorkerApiOptions {
  worker: EscalationWorker;
  store: WorkerStore;
  apiToken: string;
  registry: Registry;
  now?: () => number;
}

const toUtc = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function presentDelivery(delivery: Delivery) {
  return {
    id: delivery.id,
    ticketId: delivery.ticketId,
    milestoneId: delivery.milestoneId,
    status: delivery.status,
    attempts: delivery.attempts,
    nextAttemptAtUtc: delivery.status === 'pending' ? toUtc(delivery.nextAttemptAt) : null,
    lastError: delivery.lastError,
    createdAtUtc: toUtc(delivery.createdAt),
    deliveredAtUtc: toUtc(delivery.deliveredAt),
    reminderOf: delivery.reminderOf,
    acknowledgedAtUtc: toUtc(delivery.acknowledgedAt),
    acknowledgedBy: delivery.acknowledgedBy,
    payload: JSON.parse(delivery.payload) as unknown,
  };
}

/** Register the worker's routes on a Fastify instance. Everything but /health needs the token. */
export function registerWorkerApi(app: FastifyInstance, options: WorkerApiOptions): void {
  const { worker, store } = options;
  const now = options.now ?? Date.now;

  const authenticate = createClientIdentifier([{ name: 'worker', key: options.apiToken }]);

  registerProblemHandler(app);
  recordHttpMetrics(app, options.registry);

  app.get('/health', async () => ({ status: 'ok', service: 'sla-escalation-worker' }));

  void app.register(async (scope) => {
    requireApiKey(scope, authenticate);
    serveMetrics(scope, options.registry);
  });

  void app.register(
    async (api) => {
      requireApiKey(api, authenticate);

      const notFound = (reply: Parameters<typeof sendProblem>[0], instance: string, what: string) =>
        sendProblem(reply, {
          type: 'https://sla-escalation-engine.local/problems/not-found',
          title: 'Not Found',
          status: 404,
          detail: `${what} was not found.`,
          instance,
          code: 'NOT_FOUND',
        });

      api.post<{ Params: { ticketId: string } }>('/tickets/:ticketId/events', async (request) => {
        const { policyId, events } = IngestRequestSchema.parse(request.body);
        const { ticketId } = request.params;
        const { evaluation, addedEvents } = worker.ingest(ticketId, policyId, events);
        return {
          ticketId,
          addedEvents,
          slaStatus: evaluation.slaStatus,
          currentState: evaluation.currentState,
          nextCheckAtUtc: toUtc(store.getTicket(ticketId)!.nextCheckAt),
        };
      });

      api.get<{ Params: { ticketId: string } }>('/tickets/:ticketId', async (request, reply) => {
        const { ticketId } = request.params;
        const ticket = store.getTicket(ticketId);
        if (!ticket) {
          return notFound(reply, request.url, `Ticket "${ticketId}"`);
        }
        return {
          ticketId,
          policyId: ticket.policyId,
          nextCheckAtUtc: toUtc(ticket.nextCheckAt),
          lastError: ticket.lastError,
          // A ticket that can't be evaluated is still worth showing, with its error.
          evaluation: ticket.lastError === null ? worker.evaluate(ticketId, ticket.policyId) : null,
          deliveries: store.listDeliveries({ ticketId, limit: 500 }).map(presentDelivery),
        };
      });

      api.post<{ Params: { ticketId: string } }>(
        '/tickets/:ticketId/acknowledge',
        async (request, reply) => {
          const { ticketId } = request.params;
          const { by } = AcknowledgeRequestSchema.parse(request.body ?? {});
          if (!store.getTicket(ticketId)) {
            return notFound(reply, request.url, `Ticket "${ticketId}"`);
          }
          return { ticketId, acknowledgedEscalations: worker.acknowledge(ticketId, by ?? null) };
        },
      );

      api.get('/deliveries', async (request) => ({
        deliveries: store
          .listDeliveries(DeliveryQuerySchema.parse(request.query))
          .map(presentDelivery),
      }));

      api.post<{ Params: { id: string } }>('/deliveries/:id/retry', async (request, reply) => {
        const { id } = request.params;
        const retried = store.retryDelivery(id, now());
        const delivery = store.getDelivery(id);
        if (!delivery) {
          return notFound(reply, request.url, `Delivery "${id}"`);
        }
        if (!retried) {
          return sendProblem(reply, {
            type: 'https://sla-escalation-engine.local/problems/not-retryable',
            title: 'Not Retryable',
            status: 409,
            detail: `Only failed or skipped deliveries can be retried; this one is ${delivery.status}.`,
            instance: request.url,
            code: 'NOT_RETRYABLE',
          });
        }
        return presentDelivery(delivery);
      });
    },
    { prefix: '/api/v1' },
  );
}

export function buildWorkerApi(options: WorkerApiOptions): FastifyInstance {
  const app = Fastify();
  registerWorkerApi(app, options);
  return app;
}
