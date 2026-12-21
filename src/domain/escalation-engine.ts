import { createHash } from 'node:crypto';
import { BusinessClock } from './business-clock.js';
import { InvalidPolicyError } from './errors.js';
import { SlaStateMachine } from './sla-state-machine.js';
import { formatUtcIso, parseUtcIsoTimestamp } from './timestamps.js';
import type {
  ActiveInterval,
  AuditEntry,
  PauseInterval,
  SlaEvaluation,
  SlaEvaluationInput,
  SlaPolicyConfig,
  SlaPolicyDiffSummary,
  SlaStatus,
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
  return Number(value.toFixed(6));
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

export class EscalationEngine {
  public static validatePolicy(policy: SlaPolicyConfig): void {
    if (!policy.id || policy.id.trim().length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig requires a non-empty id.');
    }
    if (!policy.version || policy.version.trim().length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig requires a non-empty version.');
    }
    BusinessClock.validateCalendar(policy.calendar);

    if (!Array.isArray(policy.milestones) || policy.milestones.length === 0) {
      throw new InvalidPolicyError('SlaPolicyConfig must define at least one milestone.');
    }

    const seenIds = new Set<string>();
    for (const milestone of policy.milestones) {
      if (!milestone.id || milestone.id.trim().length === 0) {
        throw new InvalidPolicyError('Every SlaMilestone requires a non-empty id.');
      }
      if (seenIds.has(milestone.id)) {
        throw new InvalidPolicyError(`Duplicate milestone id "${milestone.id}" in policy "${policy.id}".`, {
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

  public static evaluate(input: SlaEvaluationInput, policy: SlaPolicyConfig): SlaEvaluation {
    EscalationEngine.validatePolicy(policy);

    const policyDigest = EscalationEngine.computePolicyDigest(policy);
    const replay = SlaStateMachine.replay(input, policy);
    const evaluationId = EscalationEngine.computeEvaluationId(input, policyDigest);

    const rawAudit: Omit<AuditEntry, 'sequence'>[] = [...replay.auditEntries];
    const skippedHolidays = new Set<string>();

    // Calculate resolution elapsed business minutes across all active intervals
    let resolutionElapsed = 0;
    let firstIntervalChecked = false;

    for (const interval of replay.activeIntervals) {
      const startDt = parseUtcIsoTimestamp(interval.startUtc);
      const endDt = parseUtcIsoTimestamp(interval.endUtc);
      const calc = BusinessClock.calculateBusinessMinutes(startDt, endDt, policy.calendar);

      if (!firstIntervalChecked) {
        firstIntervalChecked = true;
        if (calc.rolledOverFromAfterHours && calc.effectiveStartUtc) {
          rawAudit.push({
            type: 'BUSINESS_WINDOW_ROLLOVER',
            timestampUtc: calc.effectiveStartUtc,
            message: `Ticket opened outside business hours (${replay.openedAtUtc}); SLA clock rolled over to ${calc.effectiveStartUtc}.`,
            details: {
              openedAtUtc: replay.openedAtUtc,
              effectiveStartUtc: calc.effectiveStartUtc,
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

    for (const pause of replay.pauseIntervals) {
      const startDt = parseUtcIsoTimestamp(pause.startUtc);
      const endDt = parseUtcIsoTimestamp(pause.endUtc);
      const calc = BusinessClock.calculateBusinessMinutes(startDt, endDt, policy.calendar);

      for (const h of calc.holidayDatesSkipped) {
        skippedHolidays.add(h);
      }

      totalPausedBusinessMinutes = roundMinutes(totalPausedBusinessMinutes + calc.businessMinutes);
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
      replay.activeIntervals,
      firstResponseCutoffUtc,
    );

    let firstResponseElapsed = 0;
    for (const interval of firstResponseActiveIntervals) {
      const calc = BusinessClock.calculateBusinessMinutes(
        parseUtcIsoTimestamp(interval.startUtc),
        parseUtcIsoTimestamp(interval.endUtc),
        policy.calendar,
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
      message: `Computed RESOLUTION elapsed business time: ${resolutionElapsed} minutes (excluded ${totalPausedBusinessMinutes} paused business minutes).`,
      details: {
        metric: 'RESOLUTION',
        cutoffUtc: replay.resolvedAtUtc ?? replay.evaluatedAtUtc,
        totalPausedBusinessMinutes,
      },
    });

    // Data-driven milestone evaluation (zero hardcoded priority/tier branches)
    const sortedMilestones = [...policy.milestones].sort((a, b) => {
      if (a.thresholdBusinessMinutes !== b.thresholdBusinessMinutes) {
        return a.thresholdBusinessMinutes - b.thresholdBusinessMinutes;
      }
      if (a.escalationTier !== b.escalationTier) {
        return a.escalationTier - b.escalationTier;
      }
      return a.id.localeCompare(b.id);
    });

    const triggeredMilestones: TriggeredMilestone[] = [];
    const breachedMilestoneIds: string[] = [];
    const warningMilestoneIds: string[] = [];
    let highestEscalationTier = 0;

    for (const milestone of sortedMilestones) {
      const elapsed =
        milestone.metric === 'FIRST_RESPONSE' ? firstResponseElapsed : resolutionElapsed;
      const intervalsForMetric =
        milestone.metric === 'FIRST_RESPONSE'
          ? firstResponseActiveIntervals
          : replay.activeIntervals;

      if (elapsed >= milestone.thresholdBusinessMinutes) {
        const triggeredAtUtc =
          BusinessClock.findThresholdTriggerUtc(
            intervalsForMetric,
            milestone.thresholdBusinessMinutes,
            policy.calendar,
          ) ?? replay.evaluatedAtUtc;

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
      auditTrace,
    };
  }

  public static diff(
    inputs: SlaEvaluationInput[],
    baselinePolicy: SlaPolicyConfig,
    candidatePolicy: SlaPolicyConfig,
  ): SlaPolicyDiffSummary {
    EscalationEngine.validatePolicy(baselinePolicy);
    EscalationEngine.validatePolicy(candidatePolicy);

    const baselinePolicyDigest = EscalationEngine.computePolicyDigest(baselinePolicy);
    const candidatePolicyDigest = EscalationEngine.computePolicyDigest(candidatePolicy);

    let baselineBreachCount = 0;
    let candidateBreachCount = 0;
    let totalElapsedDelta = 0;
    const ticketDiffs: TicketPolicyDiff[] = [];

    for (const input of inputs) {
      const baseline = EscalationEngine.evaluate(input, baselinePolicy);
      const candidate = EscalationEngine.evaluate(input, candidatePolicy);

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
      baselinePolicyDigest,
      candidatePolicyId: candidatePolicy.id,
      candidatePolicyDigest,
      totalTickets: inputs.length,
      baselineBreachCount,
      candidateBreachCount,
      breachDeltaCount: candidateBreachCount - baselineBreachCount,
      elapsedBusinessMinutesDelta: totalElapsedDelta,
      ticketDiffs,
    };
  }
}
