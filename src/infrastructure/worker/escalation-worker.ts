import type { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { DEFAULT_REQUEST_LIMITS, assertTicketSpan } from '../../application/request-limits.js';
import { BusinessClock } from '../../domain/business-clock.js';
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

/** The longest a receiver can ask to be left alone. */
const MAX_RETRY_AFTER_MS = HOUR_MS;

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

export interface ReminderOptions {
  /** Business minutes, on the policy's calendar, between one webhook and the next. */
  everyMinutes: number;
  /** Reminders sent for one escalation before giving up. */
  limit: number;
}

export interface EscalationWorkerOptions {
  store: WorkerStore;
  engine: EvaluateSlaUseCase;
  /** Sends webhooks whose notify target has no sender of its own. */
  send: WebhookSender;
  /** Senders for notify targets that have their own webhook URL. */
  targets?: ReadonlyMap<string, WebhookSender>;
  logger: WorkerLogger;
  /** Milestones that triggered longer ago than this when first noticed are not sent. */
  maxLateMs: number;
  /** Without it, no reminders are sent. */
  reminders?: ReminderOptions;
  /** How long to keep a ticket after it is resolved. Without it, tickets are kept forever. */
  retentionMs?: number;
  now?: () => number;
  /** Called after each delivery attempt, for metrics. */
  onAttempt?: (outcome: AttemptOutcome, target: string | null) => void;
}

/**
 * Keeps ticket events, evaluates each ticket when its next milestone is due, and sends one
 * webhook per triggered milestone. All SLA rules stay in the stateless engine.
 */
export class EscalationWorker {
  private readonly now: () => number;
  private readonly targets: ReadonlyMap<string, WebhookSender>;

  constructor(private readonly options: EscalationWorkerOptions) {
    this.now = options.now ?? Date.now;
    this.targets = options.targets ?? new Map();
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

  /** Stop reminders for every escalation of a ticket so far. Later ones start their own. */
  public acknowledge(ticketId: string, by: string | null): number {
    const { store } = this.options;
    return store.transaction(() => {
      store.cancelReminders(ticketId, null);
      return store.acknowledge(ticketId, by, this.now());
    });
  }

  /** Evaluate a stored ticket as of now without changing anything. */
  public evaluate(ticketId: string, policyId: string): SlaEvaluation {
    return this.evaluateEvents(ticketId, policyId, this.options.store.listEvents(ticketId), this.now());
  }

  /** Evaluate any events as of a given time. Nothing is read from the store or changed. */
  public evaluateEvents(
    ticketId: string,
    policyId: string,
    events: TicketEvent[],
    at: number,
  ): SlaEvaluation {
    return this.options.engine.execute({
      policyId,
      ticket: { ticketId, asOfUtc: evaluationTime(events, at), events },
    });
  }

  /** Evaluate tickets with a milestone or reminder due. Returns true when more may be waiting. */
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

  /** Delete tickets that were resolved too long ago. Returns true when more may be waiting. */
  public deleteOldTickets(): boolean {
    const { store, logger, retentionMs } = this.options;
    if (retentionMs === undefined) {
      return false;
    }
    const deleted = store.deleteResolvedTickets(this.now() - retentionMs, TICKET_BATCH);
    if (deleted > 0) {
      logger.info({ deleted }, 'Deleted old resolved tickets');
    }
    return deleted === TICKET_BATCH;
  }

  /** Where webhooks go: each notify target with its own sender, and null for all the others. */
  public destinations(): (string | null)[] {
    return [null, ...this.targets.keys()];
  }

  /**
   * Send the due webhooks of one destination. Returns true when more may be waiting. Run each
   * destination separately, so that a slow receiver only delays its own webhooks.
   */
  public async deliverDue(target: string | null = null, limit = DELIVERY_BATCH): Promise<boolean> {
    const { store, logger, onAttempt, reminders } = this.options;
    const send = target === null ? this.options.send : this.targets.get(target);
    if (!send) {
      throw new Error(`Notify target "${target}" has no webhook of its own.`);
    }
    const claimed = store.claimDeliveries(this.now(), DELIVERY_LEASE_MS, limit, target, [
      ...this.targets.keys(),
    ]);

    await Promise.all(
      claimed.map(async ({ id, payload, attempts, ticketId, milestoneId }) => {
        const result = await send(id, payload);
        const details = { deliveryId: id, ticketId, milestoneId, target, attempts };
        if (result.ok) {
          store.transaction(() => {
            store.markDelivered(id, this.now());
            if (reminders) {
              // The time until the next reminder starts now.
              store.checkTicketSoon(ticketId, this.now());
            }
          });
          onAttempt?.('delivered', target);
          logger.info(details, 'Webhook delivered');
          return;
        }
        const delay = RETRY_DELAYS_MS[attempts - 1];
        const retryAt = 
          delay === undefined
            ? null
            : this.now() + Math.max(delay, Math.min(result.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
        store.markAttemptFailed(id, result.error, retryAt);
        onAttempt?.(retryAt === null ? 'failed' : 'retry', target);
        if (retryAt === null) {
          logger.error({ ...details, error: result.error }, 'Webhook failed; giving up');
        } else {
          logger.warn({ ...details, error: result.error }, 'Webhook failed; will retry');
        }
      }),
    );
    return claimed.length === limit;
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
    const triggered: { milestone: TriggeredMilestone; dedupeKey: string }[] = [];
    for (const milestone of evaluation.triggeredMilestones) {
      const cycle = milestone.metric === 'RESOLUTION' ? resolutionCycle : '';
      const dedupeKey = JSON.stringify([
        milestone.milestoneId,
        milestone.severity,
        milestone.thresholdBusinessMinutes,
        cycle,
      ]);
      triggered.push({ milestone, dedupeKey });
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
    store.cancelObsolete(ticketId, resolutionCycle, new Set(triggered.map((t) => t.dedupeKey)));
    const reminderDue = this.remind(evaluation, triggered, events, now);
    store.scheduleTicket(
      ticketId,
      nextCheckAt(evaluation, events, reminderDue, now),
      evaluation.currentState === 'RESOLVED',
      now,
    );
    return evaluation;
  }

  /**
   * Queue a reminder if one is due. Only the most serious open escalation is repeated, so a
   * breach takes over from its warning. Returns when the next reminder is due, if that is known.
   */
  private remind(
    evaluation: SlaEvaluation,
    triggered: readonly { milestone: TriggeredMilestone; dedupeKey: string }[],
    events: readonly TicketEvent[],
    now: number,
  ): number | null {
    const { store, engine, reminders } = this.options;
    const { ticketId } = evaluation;
    // Nobody needs chasing once the metric has stopped, or while it is paused.
    const running = new Set(evaluation.metricClocks.filter((c) => c.running).map((c) => c.metric));
    const open = triggered
      .filter(({ milestone }) => running.has(milestone.metric))
      .map((t) => ({ ...t, thread: store.escalationThread(ticketId, t.dedupeKey) }))
      .filter(({ thread }) => thread[0]?.acknowledgedAt === null)
      .sort((a, b) => compareUrgency(b.milestone, a.milestone))[0];
    const escalation = open?.thread[0];
    store.cancelReminders(ticketId, escalation?.id ?? null);

    const sent = open ? open.thread.length - 1 : 0;
    const lastDeliveredAt = open?.thread.at(-1)?.deliveredAt ?? null;
    if (!reminders || !open || !escalation || lastDeliveredAt === null || sent >= reminders.limit) {
      return null;
    }

    // Count again from a resume or reopen, so that it doesn't set off a reminder at once.
    const from = events
      .filter((e) => e.type === 'RESUMED' || e.type === 'REOPENED')
      .map((e) => Date.parse(e.timestamp))
      .filter((ms) => ms <= now)
      .reduce((latest, ms) => Math.max(latest, ms), lastDeliveredAt);
    const due = BusinessClock.addBusinessMinutes(
      new Date(from).toISOString(),
      reminders.everyMinutes,
      engine.resolvePolicy(evaluation.policyId).calendar,
    );
    if (due === null || Date.parse(due) > now) {
      return due === null ? null : Date.parse(due);
    }

    const number = sent + 1;
    store.recordDelivery(
      {
        ticketId,
        milestoneId: open.milestone.milestoneId,
        metric: open.milestone.metric,
        cycle: '',
        dedupeKey: JSON.stringify([escalation.id, number]),
        status: 'pending',
        payload: buildPayload(evaluation, open.milestone, { escalationId: escalation.id, number }),
        reminderOf: escalation.id,
      },
      now,
    );
    return null;
  }
}

/** Positive when a is more urgent than b: breaches first, then higher tiers, then the latest. */
function compareUrgency(a: TriggeredMilestone, b: TriggeredMilestone): number {
  return (
    Number(a.severity === 'BREACH') - Number(b.severity === 'BREACH') ||
    a.escalationTier - b.escalationTier ||
    Date.parse(a.triggeredAtUtc) - Date.parse(b.triggeredAtUtc)
  );
}

/** Now, or the ticket's first event if that is slightly ahead: a ticket can't be evaluated before it. */
function evaluationTime(events: readonly TicketEvent[], now: number): string {
  const first = Math.min(...events.map((e) => Date.parse(e.timestamp)));
  return new Date(Math.max(now, first)).toISOString();
}

function nextCheckAt(
  evaluation: SlaEvaluation,
  events: readonly TicketEvent[],
  reminderDue: number | null,
  now: number,
): number | null {
  const candidates = events.map((e) => Date.parse(e.timestamp)).filter((ms) => ms > now);
  if (reminderDue !== null) {
    candidates.push(reminderDue);
  }
  if (evaluation.nextMilestone?.dueAtUtc) {
    candidates.push(Date.parse(evaluation.nextMilestone.dueAtUtc));
  } else if (evaluation.pendingMilestones.some((m) => m.clockRunning)) {
    candidates.push(now + FAR_MILESTONE_RECHECK_MS);
  }
  return candidates.length === 0 ? null : Math.max(now + 1, Math.min(...candidates));
}

function buildPayload(
  evaluation: SlaEvaluation,
  milestone: TriggeredMilestone,
  reminder?: { escalationId: string; number: number },
): string {
  return JSON.stringify({
    type: reminder ? 'sla.milestone.reminder' : 'sla.milestone.triggered',
    timestamp: reminder ? evaluation.evaluatedAtUtc : milestone.triggeredAtUtc,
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
      ...(reminder && { reminder }),
    },
  });
}
