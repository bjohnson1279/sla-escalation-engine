import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { z, type ZodType } from 'zod';
import { DiffSlaPoliciesUseCase } from '../../application/diff-sla-policies.use-case.js';
import { EvaluateBatchSlaUseCase } from '../../application/evaluate-batch-sla.use-case.js';
import { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import { DEFAULT_REQUEST_LIMITS, type RequestLimits } from '../../application/request-limits.js';
import {
  DiffSlaPoliciesRequestSchema,
  EvaluateBatchSlaRequestSchema,
  EvaluateSlaRequestSchema,
  SlaEvaluationInputSchema,
} from '../../application/schemas.js';
import {
  EvaluateBatchSlaResponseSchema,
  HealthResponseSchema,
  ListPoliciesResponseSchema,
  ProblemDetailsSchema,
  SlaEvaluationSchema,
  SlaPolicyDiffSummarySchema,
} from '../../application/response-schemas.js';
import { DEFAULT_POLICIES } from '../../domain/default-policies.js';
import { EscalationEngine } from '../../domain/escalation-engine.js';
import type { SlaPolicyConfig } from '../../domain/types.js';
import { createClientIdentifier, requireApiKey, type ApiKey } from './auth.js';
import { createMetricsRegistry, recordHttpMetrics, serveMetrics } from './metrics.js';
import { registerProblemHandler } from './problem-details.js';
import { DEFAULT_RATE_LIMITS, registerRateLimit, type RateLimits } from './rate-limit.js';

export interface BuildAppOptions {
  policies?: readonly SlaPolicyConfig[];
  logger?: boolean;
  /** Overrides for the default per-request work limits. */
  limits?: Partial<RequestLimits>;
  /** Callers allowed to use the API. Without it, the API is open to anyone who can reach it. */
  apiKeys?: readonly ApiKey[];
  /** Overrides for the default requests per minute. */
  rateLimits?: Partial<RateLimits>;
}

/**
 * Convert a Zod schema to an inline JSON Schema (draft-07 shape, valid in OpenAPI 3.1)
 * for documentation. Request validation still runs through Zod in each handler so
 * error responses keep their RFC 7807 shape.
 */
function jsonSchema(schema: ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    reused: 'inline',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return rest;
}

/**
 * Batch and diff validate tickets one by one, so their request schemas accept any item.
 * The docs still show what a ticket should look like.
 */
function jsonSchemaWithTickets(schema: ZodType): Record<string, unknown> {
  const body = jsonSchema(schema);
  const properties = body.properties as Record<string, Record<string, unknown>>;
  return {
    ...body,
    properties: {
      ...properties,
      tickets: { ...properties.tickets, items: jsonSchema(SlaEvaluationInputSchema) },
    },
  };
}

const problemSchema = jsonSchema(ProblemDetailsSchema);
const accessResponses = {
  401: { description: 'Missing or unknown API key (RFC 7807)', ...problemSchema },
  429: { description: 'Rate limit exceeded; see the retry-after header (RFC 7807)', ...problemSchema },
};
const problemResponses = {
  ...accessResponses,
  400: { description: 'Validation error (RFC 7807)', ...problemSchema },
  404: { description: 'Policy not found (RFC 7807)', ...problemSchema },
  422: { description: 'Domain invariant, state transition or request limit error (RFC 7807)', ...problemSchema },
};

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const policies = options.policies ?? DEFAULT_POLICIES;
  const limits: RequestLimits = { ...DEFAULT_REQUEST_LIMITS, ...options.limits };
  const evaluateUseCase = new EvaluateSlaUseCase(policies, limits);
  const batchUseCase = new EvaluateBatchSlaUseCase(policies, limits);
  const diffUseCase = new DiffSlaPoliciesUseCase(policies, limits);

  const rateLimits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...options.rateLimits };
  const identifyClient = createClientIdentifier(options.apiKeys ?? []);

  const app = Fastify({
    logger: options.logger ?? false,
  });

  // Schemas on routes are for OpenAPI documentation only: Zod validates requests in the
  // handlers, and responses are serialized as-is so no fields are silently stripped.
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  const registry = createMetricsRegistry();
  registerProblemHandler(app);
  recordHttpMetrics(app, registry);
  await registerRateLimit(app, rateLimits, identifyClient);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'SLA Escalation Engine API',
        description:
          'Pure, deterministic, stateless SLA and business-hours escalation evaluation service with audit traces and retroactive policy diffing.',
        version: '1.0.0',
      },
      tags: [
        { name: 'System', description: 'Service health and policy discovery' },
        { name: 'SLA', description: 'Stateless SLA evaluation, batch evaluation, and policy diffing' },
      ],
      ...(options.apiKeys && {
        components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } } },
        security: [{ apiKey: [] }],
      }),
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  const healthPayload = () => ({
    status: 'ok',
    service: 'sla-escalation-engine',
    version: '1.0.0',
    stateless: true,
    policyCount: evaluateUseCase.listPolicies().length,
  });

  app.get(
    '/health',
    {
      config: { rateLimit: false },
      schema: {
        tags: ['System'],
        security: [],
        summary: 'Root health check endpoint',
        response: { 200: { description: 'Service is healthy', ...jsonSchema(HealthResponseSchema) } },
      },
    },
    async () => healthPayload(),
  );

  app.register(async (scope) => {
    if (options.apiKeys) {
      requireApiKey(scope, identifyClient);
    }
    serveMetrics(scope, registry);
  });

  app.register(
    async (api) => {
      if (options.apiKeys) {
        requireApiKey(api, identifyClient);
      }

      api.get(
        '/health',
        {
          config: { public: true, rateLimit: false },
          schema: {
            tags: ['System'],
            security: [],
            summary: 'API v1 health check endpoint',
            response: {
              200: { description: 'Service is healthy', ...jsonSchema(HealthResponseSchema) },
            },
          },
        },
        async () => healthPayload(),
      );

      api.get(
        '/policies',
        {
          schema: {
            tags: ['System'],
            summary: 'List built-in illustrative SLA policies with deterministic digests',
            response: {
              200: {
                description: 'Available policies',
                ...jsonSchema(ListPoliciesResponseSchema),
              },
              ...accessResponses,
            },
          },
        },
        async () => {
          const items = evaluateUseCase.listPolicies().map((policy) => ({
            ...policy,
            policyDigest: EscalationEngine.computePolicyDigest(policy),
          }));
          return { policies: items };
        },
      );

      api.post(
        '/sla/evaluate',
        {
          schema: {
            tags: ['SLA'],
            summary: 'Evaluate a single ticket event stream against an SLA policy',
            description:
              'Returns elapsed business minutes, triggered milestones, per-metric clock state, and a projection of pending milestones (nextMilestone.dueAtUtc) so callers can schedule the next check.',
            body: jsonSchema(EvaluateSlaRequestSchema),
            response: {
              200: { description: 'SLA evaluation', ...jsonSchema(SlaEvaluationSchema) },
              ...problemResponses,
            },
          },
        },
        async (request) => {
          const parsed = EvaluateSlaRequestSchema.parse(request.body);
          return evaluateUseCase.execute(parsed);
        },
      );

      api.post(
        '/sla/batch',
        {
          config: { rateLimit: { max: rateLimits.bulkPerMinute } },
          schema: {
            tags: ['SLA'],
            summary: 'Evaluate a batch of tickets with isolated per-ticket validation and domain errors',
            body: jsonSchemaWithTickets(EvaluateBatchSlaRequestSchema),
            response: {
              200: {
                description: 'Per-ticket results',
                ...jsonSchema(EvaluateBatchSlaResponseSchema),
              },
              ...problemResponses,
            },
          },
        },
        async (request) => {
          const parsed = EvaluateBatchSlaRequestSchema.parse(request.body);
          return batchUseCase.execute(parsed);
        },
      );

      api.post(
        '/sla/diff',
        {
          config: { rateLimit: { max: rateLimits.bulkPerMinute } },
          schema: {
            tags: ['SLA'],
            summary: 'Replay historical tickets against baseline and candidate SLA policies',
            description:
              'Tickets that cannot be evaluated are listed in failedTickets and left out of the counts.',
            body: jsonSchemaWithTickets(DiffSlaPoliciesRequestSchema),
            response: {
              200: { description: 'Policy diff summary', ...jsonSchema(SlaPolicyDiffSummarySchema) },
              ...problemResponses,
            },
          },
        },
        async (request) => {
          const parsed = DiffSlaPoliciesRequestSchema.parse(request.body);
          return diffUseCase.execute(parsed);
        },
      );
    },
    { prefix: '/api/v1' },
  );

  return app;
}
