import { DEFAULT_POLICIES } from '../domain/default-policies.js';
import { PolicyNotFoundError } from '../domain/errors.js';
import { EscalationEngine } from '../domain/escalation-engine.js';
import type { SlaEvaluation, SlaEvaluationInput, SlaPolicyConfig } from '../domain/types.js';

export interface EvaluateSlaCommand {
  policyId?: string;
  policy?: SlaPolicyConfig;
  ticket: SlaEvaluationInput;
}

export class EvaluateSlaUseCase {
  private readonly policyRegistry: Map<string, SlaPolicyConfig>;

  constructor(policies: readonly SlaPolicyConfig[] = DEFAULT_POLICIES) {
    this.policyRegistry = new Map(policies.map((p) => [p.id, p]));
  }

  public listPolicies(): SlaPolicyConfig[] {
    return [...this.policyRegistry.values()];
  }

  public resolvePolicy(policyId?: string, inlinePolicy?: SlaPolicyConfig): SlaPolicyConfig {
    if (inlinePolicy) {
      return inlinePolicy;
    }
    if (!policyId) {
      throw new PolicyNotFoundError('(unspecified)');
    }
    const found = this.policyRegistry.get(policyId);
    if (!found) {
      throw new PolicyNotFoundError(policyId);
    }
    return found;
  }

  public execute(command: EvaluateSlaCommand): SlaEvaluation {
    const policy = this.resolvePolicy(command.policyId, command.policy);
    return EscalationEngine.evaluate(command.ticket, policy);
  }
}
