import { describe, expect, it } from 'vitest';
import { SlaStateMachine } from '../../src/domain/sla-state-machine.js';
import {
  InvalidStateTransitionError,
  InvalidTimestampError,
} from '../../src/domain/errors.js';
import { STANDARD_US_BUSINESS_POLICY } from '../../src/domain/default-policies.js';

describe('SlaStateMachine', () => {
  it('rejects offset-less ISO-8601 timestamps on events and asOfUtc', () => {
    expect(() =>
      SlaStateMachine.replay(
        {
          ticketId: 'TKT-100',
          asOfUtc: '2025-03-10T15:00:00Z',
          events: [
            {
              eventKey: 'evt-1',
              type: 'OPENED',
              timestamp: '2025-03-10T14:00:00', // missing Z or ±HH:MM
            },
          ],
        },
        STANDARD_US_BUSINESS_POLICY,
      ),
    ).toThrow(InvalidTimestampError);

    expect(() =>
      SlaStateMachine.replay(
        {
          ticketId: 'TKT-101',
          asOfUtc: '2025-03-10T15:00:00', // missing Z or ±HH:MM
          events: [
            {
              eventKey: 'evt-1',
              type: 'OPENED',
              timestamp: '2025-03-10T14:00:00Z',
            },
          ],
        },
        STANDARD_US_BUSINESS_POLICY,
      ),
    ).toThrow(InvalidTimestampError);
  });

  it('deduplicates repeated eventKeys idempotently and records audit entries', () => {
    const result = SlaStateMachine.replay(
      {
        ticketId: 'TKT-200',
        asOfUtc: '2025-03-10T16:00:00Z',
        events: [
          { eventKey: 'evt-open', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
          { eventKey: 'evt-open', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
          {
            eventKey: 'evt-fr',
            type: 'FIRST_RESPONSE',
            timestamp: '2025-03-10T14:30:00Z',
          },
          {
            eventKey: 'evt-fr',
            type: 'FIRST_RESPONSE',
            timestamp: '2025-03-10T14:30:00Z',
          },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.deduplicatedEventKeys).toEqual(['evt-open', 'evt-fr']);
    expect(result.auditEntries.filter((e) => e.type === 'EVENT_DEDUPLICATED')).toHaveLength(2);
    expect(result.currentState).toBe('OPEN');
    expect(result.firstResponseAtUtc).toBe('2025-03-10T14:30:00.000Z');
  });

  it('tracks PAUSED and RESUMED intervals and splits active intervals cleanly', () => {
    const result = SlaStateMachine.replay(
      {
        ticketId: 'TKT-300',
        asOfUtc: '2025-03-10T18:00:00Z',
        events: [
          { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
          {
            eventKey: 'e2',
            type: 'PAUSED',
            timestamp: '2025-03-10T15:00:00Z',
            reason: 'WAITING_ON_CUSTOMER',
          },
          { eventKey: 'e3', type: 'RESUMED', timestamp: '2025-03-10T17:00:00Z' },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.currentState).toBe('OPEN');
    expect(result.pauseIntervals).toEqual([
      {
        startUtc: '2025-03-10T15:00:00.000Z',
        endUtc: '2025-03-10T17:00:00.000Z',
        reason: 'WAITING_ON_CUSTOMER',
        openEnded: false,
      },
    ]);
    expect(result.activeIntervals).toEqual([
      { startUtc: '2025-03-10T14:00:00.000Z', endUtc: '2025-03-10T15:00:00.000Z' },
      { startUtc: '2025-03-10T17:00:00.000Z', endUtc: '2025-03-10T18:00:00.000Z' },
    ]);
  });

  it('rejects invalid state transitions', () => {
    // PAUSED before OPENED
    expect(() =>
      SlaStateMachine.replay(
        {
          ticketId: 'TKT-401',
          asOfUtc: '2025-03-10T16:00:00Z',
          events: [
            {
              eventKey: 'e1',
              type: 'PAUSED',
              timestamp: '2025-03-10T14:00:00Z',
              reason: 'WAITING_ON_CUSTOMER',
            },
          ],
        },
        STANDARD_US_BUSINESS_POLICY,
      ),
    ).toThrow(InvalidStateTransitionError);

    // RESUMED while OPEN (not paused)
    expect(() =>
      SlaStateMachine.replay(
        {
          ticketId: 'TKT-402',
          asOfUtc: '2025-03-10T16:00:00Z',
          events: [
            { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
            { eventKey: 'e2', type: 'RESUMED', timestamp: '2025-03-10T15:00:00Z' },
          ],
        },
        STANDARD_US_BUSINESS_POLICY,
      ),
    ).toThrow(InvalidStateTransitionError);

    // Disallowed pause reason
    expect(() =>
      SlaStateMachine.replay(
        {
          ticketId: 'TKT-403',
          asOfUtc: '2025-03-10T16:00:00Z',
          events: [
            { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
            {
              eventKey: 'e2',
              type: 'PAUSED',
              timestamp: '2025-03-10T15:00:00Z',
              reason: 'UNAPPROVED_REASON',
            },
          ],
        },
        STANDARD_US_BUSINESS_POLICY,
      ),
    ).toThrow(InvalidStateTransitionError);
  });
});
