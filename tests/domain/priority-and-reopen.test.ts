import { describe, expect, it } from 'vitest';
import {
  EscalationEngine,
  EvaluationInvariantError,
  InvalidPolicyError,
  InvalidStateTransitionError,
  STANDARD_US_BUSINESS_POLICY,
  SlaPolicyConfigSchema,
  diffSlaScenarios,
  evaluateSla,
  type SlaMilestone,
  type SlaPolicyConfig,
  type TicketEvent,
  type TicketEventType,
} from '../../src/index.js';

const milestone = (
  id: string,
  metric: SlaMilestone['metric'],
  thresholdBusinessMinutes: number,
): SlaMilestone => ({ id, name: id, metric, severity: 'BREACH', thresholdBusinessMinutes, escalationTier: 1 });

const POLICY: SlaPolicyConfig = {
  ...STANDARD_US_BUSINESS_POLICY,
  id: 'by-priority',
  milestones: [milestone('fr', 'FIRST_RESPONSE', 120), milestone('res', 'RESOLUTION', 400)],
  priorityMilestones: {
    P1: [milestone('fr', 'FIRST_RESPONSE', 15), milestone('res', 'RESOLUTION', 60)],
    P2: [milestone('fr', 'FIRST_RESPONSE', 15), milestone('res', 'RESOLUTION', 180)],
  },
};

/** Monday 2026-03-16; business hours are 13:00-21:00 UTC. */
const ev = (type: TicketEventType, time: string, extra: Partial<TicketEvent> = {}): TicketEvent => ({
  eventKey: `${type}-${time}`,
  type,
  timestamp: time.includes('T') ? time : `2026-03-16T${time}:00Z`,
  ...extra,
});
const run = (events: TicketEvent[], asOf: string, policy = POLICY) =>
  evaluateSla({ ticketId: 'T-1', asOfUtc: ev('OPENED', asOf).timestamp, events }, policy);
const triggeredAt = (result: ReturnType<typeof run>, id: string) =>
  result.triggeredMilestones.find((m) => m.milestoneId === id)?.triggeredAtUtc.slice(11, 16);

describe('priority milestones', () => {
  it('uses the priority set at opening, or the default milestones without one', () => {
    const p1 = run([ev('OPENED', '14:00', { priority: 'P1' })], '14:30');
    expect(p1.currentPriority).toBe('P1');
    expect(p1.breachedMilestoneIds).toEqual(['fr']);
    expect(p1.nextMilestone?.dueAtUtc).toBe('2026-03-16T15:00:00.000Z');

    const none = run([ev('OPENED', '14:00')], '14:30');
    expect(none.currentPriority).toBeNull();
    expect(none.slaStatus).toBe('ON_TRACK');
  });

  it('counts a raised priority from opening and breaches at the time of the change', () => {
    const events = [ev('OPENED', '14:00'), ev('PRIORITY_CHANGED', '16:30', { priority: 'P1' })];
    expect(run(events, '16:29').breachedMilestoneIds).toEqual(['fr']);
    const result = run(events, '17:00');
    expect(result.resolutionElapsedBusinessMinutes).toBe(180);
    expect(result.breachedMilestoneIds).toEqual(['fr', 'res']);
    expect(triggeredAt(result, 'res')).toBe('16:30');
  });

  it('keeps the original trigger time of a target both priorities share', () => {
    const result = run(
      [ev('OPENED', '14:00', { priority: 'P2' }), ev('PRIORITY_CHANGED', '15:30', { priority: 'P1' })],
      '16:00',
    );
    expect(triggeredAt(result, 'fr')).toBe('14:15');
    expect(triggeredAt(result, 'res')).toBe('15:30');
  });

  it('keeps the first trigger time when a priority is left and restored', () => {
    const result = run(
      [
        ev('OPENED', '14:00', { priority: 'P1' }),
        ev('PRIORITY_CHANGED', '15:30', { priority: 'P2' }),
        ev('PRIORITY_CHANGED', '15:45', { priority: 'P1' }),
      ],
      '16:00',
    );
    expect(triggeredAt(result, 'res')).toBe('15:00');
  });

  it('applies the longer targets when a priority is lowered', () => {
    const events = [
      ev('OPENED', '14:00', { priority: 'P1' }),
      ev('FIRST_RESPONSE', '14:05'),
      ev('PRIORITY_CHANGED', '15:30', { priority: 'P2' }),
    ];
    expect(run(events, '15:29').slaStatus).toBe('BREACHED');
    const lowered = run(events, '16:00');
    expect(lowered.slaStatus).toBe('ON_TRACK');
    expect(lowered.nextMilestone?.dueAtUtc).toBe('2026-03-16T17:00:00.000Z');
  });

  it('does not re-judge a metric that already stopped', () => {
    const responded = run(
      [
        ev('OPENED', '14:00'),
        ev('FIRST_RESPONSE', '15:00'),
        ev('PRIORITY_CHANGED', '15:10', { priority: 'P1' }),
      ],
      '15:20',
    );
    expect(responded.breachedMilestoneIds).toEqual(['res']);
    expect(responded.metricClocks.map((c) => c.targetPriority)).toEqual([null, 'P1']);

    const events = [
      ev('OPENED', '14:00'),
      ev('RESOLVED', '15:30'),
      ev('PRIORITY_CHANGED', '16:00', { priority: 'P1' }),
    ];
    const resolved = run(events, '16:10');
    expect(resolved.slaStatus).toBe('MET');
    expect(resolved.currentPriority).toBe('P1');
    expect(run([...events, ev('REOPENED', '17:00')], '17:10').breachedMilestoneIds).toEqual([
      'fr',
      'res',
    ]);
  });

  it('accepts changes while paused, out of order, and to the same priority', () => {
    const result = run(
      [
        ev('PRIORITY_CHANGED', '15:30', { priority: 'P1' }),
        ev('PRIORITY_CHANGED', '15:40', { priority: 'P1' }),
        ev('PAUSED', '15:20', { reason: 'WAITING_ON_CUSTOMER' }),
        ev('OPENED', '14:00', { priority: 'P2' }),
      ],
      '16:00',
    );
    expect(result.currentState).toBe('PAUSED');
    expect(triggeredAt(result, 'res')).toBe('15:30');
  });

  it('rejects a missing or undefined priority, but tolerates any when the policy has none', () => {
    const opened = ev('OPENED', '14:00');
    expect(() => run([opened, ev('PRIORITY_CHANGED', '15:00')], '16:00')).toThrow(
      InvalidStateTransitionError,
    );
    for (const priority of ['P9', 'constructor']) {
      const events = [opened, ev('PRIORITY_CHANGED', '15:00', { priority })];
      expect(() => run(events, '16:00')).toThrow(EvaluationInvariantError);
      const plain = run(events, '15:30', STANDARD_US_BUSINESS_POLICY);
      expect(plain.currentPriority).toBe(priority);
      expect(plain.warningMilestoneIds).toEqual(['fr-warn-60']);
    }
  });

  it('validates every priority in the policy', () => {
    for (const P1 of [
      [],
      [milestone('res', 'FIRST_RESPONSE', 10)],
      [milestone('x', 'RESOLUTION', -1)],
      [milestone('x', 'RESOLUTION', 1), milestone('x', 'RESOLUTION', 2)],
    ]) {
      expect(() =>
        EscalationEngine.validatePolicy({ ...POLICY, priorityMilestones: { P1 } }),
      ).toThrow(InvalidPolicyError);
    }
    const policy = { ...POLICY, reopenBehavior: 'RESET' as const };
    expect(SlaPolicyConfigSchema.parse(policy)).toEqual(policy);
  });
});

describe('reopenBehavior', () => {
  const RESET: SlaPolicyConfig = { ...STANDARD_US_BUSINESS_POLICY, reopenBehavior: 'RESET' };
  const events = [
    ev('OPENED', '13:00'),
    ev('FIRST_RESPONSE', '13:10'),
    ev('PAUSED', '14:00', { reason: 'WAITING_ON_CUSTOMER' }),
    ev('RESUMED', '15:00'),
    ev('RESOLVED', '21:00'),
    ev('REOPENED', '2026-04-16T11:00:00Z'),
  ];
  const asOf = '2026-04-16T14:30:00Z';

  it('continues the resolution clock by default', () => {
    const result = run(events, asOf, STANDARD_US_BUSINESS_POLICY);
    expect(result.resolutionElapsedBusinessMinutes).toBe(510);
    expect(result.breachedMilestoneIds).toEqual(['res-breach-480']);
    expect(run(events, asOf, { ...RESET, reopenBehavior: 'CONTINUE' }).triggeredMilestones).toEqual(
      result.triggeredMilestones,
    );
  });

  it('restarts only the resolution clock with RESET', () => {
    const result = run(events, asOf, RESET);
    expect(result.resolutionElapsedBusinessMinutes).toBe(90);
    expect(result.firstResponseElapsedBusinessMinutes).toBe(10);
    expect(result.slaStatus).toBe('ON_TRACK');
    expect(result.nextMilestone).toMatchObject({
      milestoneId: 'res-warn-360',
      dueAtUtc: '2026-04-16T19:00:00.000Z',
    });
    // The pause happened before the reset: still in the ticket total, not in the new cycle.
    expect(result.totalPausedBusinessMinutes).toBe(60);
    const messages = result.auditTrace.map((a) => a.message).join('\n');
    expect(result.auditTrace.map((a) => a.type)).toContain('RESOLUTION_CLOCK_RESET');
    expect(messages).toContain('90 minutes (excluded 0 paused business minutes)');
    expect(messages).toContain('Ticket reopened outside business hours');
  });

  it('counts pauses after the reset, for both pause behaviors', () => {
    const more = [
      ...events,
      ev('PAUSED', '2026-04-16T13:30:00Z', { reason: 'WAITING_ON_CUSTOMER' }),
    ];
    expect(run(more, asOf, RESET).resolutionElapsedBusinessMinutes).toBe(30);
    const running = { ...RESET, pauseBehavior: { RESOLUTION: 'CONTINUE' as const } };
    expect(run(more, asOf, running).resolutionElapsedBusinessMinutes).toBe(90);
  });

  it('resets again on every reopen and measures a new priority from the last reset', () => {
    const again = [
      ...events,
      ev('RESOLVED', '2026-04-16T14:00:00Z'),
      ev('REOPENED', '2026-04-16T15:00:00Z'),
      ev('PRIORITY_CHANGED', '2026-04-16T15:30:00Z', { priority: 'P1' }),
    ];
    const result = run(again, '2026-04-16T15:45:00Z', { ...POLICY, reopenBehavior: 'RESET' });
    expect(result.resolutionElapsedBusinessMinutes).toBe(45);
    expect(result.slaStatus).toBe('ON_TRACK');
    expect(result.nextMilestone?.dueAtUtc).toBe('2026-04-16T16:00:00.000Z');
  });

  it('shows the effect of switching to RESET in a diff', () => {
    const diff = diffSlaScenarios(
      [{ ticketId: 'T-1', asOfUtc: asOf, events }],
      STANDARD_US_BUSINESS_POLICY,
      RESET,
    );
    expect(diff).toMatchObject({ baselineBreachCount: 1, candidateBreachCount: 0 });
  });
});
