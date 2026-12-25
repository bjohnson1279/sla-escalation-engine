import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from '../../../src/infrastructure/http/app.js';
import { loadServerConfig } from '../../../src/infrastructure/http/config.js';
import { EscalationEngine } from '../../../src/domain/escalation-engine.js';

const KEY_A = 'a'.repeat(32);
const KEY_A2 = 'c'.repeat(32);
const KEY_B = 'b'.repeat(32);
const apiKeys = [
  { name: 'helpdesk', key: KEY_A },
  { name: 'helpdesk', key: KEY_A2 },
  { name: 'reports', key: KEY_B },
];

let app: FastifyInstance;
const start = async (options: BuildAppOptions) => (app = await buildApp(options));
const get = (url: string, key?: string) =>
  app.inject({ url, headers: key ? { authorization: `Bearer ${key}` } : {} });

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
});

describe('authentication', () => {
  it('rejects every API route without a valid key', async () => {
    await start({ apiKeys });
    const paths = (await get('/docs/json')).json().paths as Record<string, object>;
    const routes = Object.entries(paths).flatMap(([url, methods]) =>
      Object.keys(methods).map((method) => ({ url, method: method.toUpperCase() as 'GET' | 'POST' })),
    );
    const guarded = routes.filter((r) => !r.url.endsWith('/health'));
    expect(guarded).toHaveLength(4);
    for (const route of guarded) {
      for (const authorization of [undefined, 'Bearer wrong', KEY_A, `Basic ${KEY_A}`, 'Bearer ']) {
        const res = await app.inject({ ...route, headers: authorization ? { authorization } : {} });
        expect(res.statusCode).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json()).toMatchObject({ title: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
    }
  });

  it('accepts any listed key', async () => {
    await start({ apiKeys });
    for (const { key } of apiKeys) {
      expect((await get('/api/v1/policies', key)).statusCode).toBe(200);
    }
  });

  it('rejects before reading the body', async () => {
    await start({ apiKeys });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sla/evaluate',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(401);
  });

  it('keeps health checks and docs open, and documents the scheme', async () => {
    await start({ apiKeys });
    for (const url of ['/health', '/api/v1/health', '/docs/json']) {
      expect((await get(url)).statusCode).toBe(200);
    }
    const spec = (await get('/docs/json')).json();
    expect(spec.security).toEqual([{ apiKey: [] }]);
    expect(spec.paths['/api/v1/health'].get.security).toEqual([]);
  });
});

describe('rate limiting', () => {
  it('counts each caller separately, over all of its keys', async () => {
    await start({ apiKeys, rateLimits: { perMinute: 2 } });
    expect((await get('/api/v1/policies', KEY_A)).statusCode).toBe(200);
    expect((await get('/api/v1/policies', KEY_A2)).statusCode).toBe(200);
    const limited = await get('/api/v1/policies', KEY_A);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.headers['content-type']).toContain('application/problem+json');
    expect(limited.json()).toMatchObject({ title: 'Too Many Requests', code: 'RATE_LIMIT_EXCEEDED' });
    expect((await get('/api/v1/policies', KEY_B)).statusCode).toBe(200);
  });

  it('limits failed attempts without locking out valid callers from the same address', async () => {
    await start({ apiKeys, rateLimits: { perMinute: 2 } });
    const codes = [];
    for (const key of ['x', 'y', 'z']) {
      codes.push((await get('/api/v1/policies', key)).statusCode);
    }
    expect(codes).toEqual([401, 401, 429]);
    expect((await get('/api/v1/policies', KEY_A)).statusCode).toBe(200);
  });

  it('has a lower limit for batch and diff, and none for health checks', async () => {
    await start({ rateLimits: { perMinute: 5, bulkPerMinute: 1 } });
    for (const url of ['/api/v1/sla/batch', '/api/v1/sla/diff']) {
      const post = () => app.inject({ method: 'POST', url, payload: {} });
      expect((await post()).statusCode).toBe(400);
      expect((await post()).statusCode).toBe(429);
    }
    for (const url of ['/health', '/api/v1/health']) {
      for (let i = 0; i < 7; i++) {
        expect((await get(url)).statusCode).toBe(200);
      }
    }
  });
});

it('does not send internal error messages to the caller', async () => {
  await start({});
  vi.spyOn(EscalationEngine, 'computePolicyDigest').mockImplementation(() => {
    throw new Error('secret detail');
  });
  const res = await get('/api/v1/policies');
  expect(res.statusCode).toBe(500);
  expect(res.body).not.toContain('secret detail');
  expect(res.json()).toMatchObject({ title: 'Internal Server Error', code: 'INTERNAL_ERROR' });
});

describe('server configuration', () => {
  it('needs keys unless authentication is turned off', () => {
    expect(() => loadServerConfig({})).toThrow(/API_KEYS: is required/);
    expect(() => loadServerConfig({ API_KEYS: '' })).toThrow(/API_KEYS: is required/);
    expect(() => loadServerConfig({ API_AUTH: 'off', API_KEYS: `a:${KEY_A}` })).toThrow(/API_AUTH/);
    expect(loadServerConfig({ API_AUTH: 'off' })).toEqual({
      host: '0.0.0.0',
      port: 3000,
      apiKeys: undefined,
      rateLimits: { perMinute: 300, bulkPerMinute: 30 },
    });
  });

  it('reads several keys, and never prints one in an error', () => {
    expect(loadServerConfig({ API_KEYS: `a:${KEY_A}, b:${KEY_B}` }).apiKeys).toEqual([
      { name: 'a', key: KEY_A },
      { name: 'b', key: KEY_B },
    ]);
    for (const value of [KEY_A, `a:${KEY_A}:x`, 'a:shortkey', `a:${KEY_A},`, `a:${KEY_A},b:${KEY_A}`]) {
      const load = () => loadServerConfig({ API_KEYS: value });
      expect(load).toThrow(/API_KEYS/);
      expect(load).not.toThrow(/aaaa|shortkey/);
    }
  });
});
