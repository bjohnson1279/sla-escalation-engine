import { z } from 'zod';

const EXPLICIT_ISO_UTC_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export const ExplicitUtcIsoTimestampSchema = z
  .string()
  .regex(
    EXPLICIT_ISO_UTC_REGEX,
    'Timestamp must be an explicit ISO-8601 date-time with "Z" or "±HH:MM" offset (offset-less strings are rejected).',
  );

export const TimeWindowSchema = z.object({
  start: z.string().regex(/^([01]\d|2[0-4]):([0-5]\d)$/, 'Expected HH:mm format'),
  end: z.string().regex(/^([01]\d|2[0-4]):([0-5]\d)$/, 'Expected HH:mm format'),
});

export const WeekdaySchema = z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);

const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const MonthSchema = z.number().int().min(1).max(12);
const OffsetDaysSchema = z.number().int().min(-60).max(60);

export const HolidayRuleSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('FIXED_DATE'),
      name: z.string().min(1),
      month: MonthSchema,
      day: z.number().int().min(1).max(31),
      weekendObservance: z.enum(['NONE', 'NEAREST_WEEKDAY', 'NEXT_WEEKDAY']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('NTH_WEEKDAY'),
      name: z.string().min(1),
      month: MonthSchema,
      weekday: WeekdaySchema,
      nth: z.union([z.literal(-1), z.number().int().min(1).max(4)]),
      offsetDays: OffsetDaysSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('EASTER'),
      name: z.string().min(1),
      offsetDays: OffsetDaysSchema,
    })
    .strict(),
]);

export const SpecialHoursSchema = z
  .object({
    date: LocalDateSchema,
    windows: z.array(TimeWindowSchema).min(1),
  })
  .strict();

export const BusinessCalendarSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  timezone: z.string().min(1),
  weeklyWindows: z.object({
    MON: z.array(TimeWindowSchema).optional(),
    TUE: z.array(TimeWindowSchema).optional(),
    WED: z.array(TimeWindowSchema).optional(),
    THU: z.array(TimeWindowSchema).optional(),
    FRI: z.array(TimeWindowSchema).optional(),
    SAT: z.array(TimeWindowSchema).optional(),
    SUN: z.array(TimeWindowSchema).optional(),
  }),
  holidays: z.array(LocalDateSchema).default([]),
  blackoutDates: z.array(LocalDateSchema).optional(),
  holidayRules: z.array(HolidayRuleSchema).optional(),
  specialHours: z.array(SpecialHoursSchema).optional(),
});

export const SlaMilestoneSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  metric: z.enum(['FIRST_RESPONSE', 'RESOLUTION']),
  severity: z.enum(['WARNING', 'BREACH']),
  thresholdBusinessMinutes: z.number().positive(),
  escalationTier: z.number().int().min(1),
  notifyTarget: z.string().min(1).optional(),
});

export const SlaPolicyConfigSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  calendar: BusinessCalendarSchema,
  pauseReasons: z.array(z.string().min(1)).default([]),
  pauseBehavior: z
    .object({
      FIRST_RESPONSE: z.enum(['PAUSE', 'CONTINUE']).optional(),
      RESOLUTION: z.enum(['PAUSE', 'CONTINUE']).optional(),
    })
    .strict()
    .optional(),
  reopenBehavior: z.enum(['CONTINUE', 'RESET']).optional(),
  milestones: z.array(SlaMilestoneSchema).min(1),
  priorityMilestones: z.record(z.string().min(1), z.array(SlaMilestoneSchema).min(1)).optional(),
});

export const TicketEventSchema = z.object({
  eventKey: z.string().min(1),
  type: z.enum([
    'OPENED',
    'ASSIGNED',
    'PAUSED',
    'RESUMED',
    'FIRST_RESPONSE',
    'RESOLVED',
    'REOPENED',
    'PRIORITY_CHANGED',
  ]),
  timestamp: ExplicitUtcIsoTimestampSchema,
  actor: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  priority: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

export const SlaEvaluationInputSchema = z.object({
  ticketId: z.string().min(1),
  asOfUtc: ExplicitUtcIsoTimestampSchema,
  events: z.array(TicketEventSchema).min(1),
});

export const EvaluateSlaRequestSchema = z
  .object({
    policyId: z.string().min(1).optional(),
    policy: SlaPolicyConfigSchema.optional(),
    ticket: SlaEvaluationInputSchema,
  })
  .refine((val) => Boolean(val.policyId || val.policy), {
    message: 'Either policyId or inline policy must be provided.',
  });

export const EvaluateBatchSlaRequestSchema = z
  .object({
    policyId: z.string().min(1).optional(),
    policy: SlaPolicyConfigSchema.optional(),
    tickets: z.array(z.unknown()).min(1),
  })
  .refine((val) => Boolean(val.policyId || val.policy), {
    message: 'Either policyId or inline policy must be provided.',
  });

export const DiffSlaPoliciesRequestSchema = z
  .object({
    baselinePolicyId: z.string().min(1).optional(),
    baselinePolicy: SlaPolicyConfigSchema.optional(),
    candidatePolicyId: z.string().min(1).optional(),
    candidatePolicy: SlaPolicyConfigSchema.optional(),
    tickets: z.array(z.unknown()).min(1),
  })
  .refine((val) => Boolean(val.baselinePolicyId || val.baselinePolicy), {
    message: 'Either baselinePolicyId or inline baselinePolicy must be provided.',
  })
  .refine((val) => Boolean(val.candidatePolicyId || val.candidatePolicy), {
    message: 'Either candidatePolicyId or inline candidatePolicy must be provided.',
  });

export type EvaluateSlaRequest = z.infer<typeof EvaluateSlaRequestSchema>;
export type EvaluateBatchSlaRequest = z.infer<typeof EvaluateBatchSlaRequestSchema>;
export type DiffSlaPoliciesRequest = z.infer<typeof DiffSlaPoliciesRequestSchema>;
