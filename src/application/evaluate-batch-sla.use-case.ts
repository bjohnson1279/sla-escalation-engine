import { DEFAULT_POLICIES } from '../domain/default-policies.js';
import { EscalationEngine } from '../domain/escalation-engine.js';
import type { SlaEvaluation, SlaPolicyConfig } from '../domain/types.js';
import { EvaluateSlaUseCase } from './evaluate-sla.use-case.js';
import type { RequestLimits } from './request-limits.js';
import { describeTicketError, intakeTickets, type TicketErrorBody } from './ticket-intake.js';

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
  error: TicketErrorBody;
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

    const results = intakeTickets(command.tickets, this.limits).map((item): BatchTicketResult => {
      if (!item.ok) {
        return item;
      }
      const { index, ticket } = item;
      try {
        const evaluation = EscalationEngine.evaluatePrepared(ticket, prepared);
        return { index, ticketId: ticket.ticketId, ok: true, evaluation };
      } catch (err) {
        return { index, ticketId: ticket.ticketId, ok: false, error: describeTicketError(err) };
      }
    });
    const succeeded = results.filter((r) => r.ok).length;

    return {
      policyId: policy.id,
      policyDigest: prepared.digest,
      summary: {
        total: command.tickets.length,
        succeeded,
        failed: results.length - succeeded,
      },
      results,
    };
  }
}
