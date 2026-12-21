import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { ZodError } from 'zod';
import { DiffSlaPoliciesUseCase } from '../../application/diff-sla-policies.use-case.js';
import { EvaluateBatchSlaUseCase } from '../../application/evaluate-batch-sla.use-case.js';
import { EvaluateSlaUseCase } from '../../application/evaluate-sla.use-case.js';
import {
  DiffSlaPoliciesRequestSchema,
  EvaluateBatchSlaRequestSchema,
  EvaluateSlaRequestSchema,
} from '../../application/schemas.js';
import { DEFAULT_POLICIES } from '../../domain/default-policies.js';
import { DomainError } from '../../domain/errors.js';
import { EscalationEngine } from '../../domain/escalation-engine.js';
import type { SlaPolicyConfig } from '../../domain/types.js';

export interface BuildAppOptions {
  policies?: readonly SlaPolicyConfig[];
  logger?: boolean;
}

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  details?: Record<string, unknown>;
}

function sendProblem(
  reply: { code: (s: number) => { header: (k: string, v: string) => { send: (body: ProblemDetails) => unknown } } },
  problem: ProblemDetails,
) {
  return reply.code(problem.status).header('content-type', 'application/problem+json').send(problem);
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const policies = options.policies ?? DEFAULT_POLICIES;
  const evaluateUseCase = new EvaluateSlaUseCase(policies);
  const batchUseCase = new EvaluateBatchSlaUseCase(policies);
  const diffUseCase = new DiffSlaPoliciesUseCase(policies);

  const app = Fastify({
    logger: options.logger ?? false,
  });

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
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return sendProblem(reply, {
        type: 'https://sla-escalation-engine.local/problems/validation-error',
        title: 'Validation Error',
        status: 400,
        detail: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
        instance: request.url,
        code: 'VALIDATION_ERROR',
        details: { issues: error.issues },
      });
    }

    if (error instanceof DomainError) {
      return sendProblem(reply, {
        type: `https://sla-escalation-engine.local/problems/${error.code.toLowerCase().replace(/_/g, '-')}`,
        title: error.name,
        status: error.httpStatus,
        detail: error.message,
        instance: request.url,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
      });
    }

    const fastifyErr = error as { statusCode?: number; message?: string; code?: string };
    const status = fastifyErr.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
    return sendProblem(reply, {
      type: 'https://sla-escalation-engine.local/problems/request-error',
      title: status === 400 ? 'Bad Request' : 'Internal Server Error',
      status,
      detail: fastifyErr.message ?? 'Unexpected server error.',
      instance: request.url,
      code: fastifyErr.code ?? (status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    });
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
      schema: {
        tags: ['System'],
        summary: 'Root health check endpoint',
      },
    },
    async () => healthPayload(),
  );

  app.register(
    async (api) => {
      api.get(
        '/health',
        {
          schema: {
            tags: ['System'],
            summary: 'API v1 health check endpoint',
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
          schema: {
            tags: ['SLA'],
            summary: 'Evaluate a batch of tickets with isolated per-ticket validation and domain errors',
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
          schema: {
            tags: ['SLA'],
            summary: 'Replay historical tickets against baseline and candidate SLA policies',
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
