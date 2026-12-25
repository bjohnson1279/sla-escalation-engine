import { DiffSlaPoliciesUseCase } from './application/diff-sla-policies.use-case.js';
import { EvaluateBatchSlaUseCase } from './application/evaluate-batch-sla.use-case.js';
import { EvaluateSlaUseCase } from './application/evaluate-sla.use-case.js';
import type {
  SlaEvaluation,
  SlaEvaluationInput,
  SlaPolicyConfig,
  SlaPolicyDiffSummary,
} from './domain/types.js';

export * from './domain/types.js';
export * from './domain/errors.js';
export * from './domain/default-policies.js';
export { BusinessClock } from './domain/business-clock.js';
export { CompiledCalendar } from './domain/compiled-calendar.js';
export type { CompiledDay } from './domain/compiled-calendar.js';
export type { BusinessMinutesCalculation, BusinessSegment } from './domain/business-clock.js';
export { SlaStateMachine } from './domain/sla-state-machine.js';
export type { ReplayResult } from './domain/sla-state-machine.js';
export { EscalationEngine } from './domain/escalation-engine.js';
export type { PreparedPolicy } from './domain/escalation-engine.js';
export { parseUtcIsoTimestamp, formatUtcIso } from './domain/timestamps.js';

export { DEFAULT_REQUEST_LIMITS } from './application/request-limits.js';
export type { RequestLimits } from './application/request-limits.js';
export * from './application/schemas.js';
export * from './application/response-schemas.js';
export { EvaluateSlaUseCase } from './application/evaluate-sla.use-case.js';
export type { EvaluateSlaCommand } from './application/evaluate-sla.use-case.js';
export { EvaluateBatchSlaUseCase } from './application/evaluate-batch-sla.use-case.js';
export type {
  BatchTicketFailure,
  BatchTicketResult,
  BatchTicketSuccess,
  EvaluateBatchSlaCommand,
  EvaluateBatchSlaResult,
} from './application/evaluate-batch-sla.use-case.js';
export { DiffSlaPoliciesUseCase } from './application/diff-sla-policies.use-case.js';
export type { DiffSlaPoliciesCommand } from './application/diff-sla-policies.use-case.js';

const defaultEvaluateUseCase = new EvaluateSlaUseCase();
const defaultBatchUseCase = new EvaluateBatchSlaUseCase();
const defaultDiffUseCase = new DiffSlaPoliciesUseCase();

/**
 * Evaluate a single ticket's SLA and escalation state against an explicit policy or default policy ID.
 */
export function evaluateSla(
  ticket: SlaEvaluationInput,
  policyOrId: SlaPolicyConfig | string,
): SlaEvaluation {
  return defaultEvaluateUseCase.execute(
    typeof policyOrId === 'string'
      ? { policyId: policyOrId, ticket }
      : { policy: policyOrId, ticket },
  );
}

/**
 * Evaluate a batch of tickets with isolated per-ticket validation and domain error handling.
 */
export function evaluateBatchSla(
  tickets: unknown[],
  policyOrId: SlaPolicyConfig | string,
) {
  return defaultBatchUseCase.execute(
    typeof policyOrId === 'string'
      ? { policyId: policyOrId, tickets }
      : { policy: policyOrId, tickets },
  );
}

/**
 * Replay historical ticket events against baseline and candidate SLA policies to measure breach-rate deltas.
 */
export function diffSlaScenarios(
  tickets: SlaEvaluationInput[],
  baselinePolicyOrId: SlaPolicyConfig | string,
  candidatePolicyOrId: SlaPolicyConfig | string,
): SlaPolicyDiffSummary {
  return defaultDiffUseCase.execute({
    tickets,
    ...(typeof baselinePolicyOrId === 'string'
      ? { baselinePolicyId: baselinePolicyOrId }
      : { baselinePolicy: baselinePolicyOrId }),
    ...(typeof candidatePolicyOrId === 'string'
      ? { candidatePolicyId: candidatePolicyOrId }
      : { candidatePolicy: candidatePolicyOrId }),
  });
}
