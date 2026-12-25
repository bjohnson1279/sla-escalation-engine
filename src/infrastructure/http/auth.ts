import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set on routes that need no API key. */
    public?: boolean;
  }
}

export interface ApiKey {
  /** Identifies the caller. Each name has its own rate limit. */
  name: string;
  key: string;
}

/** Returns the name of the API key a request carries, or null if it has no valid one. */
export type IdentifyClient = (request: FastifyRequest) => string | null;

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

export function createClientIdentifier(keys: readonly ApiKey[]): IdentifyClient {
  // Looking keys up by hash means response times reveal nothing useful about them.
  const names = new Map(keys.map(({ name, key }) => [digest(key), name]));
  return (request) => {
    const token = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    return token === undefined ? null : (names.get(digest(token)) ?? null);
  };
}

/** Require an API key on every route of this instance that isn't marked public. */
export function requireApiKey(app: FastifyInstance, identify: IdentifyClient): void {
  // preParsing runs after rate limiting (onRequest), so failed attempts count towards the
  // limit, and before the body is read.
  app.addHook('preParsing', async (request, reply) => {
    if (request.routeOptions.config.public || identify(request) !== null) {
      return;
    }
    reply.header('www-authenticate', 'Bearer');
    throw Object.assign(new Error('A valid API key is required as a bearer token.'), {
      statusCode: 401,
      code: 'UNAUTHORIZED',
    });
  });
}
