import { describe, expect, it } from 'vitest';
import { EscalationEngine } from '../../src/domain/escalation-engine.js';
import {
  ENTERPRISE_24X7_CRITICAL_POLICY,
  STANDARD_US_BUSINESS_POLICY,
} from '../../src/domain/default-policies.js';
import type { SlaEvaluationInput } from '../../src/domain/types.js';

describe('EscalationEngine', () => {
  it('produces deterministic SHA-256 evaluationId and policyDigest', () => {
    const input: SlaEvaluationInput = {
      ticketId: 'TKT-DET-1',
      asOfUtc: '2025-03-10T15:00:00Z',
      events: [{ eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
    };

    const eval1 = EscalationEngine.evaluate(input, STANDARD_US_BUSINESS_POLICY);
    const eval2 = EscalationEngine.evaluate(input, STANDARD_US_BUSINESS_POLICY);

    expect(eval1.evaluationId).toMatch(/^[a-f0-9]{64}$/);
    expect(eval1.policyDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(eval1.evaluationId).toBe(eval2.evaluationId);
    expect(eval1.policyDigest).toBe(eval2.policyDigest);
  });

  it('distinguishes WARNING vs BREACH escalation triggers accurately', () => {
    // Opened Mon 2025-03-10 10:00 EDT (14:00Z).
    // At 11:15 EDT (15:15Z): 75 min elapsed -> crosses fr-warn-60 (WARNING), below fr-breach-120
    const warningEval = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-WARN-1',
        asOfUtc: '2025-03-10T15:15:00Z',
        events: [{ eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(warningEval.slaStatus).toBe('WARNING');
    expect(warningEval.warningMilestoneIds).toEqual(['fr-warn-60']);
    expect(warningEval.breachedMilestoneIds).toEqual([]);
    expect(warningEval.highestEscalationTier).toBe(1);

    // At 12:30 EDT (16:30Z): 150 min elapsed -> crosses fr-warn-60 and fr-breach-120 (BREACH)
    const breachEval = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-BREACH-1',
        asOfUtc: '2025-03-10T16:30:00Z',
        events: [{ eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(breachEval.slaStatus).toBe('BREACHED');
    expect(breachEval.breachedMilestoneIds).toEqual(['fr-breach-120']);
    expect(breachEval.highestEscalationTier).toBe(2);
    const frBreach = breachEval.triggeredMilestones.find((m) => m.milestoneId === 'fr-breach-120');
    expect(frBreach?.triggeredAtUtc).toBe('2025-03-10T16:00:00.000Z');
  });

  it('excludes PAUSED/RESUMED intervals and multi-day holidays from elapsed SLA minutes', () => {
    // Wed 2025-11-26 15:00 EST (20:00Z) opened; paused 16:00 EST (21:00Z) -> resumed Mon 2025-12-01 11:00 EST (16:00Z)
    // Resolved Mon 2025-12-01 12:00 EST (17:00Z)
    // Active time: Wed 15:00-16:00 (60 min) + Mon 11:00-12:00 (60 min) = 120 min
    // Paused business time: Wed 16:00-17:00 (60 min) + Mon 09:00-11:00 (120 min) = 180 min; Thu/Fri holidays skipped
    const result = EscalationEngine.evaluate(
      {
        ticketId: 'TKT-PAUSE-HOLIDAY',
        asOfUtc: '2025-12-01T17:00:00Z',
        events: [
          { eventKey: 'e1', type: 'OPENED', timestamp: '2025-11-26T20:00:00Z' },
          { eventKey: 'e2', type: 'FIRST_RESPONSE', timestamp: '2025-11-26T20:30:00Z' },
          {
            eventKey: 'e3',
            type: 'PAUSED',
            timestamp: '2025-11-26T21:00:00Z',
            reason: 'WAITING_ON_CUSTOMER',
          },
          { eventKey: 'e4', type: 'RESUMED', timestamp: '2025-12-01T16:00:00Z' },
          { eventKey: 'e5', type: 'RESOLVED', timestamp: '2025-12-01T17:00:00Z' },
        ],
      },
      STANDARD_US_BUSINESS_POLICY,
    );

    expect(result.slaStatus).toBe('MET');
    expect(result.firstResponseElapsedBusinessMinutes).toBe(30);
    expect(result.resolutionElapsedBusinessMinutes).toBe(120);
    expect(result.totalPausedBusinessMinutes).toBe(180);
    expect(result.auditTrace.some((e) => e.type === 'PAUSE_EXCLUSION')).toBe(true);
    expect(result.auditTrace.some((e) => e.type === 'HOLIDAY_SKIP')).toBe(true);
  });

  it('computes retroactive policy-diff deltas across policies', () => {
    const inputs: SlaEvaluationInput[] = [
      {
        // Opened Sat 2025-03-15 15:00Z, resolved Mon 2025-03-17 14:00Z (10:00 EDT -> 60 business min in US policy)
        ticketId: 'TKT-DIFF-1',
        asOfUtc: '2025-03-17T14:00:00Z',
        events: [
          { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-15T15:00:00Z' },
          { eventKey: 'e2', type: 'FIRST_RESPONSE', timestamp: '2025-03-17T13:30:00Z' },
          { eventKey: 'e3', type: 'RESOLVED', timestamp: '2025-03-17T14:00:00Z' },
        ],
      },
    ];

    const diff = EscalationEngine.diff(
      inputs,
      STANDARD_US_BUSINESS_POLICY,
      ENTERPRISE_24X7_CRITICAL_POLICY,
    );

    expect(diff.totalTickets).toBe(1);
    expect(diff.baselineBreachCount).toBe(0);
    expect(diff.candidateBreachCount).toBe(1);
    expect(diff.breachDeltaCount).toBe(1);
    expect(diff.elapsedBusinessMinutesDelta).toBeGreaterThan(0);
    expect(diff.ticketDiffs[0]?.policyDecisionDiff.statusChanged).toBe(true);
    expect(diff.ticketDiffs[0]?.policyDecisionDiff.fromStatus).toBe('MET');
    expect(diff.ticketDiffs[0]?.policyDecisionDiff.toStatus).toBe('BREACHED');
  });
});
