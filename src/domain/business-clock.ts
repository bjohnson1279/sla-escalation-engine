import { DateTime } from 'luxon';
import { InvalidCalendarError } from './errors.js';
import { createHolidayLookup, validateHolidayRules } from './holiday-rules.js';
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

const LUXON_WEEKDAY_MAP: Record<number, Weekday> = {
  1: 'MON',
  2: 'TUE',
  3: 'WED',
  4: 'THU',
  5: 'FRI',
  6: 'SAT',
  7: 'SUN',
};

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
  return Number(value.toFixed(6));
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

function buildWindowBounds(
  dayStartLocal: DateTime,
  window: TimeWindow,
): { startMs: number; endMs: number } {
  const startTotal = parseTimeToMinutes(window.start, 'window.start');
  const endTotal = parseTimeToMinutes(window.end, 'window.end');

  const startHour = Math.floor(startTotal / 60);
  const startMin = startTotal % 60;
  const endHour = Math.floor(endTotal / 60);
  const endMin = endTotal % 60;

  const winStart = dayStartLocal.set({
    hour: startHour,
    minute: startMin,
    second: 0,
    millisecond: 0,
  });

  const winEnd =
    endHour === 24
      ? dayStartLocal.plus({ days: 1 }).startOf('day')
      : dayStartLocal.set({
          hour: endHour,
          minute: endMin,
          second: 0,
          millisecond: 0,
        });

  return {
    startMs: winStart.toMillis(),
    endMs: winEnd.toMillis(),
  };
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

  public static calculateBusinessMinutes(
    startUtc: DateTime,
    endUtc: DateTime,
    calendar: BusinessCalendar,
  ): BusinessMinutesCalculation {
    BusinessClock.validateCalendar(calendar);

    const startMs = startUtc.toUTC().toMillis();
    const endMs = endUtc.toUTC().toMillis();

    if (endMs <= startMs) {
      return {
        businessMinutes: 0,
        rolledOverFromAfterHours: false,
        effectiveStartUtc: null,
        holidayDatesSkipped: [],
        segments: [],
      };
    }

    const excludedDates = new Set<string>([
      ...calendar.holidays,
      ...(calendar.blackoutDates ?? []),
    ]);

    const isRuleHoliday = createHolidayLookup(calendar.holidayRules ?? []);
    const specialHours = new Map((calendar.specialHours ?? []).map((s) => [s.date, s.windows]));

    const startLocal = startUtc.setZone(calendar.timezone);
    const endLocal = endUtc.setZone(calendar.timezone);

    let dayCursor = startLocal.startOf('day');
    const lastDay = endLocal.startOf('day');

    const segments: BusinessSegment[] = [];
    const holidayDatesSkipped: string[] = [];

    while (dayCursor <= lastDay) {
      const dateLocal = dayCursor.toFormat('yyyy-MM-dd');
      const nextDayStart = dayCursor.plus({ days: 1 }).startOf('day');
      const dayOverlapStart = Math.max(dayCursor.toMillis(), startMs);
      const dayOverlapEnd = Math.min(nextDayStart.toMillis(), endMs);

      if (dayOverlapEnd > dayOverlapStart) {
        const specialWindows = specialHours.get(dateLocal);
        if (excludedDates.has(dateLocal) || (!specialWindows && isRuleHoliday(dateLocal))) {
          holidayDatesSkipped.push(dateLocal);
        } else {
          const weekday = LUXON_WEEKDAY_MAP[dayCursor.weekday];
          const windows =
            specialWindows ?? (weekday ? (calendar.weeklyWindows[weekday] ?? []) : []);
          const sortedWindows = [...windows].sort(
            (a, b) => parseTimeToMinutes(a.start, 'start') - parseTimeToMinutes(b.start, 'start'),
          );

          for (const win of sortedWindows) {
            const { startMs: winStartMs, endMs: winEndMs } = buildWindowBounds(dayCursor, win);
            const segStartMs = Math.max(winStartMs, startMs);
            const segEndMs = Math.min(winEndMs, endMs);

            if (segEndMs > segStartMs) {
              const minutes = roundMinutes((segEndMs - segStartMs) / 60_000);
              segments.push({
                dateLocal,
                startUtc: formatUtcIso(DateTime.fromMillis(segStartMs, { zone: 'utc' })),
                endUtc: formatUtcIso(DateTime.fromMillis(segEndMs, { zone: 'utc' })),
                minutes,
              });
            }
          }
        }
      }

      dayCursor = nextDayStart;
    }

    const totalMinutes = roundMinutes(segments.reduce((sum, seg) => sum + seg.minutes, 0));
    const effectiveStartUtc = segments[0]?.startUtc ?? null;
    const rolledOverFromAfterHours =
      effectiveStartUtc !== null &&
      DateTime.fromISO(effectiveStartUtc, { zone: 'utc' }).toMillis() > startMs;

    return {
      businessMinutes: totalMinutes,
      rolledOverFromAfterHours,
      effectiveStartUtc,
      holidayDatesSkipped,
      segments,
    };
  }

  /**
   * Project the UTC instant at which `businessMinutes` of business time will have
   * elapsed starting from `startUtc`, assuming the clock runs uninterrupted.
   * Searches progressively larger horizons (up to `maxHorizonDays`) and returns
   * null when the calendar has no business time inside that horizon.
   */
  public static addBusinessMinutes(
    startUtc: string,
    businessMinutes: number,
    calendar: BusinessCalendar,
    maxHorizonDays = 400,
  ): string | null {
    const start = parseUtcIsoTimestamp(startUtc);
    const normalizedStart = formatUtcIso(start);
    if (businessMinutes <= 0) {
      return normalizedStart;
    }

    for (const horizonDays of [7, 45, maxHorizonDays]) {
      const days = Math.min(horizonDays, maxHorizonDays);
      const found = BusinessClock.findThresholdTriggerUtc(
        [{ startUtc: normalizedStart, endUtc: formatUtcIso(start.plus({ days })) }],
        businessMinutes,
        calendar,
      );
      if (found !== null) {
        return found;
      }
      if (days >= maxHorizonDays) {
        break;
      }
    }
    return null;
  }

  public static findThresholdTriggerUtc(
    activeIntervals: ActiveInterval[],
    thresholdBusinessMinutes: number,
    calendar: BusinessCalendar,
  ): string | null {
    BusinessClock.validateCalendar(calendar);

    if (thresholdBusinessMinutes <= 0) {
      return activeIntervals[0]?.startUtc ?? null;
    }

    let accumulated = 0;

    for (const interval of activeIntervals) {
      const startDt = parseUtcIsoTimestamp(interval.startUtc);
      const endDt = parseUtcIsoTimestamp(interval.endUtc);
      const calc = BusinessClock.calculateBusinessMinutes(startDt, endDt, calendar);

      for (const seg of calc.segments) {
        if (accumulated + seg.minutes >= thresholdBusinessMinutes - 1e-9) {
          const remaining = Math.max(0, thresholdBusinessMinutes - accumulated);
          const segStartMs = DateTime.fromISO(seg.startUtc, { zone: 'utc' }).toMillis();
          const triggerMs = segStartMs + Math.round(remaining * 60_000);
          return formatUtcIso(DateTime.fromMillis(triggerMs, { zone: 'utc' }));
        }
        accumulated = roundMinutes(accumulated + seg.minutes);
      }
    }

    return null;
  }
}
