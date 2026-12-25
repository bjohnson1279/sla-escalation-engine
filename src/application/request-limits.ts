import { RequestLimitError } from '../domain/errors.js';
import type { SlaEvaluationInput, SlaPolicyConfig } from '../domain/types.js';

const DAY_MS = 86_400_000;

/**
 * Bounds on the work one API or MCP request may ask for. Evaluation is synchronous,
 * so an unbounded request would block every other caller. Direct library calls are not limited.
 */
export interface RequestLimits {
  /** Tickets in one batch or diff request. */
  maxTickets: number;
  /** Days from a ticket's earliest event to its asOfUtc. */
  maxTicketSpanDays: number;
  /** Sum of those days over all tickets in one request. */
  maxTotalTicketDays: number;
  /** Milestones in one inline policy, over all priorities. */
  maxMilestones: number;
  /** Recurring holiday rules in an inline policy's calendar. */
  maxHolidayRules: number;
  /** Business windows on any one day of an inline policy's calendar. */
  maxWindowsPerDay: number;
}

export const DEFAULT_REQUEST_LIMITS: Readonly<RequestLimits> = {
  maxTickets: 1_000,
  maxTicketSpanDays: 3_660,
  maxTotalTicketDays: 100_000,
  maxMilestones: 100,
  maxHolidayRules: 100,
  maxWindowsPerDay: 24,
};

function assertAtMost(limit: keyof RequestLimits, max: number, actual: number, what: string): void {
  if (actual > max) {
    throw new RequestLimitError(`${what} is ${actual}; the maximum is ${max}.`, {
      limit,
      max,
      actual,
    });
  }
}

export function ticketSpanDays(ticket: SlaEvaluationInput): number {
  const asOfMs = Date.parse(ticket.asOfUtc);
  let earliestMs = asOfMs;
  for (const event of ticket.events) {
    const ms = Date.parse(event.timestamp);
    if (ms < earliestMs) {
      earliestMs = ms;
    }
  }
  // Unparseable timestamps count as zero here and are rejected by the engine.
  return Number.isNaN(asOfMs) ? 0 : Math.ceil((asOfMs - earliestMs) / DAY_MS);
}

export function assertTicketCount(count: number, limits: RequestLimits): void {
  assertAtMost('maxTickets', limits.maxTickets, count, 'Number of tickets');
}

export function assertTicketSpan(ticket: SlaEvaluationInput, limits: RequestLimits): void {
  assertAtMost(
    'maxTicketSpanDays',
    limits.maxTicketSpanDays,
    ticketSpanDays(ticket),
    `Days between the first event and asOfUtc for ticket "${ticket.ticketId}"`,
  );
}

export function assertTotalTicketDays(
  tickets: readonly SlaEvaluationInput[],
  limits: RequestLimits,
): void {
  const total = tickets.reduce((sum, ticket) => sum + ticketSpanDays(ticket), 0);
  assertAtMost(
    'maxTotalTicketDays',
    limits.maxTotalTicketDays,
    total,
    'Total days covered by all tickets',
  );
}

export function assertPolicySize(policy: SlaPolicyConfig, limits: RequestLimits): void {
  assertAtMost(
    'maxMilestones',
    limits.maxMilestones,
    Object.values(policy.priorityMilestones ?? {}).reduce(
      (sum, milestones) => sum + milestones.length,
      policy.milestones.length,
    ),
    `Number of milestones in policy "${policy.id}"`,
  );
  assertAtMost(
    'maxHolidayRules',
    limits.maxHolidayRules,
    policy.calendar.holidayRules?.length ?? 0,
    `Number of holiday rules in policy "${policy.id}"`,
  );
  const windowsPerDay = [
    ...Object.values(policy.calendar.weeklyWindows).map((w) => w?.length ?? 0),
    ...(policy.calendar.specialHours ?? []).map((s) => s.windows.length),
  ];
  assertAtMost(
    'maxWindowsPerDay',
    limits.maxWindowsPerDay,
    windowsPerDay.reduce((a, b) => Math.max(a, b), 0),
    `Most business windows on one day in policy "${policy.id}"`,
  );
}
