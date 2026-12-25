import { DateTime, type Zone } from 'luxon';
import { createHolidayLookup } from './holiday-rules.js';
import type { BusinessCalendar, TimeWindow, Weekday } from './types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 1970-01-01 (day number 0) was a Thursday. */
const WEEKDAYS_FROM_EPOCH: readonly Weekday[] = ['THU', 'FRI', 'SAT', 'SUN', 'MON', 'TUE', 'WED'];

export interface CompiledDay {
  dateLocal: string;
  /** UTC instants of local midnight and of the next local midnight. */
  startMs: number;
  endMs: number;
  /** True on a holiday or blackout date. */
  closed: boolean;
  /** Business windows as UTC instants, in time order. Empty when closed. */
  windows: readonly { startMs: number; endMs: number }[];
}

interface WindowMinutes {
  start: number;
  end: number;
}

function toMinutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

function compileWindows(windows: readonly TimeWindow[]): WindowMinutes[] {
  return windows
    .map((w) => ({ start: toMinutes(w.start), end: toMinutes(w.end) }))
    .sort((a, b) => a.start - b.start);
}

/**
 * A calendar with its lookups built once and each local day resolved to UTC at most once.
 * Create one per operation and drop it afterwards: it does not see later calendar changes.
 * The calendar must already have passed BusinessClock.validateCalendar.
 */
export class CompiledCalendar {
  private readonly zone: Zone;
  private readonly closedDates: ReadonlySet<string>;
  private readonly isRuleHoliday: (dateLocal: string) => boolean;
  private readonly specialHours: ReadonlyMap<string, WindowMinutes[]>;
  private readonly weekly: ReadonlyMap<Weekday, WindowMinutes[]>;
  private readonly days = new Map<number, CompiledDay>();

  constructor(calendar: BusinessCalendar) {
    this.zone = DateTime.fromMillis(0, { zone: calendar.timezone }).zone;
    this.closedDates = new Set([...calendar.holidays, ...(calendar.blackoutDates ?? [])]);
    this.isRuleHoliday = createHolidayLookup(calendar.holidayRules ?? []);
    this.specialHours = new Map(
      (calendar.specialHours ?? []).map((s) => [s.date, compileWindows(s.windows)]),
    );
    this.weekly = new Map(
      WEEKDAYS_FROM_EPOCH.map((day) => [day, compileWindows(calendar.weeklyWindows[day] ?? [])]),
    );
  }

  /** Local days that overlap [startMs, endMs), in order. */
  public *daysBetween(startMs: number, endMs: number): Generator<CompiledDay> {
    if (endMs <= startMs) {
      return;
    }
    const localStartMs = startMs + this.zone.offset(startMs) * MINUTE_MS;
    for (let n = Math.floor(localStartMs / DAY_MS); ; n++) {
      const day = this.day(n);
      if (day.startMs >= endMs) {
        return;
      }
      if (day.endMs > startMs && day.endMs > day.startMs) {
        yield day;
      }
    }
  }

  private day(dayNumber: number): CompiledDay {
    let day = this.days.get(dayNumber);
    if (!day) {
      day = this.resolveDay(dayNumber);
      this.days.set(dayNumber, day);
    }
    return day;
  }

  private resolveDay(dayNumber: number): CompiledDay {
    const localMidnight = dayNumber * DAY_MS;
    const dateLocal = new Date(localMidnight).toISOString().slice(0, 10);
    const special = this.specialHours.get(dateLocal);
    const closed = this.closedDates.has(dateLocal) || (!special && this.isRuleHoliday(dateLocal));
    const weekday = WEEKDAYS_FROM_EPOCH[((dayNumber % 7) + 7) % 7]!;
    const windows = closed ? [] : (special ?? this.weekly.get(weekday)!);

    // Offsets range from -12h to +14h, so these two instants bracket the whole local day.
    // Equal offsets mean no DST change in between, and local times convert by subtraction.
    const offset = this.zone.offset(localMidnight - 15 * HOUR_MS);
    if (offset === this.zone.offset(localMidnight + 37 * HOUR_MS)) {
      const startMs = localMidnight - offset * MINUTE_MS;
      return {
        dateLocal,
        startMs,
        endMs: startMs + DAY_MS,
        closed,
        windows: windows.map((w) => ({
          startMs: startMs + w.start * MINUTE_MS,
          endMs: startMs + w.end * MINUTE_MS,
        })),
      };
    }

    const date = new Date(localMidnight);
    const midnight = DateTime.fromObject(
      { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() },
      { zone: this.zone },
    ).startOf('day');
    if (midnight.toFormat('yyyy-MM-dd') !== dateLocal) {
      // The zone skipped this date entirely (e.g. Samoa, 2011-12-30): a day with no time in it.
      const ms = midnight.toMillis();
      return { dateLocal, startMs: ms, endMs: ms, closed: false, windows: [] };
    }
    const nextMidnightMs = midnight.plus({ days: 1 }).startOf('day').toMillis();
    const toUtc = (minutes: number): number =>
      minutes === 24 * 60
        ? nextMidnightMs
        : midnight
            .set({ hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0, millisecond: 0 })
            .toMillis();
    return {
      dateLocal,
      startMs: midnight.toMillis(),
      endMs: nextMidnightMs,
      closed,
      windows: windows.map((w) => ({ startMs: toUtc(w.start), endMs: toUtc(w.end) })),
    };
  }
}
