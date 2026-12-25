import { InvalidCalendarError } from './errors.js';
import type { HolidayRule, Weekday } from './types.js';

const DAY_MS = 86_400_000;

/** Days of the week as returned by Date#getUTCDay. */
const WEEKDAY_INDEX: Record<Weekday, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

/** Longest possible length of each month; Feb 29 rules only apply in leap years. */
const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Calendar dates are handled as UTC midnights: pure date arithmetic, no timezone involved. */
function dateMs(year: number, month: number, day: number): number {
  return new Date(0).setUTCFullYear(year, month - 1, day);
}

function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getUTCDay();
  return day === 0 || day === 6;
}

/** Gregorian Easter Sunday (Meeus/Jones/Butcher algorithm). */
function easterSundayMs(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dateMs(year, month, day);
}

function nthWeekdayMs(year: number, month: number, weekday: Weekday, nth: number): number {
  const target = WEEKDAY_INDEX[weekday];
  if (nth === -1) {
    const last = dateMs(year, month + 1, 0);
    return last - ((new Date(last).getUTCDay() - target + 7) % 7) * DAY_MS;
  }
  const first = dateMs(year, month, 1);
  const offset = (target - new Date(first).getUTCDay() + 7) % 7;
  return first + (offset + (nth - 1) * 7) * DAY_MS;
}

/** The rule's own date in a year, before weekend observance. Null when it does not occur. */
function baseDateMs(rule: HolidayRule, year: number): number | null {
  switch (rule.type) {
    case 'FIXED_DATE': {
      const ms = dateMs(year, rule.month, rule.day);
      return new Date(ms).getUTCMonth() === rule.month - 1 ? ms : null;
    }
    case 'NTH_WEEKDAY':
      return (
        nthWeekdayMs(year, rule.month, rule.weekday, rule.nth) + (rule.offsetDays ?? 0) * DAY_MS
      );
    case 'EASTER':
      return easterSundayMs(year) + rule.offsetDays * DAY_MS;
  }
}

/** Dates produced by one rule year. Observance can move a date into a neighboring year. */
function expandRuleYear(rules: readonly HolidayRule[], year: number): string[] {
  const occupied = new Set<number>();
  const toShiftForward: number[] = [];

  for (const rule of rules) {
    const ms = baseDateMs(rule, year);
    if (ms === null) {
      continue;
    }
    const observance = rule.type === 'FIXED_DATE' ? (rule.weekendObservance ?? 'NONE') : 'NONE';
    if (observance === 'NONE' || !isWeekend(ms)) {
      occupied.add(ms);
    } else if (observance === 'NEAREST_WEEKDAY') {
      occupied.add(new Date(ms).getUTCDay() === 6 ? ms - DAY_MS : ms + DAY_MS);
    } else {
      toShiftForward.push(ms);
    }
  }

  // Moved last, in date order, so substitute days never land on another holiday
  // (e.g. Christmas on a Sunday is observed on Tuesday, after Boxing Day Monday).
  for (const ms of toShiftForward.sort((a, b) => a - b)) {
    let candidate = ms;
    while (isWeekend(candidate) || occupied.has(candidate)) {
      candidate += DAY_MS;
    }
    occupied.add(candidate);
  }

  return [...occupied].map(toIsoDate);
}

export function validateHolidayRules(rules: readonly HolidayRule[]): void {
  const isIntegerIn = (value: unknown, min: number, max: number): boolean =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

  for (const rule of rules) {
    const fail = (reason: string): never => {
      throw new InvalidCalendarError(`Invalid holiday rule "${rule.name}": ${reason}`, { rule });
    };

    if (!rule.name || rule.name.trim().length === 0) {
      fail('name must be a non-empty string.');
    }
    switch (rule.type) {
      case 'FIXED_DATE':
        if (!isIntegerIn(rule.month, 1, 12)) {
          fail('month must be 1-12.');
        }
        if (!isIntegerIn(rule.day, 1, MAX_DAYS_IN_MONTH[rule.month - 1]!)) {
          fail(`day does not exist in month ${rule.month}.`);
        }
        if (
          rule.weekendObservance !== undefined &&
          !['NONE', 'NEAREST_WEEKDAY', 'NEXT_WEEKDAY'].includes(rule.weekendObservance)
        ) {
          fail('weekendObservance must be NONE, NEAREST_WEEKDAY or NEXT_WEEKDAY.');
        }
        break;
      case 'NTH_WEEKDAY':
        if (!isIntegerIn(rule.month, 1, 12)) {
          fail('month must be 1-12.');
        }
        if (!(rule.weekday in WEEKDAY_INDEX)) {
          fail('weekday must be one of MON-SUN.');
        }
        if (rule.nth !== -1 && !isIntegerIn(rule.nth, 1, 4)) {
          fail('nth must be 1-4, or -1 for the last one in the month.');
        }
        if (rule.offsetDays !== undefined && !isIntegerIn(rule.offsetDays, -60, 60)) {
          fail('offsetDays must be an integer from -60 to 60.');
        }
        break;
      case 'EASTER':
        if (!isIntegerIn(rule.offsetDays, -60, 60)) {
          fail('offsetDays must be an integer from -60 to 60.');
        }
        break;
      default:
        fail('type must be FIXED_DATE, NTH_WEEKDAY or EASTER.');
    }
  }
}

/** Returns a lookup that tells whether a local date ("YYYY-MM-DD") is a rule-based holiday. */
export function createHolidayLookup(
  rules: readonly HolidayRule[],
): (dateLocal: string) => boolean {
  if (rules.length === 0) {
    return () => false;
  }
  const byRuleYear = new Map<number, Set<string>>();
  const datesFor = (year: number): Set<string> => {
    let dates = byRuleYear.get(year);
    if (!dates) {
      dates = new Set(expandRuleYear(rules, year));
      byRuleYear.set(year, dates);
    }
    return dates;
  };

  return (dateLocal) => {
    const year = Number(dateLocal.slice(0, 4));
    // Neighboring rule years cover dates moved across New Year (e.g. Fri 2027-12-31).
    return (
      datesFor(year).has(dateLocal) ||
      datesFor(year + 1).has(dateLocal) ||
      datesFor(year - 1).has(dateLocal)
    );
  };
}
