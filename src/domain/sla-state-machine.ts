import { EvaluationInvariantError, InvalidStateTransitionError } from './errors.js';
import { formatUtcIso, parseUtcIsoTimestamp } from './timestamps.js';
import type {
  ActiveInterval,
  AuditEntry,
  PauseInterval,
  SlaEvaluationInput,
  SlaPolicyConfig,
  TicketLifecycleState,
} from './types.js';

export interface ReplayResult {
  evaluatedAtUtc: string;
  openedAtUtc: string;
  firstResponseAtUtc: string | null;
  resolvedAtUtc: string | null;
  currentState: TicketLifecycleState;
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
    let lastAppliedMs: number | null = null;

    for (const item of parsedEvents) {
      const { event, utc, ms } = item;

      if (seenKeys.has(event.eventKey)) {
        deduplicatedEventKeys.push(event.eventKey);
        auditEntries.push({
          type: 'EVENT_DEDUPLICATED',
          timestampUtc: utc,
          message: `Skipped duplicate eventKey "${event.eventKey}" (${event.type}).`,
          details: { eventKey: event.eventKey, type: event.type },
        });
        continue;
      }
      seenKeys.add(event.eventKey);

      if (ms > asOfMs) {
        continue;
      }

      if (lastAppliedMs !== null && ms < lastAppliedMs) {
        throw new InvalidStateTransitionError(
          `Event "${event.eventKey}" (${event.type}) at ${utc} precedes a previously applied event.`,
          { eventKey: event.eventKey, type: event.type, timestampUtc: utc },
        );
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
          activeStartUtc = utc;
          break;
        }

        case 'ASSIGNED': {
          if (state !== 'OPEN') {
            throw new InvalidStateTransitionError(
              `Cannot apply ASSIGNED when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          break;
        }

        case 'FIRST_RESPONSE': {
          if (state !== 'OPEN' && state !== 'PAUSED') {
            throw new InvalidStateTransitionError(
              `Cannot apply FIRST_RESPONSE when ticket is in state "${state}".`,
              { currentState: state, eventKey: event.eventKey },
            );
          }
          if (firstResponseAtUtc !== null) {
            throw new InvalidStateTransitionError(
              `FIRST_RESPONSE was already recorded at ${firstResponseAtUtc}.`,
              { eventKey: event.eventKey, existingFirstResponseAtUtc: firstResponseAtUtc },
            );
          }
          firstResponseAtUtc = utc;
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
          break;
        }
      }

      lastAppliedMs = ms;
      auditEntries.push({
        type: 'EVENT_APPLIED',
        timestampUtc: utc,
        message: `Applied ${event.type} event "${event.eventKey}" (state -> ${state}).`,
        details: {
          eventKey: event.eventKey,
          type: event.type,
          state,
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.actor ? { actor: event.actor } : {}),
        },
      });
    }

    if (openedAtUtc === null) {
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
      deduplicatedEventKeys,
      pauseIntervals,
      activeIntervals,
      auditEntries,
    };
  }
}
