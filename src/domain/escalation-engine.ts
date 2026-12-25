import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import { BusinessClock } from './business-clock.js';
import type { CompiledCalendar } from './compiled-calendar.js';
import { DomainError, InvalidPolicyError } from './errors.js';
import { SlaStateMachine, type PriorityPeriod } from './sla-state-machine.js';
import { formatUtcIso, parseUtcIsoTimestamp } from './timestamps.js';
import type {
  ActiveInterval,
  AuditEntry,
  MetricClockState,
  MilestoneProjection,
  PauseBehavior,
  PauseInterval,
  ReopenBehavior,
  SlaEvaluation,
  SlaEvaluationInput,
  SlaMetric,
  SlaMilestone,
  SlaPolicyConfig,
  SlaPolicyDiffSummary,
  SlaStatus,
  TicketDiffFailure,
  TicketPolicyDiff,
  TriggeredMilestone,
} from './types.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = canonicalize(val);
      }
    }
    return sorted;
  }
  return value;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

function roundMinutes(value: number): number {
  return Number.isInteger(value) ? value : Math.round(value * 1e6) / 1e6;
}

function clampActiveIntervals(
  intervals: ActiveInterval[],
  cutoffUtc: string,
): ActiveInterval[] {
  const cutoffMs = parseUtcIsoTimestamp(cutoffUtc).toMillis();
  const clamped: ActiveInterval[] = [];

  for (const interval of intervals) {
    const startDt = parseUtcIsoTimestamp(interval.startUtc);
    const endDt = parseUtcIsoTimestamp(interval.endUtc);
    const startMs = startDt.toMillis();
    const endMs = Math.min(endDt.toMillis(), cutoffMs);

    if (endMs > startMs) {
      clamped.push({
        startUtc: formatUtcIso(startDt),
        endUtc: formatUtcIso(endMs < endDt.toMillis() ? parseUtcIsoTimestamp(cutoffUtc) : endDt),
      });
    }
  }

  return clamped;
}

/** Merge overlapping or touching intervals into a sorted, non-overlapping list. */
function mergeIntervals(intervals: ActiveInterval[]): ActiveInterval[] {
  const sorted = intervals
    .map((i) => ({
      startMs: parseUtcIsoTimestamp(i.startUtc).toMillis(),
      endMs: parseUtcIsoTimestamp(i.endUtc).toMillis(),
    }))
    .filter((i) => i.endMs > i.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: { startMs: number; endMs: number }[] = [];
  for (const cur of sorted) {
    const last = merged[merged.length - 1];
    if (last && cur.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, cur.endMs);
    } else {
      merged.push({ ...cur });
    }
  }

  return merged.map((i) => ({
    startUtc: formatUtcIso(DateTime.fromMillis(i.startMs, { zone: 'utc' })),
    endUtc: formatUtcIso(DateTime.fromMillis(i.endMs, { zone: 'utc' })),
  }));
}

/** How far ahead pending milestones are projected before giving up. */
const PROJECTION_HORIZON_DAYS = 400;

const PAUSE_BEHAVIORS: readonly PauseBehavior[] = ['PAUSE', 'CONTINUE'];
const REOPEN_BEHAVIORS: readonly ReopenBehavior[] = ['CONTINUE', 'RESET'];

function milestonesForPriority(
  policy: SlaPolicyConfig,
  priority: string | null,
): readonly SlaMilestone[] {
  return (priority !== null && policy.priorityMilestones?.[priority]) || policy.milestones;
}

/** Milestones with equal keys are the same target, even when defined under different priorities. */
function targetKey(m: SlaMilestone): string {
  return JSON.stringify([m.id, m.metric, m.severity, m.thresholdBusinessMinutes]);
}

/**
 * When a milestone actually triggered, given when its threshold was crossed. A target brought in
 * by a later priority change cannot trigger before that change; one that was already in force can.
 */
function createTriggerTimeResolver(
  policy: SlaPolicyConfig,
  periods: readonly PriorityPeriod[],
): (milestone: SlaMilestone, crossedAtUtc: string) => string {
  if (periods.length === 1) {
    return (_milestone, crossedAtUtc) => crossedAtUtc;
  }
  const keysByPriority = new Map<string | null, Set<string>>();
  for (const { priority } of periods) {
    if (!keysByPriority.has(priority)) {
      keysByPriority.set(
        priority,
        new Set(milestonesForPriority(policy, priority).map(targetKey)),
      );
    }
  }
  const starts = periods.map((p) => parseUtcIsoTimestamp(p.startUtc).toMillis());

  return (milestone, crossedAtUtc) => {
    const crossedMs = parseUtcIsoTimestamp(crossedAtUtc).toMillis();
    const key = targetKey(milestone);
    const index = periods.findIndex(
      (p, i) =>
        (starts[i + 1] ?? Infinity) > crossedMs && keysByPriority.get(p.priority)!.has(key),
    );
    return index >= 0 && starts[index]! > crossedMs ? periods[index]!.startUtc : crossedAtUtc;
  };
}

/** A validated policy with its digest and calendar lookups, reused across the tickets of one call. */
export interface PreparedPolicy {
  readonly policy: SlaPolicyConfig;
  readonly digest: string;
  readonly calendar: CompiledCalendar;
}

export class EscalationEngine {
  public static validatePolicy(policy: SlaPolicyConfig): void {
    if (!policy.id || policy.id.trim().length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig requires a non-empty id.');
    }
    if (!policy.version || policy.version.trim().length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig requires a non-empty version.');
    }
    BusinessClock.validateCalendar(policy.calendar);

    if (policy.pauseBehavior !== undefined) {
      if (policy.pauseBehavior === null || typeof policy.pauseBehavior !== 'object') {
        throw new InvalidPolicyError('SlaPolicyConfig pauseBehavior must be an object when provided.');
      }
      for (const [metric, behavior] of Object.entries(policy.pauseBehavior)) {
        if (metric !== 'FIRST_RESPONSE' && metric !== 'RESOLUTION') {
          throw new InvalidPolicyError(`pauseBehavior has unknown metric "${metric}".`, { metric });
        }
        if (behavior !== undefined && !PAUSE_BEHAVIORS.includes(behavior)) {
          throw new InvalidPolicyError(
            `pauseBehavior.${metric} must be one of ${PAUSE_BEHAVIORS.join(', ')}.`,
            { metric, behavior },
          );
        }
      }
    }

    if (!Array.isArray(policy.milestones) || policy.milestones.length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig must define at least one milestone.');
    }

    if (
      policy.reopenBehavior !== undefined &&
      !REOPEN_BEHAVIORS.includes(policy.reopenBehavior)
    ) {
      throw new InvalidPolicyError(
        `reopenBehavior must be one of ${REOPEN_BEHAVIORS.join(', ')}.`,
        { reopenBehavior: policy.reopenBehavior },
      );
    }

    EscalationEngine.validateMilestones(policy.milestones, policy.id);
    const metricById = new Map(policy.milestones.map((m) => [m.id, m.metric]));

    for (const [priority, milestones] of Object.entries(policy.priorityMilestones ?? {})) {
      if (priority.trim().length === 0) {
        throw new InvalidPolicyError('priorityMilestones has an empty priority name.');
      }
      if (!Array.isArray(milestones) || milestones.length === 0) {
        throw new InvalidPolicyError(
          `Priority "${priority}" in policy "${policy.id}" must define at least one milestone.`,
          { priority },
        );
      }
      EscalationEngine.validateMilestones(milestones, policy.id);
      for (const { id, metric } of milestones) {
        const knownMetric = metricById.get(id) ?? metric;
        if (knownMetric !== metric) {
          throw new InvalidPolicyError(
            `Milestone id "${id}" is used for both ${knownMetric} and ${metric} in policy "${policy.id}".`,
            { milestoneId: id, priority },
          );
        }
        metricById.set(id, metric);
      }
    }
  }

  private static validateMilestones(milestones: readonly SlaMilestone[], policyId: string): void {
    const seenIds = new Set<string>();
    for (const milestone of milestones) {
      if (!milestone.id || milestone.id.trim().length === 0) {
        throw new InvalidPolicyError('Every SlaMilestone requires a non-empty id.');
      }
      if (seenIds.has(milestone.id)) {
        throw new InvalidPolicyError(`Duplicate milestone id "${milestone.id}" in policy "${policyId}".`, {
          milestoneId: milestone.id,
        });
      }
      seenIds.add(milestone.id);

      if (
        typeof milestone.thresholdBusinessMinutes !== 'number' ||
        !Number.isFinite(milestone.thresholdBusinessMinutes) ||
        milestone.thresholdBusinessMinutes <= 0
      ) {
        throw new InvalidPolicyError(
          `Milestone "${milestone.id}" thresholdBusinessMinutes must be a positive number.`,
          { milestoneId: milestone.id, thresholdBusinessMinutes: milestone.thresholdBusinessMinutes },
        );
      }

      if (!Number.isInteger(milestone.escalationTier) || milestone.escalationTier < 1) {
        throw new InvalidPolicyError(
          `Milestone "${milestone.id}" escalationTier must be an integer >= 1.`,
          { milestoneId: milestone.id, escalationTier: milestone.escalationTier },
        );
      }
    }
  }

  public static computePolicyDigest(policy: SlaPolicyConfig): string {
    return sha256Hex(policy);
  }

  public static computeEvaluationId(input: SlaEvaluationInput, policyDigest: string): string {
    return sha256Hex({
      policyDigest,
      ticketId: input.ticketId,
      asOfUtc: formatUtcIso(parseUtcIsoTimestamp(input.asOfUtc)),
      events: input.events.map((e) => ({
        ...e,
        timestamp: formatUtcIso(parseUtcIsoTimestamp(e.timestamp)),
      })),
    });
  }

  /**
   * Validate a policy and precompute what every ticket needs. Keep the result only for
   * the duration of one call: it does not see later changes to the policy object.
   */
  public static preparePolicy(policy: SlaPolicyConfig): PreparedPolicy {
    EscalationEngine.validatePolicy(policy);
    return {
      policy,
      digest: EscalationEngine.computePolicyDigest(policy),
      calendar: BusinessClock.compileCalendar(policy.calendar),
    };
  }

  public static evaluate(input: SlaEvaluationInput, policy: SlaPolicyConfig): SlaEvaluation {
    return EscalationEngine.evaluatePrepared(input, EscalationEngine.preparePolicy(policy));
  }

  public static evaluatePrepared(
    input: SlaEvaluationInput,
    { policy, digest: policyDigest, calendar }: PreparedPolicy,
  ): SlaEvaluation {
    const replay = SlaStateMachine.replay(input, policy);
    const evaluationId = EscalationEngine.computeEvaluationId(input, policyDigest);

    const rawAudit: Omit<AuditEntry, 'sequence'>[] = [...replay.auditEntries];

    // Per-metric pause behavior: CONTINUE metrics treat paused time as active time.
    const firstResponseBehavior: PauseBehavior = policy.pauseBehavior?.FIRST_RESPONSE ?? 'PAUSE';
    const resolutionBehavior: PauseBehavior = policy.pauseBehavior?.RESOLUTION ?? 'PAUSE';
    const startsAtOrAfter = (clockStartUtc: string) => {
      const clockStartMs = parseUtcIsoTimestamp(clockStartUtc).toMillis();
      return (i: { startUtc: string }): boolean =>
        parseUtcIsoTimestamp(i.startUtc).toMillis() >= clockStartMs;
    };
    const intervalsFor = (behavior: PauseBehavior, clockStartUtc: string): ActiveInterval[] => {
      const counts = startsAtOrAfter(clockStartUtc);
      const active = replay.activeIntervals.filter(counts);
      const paused = replay.pauseIntervals
        .filter(counts)
        .map(({ startUtc, endUtc }) => ({ startUtc, endUtc }));
      return behavior === 'CONTINUE' ? mergeIntervals([...active, ...paused]) : active;
    };
    const resolutionIntervals = intervalsFor(resolutionBehavior, replay.resolutionClockStartUtc);
    const firstResponseBaseIntervals = intervalsFor(firstResponseBehavior, replay.openedAtUtc);
    const wasReset = replay.resolutionClockStartUtc !== replay.openedAtUtc;
    const skippedHolidays = new Set<string>();

    // Calculate resolution elapsed business minutes across all active intervals
    let resolutionElapsed = 0;
    let firstIntervalChecked = false;

    for (const interval of resolutionIntervals) {
      const startDt = parseUtcIsoTimestamp(interval.startUtc);
      const endDt = parseUtcIsoTimestamp(interval.endUtc);
      const calc = BusinessClock.summarize(startDt.toMillis(), endDt.toMillis(), calendar);

      if (!firstIntervalChecked) {
        firstIntervalChecked = true;
        if (calc.effectiveStartMs !== null && calc.effectiveStartMs > startDt.toMillis()) {
          const effectiveStartUtc = formatUtcIso(
            DateTime.fromMillis(calc.effectiveStartMs, { zone: 'utc' }),
          );
          rawAudit.push({
            type: 'BUSINESS_WINDOW_ROLLOVER',
            timestampUtc: effectiveStartUtc,
            message: `Ticket ${wasReset ? 'reopened' : 'opened'} outside business hours (${replay.resolutionClockStartUtc}); SLA clock rolled over to ${effectiveStartUtc}.`,
            details: {
              openedAtUtc: replay.openedAtUtc,
              ...(wasReset ? { reopenedAtUtc: replay.resolutionClockStartUtc } : {}),
              effectiveStartUtc,
              timezone: policy.calendar.timezone,
            },
          });
        }
      }

      for (const h of calc.holidayDatesSkipped) {
        skippedHolidays.add(h);
      }

      resolutionElapsed = roundMinutes(resolutionElapsed + calc.businessMinutes);
    }

    // Calculate pause intervals excluded business minutes
    const pauseIntervals: PauseInterval[] = [];
    let totalPausedBusinessMinutes = 0;
    let resolutionPausedBusinessMinutes = 0;
    const countsForResolution = startsAtOrAfter(replay.resolutionClockStartUtc);

    for (const pause of replay.pauseIntervals) {
      const startDt = parseUtcIsoTimestamp(pause.startUtc);
      const endDt = parseUtcIsoTimestamp(pause.endUtc);
      const calc = BusinessClock.summarize(startDt.toMillis(), endDt.toMillis(), calendar);

      for (const h of calc.holidayDatesSkipped) {
        skippedHolidays.add(h);
      }

      totalPausedBusinessMinutes = roundMinutes(totalPausedBusinessMinutes + calc.businessMinutes);
      if (resolutionBehavior === 'PAUSE' && countsForResolution(pause)) {
        resolutionPausedBusinessMinutes = roundMinutes(
          resolutionPausedBusinessMinutes + calc.businessMinutes,
        );
      }
      pauseIntervals.push({
        ...pause,
        excludedBusinessMinutes: calc.businessMinutes,
      });

      rawAudit.push({
        type: 'PAUSE_EXCLUSION',
        timestampUtc: pause.startUtc,
        businessMinutes: calc.businessMinutes,
        message: `Excluded ${calc.businessMinutes} business minutes during PAUSED (${pause.reason}) from ${pause.startUtc} to ${pause.endUtc}.`,
        details: {
          excludedFromMetrics: [
            ...(firstResponseBehavior === 'PAUSE' ? ['FIRST_RESPONSE'] : []),
            ...(resolutionBehavior === 'PAUSE' ? ['RESOLUTION'] : []),
          ],
          reason: pause.reason,
          startUtc: pause.startUtc,
          endUtc: pause.endUtc,
          openEnded: pause.openEnded,
        },
      });
    }

    // Record unique holiday/blackout skips
    for (const holidayDate of [...skippedHolidays].sort()) {
      rawAudit.push({
        type: 'HOLIDAY_SKIP',
        timestampUtc: replay.evaluatedAtUtc,
        message: `Skipped calendar holiday/blackout date ${holidayDate} (${policy.calendar.timezone}).`,
        details: {
          dateLocal: holidayDate,
          calendarId: policy.calendar.id,
          timezone: policy.calendar.timezone,
        },
      });
    }

    // Calculate first-response elapsed business minutes
    const firstResponseCutoffUtc =
      replay.firstResponseAtUtc ?? replay.resolvedAtUtc ?? replay.evaluatedAtUtc;
    const firstResponseActiveIntervals = clampActiveIntervals(
      firstResponseBaseIntervals,
      firstResponseCutoffUtc,
    );

    let firstResponseElapsed = 0;
    for (const interval of firstResponseActiveIntervals) {
      const calc = BusinessClock.summarize(
        parseUtcIsoTimestamp(interval.startUtc).toMillis(),
        parseUtcIsoTimestamp(interval.endUtc).toMillis(),
        calendar,
      );
      firstResponseElapsed = roundMinutes(firstResponseElapsed + calc.businessMinutes);
    }

    rawAudit.push({
      type: 'ELAPSED_BUSINESS_MINUTES',
      timestampUtc: firstResponseCutoffUtc,
      businessMinutes: firstResponseElapsed,
      message: `Computed FIRST_RESPONSE elapsed business time: ${firstResponseElapsed} minutes.`,
      details: { metric: 'FIRST_RESPONSE', cutoffUtc: firstResponseCutoffUtc },
    });

    rawAudit.push({
      type: 'ELAPSED_BUSINESS_MINUTES',
      timestampUtc: replay.resolvedAtUtc ?? replay.evaluatedAtUtc,
      businessMinutes: resolutionElapsed,
      message: `Computed RESOLUTION elapsed business time: ${resolutionElapsed} minutes (excluded ${resolutionPausedBusinessMinutes} paused business minutes).`,
      details: {
        metric: 'RESOLUTION',
        cutoffUtc: replay.resolvedAtUtc ?? replay.evaluatedAtUtc,
        totalPausedBusinessMinutes,
      },
    });

    // Data-driven milestone evaluation (zero hardcoded priority/tier branches). A priority's
    // milestones are measured from the start of the clock, not from the priority change.
    const { targetPriority } = replay;
    const applicableMilestones = (['FIRST_RESPONSE', 'RESOLUTION'] as const).flatMap((metric) =>
      milestonesForPriority(policy, targetPriority[metric]).filter((m) => m.metric === metric),
    );
    const sortedMilestones = applicableMilestones.sort((a, b) => {
      if (a.thresholdBusinessMinutes !== b.thresholdBusinessMinutes) {
        return a.thresholdBusinessMinutes - b.thresholdBusinessMinutes;
      }
      if (a.escalationTier !== b.escalationTier) {
        return a.escalationTier - b.escalationTier;
      }
      return a.id.localeCompare(b.id);
    });

    // sortedMilestones is ordered by threshold, so each metric's thresholds are ascending.
    const resolveTriggerTime = createTriggerTimeResolver(policy, replay.priorityPeriods);
    const findTriggers = (metric: SlaMetric, intervals: ActiveInterval[], elapsed: number) => {
      const reached = sortedMilestones.filter(
        (m) => m.metric === metric && elapsed >= m.thresholdBusinessMinutes,
      );
      const triggers = BusinessClock.findThresholdTriggersUtc(
        intervals,
        reached.map((m) => m.thresholdBusinessMinutes),
        calendar,
      );
      return reached.map(
        (m, i) => [m.id, resolveTriggerTime(m, triggers[i] ?? replay.evaluatedAtUtc)] as const,
      );
    };
    const triggeredAtById = new Map([
      ...findTriggers('FIRST_RESPONSE', firstResponseActiveIntervals, firstResponseElapsed),
      ...findTriggers('RESOLUTION', resolutionIntervals, resolutionElapsed),
    ]);

    const triggeredMilestones: TriggeredMilestone[] = [];
    const breachedMilestoneIds: string[] = [];
    const warningMilestoneIds: string[] = [];
    let highestEscalationTier = 0;

    for (const milestone of sortedMilestones) {
      const elapsed =
        milestone.metric === 'FIRST_RESPONSE' ? firstResponseElapsed : resolutionElapsed;
      const triggeredAtUtc = triggeredAtById.get(milestone.id);

      if (triggeredAtUtc !== undefined) {
        const triggered: TriggeredMilestone = {
          milestoneId: milestone.id,
          name: milestone.name,
          metric: milestone.metric,
          severity: milestone.severity,
          escalationTier: milestone.escalationTier,
          thresholdBusinessMinutes: milestone.thresholdBusinessMinutes,
          elapsedBusinessMinutesAtEvaluation: elapsed,
          triggeredAtUtc,
          ...(milestone.notifyTarget ? { notifyTarget: milestone.notifyTarget } : {}),
        };

        triggeredMilestones.push(triggered);
        if (milestone.severity === 'BREACH') {
          breachedMilestoneIds.push(milestone.id);
        } else {
          warningMilestoneIds.push(milestone.id);
        }
        if (milestone.escalationTier > highestEscalationTier) {
          highestEscalationTier = milestone.escalationTier;
        }

        rawAudit.push({
          type: 'MILESTONE_TRIGGERED',
          timestampUtc: triggeredAtUtc,
          businessMinutes: milestone.thresholdBusinessMinutes,
          message: `Triggered ${milestone.severity} milestone "${milestone.name}" (${milestone.metric}, tier ${milestone.escalationTier}) at ${triggeredAtUtc}.`,
          details: {
            milestoneId: milestone.id,
            metric: milestone.metric,
            severity: milestone.severity,
            escalationTier: milestone.escalationTier,
            thresholdBusinessMinutes: milestone.thresholdBusinessMinutes,
            elapsedBusinessMinutesAtEvaluation: elapsed,
            ...(milestone.notifyTarget ? { notifyTarget: milestone.notifyTarget } : {}),
          },
        });
      }
    }

    // Clock state and forward projection of untriggered milestones
    const isPaused = replay.currentState === 'PAUSED';
    const firstResponseStopped =
      replay.firstResponseAtUtc !== null || replay.resolvedAtUtc !== null;
    const resolutionStopped = replay.resolvedAtUtc !== null;
    const metricClocks: MetricClockState[] = [
      {
        metric: 'FIRST_RESPONSE',
        running: !firstResponseStopped && (!isPaused || firstResponseBehavior === 'CONTINUE'),
        stopped: firstResponseStopped,
        pauseBehavior: firstResponseBehavior,
        targetPriority: targetPriority.FIRST_RESPONSE,
        elapsedBusinessMinutes: firstResponseElapsed,
      },
      {
        metric: 'RESOLUTION',
        running: !resolutionStopped && (!isPaused || resolutionBehavior === 'CONTINUE'),
        stopped: resolutionStopped,
        pauseBehavior: resolutionBehavior,
        targetPriority: targetPriority.RESOLUTION,
        elapsedBusinessMinutes: resolutionElapsed,
      },
    ];
    const clockByMetric = new Map(metricClocks.map((c) => [c.metric, c]));
    const triggeredIds = new Set(triggeredMilestones.map((m) => m.milestoneId));

    // Project every running metric's untriggered milestones in one forward walk.
    const horizonUtc = formatUtcIso(
      parseUtcIsoTimestamp(replay.evaluatedAtUtc).plus({ days: PROJECTION_HORIZON_DAYS }),
    );
    const dueAtById = new Map<string, string | null>();
    for (const clock of metricClocks) {
      if (!clock.running) {
        continue;
      }
      const upcoming = sortedMilestones.filter(
        (m) => m.metric === clock.metric && !triggeredIds.has(m.id),
      );
      const dueTimes = BusinessClock.findThresholdTriggersUtc(
        [{ startUtc: replay.evaluatedAtUtc, endUtc: horizonUtc }],
        upcoming.map((m) =>
          roundMinutes(m.thresholdBusinessMinutes - clock.elapsedBusinessMinutes),
        ),
        calendar,
      );
      upcoming.forEach((m, i) => dueAtById.set(m.id, dueTimes[i]!));
    }

    const pendingMilestones: MilestoneProjection[] = [];
    for (const milestone of sortedMilestones) {
      const clock = clockByMetric.get(milestone.metric);
      if (!clock || clock.stopped || triggeredIds.has(milestone.id)) {
        continue;
      }
      const remainingBusinessMinutes = roundMinutes(
        Math.max(0, milestone.thresholdBusinessMinutes - clock.elapsedBusinessMinutes),
      );
      const dueAtUtc = dueAtById.get(milestone.id) ?? null;
      pendingMilestones.push({
        milestoneId: milestone.id,
        name: milestone.name,
        metric: milestone.metric,
        severity: milestone.severity,
        escalationTier: milestone.escalationTier,
        thresholdBusinessMinutes: milestone.thresholdBusinessMinutes,
        remainingBusinessMinutes,
        clockRunning: clock.running,
        dueAtUtc,
        ...(milestone.notifyTarget ? { notifyTarget: milestone.notifyTarget } : {}),
      });
    }

    pendingMilestones.sort((a, b) => {
      if (a.dueAtUtc !== null && b.dueAtUtc !== null && a.dueAtUtc !== b.dueAtUtc) {
        return (
          parseUtcIsoTimestamp(a.dueAtUtc).toMillis() - parseUtcIsoTimestamp(b.dueAtUtc).toMillis()
        );
      }
      if ((a.dueAtUtc === null) !== (b.dueAtUtc === null)) {
        return a.dueAtUtc === null ? 1 : -1;
      }
      if (a.remainingBusinessMinutes !== b.remainingBusinessMinutes) {
        return a.remainingBusinessMinutes - b.remainingBusinessMinutes;
      }
      if (a.escalationTier !== b.escalationTier) {
        return a.escalationTier - b.escalationTier;
      }
      return a.milestoneId.localeCompare(b.milestoneId);
    });

    const nextMilestone = pendingMilestones.find((m) => m.dueAtUtc !== null) ?? null;

    let slaStatus: SlaStatus;
    if (breachedMilestoneIds.length > 0) {
      slaStatus = 'BREACHED';
    } else if (replay.resolvedAtUtc !== null) {
      slaStatus = 'MET';
    } else if (warningMilestoneIds.length > 0) {
      slaStatus = 'WARNING';
    } else {
      slaStatus = 'ON_TRACK';
    }

    const auditTrace: AuditEntry[] = rawAudit.map((entry, idx) => ({
      sequence: idx + 1,
      ...entry,
    }));

    return {
      evaluationId,
      policyId: policy.id,
      policyVersion: policy.version,
      policyDigest,
      ticketId: input.ticketId,
      evaluatedAtUtc: replay.evaluatedAtUtc,
      currentState: replay.currentState,
      currentPriority: replay.priorityPeriods.at(-1)!.priority,
      openedAtUtc: replay.openedAtUtc,
      firstResponseAtUtc: replay.firstResponseAtUtc,
      resolvedAtUtc: replay.resolvedAtUtc,
      slaStatus,
      firstResponseElapsedBusinessMinutes: firstResponseElapsed,
      resolutionElapsedBusinessMinutes: resolutionElapsed,
      totalPausedBusinessMinutes,
      deduplicatedEventKeys: replay.deduplicatedEventKeys,
      pauseIntervals,
      triggeredMilestones,
      highestEscalationTier,
      breachedMilestoneIds,
      warningMilestoneIds,
      metricClocks,
      pendingMilestones,
      nextMilestone,
      auditTrace,
    };
  }

  public static diff(
    inputs: SlaEvaluationInput[],
    baselinePolicy: SlaPolicyConfig,
    candidatePolicy: SlaPolicyConfig,
  ): SlaPolicyDiffSummary {
    const preparedBaseline = EscalationEngine.preparePolicy(baselinePolicy);
    const preparedCandidate = EscalationEngine.preparePolicy(candidatePolicy);

    let baselineBreachCount = 0;
    let candidateBreachCount = 0;
    let totalElapsedDelta = 0;
    const ticketDiffs: TicketPolicyDiff[] = [];
    const failedTickets: TicketDiffFailure[] = [];

    for (const [index, input] of inputs.entries()) {
      let baseline: SlaEvaluation;
      let candidate: SlaEvaluation;
      try {
        baseline = EscalationEngine.evaluatePrepared(input, preparedBaseline);
        candidate = EscalationEngine.evaluatePrepared(input, preparedCandidate);
      } catch (err) {
        if (!(err instanceof DomainError)) {
          throw err;
        }
        failedTickets.push({
          index,
          ticketId: input.ticketId,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        continue;
      }

      const baselineBreached = baseline.breachedMilestoneIds.length > 0;
      const candidateBreached = candidate.breachedMilestoneIds.length > 0;
      if (baselineBreached) baselineBreachCount++;
      if (candidateBreached) candidateBreachCount++;

      const elapsedBusinessMinutesDelta = roundMinutes(
        candidate.resolutionElapsedBusinessMinutes - baseline.resolutionElapsedBusinessMinutes,
      );
      const firstResponseElapsedBusinessMinutesDelta = roundMinutes(
        candidate.firstResponseElapsedBusinessMinutes -
          baseline.firstResponseElapsedBusinessMinutes,
      );
      totalElapsedDelta = roundMinutes(totalElapsedDelta + elapsedBusinessMinutesDelta);

      const baselineBreachSet = new Set(baseline.breachedMilestoneIds);
      const candidateBreachSet = new Set(candidate.breachedMilestoneIds);
      const baselineWarnSet = new Set(baseline.warningMilestoneIds);
      const candidateWarnSet = new Set(candidate.warningMilestoneIds);

      ticketDiffs.push({
        ticketId: input.ticketId,
        baselineEvaluationId: baseline.evaluationId,
        candidateEvaluationId: candidate.evaluationId,
        baselineStatus: baseline.slaStatus,
        candidateStatus: candidate.slaStatus,
        baselineBreached,
        candidateBreached,
        elapsedBusinessMinutesDelta,
        firstResponseElapsedBusinessMinutesDelta,
        policyDecisionDiff: {
          statusChanged: baseline.slaStatus !== candidate.slaStatus,
          fromStatus: baseline.slaStatus,
          toStatus: candidate.slaStatus,
          newlyBreachedMilestoneIds: candidate.breachedMilestoneIds.filter(
            (id) => !baselineBreachSet.has(id),
          ),
          resolvedBreachMilestoneIds: baseline.breachedMilestoneIds.filter(
            (id) => !candidateBreachSet.has(id),
          ),
          newlyTriggeredWarningIds: candidate.warningMilestoneIds.filter(
            (id) => !baselineWarnSet.has(id),
          ),
          resolvedWarningIds: baseline.warningMilestoneIds.filter(
            (id) => !candidateWarnSet.has(id),
          ),
          escalationTierDelta: candidate.highestEscalationTier - baseline.highestEscalationTier,
        },
      });
    }

    return {
      baselinePolicyId: baselinePolicy.id,
      baselinePolicyDigest: preparedBaseline.digest,
      candidatePolicyId: candidatePolicy.id,
      candidatePolicyDigest: preparedCandidate.digest,
      totalTickets: inputs.length,
      comparedTickets: ticketDiffs.length,
      baselineBreachCount,
      candidateBreachCount,
      breachDeltaCount: candidateBreachCount - baselineBreachCount,
      elapsedBusinessMinutesDelta: totalElapsedDelta,
      ticketDiffs,
      failedTickets,
    };
  }
}
