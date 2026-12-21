import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  diffSlaScenarios,
  evaluateBatchSla,
  evaluateSla,
  STANDARD_US_BUSINESS_POLICY,
  type SlaEvaluationInput,
} from '../../src/index.js';

describe('Golden Fixture & Architecture Invariants', () => {
  it('enforces zero I/O, timer, HTTP, database, or filesystem imports inside src/domain/', () => {
    const domainDir = join(process.cwd(), 'src', 'domain');
    const files = readdirSync(domainDir).filter((f) => f.endsWith('.ts'));

    const forbiddenPatterns = [
      /from\s+['"]node:fs['"]/,
      /from\s+['"]fs['"]/,
      /from\s+['"]node:http['"]/,
      /from\s+['"]node:https['"]/,
      /from\s+['"]node:net['"]/,
      /from\s+['"]node:timers['"]/,
      /from\s+['"]fastify['"]/,
      /\bsetTimeout\b/,
      /\bsetInterval\b/,
      /\bfetch\(/,
      /Date\.now\(/,
      /DateTime\.now\(/,
    ];

    for (const file of files) {
      const content = readFileSync(join(domainDir, file), 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('golden fixture: weekend ticket rolls to Monday open and records BUSINESS_WINDOW_ROLLOVER', () => {
    const ticket: SlaEvaluationInput = {
      ticketId: 'GOLDEN-WEEKEND-1',
      asOfUtc: '2025-03-17T15:30:00Z', // Mon 11:30 EDT -> 150 business min since Mon 09:00 EDT
      events: [
        { eventKey: 'g1', type: 'OPENED', timestamp: '2025-03-15T18:00:00Z' },
        { eventKey: 'g2', type: 'ASSIGNED', timestamp: '2025-03-17T13:10:00Z', actor: 'agent-1' },
      ],
    };

    const result = evaluateSla(ticket, 'standard-us-business');

    expect(result.firstResponseElapsedBusinessMinutes).toBe(150);
    expect(result.resolutionElapsedBusinessMinutes).toBe(150);
    expect(result.slaStatus).toBe('BREACHED');
    expect(result.breachedMilestoneIds).toEqual(['fr-breach-120']);
    expect(result.warningMilestoneIds).toEqual(['fr-warn-60']);
    expect(result.auditTrace.some((e) => e.type === 'BUSINESS_WINDOW_ROLLOVER')).toBe(true);
  });

  it('golden fixture: multi-pause + reopened ticket tracks cumulative active and paused business minutes', () => {
    // Mon 2025-03-10 EDT (UTC-4): 09:00 EDT = 13:00Z
    // Open 13:00Z -> Pause (WAITING_ON_CUSTOMER) 14:00Z [active: 60m]
    // Resume 15:00Z [paused: 60m] -> Resolved 16:00Z [active: +60m = 120m]
    // Reopened 17:00Z -> Pause (PENDING_VENDOR) 18:00Z [active: +60m = 180m]
    // Resume 19:00Z [paused: +60m = 120m] -> asOf 20:00Z [active: +60m = 240m]
    const ticket: SlaEvaluationInput = {
      ticketId: 'GOLDEN-REOPEN-1',
      asOfUtc: '2025-03-10T20:00:00Z',
      events: [
        { eventKey: 'r1', type: 'OPENED', timestamp: '2025-03-10T13:00:00Z' },
        { eventKey: 'r2', type: 'FIRST_RESPONSE', timestamp: '2025-03-10T13:20:00Z' },
        {
          eventKey: 'r3',
          type: 'PAUSED',
          timestamp: '2025-03-10T14:00:00Z',
          reason: 'WAITING_ON_CUSTOMER',
        },
        { eventKey: 'r4', type: 'RESUMED', timestamp: '2025-03-10T15:00:00Z' },
        { eventKey: 'r5', type: 'RESOLVED', timestamp: '2025-03-10T16:00:00Z' },
        { eventKey: 'r6', type: 'REOPENED', timestamp: '2025-03-10T17:00:00Z' },
        {
          eventKey: 'r7',
          type: 'PAUSED',
          timestamp: '2025-03-10T18:00:00Z',
          reason: 'PENDING_VENDOR',
        },
        { eventKey: 'r8', type: 'RESUMED', timestamp: '2025-03-10T19:00:00Z' },
      ],
    };

    const result = evaluateSla(ticket, STANDARD_US_BUSINESS_POLICY);

    expect(result.currentState).toBe('OPEN');
    expect(result.firstResponseElapsedBusinessMinutes).toBe(20);
    expect(result.resolutionElapsedBusinessMinutes).toBe(240);
    expect(result.totalPausedBusinessMinutes).toBe(120);
    expect(result.pauseIntervals).toHaveLength(2);
    expect(result.slaStatus).toBe('ON_TRACK');
  });

  it('supports library-level batch evaluation with isolated errors and scenario diffing', () => {
    const validTicket: SlaEvaluationInput = {
      ticketId: 'LIB-1',
      asOfUtc: '2025-03-10T15:00:00Z',
      events: [
        { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
        { eventKey: 'e2', type: 'FIRST_RESPONSE', timestamp: '2025-03-10T14:25:00Z' },
        { eventKey: 'e3', type: 'RESOLVED', timestamp: '2025-03-10T15:00:00Z' },
      ],
    };

    const batch = evaluateBatchSla(
      [
        validTicket,
        {
          ticketId: 'LIB-BAD',
          asOfUtc: '2025-03-10T15:00:00', // offset-less
          events: [{ eventKey: 'b1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
        },
      ],
      'standard-us-business',
    );

    expect(batch.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
    expect(batch.results[0]?.ok).toBe(true);
    expect(batch.results[1]?.ok).toBe(false);

    const diff = diffSlaScenarios([validTicket], 'standard-us-business', 'enterprise-24x7-critical');
    expect(diff.totalTickets).toBe(1);
    expect(diff.breachDeltaCount).toBe(0);
    expect(diff.ticketDiffs[0]?.policyDecisionDiff.newlyTriggeredWarningIds).toEqual([
      'crit-fr-warn-15',
    ]);
  });
});
