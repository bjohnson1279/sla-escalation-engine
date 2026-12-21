import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../../src/infrastructure/http/app.js';

describe('Fastify HTTP API (/api/v1)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves health checks on /health and /api/v1/health and OpenAPI spec on /docs/json', async () => {
    const rootHealth = await app.inject({ method: 'GET', url: '/health' });
    expect(rootHealth.statusCode).toBe(200);
    expect(rootHealth.json().status).toBe('ok');

    const v1Health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(v1Health.statusCode).toBe(200);
    expect(v1Health.json().stateless).toBe(true);

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().openapi).toBe('3.1.0');
  });

  it('lists built-in SLA policies with SHA-256 digests on GET /api/v1/policies', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/policies' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.policies)).toBe(true);
    expect(body.policies.length).toBeGreaterThanOrEqual(3);
    expect(body.policies[0].policyDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('evaluates a ticket via POST /api/v1/sla/evaluate', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: {
        policyId: 'standard-us-business',
        ticket: {
          ticketId: 'HTTP-1',
          asOfUtc: '2025-03-10T15:30:00Z',
          events: [
            { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
          ],
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ticketId).toBe('HTTP-1');
    expect(body.firstResponseElapsedBusinessMinutes).toBe(90);
    expect(body.slaStatus).toBe('WARNING');
    expect(body.warningMilestoneIds).toEqual(['fr-warn-60']);
  });

  it('returns RFC 7807 400 error when offset-less ISO timestamp is submitted', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: {
        policyId: 'standard-us-business',
        ticket: {
          ticketId: 'HTTP-BAD-TS',
          asOfUtc: '2025-03-10T15:30:00', // offset-less
          events: [
            { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
          ],
        },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(400);
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('returns RFC 7807 422 error on invalid state transition', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: {
        policyId: 'standard-us-business',
        ticket: {
          ticketId: 'HTTP-BAD-TRANSITION',
          asOfUtc: '2025-03-10T16:00:00Z',
          events: [
            { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
            { eventKey: 'e2', type: 'RESUMED', timestamp: '2025-03-10T15:00:00Z' },
          ],
        },
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(422);
    expect(body.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('isolates per-ticket validation and domain errors in POST /api/v1/sla/batch', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/batch',
      payload: {
        policyId: 'standard-us-business',
        tickets: [
          {
            ticketId: 'BATCH-OK',
            asOfUtc: '2025-03-10T14:30:00Z',
            events: [{ eventKey: 'b1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
          },
          {
            ticketId: 'BATCH-INVALID-TS',
            asOfUtc: '2025-03-10T14:30:00',
            events: [{ eventKey: 'b2', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' }],
          },
          {
            ticketId: 'BATCH-INVALID-STATE',
            asOfUtc: '2025-03-10T16:00:00Z',
            events: [
              { eventKey: 'b3', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
              { eventKey: 'b4', type: 'RESUMED', timestamp: '2025-03-10T15:00:00Z' },
            ],
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ total: 3, succeeded: 1, failed: 2 });
    expect(body.results[0].ok).toBe(true);
    expect(body.results[1].ok).toBe(false);
    expect(body.results[1].error.code).toBe('VALIDATION_ERROR');
    expect(body.results[2].ok).toBe(false);
    expect(body.results[2].error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('computes retroactive policy diff via POST /api/v1/sla/diff', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/diff',
      payload: {
        baselinePolicyId: 'standard-us-business',
        candidatePolicyId: 'enterprise-24x7-critical',
        tickets: [
          {
            ticketId: 'DIFF-HTTP-1',
            asOfUtc: '2025-03-17T14:00:00Z',
            events: [
              { eventKey: 'd1', type: 'OPENED', timestamp: '2025-03-15T15:00:00Z' },
              { eventKey: 'd2', type: 'FIRST_RESPONSE', timestamp: '2025-03-17T13:30:00Z' },
              { eventKey: 'd3', type: 'RESOLVED', timestamp: '2025-03-17T14:00:00Z' },
            ],
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.breachDeltaCount).toBe(1);
    expect(body.elapsedBusinessMinutesDelta).toBeGreaterThan(0);
    expect(body.ticketDiffs[0].policyDecisionDiff.statusChanged).toBe(true);
  });
});
