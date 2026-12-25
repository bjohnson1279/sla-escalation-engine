import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { DomainError } from '../../domain/errors.js';

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  details?: Record<string, unknown>;
}

export function sendProblem(
  reply: { code: (s: number) => { header: (k: string, v: string) => { send: (body: ProblemDetails) => unknown } } },
  problem: ProblemDetails,
) {
  return reply.code(problem.status).header('content-type', 'application/problem+json').send(problem);
}

/** Send every error as RFC 7807 problem+json. */
export function registerProblemHandler(app: FastifyInstance): void {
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
}
