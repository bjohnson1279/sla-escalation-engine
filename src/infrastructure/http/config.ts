import { z } from 'zod';
import type { ApiKey } from './auth.js';
import { DEFAULT_RATE_LIMITS, type RateLimits } from './rate-limit.js';

const MIN_KEY_LENGTH = 24;

/** Parse "name:key,name:key". Error messages never contain a key. */
function parseApiKeys(value: string, ctx: z.RefinementCtx): ApiKey[] {
  const keys = value.split(',').map((entry) => {
    const [name = '', key = '', ...rest] = entry.trim().split(':');
    return { name, key, valid: rest.length === 0 && /^[\w.-]+$/.test(name) && /^\S+$/.test(key) };
  });
  const problem = keys.some((k) => !k.valid)
    ? 'must be a comma-separated list of name:key'
    : keys.some((k) => k.key.length < MIN_KEY_LENGTH)
      ? `each key must be at least ${MIN_KEY_LENGTH} characters`
      : new Set(keys.map((k) => k.key)).size < keys.length
        ? 'each key must be different'
        : null;
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: problem });
    return z.NEVER;
  }
  return keys.map(({ name, key }) => ({ name, key }));
}

const limit = (fallback: number) => z.coerce.number().int().min(1).default(fallback);

const EnvSchema = z
  .object({
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
    API_KEYS: z.string().transform(parseApiKeys).optional(),
    API_AUTH: z.enum(['on', 'off']).default('on'),
    RATE_LIMIT_PER_MINUTE: limit(DEFAULT_RATE_LIMITS.perMinute),
    BULK_RATE_LIMIT_PER_MINUTE: limit(DEFAULT_RATE_LIMITS.bulkPerMinute),
  })
  .superRefine((env, ctx) => {
    // Running without keys has to be a decision, not something that was forgotten.
    if (env.API_AUTH === 'on' && !env.API_KEYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['API_KEYS'],
        message: 'is required; set API_AUTH=off to run without authentication',
      });
    }
    if (env.API_AUTH === 'off' && env.API_KEYS) {
      ctx.addIssue({ code: 'custom', path: ['API_AUTH'], message: 'is off, but API_KEYS is set' });
    }
  });

export interface ServerConfig {
  host: string;
  port: number;
  apiKeys: ApiKey[] | undefined;
  rateLimits: RateLimits;
}

export function loadServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  // An empty variable means "not set", which is how Docker Compose passes missing ones.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = EnvSchema.safeParse(present);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid server configuration:\n${problems.join('\n')}`);
  }
  const { data } = result;
  return {
    host: data.HOST,
    port: data.PORT,
    apiKeys: data.API_KEYS,
    rateLimits: {
      perMinute: data.RATE_LIMIT_PER_MINUTE,
      bulkPerMinute: data.BULK_RATE_LIMIT_PER_MINUTE,
    },
  };
}
