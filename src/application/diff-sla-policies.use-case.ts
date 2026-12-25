import { DEFAULT_POLICIES } from '../domain/default-policies.js';
import { EscalationEngine } from '../domain/escalation-engine.js';
import type { SlaPolicyConfig, SlaPolicyDiffSummary, TicketDiffFailure } from '../domain/types.js';
import { EvaluateSlaUseCase } from './evaluate-sla.use-case.js';
import type { RequestLimits } from './request-limits.js';
import { intakeTickets } from './ticket-intake.js';

export interface DiffSlaPoliciesCommand {
  baselinePolicyId?: string;
  baselinePolicy?: SlaPolicyConfig;
  candidatePolicyId?: string;
  candidatePolicy?: SlaPolicyConfig;
  /** Validated one by one; tickets that fail are reported in failedTickets. */
  tickets: unknown[];
}

export class DiffSlaPoliciesUseCase {
  private readonly resolver: EvaluateSlaUseCase;

  constructor(
    policies: readonly SlaPolicyConfig[] = DEFAULT_POLICIES,
    private readonly limits?: RequestLimits,
  ) {
    this.resolver = new EvaluateSlaUseCase(policies, limits);
  }

  public execute(command: DiffSlaPoliciesCommand): SlaPolicyDiffSummary {
    const baseline = this.resolver.resolvePolicy(command.baselinePolicyId, command.baselinePolicy);
    const candidate = this.resolver.resolvePolicy(
      command.candidatePolicyId,
      command.candidatePolicy,
    );

    const intake = intakeTickets(command.tickets, this.limits);
    const valid = intake.flatMap((item) => (item.ok ? [item] : []));
    const summary = EscalationEngine.diff(
      valid.map((item) => item.ticket),
      baseline,
      candidate,
    );

    const failedTickets: TicketDiffFailure[] = [
      ...intake.flatMap((item) =>
        item.ok ? [] : [{ index: item.index, ticketId: item.ticketId, error: item.error }],
      ),
      // The engine only saw the valid tickets, so map its positions back to the request's.
      ...summary.failedTickets.map((failure) => ({
        ...failure,
        index: valid[failure.index]!.index,
      })),
    ].sort((a, b) => a.index - b.index);

    return { ...summary, totalTickets: command.tickets.length, failedTickets };
  }
}
