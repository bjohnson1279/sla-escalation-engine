import { describe, expect, it } from 'vitest';
import {
  InvalidStateTransitionError,
  diffSlaScenarios,
  evaluateSla,
  type TicketEvent,
  type TicketEventType,
} from '../../src/index.js';

const ev = (eventKey: string, type: TicketEventType, time: string, reason?: string): TicketEvent => ({
  eventKey,
  type,
  timestamp: `2026-03-16T${time}:00Z`,
  ...(reason ? { reason } : {}),
});
const OPENED = ev('open', 'OPENED', '14:00');
const PAUSED = ev('pause', 'PAUSED', '15:00', 'WAITING_ON_CUSTOMER');
const RESUMED = ev('resume', 'RESUMED', '16:00');
const RESPONSE = ev('fr', 'FIRST_RESPONSE', '14:30');

const evaluate = (events: TicketEvent[]) =>
  evaluateSla({ ticketId: 'T-1', asOfUtc: '2026-03-16T18:00:00Z', events }, 'standard-us-business');
const auditTypes = (events: TicketEvent[], type: string) =>
  evaluate(events)
    .auditTrace.filter((e) => e.type === type)
    .map((e) => e.details?.eventKey);

describe('event feed handling', () => {
  it('gives the same result for any delivery order and records what was moved', () => {
    const inOrder = evaluate([OPENED, RESPONSE, PAUSED, RESUMED]);
    const shuffled = [RESUMED, PAUSED, OPENED, RESPONSE];
    const { evaluationId: _id1, auditTrace: _trace1, ...result } = evaluate(shuffled);
    const { evaluationId: _id2, auditTrace: _trace2, ...expected } = inOrder;

    expect(result).toEqual(expected);
    expect(result.resolutionElapsedBusinessMinutes).toBe(180);
    expect(auditTypes(shuffled, 'EVENT_REORDERED')).toEqual(['open', 'fr', 'pause']);
    expect(auditTypes([OPENED, RESPONSE, PAUSED], 'EVENT_REORDERED')).toEqual([]);
  });

  it('applies OPENED first when timestamps tie', () => {
    expect(evaluate([ev('a', 'ASSIGNED', '14:00'), OPENED]).currentState).toBe('OPEN');
  });

  it('does not call an event late because of one after asOfUtc', () => {
    expect(auditTypes([ev('future', 'RESOLVED', '20:00'), OPENED], 'EVENT_REORDERED')).toEqual([]);
  });

  it('keeps the first delivery when an eventKey repeats with an earlier timestamp', () => {
    const result = evaluate([OPENED, RESPONSE, { ...RESPONSE, timestamp: '2026-03-16T14:10:00Z' }]);
    expect(result.firstResponseAtUtc).toBe('2026-03-16T14:30:00.000Z');
    expect(result.deduplicatedEventKeys).toEqual(['fr']);
  });

  it('accepts ASSIGNED while paused or resolved without moving a clock', () => {
    const paused = evaluate([OPENED, PAUSED, ev('a', 'ASSIGNED', '15:30')]);
    expect(paused.currentState).toBe('PAUSED');
    expect(paused.resolutionElapsedBusinessMinutes).toBe(60);
    const resolved = evaluate([OPENED, ev('r', 'RESOLVED', '15:00'), ev('a', 'ASSIGNED', '15:30')]);
    expect(resolved.currentState).toBe('RESOLVED');
    expect(resolved.resolutionElapsedBusinessMinutes).toBe(60);
  });

  it('counts only the first FIRST_RESPONSE, even after resolution', () => {
    const events = [
      OPENED,
      RESPONSE,
      ev('fr2', 'FIRST_RESPONSE', '14:45'),
      ev('r', 'RESOLVED', '15:00'),
      ev('fr3', 'FIRST_RESPONSE', '15:30'),
    ];
    expect(evaluate(events).firstResponseElapsedBusinessMinutes).toBe(30);
    expect(auditTypes(events, 'EVENT_IGNORED')).toEqual(['fr2', 'fr3']);
  });

  it('still rejects sequences that are invalid in time order', () => {
    expect(() => evaluate([OPENED, RESUMED])).toThrow(InvalidStateTransitionError);
    expect(() => evaluate([ev('a', 'ASSIGNED', '13:00'), OPENED])).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('reports diff failures per ticket with their original positions', () => {
    const good = { ticketId: 'good', asOfUtc: '2026-03-16T18:00:00Z', events: [OPENED] };
    const tickets = [
      { ...good, ticketId: 'malformed', asOfUtc: 'yesterday' },
      good,
      { ...good, ticketId: 'invalid', events: [OPENED, RESUMED] },
      { ...good, ticketId: 'good-2' },
    ];
    const diff = diffSlaScenarios(tickets, 'standard-us-business', 'enterprise-24x7-critical');

    expect(diff).toMatchObject({ totalTickets: 4, comparedTickets: 2 });
    expect(diff.ticketDiffs.map((t) => t.ticketId)).toEqual(['good', 'good-2']);
    expect(diff.failedTickets).toMatchObject([
      { index: 0, ticketId: 'malformed', error: { code: 'VALIDATION_ERROR' } },
      { index: 2, ticketId: 'invalid', error: { code: 'INVALID_STATE_TRANSITION' } },
    ]);
  });
});
