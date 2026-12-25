import { z } from 'zod';
import { SlaPolicyConfigSchema } from './schemas.js';

/**
 * Zod descriptions of the engine's outputs. They drive the OpenAPI response
 * schemas and are checked against real engine output in the contract tests.
 */

const MetricSchema = z.enum(['FIRST_RESPONSE', 'RESOLUTION']);
const SeveritySchema = z.enum(['WARNING', 'BREACH']);
const SlaStatusSchema = z.enum(['ON_TRACK', 'WARNING', 'BREACHED', 'MET']);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const PauseIntervalSchema = z
  .object({
    startUtc: z.string(),
    endUtc: z.string(),
    reason: z.string(),
    openEnded: z.boolean(),
    excludedBusinessMinutes: z.number(),
  })
  .strict();

export const AuditEntrySchema = z
  .object({
    sequence: z.number().int(),
    type: z.enum([
      'EVENT_APPLIED',
      'EVENT_DEDUPLICATED',
      'EVENT_REORDERED',
      'EVENT_IGNORED',
      'RESOLUTION_CLOCK_RESET',
      'BUSINESS_WINDOW_ROLLOVER',
      'ELAPSED_BUSINESS_MINUTES',
      'PAUSE_EXCLUSION',
      'HOLIDAY_SKIP',
      'MILESTONE_TRIGGERED',
    ]),
    timestampUtc: z.string(),
    message: z.string(),
    businessMinutes: z.number().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const TriggeredMilestoneSchema = z
  .object({
    milestoneId: z.string(),
    name: z.string(),
    metric: MetricSchema,
    severity: SeveritySchema,
    escalationTier: z.number().int(),
    thresholdBusinessMinutes: z.number(),
    elapsedBusinessMinutesAtEvaluation: z.number(),
    triggeredAtUtc: z.string(),
    notifyTarget: z.string().optional(),
  })
  .strict();

export const MetricClockStateSchema = z
  .object({
    metric: MetricSchema,
    running: z.boolean(),
    stopped: z.boolean(),
    pauseBehavior: z.enum(['PAUSE', 'CONTINUE']),
    targetPriority: z.string().nullable(),
    elapsedBusinessMinutes: z.number(),
  })
  .strict();

export const MilestoneProjectionSchema = z
  .object({
    milestoneId: z.string(),
    name: z.string(),
    metric: MetricSchema,
    severity: SeveritySchema,
    escalationTier: z.number().int(),
    thresholdBusinessMinutes: z.number(),
    remainingBusinessMinutes: z.number(),
    clockRunning: z.boolean(),
    dueAtUtc: z.string().nullable(),
    notifyTarget: z.string().optional(),
  })
  .strict();

export const SlaEvaluationSchema = z
  .object({
    evaluationId: Sha256Schema,
    policyId: z.string(),
    policyVersion: z.string(),
    policyDigest: Sha256Schema,
    ticketId: z.string(),
    evaluatedAtUtc: z.string(),
    currentState: z.enum(['NEW', 'OPEN', 'PAUSED', 'RESOLVED']),
    currentPriority: z.string().nullable(),
    openedAtUtc: z.string(),
    firstResponseAtUtc: z.string().nullable(),
    resolvedAtUtc: z.string().nullable(),
    slaStatus: SlaStatusSchema,
    firstResponseElapsedBusinessMinutes: z.number(),
    resolutionElapsedBusinessMinutes: z.number(),
    totalPausedBusinessMinutes: z.number(),
    deduplicatedEventKeys: z.array(z.string()),
    pauseIntervals: z.array(PauseIntervalSchema),
    triggeredMilestones: z.array(TriggeredMilestoneSchema),
    highestEscalationTier: z.number().int(),
    breachedMilestoneIds: z.array(z.string()),
    warningMilestoneIds: z.array(z.string()),
    metricClocks: z.array(MetricClockStateSchema),
    pendingMilestones: z.array(MilestoneProjectionSchema),
    nextMilestone: MilestoneProjectionSchema.nullable(),
    auditTrace: z.array(AuditEntrySchema),
  })
  .strict();

const ErrorBodySchema = z
  .object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const EvaluateBatchSlaResponseSchema = z
  .object({
    policyId: z.string(),
    policyDigest: Sha256Schema,
    summary: z
      .object({ total: z.number().int(), succeeded: z.number().int(), failed: z.number().int() })
      .strict(),
    results: z.array(
      z.union([
        z
          .object({
            index: z.number().int(),
            ticketId: z.string(),
            ok: z.literal(true),
            evaluation: SlaEvaluationSchema,
          })
          .strict(),
        z
          .object({
            index: z.number().int(),
            ticketId: z.string().nullable(),
            ok: z.literal(false),
            error: ErrorBodySchema,
          })
          .strict(),
      ]),
    ),
  })
  .strict();

export const SlaPolicyDiffSummarySchema = z
  .object({
    baselinePolicyId: z.string(),
    baselinePolicyDigest: Sha256Schema,
    candidatePolicyId: z.string(),
    candidatePolicyDigest: Sha256Schema,
    totalTickets: z.number().int(),
    comparedTickets: z.number().int(),
    baselineBreachCount: z.number().int(),
    candidateBreachCount: z.number().int(),
    breachDeltaCount: z.number().int(),
    elapsedBusinessMinutesDelta: z.number(),
    ticketDiffs: z.array(
      z
        .object({
          ticketId: z.string(),
          baselineEvaluationId: Sha256Schema,
          candidateEvaluationId: Sha256Schema,
          baselineStatus: SlaStatusSchema,
          candidateStatus: SlaStatusSchema,
          baselineBreached: z.boolean(),
          candidateBreached: z.boolean(),
          elapsedBusinessMinutesDelta: z.number(),
          firstResponseElapsedBusinessMinutesDelta: z.number(),
          policyDecisionDiff: z
            .object({
              statusChanged: z.boolean(),
              fromStatus: SlaStatusSchema,
              toStatus: SlaStatusSchema,
              newlyBreachedMilestoneIds: z.array(z.string()),
              resolvedBreachMilestoneIds: z.array(z.string()),
              newlyTriggeredWarningIds: z.array(z.string()),
              resolvedWarningIds: z.array(z.string()),
              escalationTierDelta: z.number().int(),
            })
            .strict(),
        })
        .strict(),
    ),
    failedTickets: z.array(
      z
        .object({
          index: z.number().int(),
          ticketId: z.string().nullable(),
          error: ErrorBodySchema,
        })
        .strict(),
    ),
  })
  .strict();

export const HealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    service: z.string(),
    version: z.string(),
    stateless: z.boolean(),
    policyCount: z.number().int(),
  })
  .strict();

export const ListPoliciesResponseSchema = z
  .object({
    policies: z.array(SlaPolicyConfigSchema.extend({ policyDigest: Sha256Schema })),
  })
  .strict();

export const ProblemDetailsSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    instance: z.string(),
    code: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
