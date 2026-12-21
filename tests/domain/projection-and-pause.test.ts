import { describe, expect, it } from 'vitest';
import { BusinessClock } from '../../src/domain/business-clock.js';
import { EscalationEngine } from '../../src/domain/escalation-engine.js';
import { InvalidPolicyError } from '../../src/domain/errors.js';
import {
  GLOBAL_24X7_CALENDAR,
  STANDARD_US_BUSINESS_POLICY,
  US_EASTERN_STANDARD_CALENDAR,
} from '../../src/domain/default-policies.js';
import type { SlaPolicyConfig, TicketEvent } from '../../src/domain/types.js';

// Mon 2025-03-10 is EDT (UTC-4): business hours 09:00-17:00 local = 13:00Z-21:00Z.
const OPENED: TicketEvent = { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' };
const PAUSED: TicketEvent = {
  eventKey: 'e2',
  type: 'PAUSED',
  timestamp: '2025-03-10T14:30:00Z',
  reason: 'WAITING_ON_CUSTOMER',
};

describe('BusinessClock.addBusinessMinutes', () => {
  it('rolls over business-day boundaries and weekends', () => {
    // Fri 2025-03-14 16:30 local (20:30Z) + 60 business minutes -> Mon 2025-03-17 09:30 local (13:30Z)
    expect(
      BusinessClock.addBusinessMinutes('2025-03-14T20:30:00Z', 60, US_EASTERN_STANDARD_CALENDAR),
    ).toBe('2025-03-17T13:30:00.000Z');
  });

  it('returns the start instant for zero minutes and handles 24x7 calendars', () => {
    expect(BusinessClock.addBusinessMinutes('2025-03-10T14:00:00Z', 0, GLOBAL_24X7_CALENDAR)).toBe(
      '2025-03-10T14:00:00.000Z',
    );
    expect(BusinessClock.addBusinessMinutes('2025-03-10T23:30:00Z', 90, GLOBAL_24X7_CALENDAR)).toBe(
      '2025-03-11T01:00:00.000Z',
    );
  });

  it('returns null when the calendar has no business time within the horizon', () => {
    const sundaysOnly = {
      ...US_EASTERN_STANDARD_CALENDAR,
      weeklyWindows: { SUN: [{ start: '09:00', end: '17:00' }] },
    };
    // Monday start with a 5-day horizon never reaches a Sunday.
    expect(BusinessClock.addBusinessMinutes('2025-03-10T14:00:00Z', 60, sundaysOnly, 5)).toBeNull();
    expect(BusinessClock.addBusinessMinutes('2025-03-10T14:00:00Z', 60, sundaysOnly)).toBe(
      '2025-03-16T14:00:00.000Z',
    );
  });
});

describe('EscalationEngine milestone projection', () => {
  it('projects due times and remaining minutes for every pending milestone', () => {
    const result = EscalationEngine.evaluate(
      { ticketId: 'TKT-PROJ-1', asOfUtc: '2025-03-10T14:30:00Z', events: [OPENED] },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.pendingMilestones.map((m) => [m.milestoneId, m.remainingBusinessMinutes, m.dueAtUtc])).toEqual([
      ['fr-warn-60', 30, '2025-03-10T15:00:00.000Z'],
      ['fr-breach-120', 90, '2025-03-10T16:00:00.000Z'],
      ['res-warn-360', 330, '2025-03-10T20:00:00.000Z'],
      // 390 minutes remain today, the last 60 roll over to Tue 09:00-10:00 local
      ['res-breach-480', 450, '2025-03-11T14:00:00.000Z'],
    ]);
    expect(result.nextMilestone?.milestoneId).toBe('fr-warn-60');
    expect(result.nextMilestone?.notifyTarget).toBe('support-tier-1-lead');
    expect(result.metricClocks.every((c) => c.running && !c.stopped)).toBe(true);
  });

  it('projected due time matches the trigger time of a later evaluation', () => {
    const early = EscalationEngine.evaluate(
      { ticketId: 'TKT-PROJ-2', asOfUtc: '2025-03-10T14:30:00Z', events: [OPENED] },
      STANDARD_US_BUSINESS_POLICY,
    );
    const due = early.pendingMilestones.find((m) => m.milestoneId === 'res-breach-480')?.dueAtUtc;
    expect(due).toBeTruthy();

    const later = EscalationEngine.evaluate(
      { ticketId: 'TKT-PROJ-2', asOfUtc: due as string, events: [OPENED] },
      STANDARD_US_BUSINESS_POLICY,
    );
    expect(later.breachedMilestoneIds).toContain('res-breach-480');
    expect(
      later.triggeredMilestones.find((m) => m.milestoneId === 'res-breach-480')?.triggeredAtUtc,
    ).toBe(due);
  });

  it('excludes triggered milestones and stopped metrics', () => {
    const result = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-PROJ-3',
        asOfUtc: '2025-03-10T15:30:00Z',
        events: [
          OPENED,
          { eventKey: 'e2', type: 'FIRST_RESPONSE', timestamp: '2025-03-10T15:10:00Z' },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    // fr-warn-60 triggered; first response given so FR metric is stopped.
    expect(result.pendingMilestones.map((m) => m.milestoneId)).toEqual([
      'res-warn-360',
      'res-breach-480',
    ]);
    expect(result.metricClocks.find((c) => c.metric === 'FIRST_RESPONSE')).toMatchObject({
      running: false,
      stopped: true,
    });
  });

  it('returns no pending milestones once the ticket is resolved', () => {
    const result = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-PROJ-4',
        asOfUtc: '2025-03-10T16:00:00Z',
        events: [
          OPENED,
          { eventKey: 'e2', type: 'RESOLVED', timestamp: '2025-03-10T14:20:00Z' },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.pendingMilestones).toEqual([]);
    expect(result.nextMilestone).toBeNull();
  });

  it('reports remaining minutes but no due time while the clock is paused', () => {
    const result = EscalationEngine.evaluate(
      { ticketId: 'TKT-PROJ-5', asOfUtc: '2025-03-10T16:00:00Z', events: [OPENED, PAUSED] },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.nextMilestone).toBeNull();
    expect(result.pendingMilestones).toHaveLength(4);
    expect(result.pendingMilestones.every((m) => m.dueAtUtc === null && !m.clockRunning)).toBe(true);
    expect(result.pendingMilestones[0]).toMatchObject({
      milestoneId: 'fr-warn-60',
      remainingBusinessMinutes: 30,
    });
  });
});

describe('Per-metric pause behavior', () => {
  const continueFirstResponse: SlaPolicyConfig = {
    ...STANDARD_US_BUSINESS_POLICY,
    id: 'standard-us-fr-continues',
    pauseBehavior: { FIRST_RESPONSE: 'CONTINUE' },
  };

  it('keeps the original behavior and policy digest when pauseBehavior is omitted', () => {
    const result = EscalationEngine.evaluate(
      { ticketId: 'TKT-PB-0', asOfUtc: '2025-03-10T15:30:00Z', events: [OPENED, PAUSED] },
      STANDARD_US_BUSINESS_POLICY,
    );
    expect(result.firstResponseElapsedBusinessMinutes).toBe(30);
    expect(result.resolutionElapsedBusinessMinutes).toBe(30);
    expect(result.metricClocks.map((c) => c.pauseBehavior)).toEqual(['PAUSE', 'PAUSE']);
    expect(EscalationEngine.computePolicyDigest(STANDARD_US_BUSINESS_POLICY)).toBe(
      EscalationEngine.computePolicyDigest({ ...STANDARD_US_BUSINESS_POLICY, pauseBehavior: undefined }),
    );
  });

  it('lets a CONTINUE metric accrue through pauses while PAUSE metrics stop', () => {
    const result = EscalationEngine.evaluate(
      { ticketId: 'TKT-PB-1', asOfUtc: '2025-03-10T15:30:00Z', events: [OPENED, PAUSED] },
      continueFirstResponse,
    );

    expect(result.firstResponseElapsedBusinessMinutes).toBe(90);
    expect(result.resolutionElapsedBusinessMinutes).toBe(30);
    expect(result.warningMilestoneIds).toEqual(['fr-warn-60']);
    expect(
      result.triggeredMilestones.find((m) => m.milestoneId === 'fr-warn-60')?.triggeredAtUtc,
    ).toBe('2025-03-10T15:00:00.000Z');

    expect(result.metricClocks).toEqual([
      expect.objectContaining({ metric: 'FIRST_RESPONSE', running: true, pauseBehavior: 'CONTINUE' }),
      expect.objectContaining({ metric: 'RESOLUTION', running: false, pauseBehavior: 'PAUSE' }),
    ]);
    expect(result.nextMilestone).toMatchObject({
      milestoneId: 'fr-breach-120',
      remainingBusinessMinutes: 30,
      dueAtUtc: '2025-03-10T16:00:00.000Z',
    });

    const pauseAudit = result.auditTrace.find((a) => a.type === 'PAUSE_EXCLUSION');
    expect(pauseAudit?.details?.excludedFromMetrics).toEqual(['RESOLUTION']);
  });

  it('accepts a FIRST_RESPONSE event while the ticket is paused', () => {
    const result = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-PB-2',
        asOfUtc: '2025-03-10T15:30:00Z',
        events: [
          OPENED,
          PAUSED,
          { eventKey: 'e3', type: 'FIRST_RESPONSE', timestamp: '2025-03-10T15:00:00Z' },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.currentState).toBe('PAUSED');
    expect(result.firstResponseAtUtc).toBe('2025-03-10T15:00:00.000Z');
    expect(result.firstResponseElapsedBusinessMinutes).toBe(30);
  });

  it('counts paused time toward first response up to the response when CONTINUE', () => {
    const result = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-PB-3',
        asOfUtc: '2025-03-10T16:00:00Z',
        events: [
          OPENED,
          PAUSED,
          { eventKey: 'e3', type: 'FIRST_RESPONSE', timestamp: '2025-03-10T15:15:00Z' },
          { eventKey: 'e4', type: 'RESUMED', timestamp: '2025-03-10T15:45:00Z' },
        ],
      },
      continueFirstResponse,
    );

    expect(result.firstResponseElapsedBusinessMinutes).toBe(75);
    expect(result.resolutionElapsedBusinessMinutes).toBe(45);
  });

  it('rejects unknown pause behaviors and metrics', () => {
    expect(() =>
      EscalationEngine.validatePolicy({
        ...STANDARD_US_BUSINESS_POLICY,
        pauseBehavior: { RESOLUTION: 'SOMETIMES' as never },
      }),
    ).toThrow(InvalidPolicyError);
    expect(() =>
      EscalationEngine.validatePolicy({
        ...STANDARD_US_BUSINESS_POLICY,
        pauseBehavior: { ASSIGNMENT: 'PAUSE' } as never,
      }),
    ).toThrow(InvalidPolicyError);
  });
});
