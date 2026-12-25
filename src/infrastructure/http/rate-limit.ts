import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { IdentifyClient } from './auth.js';

export interface RateLimits {
  /** Requests a caller may make per minute to each route. */
  perMinute: number;
  /** The same for batch and diff, where one request can hold up to 1,000 tickets. */
  bulkPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: Readonly<RateLimits> = { perMinute: 300, bulkPerMinute: 30 };

/**
 * Limit every route registered afterwards. Callers are counted by API key name, or by IP address
 * without a valid key. Counts are kept in memory, so each process has its own.
 */
export async function registerRateLimit(
  app: FastifyInstance,
  limits: RateLimits,
  identify: IdentifyClient,
): Promise<void> {
  await app.register(rateLimit, {
    max: limits.perMinute,
    timeWindow: 60_000,
    keyGenerator: (request) => {
      const client = identify(request);
      return client === null ? `ip:${request.ip}` : `client:${client}`;
    },
    errorResponseBuilder: (_request, context) =>
      Object.assign(new Error(`Limit of ${context.max} requests per minute exceeded.`), {
        statusCode: context.statusCode,
        code: 'RATE_LIMIT_EXCEEDED',
      }),
  });
}
