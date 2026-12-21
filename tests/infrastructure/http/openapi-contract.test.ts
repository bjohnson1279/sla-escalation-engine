import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../../src/infrastructure/http/app.js';
import {
  EvaluateBatchSlaResponseSchema,
  HealthResponseSchema,
  ListPoliciesResponseSchema,
  ProblemDetailsSchema,
  SlaEvaluationSchema,
  SlaPolicyDiffSummarySchema,
} from '../../../src/application/response-schemas.js';

const TICKET = {
  ticketId: 'CONTRACT-1',
  asOfUtc: '2025-03-10T15:30:00Z',
  events: [
    { eventKey: 'e1', type: 'OPENED', timestamp: '2025-03-10T14:00:00Z' },
    {
      eventKey: 'e2',
      type: 'PAUSED',
      timestamp: '2025-03-10T14:30:00Z',
      reason: 'WAITING_ON_CUSTOMER',
    },
  ],
};

describe('OpenAPI documentation and response contracts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('documents request bodies and response schemas for every SLA route', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();

    for (const path of ['/api/v1/sla/evaluate', '/api/v1/sla/batch', '/api/v1/sla/diff']) {
      const op = spec.paths[path].post;
      const body = op.requestBody?.content?.['application/json']?.schema;
      expect(body?.properties, `${path} request body`).toBeDefined();
      const ok = op.responses['200'].content['application/json'].schema;
      expect(ok.properties, `${path} 200 response`).toBeDefined();
      for (const status of ['400', '404', '422']) {
        expect(op.responses[status].content['application/json'].schema.properties.code).toBeDefined();
      }
    }

    const evaluate = spec.paths['/api/v1/sla/evaluate'].post;
    const ticketProps = evaluate.requestBody.content['application/json'].schema.properties;
    expect(Object.keys(ticketProps)).toEqual(expect.arrayContaining(['policyId', 'policy', 'ticket']));
    expect(
      ticketProps.policy.properties.pauseBehavior.properties.FIRST_RESPONSE.enum,
    ).toEqual(['PAUSE', 'CONTINUE']);

    const evalProps = evaluate.responses['200'].content['application/json'].schema.properties;
    expect(Object.keys(evalProps)).toEqual(
      expect.arrayContaining(['nextMilestone', 'pendingMilestones', 'metricClocks', 'auditTrace']),
    );

    expect(spec.paths['/api/v1/policies'].get.responses['200'].content['application/json'].schema.properties.policies).toBeDefined();
  });

  it('real responses match the documented schemas exactly', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    HealthResponseSchema.parse(health.json());

    const policies = await app.inject({ method: 'GET', url: '/api/v1/policies' });
    ListPoliciesResponseSchema.parse(policies.json());

    const evaluate = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: { policyId: 'standard-us-business', ticket: TICKET },
    });
    expect(evaluate.statusCode).toBe(200);
    const evaluation = SlaEvaluationSchema.parse(evaluate.json());
    expect(evaluation.nextMilestone).toBeNull();
    expect(evaluation.pendingMilestones.length).toBeGreaterThan(0);

    const batch = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/batch',
      payload: { policyId: 'standard-us-business', tickets: [TICKET, { ticketId: 'bad' }] },
    });
    EvaluateBatchSlaResponseSchema.parse(batch.json());

    const diff = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/diff',
      payload: {
        baselinePolicyId: 'standard-us-business',
        candidatePolicyId: 'enterprise-24x7-critical',
        tickets: [TICKET],
      },
    });
    SlaPolicyDiffSummarySchema.parse(diff.json());

    const notFound = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: { policyId: 'does-not-exist', ticket: TICKET },
    });
    expect(notFound.statusCode).toBe(404);
    ProblemDetailsSchema.parse(notFound.json());
  });

  it('accepts pauseBehavior on inline policies over HTTP', async () => {
    const policies = (await app.inject({ method: 'GET', url: '/api/v1/policies' })).json().policies;
    const { policyDigest: _digest, ...standard } = policies.find(
      (p: { id: string }) => p.id === 'standard-us-business',
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: {
        policy: { ...standard, pauseBehavior: { FIRST_RESPONSE: 'CONTINUE' } },
        ticket: TICKET,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.firstResponseElapsedBusinessMinutes).toBe(90);
    expect(body.nextMilestone.milestoneId).toBe('fr-breach-120');
    expect(body.nextMilestone.dueAtUtc).toBe('2025-03-10T16:00:00.000Z');

    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      payload: { policy: { ...standard, pauseBehavior: { RESOLUTION: 'NOPE' } }, ticket: TICKET },
    });
    expect(bad.statusCode).toBe(400);
  });
});
