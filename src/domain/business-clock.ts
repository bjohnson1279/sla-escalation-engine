import { DateTime } from 'luxon';
import { CompiledCalendar } from './compiled-calendar.js';
import { InvalidCalendarError } from './errors.js';
import { validateHolidayRules } from './holiday-rules.js';
import { formatUtcIso, parseUtcIsoTimestamp } from './timestamps.js';
import type { ActiveInterval, BusinessCalendar, TimeWindow, Weekday } from './types.js';

export interface BusinessSegment {
  dateLocal: string;
  startUtc: string;
  endUtc: string;
  minutes: number;
}

export interface BusinessMinutesCalculation {
  businessMinutes: number;
  rolledOverFromAfterHours: boolean;
  effectiveStartUtc: string | null;
  holidayDatesSkipped: string[];
  segments: BusinessSegment[];
}

const TIME_HH_MM_REGEX = /^([01]\d|2[0-4]):([0-5]\d)$/;
const LOCAL_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function parseTimeToMinutes(raw: string, fieldName: string): number {
  const match = TIME_HH_MM_REGEX.exec(raw);
  if (!match) {
    throw new InvalidCalendarError(`Invalid ${fieldName} time "${raw}"; expected HH:mm (00:00-24:00).`, {
      fieldName,
      value: raw,
    });
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours === 24 && minutes > 0) {
    throw new InvalidCalendarError(`Invalid ${fieldName} time "${raw}"; maximum allowed is 24:00.`, {
      fieldName,
      value: raw,
    });
  }
  return hours * 60 + minutes;
}

function roundMinutes(value: number): number {
  return Number.isInteger(value) ? value : Math.round(value * 1e6) / 1e6;
}

function validateWindows(windows: readonly TimeWindow[], label: string): void {
  const parsedRanges = windows.map((win) => {
    const start = parseTimeToMinutes(win.start, `${label}.start`);
    const end = parseTimeToMinutes(win.end, `${label}.end`);
    if (end <= start) {
      throw new InvalidCalendarError(
        `Window end "${win.end}" must be after start "${win.start}" on ${label}.`,
        { day: label, window: win },
      );
    }
    return { start, end };
  });

  parsedRanges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < parsedRanges.length; i++) {
    if (parsedRanges[i]!.start < parsedRanges[i - 1]!.end) {
      throw new InvalidCalendarError(`Overlapping business windows detected on ${label}.`, {
        day: label,
      });
    }
  }
}

function compile(calendar: BusinessCalendar | CompiledCalendar): CompiledCalendar {
  if (calendar instanceof CompiledCalendar) {
    return calendar;
  }
  BusinessClock.validateCalendar(calendar);
  return new CompiledCalendar(calendar);
}

function utcIsoFromMs(ms: number): string {
  return formatUtcIso(DateTime.fromMillis(ms, { zone: 'utc' }));
}

export class BusinessClock {
  public static validateCalendar(calendar: BusinessCalendar): void {
    if (!calendar || typeof calendar.id !== 'string' || calendar.id.trim().length === 0) {
      throw new InvalidCalendarError('BusinessCalendar requires a non-empty id.');
    }

    // Validate IANA timezone using epoch 0 (zero wall-clock/timer access)
    const tzProbe = DateTime.fromMillis(0, { zone: calendar.timezone });
    if (!calendar.timezone || !tzProbe.isValid) {
      throw new InvalidCalendarError(`Invalid IANA timezone "${calendar.timezone}".`, {
        timezone: calendar.timezone,
      });
    }

    const weekdays: Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
    let hasAtLeastOneWindow = false;

    for (const day of weekdays) {
      const windows = calendar.weeklyWindows[day];
      if (!windows || windows.length === 0) {
        continue;
      }

      validateWindows(windows, day);
      hasAtLeastOneWindow = true;
    }

    if (!hasAtLeastOneWindow) {
      throw new InvalidCalendarError('BusinessCalendar must define at least one weekly window.');
    }

    const allDates = [...calendar.holidays, ...(calendar.blackoutDates ?? [])];
    for (const dateStr of allDates) {
      if (!LOCAL_DATE_REGEX.test(dateStr) || !DateTime.fromISO(dateStr, { zone: 'utc' }).isValid) {
        throw new InvalidCalendarError(
          `Invalid holiday/blackout date "${dateStr}"; expected YYYY-MM-DD.`,
          { date: dateStr },
        );
      }
    }

    validateHolidayRules(calendar.holidayRules ?? []);

    const closedDates = new Set(allDates);
    const specialDates = new Set<string>();
    for (const special of calendar.specialHours ?? []) {
      const { date } = special;
      if (!LOCAL_DATE_REGEX.test(date) || !DateTime.fromISO(date, { zone: 'utc' }).isValid) {
        throw new InvalidCalendarError(
          `Invalid specialHours date "${date}"; expected YYYY-MM-DD.`,
          { date },
        );
      }
      if (specialDates.has(date)) {
        throw new InvalidCalendarError(`Duplicate specialHours entry for ${date}.`, { date });
      }
      if (closedDates.has(date)) {
        throw new InvalidCalendarError(
          `${date} is listed as a holiday/blackout date and cannot also have specialHours.`,
          { date },
        );
      }
      if (special.windows.length === 0) {
        throw new InvalidCalendarError(
          `specialHours for ${date} needs at least one window; use holidays or blackoutDates for a full closure.`,
          { date },
        );
      }
      specialDates.add(date);
      validateWindows(special.windows, date);
    }
  }

  /** Validate a calendar and prepare it for repeated use within one operation. */
  public static compileCalendar(calendar: BusinessCalendar): CompiledCalendar {
    return compile(calendar);
  }

  public static calculateBusinessMinutes(
    startUtc: DateTime,
    endUtc: DateTime,
    calendar: BusinessCalendar | CompiledCalendar,
  ): BusinessMinutesCalculation {
    const compiled = compile(calendar);
    const startMs = startUtc.toMillis();
    const endMs = endUtc.toMillis();
    const segments: BusinessSegment[] = [];
    const holidayDatesSkipped: string[] = [];

    for (const day of compiled.daysBetween(startMs, endMs)) {
      if (day.closed) {
        holidayDatesSkipped.push(day.dateLocal);
      }
      for (const window of day.windows) {
        const segStartMs = Math.max(window.startMs, startMs);
        const segEndMs = Math.min(window.endMs, endMs);
        if (segEndMs > segStartMs) {
          segments.push({
            dateLocal: day.dateLocal,
            startUtc: utcIsoFromMs(segStartMs),
            endUtc: utcIsoFromMs(segEndMs),
            minutes: roundMinutes((segEndMs - segStartMs) / 60_000),
          });
        }
      }
    }

    const summary = BusinessClock.summarize(startMs, endMs, compiled);
    return {
      businessMinutes: summary.businessMinutes,
      rolledOverFromAfterHours:
        summary.effectiveStartMs !== null && summary.effectiveStartMs > startMs,
      effectiveStartUtc: segments[0]?.startUtc ?? null,
      holidayDatesSkipped,
      segments,
    };
  }

  /** Totals for an interval without building a segment list. */
  public static summarize(
    startMs: number,
    endMs: number,
    calendar: CompiledCalendar,
  ): { businessMinutes: number; effectiveStartMs: number | null; holidayDatesSkipped: string[] } {
    let businessMinutes = 0;
    let effectiveStartMs: number | null = null;
    const holidayDatesSkipped: string[] = [];

    for (const day of calendar.daysBetween(startMs, endMs)) {
      if (day.closed) {
        holidayDatesSkipped.push(day.dateLocal);
      }
      for (const window of day.windows) {
        const segStartMs = Math.max(window.startMs, startMs);
        const segEndMs = Math.min(window.endMs, endMs);
        if (segEndMs > segStartMs) {
          effectiveStartMs ??= segStartMs;
          businessMinutes += roundMinutes((segEndMs - segStartMs) / 60_000);
        }
      }
    }

    return { businessMinutes: roundMinutes(businessMinutes), effectiveStartMs, holidayDatesSkipped };
  }

  /**
   * Project the UTC instant at which `businessMinutes` of business time will have
   * elapsed starting from `startUtc`, assuming the clock runs uninterrupted.
   * Returns null when the calendar has too little business time within `maxHorizonDays`.
   */
  public static addBusinessMinutes(
    startUtc: string,
    businessMinutes: number,
    calendar: BusinessCalendar | CompiledCalendar,
    maxHorizonDays = 400,
  ): string | null {
    const start = parseUtcIsoTimestamp(startUtc);
    const normalizedStart = formatUtcIso(start);
    if (businessMinutes <= 0) {
      return normalizedStart;
    }
    return BusinessClock.findThresholdTriggerUtc(
      [{ startUtc: normalizedStart, endUtc: formatUtcIso(start.plus({ days: maxHorizonDays })) }],
      businessMinutes,
      calendar,
    );
  }

  public static findThresholdTriggerUtc(
    activeIntervals: ActiveInterval[],
    thresholdBusinessMinutes: number,
    calendar: BusinessCalendar | CompiledCalendar,
  ): string | null {
    return BusinessClock.findThresholdTriggersUtc(
      activeIntervals,
      [thresholdBusinessMinutes],
      calendar,
    )[0]!;
  }

  /**
   * Find when each threshold is reached, walking the intervals once.
   * `ascendingThresholds` must be sorted; results are in the same order.
   */
  public static findThresholdTriggersUtc(
    activeIntervals: ActiveInterval[],
    ascendingThresholds: readonly number[],
    calendar: BusinessCalendar | CompiledCalendar,
  ): (string | null)[] {
    const compiled = compile(calendar);
    const triggers: (string | null)[] = ascendingThresholds.map(() => null);
    let next = 0;
    while (next < ascendingThresholds.length && ascendingThresholds[next]! <= 0) {
      triggers[next++] = activeIntervals[0]?.startUtc ?? null;
    }

    let accumulated = 0;
    for (const interval of activeIntervals) {
      if (next >= ascendingThresholds.length) {
        break;
      }
      const startMs = parseUtcIsoTimestamp(interval.startUtc).toMillis();
      const endMs = parseUtcIsoTimestamp(interval.endUtc).toMillis();

      for (const day of compiled.daysBetween(startMs, endMs)) {
        for (const window of day.windows) {
          const segStartMs = Math.max(window.startMs, startMs);
          const segEndMs = Math.min(window.endMs, endMs);
          if (segEndMs <= segStartMs) {
            continue;
          }
          const minutes = roundMinutes((segEndMs - segStartMs) / 60_000);
          while (
            next < ascendingThresholds.length &&
            accumulated + minutes >= ascendingThresholds[next]! - 1e-9
          ) {
            const remaining = Math.max(0, ascendingThresholds[next]! - accumulated);
            triggers[next++] = utcIsoFromMs(segStartMs + Math.round(remaining * 60_000));
          }
          accumulated = roundMinutes(accumulated + minutes);
        }
        if (next >= ascendingThresholds.length) {
          break;
        }
      }
    }

    return triggers;
  }
}
