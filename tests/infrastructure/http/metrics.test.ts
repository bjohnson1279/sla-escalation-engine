import type { FastifyInstance } from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../../../src/infrastructure/http/app.js';

const KEY = 'k'.repeat(32);
const headers = { authorization: `Bearer ${KEY}` };
let app: FastifyInstance;

afterEach(() => app.close());

it('needs an API key when the API does', async () => {
  app = await buildApp({ apiKeys: [{ name: 'prometheus', key: KEY }] });
  expect((await app.inject('/metrics')).statusCode).toBe(401);
  const res = await app.inject({ url: '/metrics', headers });
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toContain('text/plain');
  expect(res.body).toContain('nodejs_eventloop_lag_p99_seconds');
});

it('times requests by route and status, without URLs or caller names', async () => {
  app = await buildApp({
    apiKeys: [{ name: 'helpdesk', key: KEY }],
    rateLimits: { bulkPerMinute: 1 },
  });
  const batch = () => app.inject({ method: 'POST', url: '/api/v1/sla/batch', headers, payload: {} });
  await app.inject('/api/v1/policies');
  await app.inject({ url: '/api/v1/policies?secret=1', headers });
  await batch();
  await batch();
  await app.inject('/no/such/path');

  const { body } = await app.inject({ url: '/metrics', headers });
  const count = (method: string, route: string, status: number) =>
    `http_request_duration_seconds_count{method="${method}",route="${route}",status_code="${status}"} 1`;
  expect(body).toContain(count('GET', '/api/v1/policies', 401));
  expect(body).toContain(count('GET', '/api/v1/policies', 200));
  expect(body).toContain(count('POST', '/api/v1/sla/batch', 400));
  expect(body).toContain(count('POST', '/api/v1/sla/batch', 429));
  expect(body).toContain(count('GET', 'unmatched', 404));
  expect(body).not.toMatch(/secret|helpdesk|no\/such/);
});

it('stays out of the API docs and can run more than once per process', async () => {
  app = await buildApp();
  const second = await buildApp();
  expect((await second.inject('/metrics')).statusCode).toBe(200);
  await second.close();
  const spec = (await app.inject('/docs/json')).json();
  expect(Object.keys(spec.paths)).not.toContain('/metrics');
});
