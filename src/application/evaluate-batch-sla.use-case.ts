import { ZodError } from 'zod';
import { DEFAULT_POLICIES } from '../domain/default-policies.js';
import { DomainError } from '../domain/errors.js';
import { EscalationEngine } from '../domain/escalation-engine.js';
import type { SlaEvaluation, SlaEvaluationInput, SlaPolicyConfig } from '../domain/types.js';
import { EvaluateSlaUseCase } from './evaluate-sla.use-case.js';
import {
  assertTicketCount,
  assertTicketSpan,
  assertTotalTicketDays,
  ticketSpanDays,
  type RequestLimits,
} from './request-limits.js';
import { SlaEvaluationInputSchema } from './schemas.js';

export interface BatchTicketSuccess {
  index: number;
  ticketId: string;
  ok: true;
  evaluation: SlaEvaluation;
}

export interface BatchTicketFailure {
  index: number;
  ticketId: string | null;
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type BatchTicketResult = BatchTicketSuccess | BatchTicketFailure;

export interface EvaluateBatchSlaResult {
  policyId: string;
  policyDigest: string;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
  };
  results: BatchTicketResult[];
}

export interface EvaluateBatchSlaCommand {
  policyId?: string;
  policy?: SlaPolicyConfig;
  tickets: unknown[];
}

export class EvaluateBatchSlaUseCase {
  private readonly singleUseCase: EvaluateSlaUseCase;

  constructor(
    policies: readonly SlaPolicyConfig[] = DEFAULT_POLICIES,
    private readonly limits?: RequestLimits,
  ) {
    this.singleUseCase = new EvaluateSlaUseCase(policies, limits);
  }

  public execute(command: EvaluateBatchSlaCommand): EvaluateBatchSlaResult {
    const policy = this.singleUseCase.resolvePolicy(command.policyId, command.policy);
    const prepared = EscalationEngine.preparePolicy(policy);
    if (this.limits) {
      this.assertWithinLimits(command.tickets, this.limits);
    }

    const results: BatchTicketResult[] = [];
    let succeeded = 0;
    let failed = 0;

    for (let index = 0; index < command.tickets.length; index++) {
      const rawTicket = command.tickets[index];
      const rawTicketId =
        rawTicket !== null &&
        typeof rawTicket === 'object' &&
        'ticketId' in rawTicket &&
        typeof (rawTicket as { ticketId?: unknown }).ticketId === 'string'
          ? (rawTicket as { ticketId: string }).ticketId
          : null;

      try {
        const parsed = SlaEvaluationInputSchema.parse(rawTicket);
        if (this.limits) {
          assertTicketSpan(parsed, this.limits);
        }
        const evaluation = EscalationEngine.evaluatePrepared(parsed, prepared);
        results.push({
          index,
          ticketId: parsed.ticketId,
          ok: true,
          evaluation,
        });
        succeeded++;
      } catch (err) {
        failed++;
        if (err instanceof DomainError) {
          results.push({
            index,
            ticketId: rawTicketId,
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          });
        } else if (err instanceof ZodError) {
          results.push({
            index,
            ticketId: rawTicketId,
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: err.issues.map((i) => `${i.path.join('.') || 'ticket'}: ${i.message}`).join('; '),
              details: { issues: err.issues },
            },
          });
        } else {
          results.push({
            index,
            ticketId: rawTicketId,
            ok: false,
            error: {
              code: 'UNEXPECTED_ERROR',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
    }

    return {
      policyId: policy.id,
      policyDigest: prepared.digest,
      summary: {
        total: command.tickets.length,
        succeeded,
        failed,
      },
      results,
    };
  }

  /** Limits on the whole request. A single over-long ticket only fails on its own result. */
  private assertWithinLimits(tickets: readonly unknown[], limits: RequestLimits): void {
    assertTicketCount(tickets.length, limits);
    const evaluable: SlaEvaluationInput[] = [];
    for (const ticket of tickets) {
      const parsed = SlaEvaluationInputSchema.safeParse(ticket);
      if (parsed.success && ticketSpanDays(parsed.data) <= limits.maxTicketSpanDays) {
        evaluable.push(parsed.data);
      }
    }
    assertTotalTicketDays(evaluable, limits);
  }
}
