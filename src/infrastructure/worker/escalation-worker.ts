import type { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { DEFAULT_REQUEST_LIMITS, assertTicketSpan } from '../../application/request-limits.js';
import { EvaluationInvariantError } from '../../domain/errors.js';
import type { SlaEvaluation, TicketEvent, TriggeredMilestone } from '../../domain/types.js';
import type { AttemptOutcome } from './metrics.js';
import type { WorkerStore } from './store.js';
import type { WebhookSender } from './webhook.js';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Wait after each failed attempt. When they run out, the delivery is marked failed. */
export const RETRY_DELAYS_MS: readonly number[] = [
  5 * SECOND_MS,
  30 * SECOND_MS,
  2 * MINUTE_MS,
  10 * MINUTE_MS,
  30 * MINUTE_MS,
  HOUR_MS,
  2 * HOUR_MS,
  4 * HOUR_MS,
  8 * HOUR_MS,
];

/** Must be longer than the webhook timeout, or a slow delivery would be sent twice. */
export const DELIVERY_LEASE_MS = MINUTE_MS;
const DELIVERY_BATCH = 10;
const TICKET_BATCH = 100;

/** Allowance for clocks that run ahead of this one. */
const MAX_FUTURE_EVENT_MS = 5 * MINUTE_MS;
/** When a milestone is further away than the engine projects, look again after this long. */
const FAR_MILESTONE_RECHECK_MS = 30 * DAY_MS;

export interface WorkerLogger {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface EscalationWorkerOptions {
  store: WorkerStore;
  engine: EvaluateSlaUseCase;
  send: WebhookSender;
  logger: WorkerLogger;
  /** Milestones that triggered longer ago than this when first noticed are not sent. */
  maxLateMs: number;
  now?: () => number;
  /** Called after each delivery attempt, for metrics. */
  onAttempt?: (outcome: AttemptOutcome) => void;
}

/**
 * Keeps ticket events, evaluates each ticket when its next milestone is due, and sends one
 * webhook per triggered milestone. All SLA rules stay in the stateless engine.
 */
export class EscalationWorker {
  private readonly now: () => number;

  constructor(private readonly options: EscalationWorkerOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Store new events and act on them. If the ticket's history would no longer make sense,
   * nothing is stored and the error is thrown, so the sender can correct it or try again.
   */
  public ingest(
    ticketId: string,
    policyId: string | undefined,
    events: readonly TicketEvent[],
  ): { evaluation: SlaEvaluation; addedEvents: number } {
    const { store, engine } = this.options;
    const now = this.now();

    return store.transaction(() => {
      const effectivePolicyId = policyId ?? store.getTicket(ticketId)?.policyId;
      engine.resolvePolicy(effectivePolicyId);
      store.saveTicket(ticketId, effectivePolicyId!);
      const addedEvents = store.appendEvents(ticketId, events);

      const all = store.listEvents(ticketId);
      const latestMs = all.reduce((max, e) => Math.max(max, Date.parse(e.timestamp)), now);
      if (latestMs > now + MAX_FUTURE_EVENT_MS) {
        throw new EvaluationInvariantError(
          `Ticket "${ticketId}" has an event more than ${MAX_FUTURE_EVENT_MS / MINUTE_MS} minutes in the future.`,
          { ticketId },
        );
      }
      const asOfUtc = new Date(latestMs).toISOString();
      assertTicketSpan({ ticketId, asOfUtc, events: all }, DEFAULT_REQUEST_LIMITS);
      if (latestMs > now) {
        // The engine ignores events after asOfUtc, so validate those slightly ahead here.
        engine.execute({ policyId: effectivePolicyId, ticket: { ticketId, asOfUtc, events: all } });
      }
      return { evaluation: this.evaluateAndSchedule(ticketId, effectivePolicyId!, all, now), addedEvents };
    });
  }

  /** Evaluate a stored ticket as of now without changing anything. */
  public evaluate(ticketId: string, policyId: string): SlaEvaluation {
    const events = this.options.store.listEvents(ticketId);
    return this.options.engine.execute({
      policyId,
      ticket: { ticketId, asOfUtc: evaluationTime(events, this.now()), events },
    });
  }

  /** Evaluate tickets whose next milestone is due. Returns true when more may be waiting. */
  public checkDueTickets(): boolean {
    const { store, logger } = this.options;
    const due = store.ticketsDue(this.now(), TICKET_BATCH);
    for (const { ticketId, policyId } of due) {
      try {
        store.transaction(() =>
          this.evaluateAndSchedule(ticketId, policyId, store.listEvents(ticketId), this.now()),
        );
      } catch (err) {
        // Typically a policy that was removed or changed. New events or a restart try again.
        const message = err instanceof Error ? err.message : String(err);
        store.recordTicketError(ticketId, message);
        logger.error({ ticketId, policyId, err }, 'Ticket could not be evaluated');
      }
    }
    return due.length === TICKET_BATCH;
  }

  /** Send due webhooks. Returns true when more may be waiting. */
  public async deliverDue(): Promise<boolean> {
    const { store, send, logger, onAttempt } = this.options;
    const claimed = store.claimDeliveries(this.now(), DELIVERY_LEASE_MS, DELIVERY_BATCH);

    await Promise.all(
      claimed.map(async ({ id, payload, attempts, ticketId, milestoneId }) => {
        const result = await send(id, payload);
        const details = { deliveryId: id, ticketId, milestoneId, attempts };
        if (result.ok) {
          store.markDelivered(id, this.now());
          onAttempt?.('delivered');
          logger.info(details, 'Webhook delivered');
          return;
        }
        const delay = RETRY_DELAYS_MS[attempts - 1];
        const retryAt = delay === undefined ? null : this.now() + delay;
        store.markAttemptFailed(id, result.error, retryAt);
        onAttempt?.(retryAt === null ? 'failed' : 'retry');
        if (retryAt === null) {
          logger.error({ ...details, error: result.error }, 'Webhook failed; giving up');
        } else {
          logger.warn({ ...details, error: result.error }, 'Webhook failed; will retry');
        }
      }),
    );
    return claimed.length === DELIVERY_BATCH;
  }

  /** Runs inside a transaction, so the schedule and the deliveries always change together. */
  private evaluateAndSchedule(
    ticketId: string,
    policyId: string,
    events: TicketEvent[],
    now: number,
  ): SlaEvaluation {
    const { store, engine, maxLateMs } = this.options;
    const evaluation = engine.execute({
      policyId,
      ticket: { ticketId, asOfUtc: evaluationTime(events, now), events },
    });

    // The last reopen that reset the resolution clock, if any: its milestones can trigger again.
    const lastReset = evaluation.auditTrace.filter((a) => a.type === 'RESOLUTION_CLOCK_RESET').at(-1);
    const resolutionCycle = (lastReset?.details?.eventKey as string | undefined) ?? '';
    const currentKeys = new Set<string>();
    for (const milestone of evaluation.triggeredMilestones) {
      const cycle = milestone.metric === 'RESOLUTION' ? resolutionCycle : '';
      const dedupeKey = JSON.stringify([
        milestone.milestoneId,
        milestone.severity,
        milestone.thresholdBusinessMinutes,
        cycle,
      ]);
      currentKeys.add(dedupeKey);
      store.recordDelivery(
        {
          ticketId,
          milestoneId: milestone.milestoneId,
          metric: milestone.metric,
          cycle,
          dedupeKey,
          status: now - Date.parse(milestone.triggeredAtUtc) > maxLateMs ? 'skipped' : 'pending',
          payload: buildPayload(evaluation, milestone),
        },
        now,
      );
    }
    store.cancelObsolete(ticketId, resolutionCycle, currentKeys);
    store.scheduleTicket(
      ticketId,
      nextCheckAt(evaluation, events, now),
      evaluation.currentState === 'RESOLVED',
    );
    return evaluation;
  }
}

/** Now, or the ticket's first event if that is slightly ahead: a ticket can't be evaluated before it. */
function evaluationTime(events: readonly TicketEvent[], now: number): string {
  const first = Math.min(...events.map((e) => Date.parse(e.timestamp)));
  return new Date(Math.max(now, first)).toISOString();
}

function nextCheckAt(
  evaluation: SlaEvaluation,
  events: readonly TicketEvent[],
  now: number,
): number | null {
  const candidates = events.map((e) => Date.parse(e.timestamp)).filter((ms) => ms > now);
  if (evaluation.nextMilestone?.dueAtUtc) {
    candidates.push(Date.parse(evaluation.nextMilestone.dueAtUtc));
  } else if (evaluation.pendingMilestones.some((m) => m.clockRunning)) {
    candidates.push(now + FAR_MILESTONE_RECHECK_MS);
  }
  return candidates.length === 0 ? null : Math.max(now + 1, Math.min(...candidates));
}

function buildPayload(evaluation: SlaEvaluation, milestone: TriggeredMilestone): string {
  return JSON.stringify({
    type: 'sla.milestone.triggered',
    timestamp: milestone.triggeredAtUtc,
    data: {
      ticketId: evaluation.ticketId,
      policyId: evaluation.policyId,
      policyVersion: evaluation.policyVersion,
      policyDigest: evaluation.policyDigest,
      evaluationId: evaluation.evaluationId,
      evaluatedAtUtc: evaluation.evaluatedAtUtc,
      currentState: evaluation.currentState,
      currentPriority: evaluation.currentPriority,
      slaStatus: evaluation.slaStatus,
      milestone,
    },
  });
}
