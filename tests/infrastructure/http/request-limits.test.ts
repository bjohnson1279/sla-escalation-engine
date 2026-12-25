import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../../src/infrastructure/http/app.js';
import { STANDARD_US_BUSINESS_POLICY, evaluateSla } from '../../../src/index.js';

const ticket = (openedAt: string, ticketId = 'T-1') => ({
  ticketId,
  asOfUtc: '2026-03-17T15:00:00Z',
  events: [{ eventKey: 'e1', type: 'OPENED' as const, timestamp: openedAt }],
});
const RECENT = '2026-03-16T15:00:00Z';
const ANCIENT = '1926-03-16T15:00:00Z';

describe('request limits', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ limits: { maxTickets: 3, maxTotalTicketDays: 20 } });
  });
  afterAll(() => app.close());

  const post = (path: string, payload: object) =>
    app.inject({ method: 'POST', url: `/api/v1/sla/${path}`, payload });
  const policyId = 'standard-us-business';
  const diffPolicies = { baselinePolicyId: policyId, candidatePolicyId: 'eu-london-business' };

  it('rejects a ticket whose events span too many days', async () => {
    const res = await post('evaluate', { policyId, ticket: ticket(ANCIENT) });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'REQUEST_LIMIT_EXCEEDED',
      details: { limit: 'maxTicketSpanDays', max: 3660 },
    });
  });

  it('fails only the over-long ticket in a batch or diff', async () => {
    const res = await post('batch', { policyId, tickets: [ticket(ANCIENT), ticket(RECENT)] });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toMatchObject([
      { ok: false, error: { code: 'REQUEST_LIMIT_EXCEEDED' } },
      { ok: true },
    ]);

    const diff = await post('diff', { ...diffPolicies, tickets: [ticket(ANCIENT), ticket(RECENT)] });
    expect(diff.json()).toMatchObject({
      comparedTickets: 1,
      failedTickets: [{ index: 0, error: { code: 'REQUEST_LIMIT_EXCEEDED' } }],
    });
  });

  it.each([
    ['maxTickets', Array.from({ length: 4 }, () => ticket(RECENT))],
    ['maxTotalTicketDays', [ticket('2026-03-05T15:00:00Z'), ticket('2026-03-05T15:00:00Z')]],
  ])('enforces %s on batch and diff', async (limit, tickets) => {
    for (const res of [
      await post('batch', { policyId, tickets }),
      await post('diff', { ...diffPolicies, tickets }),
    ]) {
      expect(res.statusCode).toBe(422);
      expect(res.json().details.limit).toBe(limit);
    }
  });

  it('limits the size of inline policies', async () => {
    const base = STANDARD_US_BUSINESS_POLICY;
    const milestones = Array.from({ length: 101 }, (_, i) => ({ ...base.milestones[0]!, id: `m${i}` }));
    const holidayRules = Array.from({ length: 101 }, () => base.calendar.holidayRules![0]!);
    const MON = Array.from({ length: 25 }, (_, i) => {
      const hh = String(Math.floor(i / 2)).padStart(2, '0');
      return i % 2 ? { start: `${hh}:30`, end: `${hh}:45` } : { start: `${hh}:00`, end: `${hh}:15` };
    });
    for (const [limit, policy] of [
      ['maxMilestones', { ...base, milestones }],
      ['maxHolidayRules', { ...base, calendar: { ...base.calendar, holidayRules } }],
      ['maxWindowsPerDay', { ...base, calendar: { ...base.calendar, weeklyWindows: { MON } } }],
    ] as const) {
      const res = await post('evaluate', { policy, ticket: ticket(RECENT) });
      expect(res.statusCode).toBe(422);
      expect(res.json().details.limit).toBe(limit);
    }
  });

  it('does not limit direct library calls', () => {
    expect(evaluateSla(ticket('2010-03-16T15:00:00Z'), policyId).slaStatus).toBe('BREACHED');
  });
});
