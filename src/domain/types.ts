export type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

export interface TimeWindow {
  /** 24-hour local wall-clock start time in HH:mm format (e.g. "09:00"). */
  start: string;
  /** 24-hour local wall-clock end time in HH:mm format (e.g. "17:00" or "24:00"). */
  end: string;
}

/**
 * Where a fixed-date holiday is observed when it falls on a Saturday or Sunday.
 * - NONE: stays on its own date (default).
 * - NEAREST_WEEKDAY: Saturday moves to Friday, Sunday to Monday (US federal convention).
 * - NEXT_WEEKDAY: moves to the next weekday that is not already a holiday (UK substitute days).
 */
export type WeekendObservance = 'NONE' | 'NEAREST_WEEKDAY' | 'NEXT_WEEKDAY';

/** A holiday that recurs every year. */
export type HolidayRule =
  | {
      type: 'FIXED_DATE';
      name: string;
      /** 1-12. */
      month: number;
      day: number;
      weekendObservance?: WeekendObservance;
    }
  | {
      type: 'NTH_WEEKDAY';
      name: string;
      /** 1-12. */
      month: number;
      weekday: Weekday;
      /** 1-4, or -1 for the last one in the month. */
      nth: number;
      /** Days to add to the matched date (e.g. 1 for the day after Thanksgiving). */
      offsetDays?: number;
    }
  | {
      type: 'EASTER';
      name: string;
      /** Days from Easter Sunday (e.g. -2 for Good Friday, 1 for Easter Monday). */
      offsetDays: number;
    };

/** Replaces the normal hours of one local date, e.g. an early close on Christmas Eve. */
export interface SpecialHours {
  /** Local calendar date ("YYYY-MM-DD"). */
  date: string;
  windows: TimeWindow[];
}

export interface BusinessCalendar {
  id: string;
  name: string;
  /** Valid IANA timezone identifier (e.g. "America/New_York", "Europe/London", "UTC"). */
  timezone: string;
  /** Active business windows per weekday in local calendar time. */
  weeklyWindows: Partial<Record<Weekday, TimeWindow[]>>;
  /** Local calendar dates ("YYYY-MM-DD") excluded as holidays. */
  holidays: string[];
  /** Optional additional local blackout dates ("YYYY-MM-DD"). */
  blackoutDates?: string[];
  /** Optional holidays that recur every year, so the calendar does not run out of dates. */
  holidayRules?: HolidayRule[];
  /**
   * Optional hours for single dates. They take precedence over weeklyWindows and
   * holidayRules; a date listed in holidays or blackoutDates cannot also have special hours.
   */
  specialHours?: SpecialHours[];
}

export type SlaMetric = 'FIRST_RESPONSE' | 'RESOLUTION';

export type MilestoneSeverity = 'WARNING' | 'BREACH';

/**
 * How a metric's clock behaves while the ticket is PAUSED.
 * - PAUSE: paused time is excluded from the metric (default).
 * - CONTINUE: the metric keeps accruing business minutes during pauses.
 */
export type PauseBehavior = 'PAUSE' | 'CONTINUE';

/**
 * What REOPENED does to the resolution clock.
 * - CONTINUE: it picks up where it stopped when the ticket was resolved (default).
 * - RESET: it restarts from zero, as if the ticket were opened at that moment.
 * The first-response clock is not affected.
 */
export type ReopenBehavior = 'CONTINUE' | 'RESET';

export interface SlaMilestone {
  id: string;
  name: string;
  metric: SlaMetric;
  severity: MilestoneSeverity;
  /** Threshold in active business minutes (must be > 0). */
  thresholdBusinessMinutes: number;
  /** Escalation tier level (e.g. 1, 2, 3). */
  escalationTier: number;
  /** Optional notification target identifier (e.g. "tier-1-queue", "oncall-manager"). */
  notifyTarget?: string;
}

export interface SlaPolicyConfig {
  id: string;
  version: string;
  name: string;
  description?: string;
  calendar: BusinessCalendar;
  /**
   * Data-driven list of allowed pause reasons (e.g. ["WAITING_ON_CUSTOMER", "PENDING_VENDOR"]).
   * If empty, any non-empty pause reason string is permitted.
   */
  pauseReasons: string[];
  /**
   * Optional per-metric pause behavior. Metrics not listed default to "PAUSE",
   * so omitting this field keeps the original behavior (and policy digest).
   */
  pauseBehavior?: Partial<Record<SlaMetric, PauseBehavior>>;
  /** Optional; omitting it means CONTINUE and keeps the original policy digest. */
  reopenBehavior?: ReopenBehavior;
  /** Milestones for tickets without a priority, or when priorityMilestones is omitted. */
  milestones: SlaMilestone[];
  /**
   * Optional milestones per ticket priority (e.g. "P1"), replacing `milestones` for tickets with
   * that priority. A milestone id may repeat across priorities but must keep the same metric.
   */
  priorityMilestones?: Record<string, SlaMilestone[]>;
}

export type TicketEventType =
  | 'OPENED'
  | 'ASSIGNED'
  | 'PAUSED'
  | 'RESUMED'
  | 'FIRST_RESPONSE'
  | 'RESOLVED'
  | 'REOPENED'
  | 'PRIORITY_CHANGED';

export interface TicketEvent {
  /** Idempotent event key used to deduplicate replayed or duplicate deliveries. */
  eventKey: string;
  type: TicketEventType;
  /** Explicit ISO-8601 timestamp with UTC designator ("Z") or explicit offset ("±HH:MM"). */
  timestamp: string;
  actor?: string;
  /** Required for PAUSED events (e.g. "WAITING_ON_CUSTOMER", "PENDING_VENDOR"). */
  reason?: string;
  /** Required for PRIORITY_CHANGED, optional on OPENED, not used on other events. */
  priority?: string;
  metadata?: Record<string, string | number | boolean>;
}

export type TicketLifecycleState = 'NEW' | 'OPEN' | 'PAUSED' | 'RESOLVED';

export type SlaStatus = 'ON_TRACK' | 'WARNING' | 'BREACHED' | 'MET';

export interface PauseInterval {
  startUtc: string;
  endUtc: string;
  reason: string;
  openEnded: boolean;
  excludedBusinessMinutes: number;
}

export interface ActiveInterval {
  startUtc: string;
  endUtc: string;
}

export type AuditEntryType =
  | 'EVENT_APPLIED'
  | 'EVENT_DEDUPLICATED'
  | 'EVENT_REORDERED'
  | 'EVENT_IGNORED'
  | 'RESOLUTION_CLOCK_RESET'
  | 'BUSINESS_WINDOW_ROLLOVER'
  | 'ELAPSED_BUSINESS_MINUTES'
  | 'PAUSE_EXCLUSION'
  | 'HOLIDAY_SKIP'
  | 'MILESTONE_TRIGGERED';

export interface AuditEntry {
  sequence: number;
  type: AuditEntryType;
  timestampUtc: string;
  message: string;
  businessMinutes?: number;
  details?: Record<string, unknown>;
}

export interface TriggeredMilestone {
  milestoneId: string;
  name: string;
  metric: SlaMetric;
  severity: MilestoneSeverity;
  escalationTier: number;
  thresholdBusinessMinutes: number;
  elapsedBusinessMinutesAtEvaluation: number;
  triggeredAtUtc: string;
  notifyTarget?: string;
}

export interface MetricClockState {
  metric: SlaMetric;
  /** True while the metric is still accruing business minutes at asOfUtc. */
  running: boolean;
  /** True once the metric has been satisfied or stopped (first response given, or ticket resolved). */
  stopped: boolean;
  pauseBehavior: PauseBehavior;
  /** Priority whose milestones apply: the current one, or the one in force when the metric stopped. */
  targetPriority: string | null;
  elapsedBusinessMinutes: number;
}

export interface MilestoneProjection {
  milestoneId: string;
  name: string;
  metric: SlaMetric;
  severity: MilestoneSeverity;
  escalationTier: number;
  thresholdBusinessMinutes: number;
  /** Business minutes left on the metric's clock before this milestone triggers. */
  remainingBusinessMinutes: number;
  /** True when the metric's clock is accruing at asOfUtc. */
  clockRunning: boolean;
  /**
   * Projected UTC trigger time assuming no further events. Null when the clock is
   * not running (e.g. paused) or no business time exists within the projection horizon.
   */
  dueAtUtc: string | null;
  notifyTarget?: string;
}

export interface SlaEvaluationInput {
  ticketId: string;
  /** Explicit UTC ISO-8601 evaluation timestamp. */
  asOfUtc: string;
  events: TicketEvent[];
}

export interface SlaEvaluation {
  evaluationId: string;
  policyId: string;
  policyVersion: string;
  policyDigest: string;
  ticketId: string;
  evaluatedAtUtc: string;
  currentState: TicketLifecycleState;
  /** Latest priority from the event stream, or null if it never carried one. */
  currentPriority: string | null;
  openedAtUtc: string;
  firstResponseAtUtc: string | null;
  resolvedAtUtc: string | null;
  slaStatus: SlaStatus;
  firstResponseElapsedBusinessMinutes: number;
  resolutionElapsedBusinessMinutes: number;
  totalPausedBusinessMinutes: number;
  deduplicatedEventKeys: string[];
  pauseIntervals: PauseInterval[];
  triggeredMilestones: TriggeredMilestone[];
  highestEscalationTier: number;
  breachedMilestoneIds: string[];
  warningMilestoneIds: string[];
  /** Clock state per metric at asOfUtc. */
  metricClocks: MetricClockState[];
  /** Untriggered milestones on metrics that have not stopped, ordered by due time then threshold. */
  pendingMilestones: MilestoneProjection[];
  /** The earliest projected milestone with a running clock, or null if nothing is due. */
  nextMilestone: MilestoneProjection | null;
  auditTrace: AuditEntry[];
}

export interface PolicyDecisionDiff {
  statusChanged: boolean;
  fromStatus: SlaStatus;
  toStatus: SlaStatus;
  newlyBreachedMilestoneIds: string[];
  resolvedBreachMilestoneIds: string[];
  newlyTriggeredWarningIds: string[];
  resolvedWarningIds: string[];
  escalationTierDelta: number;
}

export interface TicketPolicyDiff {
  ticketId: string;
  baselineEvaluationId: string;
  candidateEvaluationId: string;
  baselineStatus: SlaStatus;
  candidateStatus: SlaStatus;
  baselineBreached: boolean;
  candidateBreached: boolean;
  elapsedBusinessMinutesDelta: number;
  firstResponseElapsedBusinessMinutesDelta: number;
  policyDecisionDiff: PolicyDecisionDiff;
}

/** A ticket that could not be compared. It is left out of every count and total except totalTickets. */
export interface TicketDiffFailure {
  /** Position of the ticket in the request. */
  index: number;
  ticketId: string | null;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface SlaPolicyDiffSummary {
  baselinePolicyId: string;
  baselinePolicyDigest: string;
  candidatePolicyId: string;
  candidatePolicyDigest: string;
  totalTickets: number;
  /** Tickets evaluated under both policies. */
  comparedTickets: number;
  baselineBreachCount: number;
  candidateBreachCount: number;
  breachDeltaCount: number;
  elapsedBusinessMinutesDelta: number;
  ticketDiffs: TicketPolicyDiff[];
  failedTickets: TicketDiffFailure[];
}
