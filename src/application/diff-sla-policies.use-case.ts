import { DEFAULT_POLICIES } from '../domain/default-policies.js';
import { EscalationEngine } from '../domain/escalation-engine.js';
import type { SlaEvaluationInput, SlaPolicyConfig, SlaPolicyDiffSummary } from '../domain/types.js';
import { EvaluateSlaUseCase } from './evaluate-sla.use-case.js';

export interface DiffSlaPoliciesCommand {
  baselinePolicyId?: string;
  baselinePolicy?: SlaPolicyConfig;
  candidatePolicyId?: string;
  candidatePolicy?: SlaPolicyConfig;
  tickets: SlaEvaluationInput[];
}

export class DiffSlaPoliciesUseCase {
  private readonly resolver: EvaluateSlaUseCase;

  constructor(policies: readonly SlaPolicyConfig[] = DEFAULT_POLICIES) {
    this.resolver = new EvaluateSlaUseCase(policies);
  }

  public execute(command: DiffSlaPoliciesCommand): SlaPolicyDiffSummary {
    const baseline = this.resolver.resolvePolicy(command.baselinePolicyId, command.baselinePolicy);
    const candidate = this.resolver.resolvePolicy(
      command.candidatePolicyId,
      command.candidatePolicy,
    );

    return EscalationEngine.diff(command.tickets, baseline, candidate);
  }
}
