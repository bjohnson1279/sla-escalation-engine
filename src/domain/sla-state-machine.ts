import { EvaluationInvariantError, InvalidStateTransitionError } from './errors.js';
import { formatUtcIso, parseUtcIsoTimestamp } from './timestamps.js';
import type {
  ActiveInterval,
  AuditEntry,
  PauseInterval,
  SlaEvaluationInput,
  SlaMetric,
  SlaPolicyConfig,
  TicketEvent,
  TicketLifecycleState,
} from './types.js';

export interface PriorityPeriod {
  priority: string | null;
  /** In force from here until the next period starts. */
  startUtc: string;
}

export interface ReplayResult {
  evaluatedAtUtc: string;
  openedAtUtc: string;
  firstResponseAtUtc: string | null;
  resolvedAtUtc: string | null;
  currentState: TicketLifecycleState;
  /** Priority history in time order. Never empty: the first period starts at OPENED. */
  priorityPeriods: PriorityPeriod[];
  /** Priority each metric is measured against: the one in force when it stopped, else the current one. */
  targetPriority: Record<SlaMetric, string | null>;
  /** When the resolution clock started: OPENED, or the last REOPENED that reset it. */
  resolutionClockStartUtc: string;
  deduplicatedEventKeys: string[];
  pauseIntervals: Omit<PauseInterval, 'excludedBusinessMinutes'>[];
  activeIntervals: ActiveInterval[];
  auditEntries: Omit<AuditEntry, 'sequence'>[];
}

export class SlaStateMachine {
  public static replay(input: SlaEvaluationInput, policy: SlaPolicyConfig): ReplayResult {
    if (!input.ticketId || input.ticketId.trim().length === 0) {
      throw new EvaluationInvariantError('ticketId must be a non-empty string.');
    }

    const asOfDt = parseUtcIsoTimestamp(input.asOfUtc);
    const evaluatedAtUtc = formatUtcIso(asOfDt);
    const asOfMs = asOfDt.toMillis();

    // Validate all event timestamps upfront so offset-less strings are always rejected
    const parsedEvents = input.events.map((event) => {
      if (!event.eventKey || event.eventKey.trim().length === 0) {
        throw new EvaluationInvariantError('Every TicketEvent must include a non-empty eventKey.');
      }
      const dt = parseUtcIsoTimestamp(event.timestamp);
      return { event, dt, utc: formatUtcIso(dt), ms: dt.toMillis() };
    });

    const seenKeys = new Set<string>();
    const deduplicatedEventKeys: string[] = [];
    const auditEntries: Omit<AuditEntry, 'sequence'>[] = [];
    const pauseIntervals: Omit<PauseInterval, 'excludedBusinessMinutes'>[] = [];
    const activeIntervals: ActiveInterval[] = [];

    let state: TicketLifecycleState = 'NEW';
    let openedAtUtc: string | null = null;
    let firstResponseAtUtc: string | null = null;
    let resolvedAtUtc: string | null = null;

    let activeStartUtc: string | null = null;
    let pauseStartUtc: string | null = null;
    let pauseReason: string | null = null;

    const priorityPeriods: PriorityPeriod[] = [];
    let firstResponsePriority: string | null = null;
    let resolvedPriority: string | null = null;
    let resolutionClockStartUtc: string | null = null;

    const currentPriority = (): string | null => priorityPeriods.at(-1)?.priority ?? null;
    const setPriority = (priority: string | null, event: TicketEvent, utc: string): void => {
      const known = policy.priorityMilestones;
      if (priority !== null && known && !Object.hasOwn(known, priority)) {
        throw new EvaluationInvariantError(
          `Priority "${priority}" is not defined by policy "${policy.id}". Defined priorities: ${Object.keys(known).join(', ')}.`,
          { eventKey: event.eventKey, priority, definedPriorities: Object.keys(known) },
        );
      }
      if (priorityPeriods.length === 0 || priority !== currentPriority()) {
        priorityPeriods.push({ priority, startUtc: utc });
      }
    };

    // Mark duplicates and late deliveries in delivery order: the first delivery of an eventKey wins.
    let latestDeliveredMs = -Infinity;
    const deliveries = parsedEvents.map((item) => {
      const duplicate = seenKeys.has(item.event.eventKey);
      seenKeys.add(item.event.eventKey);
      const late = !duplicate && item.ms < latestDeliveredMs;
      if (duplicate) {
        deduplicatedEventKeys.push(item.event.eventKey);
      } else if (item.ms <= asOfMs) {
        latestDeliveredMs = Math.max(latestDeliveredMs, item.ms);
      }
      return { ...item, duplicate, late };
    });

    // Replay by timestamp. OPENED goes first on a tie; other ties keep their delivery order.
    deliveries.sort(
      (a, b) =>
        a.ms - b.ms || Number(b.event.type === 'OPENED') - Number(a.event.type === 'OPENED'),
    );

    for (const { event, utc, ms, duplicate, late } of deliveries) {
      if (duplicate) {
        auditEntries.push({
          type: 'EVENT_DEDUPLICATED',
          timestampUtc: utc,
          message: `Skipped duplicate eventKey "${event.eventKey}" (${event.type}).`,
          details: { eventKey: event.eventKey, type: event.type },
        });
        continue;
      }
      if (ms > asOfMs) {
        continue;
      }
      if (late) {
        auditEntries.push({
          type: 'EVENT_REORDERED',
          timestampUtc: utc,
          message: `Event "${event.eventKey}" (${event.type}) was delivered after a later event and applied by its timestamp.`,
          details: { eventKey: event.eventKey, type: event.type },
        });
      }

      switch (event.type) {
        case 'OPENED': {
          if (state !== 'NEW') {
            throw new InvalidStateTransitionError(
              `Cannot apply OPENED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          state = 'OPEN';
          openedAtUtc = utc;
          resolutionClockStartUtc = utc;
          setPriority(event.priority ?? null, event, utc);
          activeStartUtc = utc;
          break;
        }

        case 'ASSIGNED': {
          // Reassignment is allowed at any point after opening and never moves a clock.
          if (state === 'NEW') {
            throw new InvalidStateTransitionError(
              `Cannot apply ASSIGNED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          break;
        }

        case 'FIRST_RESPONSE': {
          if (firstResponseAtUtc !== null) {
            auditEntries.push({
              type: 'EVENT_IGNORED',
              timestampUtc: utc,
              message: `Ignored FIRST_RESPONSE event "${event.eventKey}": first response was already recorded at ${firstResponseAtUtc}.`,
              details: {
                eventKey: event.eventKey,
                type: event.type,
                existingFirstResponseAtUtc: firstResponseAtUtc,
              },
            });
            continue;
          }
          if (state !== 'OPEN' && state !== 'PAUSED') {
            throw new InvalidStateTransitionError(
              `Cannot apply FIRST_RESPONSE when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          firstResponseAtUtc = utc;
          firstResponsePriority = currentPriority();
          break;
        }

        case 'PAUSED': {
          if (state !== 'OPEN') {
            throw new InvalidStateTransitionError(
              `Cannot apply PAUSED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          const reason = event.reason?.trim() ?? '';
          if (reason.length === 0) {
            throw new InvalidStateTransitionError('PAUSED event requires a non-empty reason.', {
              eventKey: event.eventKey,
            });
          }
          if (policy.pauseReasons.length > 0 && !policy.pauseReasons.includes(reason)) {
            throw new InvalidStateTransitionError(
              `Pause reason "${reason}" is not allowed by policy "${policy.id}". Allowed reasons: ${policy.pauseReasons.join(', ')}.`,
              { eventKey: event.eventKey, reason, allowedReasons: policy.pauseReasons },
            );
          }
          if (activeStartUtc !== null) {
            activeIntervals.push({ startUtc: activeStartUtc, endUtc: utc });
            activeStartUtc = null;
          }
          pauseStartUtc = utc;
          pauseReason = reason;
          state = 'PAUSED';
          break;
        }

        case 'RESUMED': {
          if (state !== 'PAUSED' || pauseStartUtc === null || pauseReason === null) {
            throw new InvalidStateTransitionError(
              `Cannot apply RESUMED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          pauseIntervals.push({
            startUtc: pauseStartUtc,
            endUtc: utc,
            reason: pauseReason,
            openEnded: false,
          });
          pauseStartUtc = null;
          pauseReason = null;
          activeStartUtc = utc;
          state = 'OPEN';
          break;
        }

        case 'RESOLVED': {
          if (state !== 'OPEN' && state !== 'PAUSED') {
            throw new InvalidStateTransitionError(
              `Cannot apply RESOLVED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          if (state === 'OPEN' && activeStartUtc !== null) {
            activeIntervals.push({ startUtc: activeStartUtc, endUtc: utc });
            activeStartUtc = null;
          }
          if (state === 'PAUSED' && pauseStartUtc !== null && pauseReason !== null) {
            pauseIntervals.push({
              startUtc: pauseStartUtc,
              endUtc: utc,
              reason: pauseReason,
              openEnded: false,
            });
            pauseStartUtc = null;
            pauseReason = null;
          }
          resolvedAtUtc = utc;
          resolvedPriority = currentPriority();
          state = 'RESOLVED';
          break;
        }

        case 'REOPENED': {
          if (state !== 'RESOLVED') {
            throw new InvalidStateTransitionError(
              `Cannot apply REOPENED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          resolvedAtUtc = null;
          activeStartUtc = utc;
          state = 'OPEN';
          if (policy.reopenBehavior === 'RESET') {
            resolutionClockStartUtc = utc;
            auditEntries.push({
              type: 'RESOLUTION_CLOCK_RESET',
              timestampUtc: utc,
              message: `RESOLUTION clock restarted from zero because the ticket was reopened at ${utc}.`,
              details: { eventKey: event.eventKey, metric: 'RESOLUTION' },
            });
          }
          break;
        }

        case 'PRIORITY_CHANGED': {
          if (state === 'NEW') {
            throw new InvalidStateTransitionError(
              `Cannot apply PRIORITY_CHANGED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          if (!event.priority || event.priority.trim().length === 0) {
            throw new InvalidStateTransitionError(
              'PRIORITY_CHANGED event requires a non-empty priority.',
              { eventKey: event.eventKey },
            );
          }
          setPriority(event.priority, event, utc);
          break;
        }
      }

      auditEntries.push({
        type: 'EVENT_APPLIED',
        timestampUtc: utc,
        message: `Applied ${event.type} event "${event.eventKey}" (state -> ${state}).`,
        details: {
          eventKey: event.eventKey,
          type: event.type,
          state,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.priority && (event.type === 'OPENED' || event.type === 'PRIORITY_CHANGED')
            ? { priority: event.priority }
            : {}),
          ...(event.actor ? { actor: event.actor } : {}),
        },
      });
    }

    if (openedAtUtc === null || resolutionClockStartUtc === null) {
      throw new EvaluationInvariantError(
        `Ticket "${input.ticketId}" has no OPENED event at or before asOfUtc (${evaluatedAtUtc}).`,
        { ticketId: input.ticketId, asOfUtc: evaluatedAtUtc },
      );
    }

    if (state === 'OPEN' && activeStartUtc !== null) {
      activeIntervals.push({ startUtc: activeStartUtc, endUtc: evaluatedAtUtc });
    } else if (state === 'PAUSED' && pauseStartUtc !== null && pauseReason !== null) {
      pauseIntervals.push({
        startUtc: pauseStartUtc,
        endUtc: evaluatedAtUtc,
        reason: pauseReason,
        openEnded: true,
      });
    }

    return {
      evaluatedAtUtc,
      openedAtUtc,
      firstResponseAtUtc,
      resolvedAtUtc,
      currentState: state,
      priorityPeriods,
      targetPriority: {
        FIRST_RESPONSE:
          firstResponseAtUtc !== null
            ? firstResponsePriority
            : resolvedAtUtc !== null
              ? resolvedPriority
              : currentPriority(),
        RESOLUTION: resolvedAtUtc !== null ? resolvedPriority : currentPriority(),
      },
      resolutionClockStartUtc,
      deduplicatedEventKeys,
      pauseIntervals,
      activeIntervals,
      auditEntries,
    };
  }
}
