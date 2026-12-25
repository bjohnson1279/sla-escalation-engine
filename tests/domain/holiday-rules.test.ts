import { describe, expect, it } from 'vitest';
import {
  BusinessClock,
  InvalidCalendarError,
  SlaPolicyConfigSchema,
  STANDARD_US_BUSINESS_POLICY,
  UK_LONDON_BUSINESS_CALENDAR,
  US_EASTERN_STANDARD_CALENDAR,
  evaluateSla,
  parseUtcIsoTimestamp,
  type BusinessCalendar,
} from '../../src/index.js';

/** Weekday closures the engine reports for a whole calendar year. */
function closuresIn(year: number, calendar: BusinessCalendar): string[] {
  return BusinessClock.calculateBusinessMinutes(
    parseUtcIsoTimestamp(`${year}-01-01T12:00:00Z`),
    parseUtcIsoTimestamp(`${year}-12-31T12:00:00Z`),
    calendar,
  ).holidayDatesSkipped;
}

function minutesOn(date: string, calendar: BusinessCalendar): number {
  return BusinessClock.calculateBusinessMinutes(
    parseUtcIsoTimestamp(`${date}T05:00:00Z`),
    parseUtcIsoTimestamp(`${date}T23:59:00Z`),
    calendar,
  ).businessMinutes;
}

describe('built-in holiday calendars', () => {
  it.each([
    [2025, ['01-01', '01-20', '05-26', '07-04', '09-01', '11-27', '11-28', '12-25']],
    [2026, ['01-01', '01-19', '05-25', '07-03', '09-07', '11-26', '11-27', '12-25']],
    // July 4 is a Sunday and Christmas a Saturday; New Year's Day 2028 is observed on Dec 31.
    [2027, ['01-01', '01-18', '05-31', '07-05', '09-06', '11-25', '11-26', '12-24', '12-31']],
  ])('US holidays in %i', (year, expected) => {
    expect(closuresIn(year, US_EASTERN_STANDARD_CALENDAR)).toEqual(
      expected.map((d) => `${year}-${d}`),
    );
  });

  it.each([
    [2025, ['01-01', '04-18', '04-21', '05-05', '05-26', '08-25', '12-25', '12-26']],
    [2026, ['01-01', '04-03', '04-06', '05-04', '05-25', '08-31', '12-25', '12-28']],
    [2027, ['01-01', '03-26', '03-29', '05-03', '05-31', '08-30', '12-27', '12-28']],
    [2028, ['01-03', '04-14', '04-17', '05-01', '05-29', '08-28', '12-25', '12-26']],
    // Christmas is a Sunday, so its substitute goes after Boxing Day.
    [2033, ['01-03', '04-15', '04-18', '05-02', '05-30', '08-29', '12-26', '12-27']],
  ])('England and Wales bank holidays in %i, including substitute days', (year, expected) => {
    expect(closuresIn(year, UK_LONDON_BUSINESS_CALENDAR)).toEqual(
      expected.map((d) => `${year}-${d}`),
    );
  });

  it('does not run the UK clock on Christmas Day 2026', () => {
    const result = evaluateSla(
      {
        ticketId: 'UK-1',
        asOfUtc: '2026-12-25T16:00:00Z',
        events: [{ eventKey: 'e1', type: 'OPENED', timestamp: '2026-12-25T09:00:00Z' }],
      },
      'eu-london-business',
    );
    expect(result.slaStatus).toBe('ON_TRACK');
    expect(result.firstResponseElapsedBusinessMinutes).toBe(0);
    // Boxing Day is a Saturday, so Monday Dec 28 is the substitute and Tuesday is the next workday.
    expect(result.nextMilestone?.dueAtUtc).toBe('2026-12-29T10:00:00.000Z');
  });
});

describe('specialHours', () => {
  const calendar: BusinessCalendar = {
    ...US_EASTERN_STANDARD_CALENDAR,
    specialHours: [
      { date: '2026-12-24', windows: [{ start: '09:00', end: '12:00' }] },
      { date: '2026-11-27', windows: [{ start: '10:00', end: '14:00' }] },
      { date: '2026-12-26', windows: [{ start: '10:00', end: '11:00' }] },
    ],
  };

  it('replaces normal hours, opens a rule-based holiday, and opens a weekend date', () => {
    expect(minutesOn('2026-12-23', calendar)).toBe(480);
    expect(minutesOn('2026-12-24', calendar)).toBe(180);
    expect(minutesOn('2026-11-27', calendar)).toBe(240);
    expect(minutesOn('2026-12-26', calendar)).toBe(60);
  });

  it.each<[string, Partial<BusinessCalendar>]>([
    ['closed date', { holidays: ['2026-12-24'] }],
    ['duplicate date', { specialHours: [calendar.specialHours![0]!, calendar.specialHours![0]!] }],
    ['no windows', { specialHours: [{ date: '2026-12-24', windows: [] }] }],
    ['impossible date', { specialHours: [{ date: '2026-02-30', windows: [{ start: '09:00', end: '10:00' }] }] }],
    ['reversed window', { specialHours: [{ date: '2026-12-24', windows: [{ start: '12:00', end: '09:00' }] }] }],
  ])('rejects %s', (_label, override) => {
    expect(() => BusinessClock.validateCalendar({ ...calendar, ...override })).toThrow(
      InvalidCalendarError,
    );
  });
});

describe('holiday rule validation', () => {
  const withRule = (rule: unknown): BusinessCalendar => ({
    ...US_EASTERN_STANDARD_CALENDAR,
    holidayRules: [rule as never],
  });

  it.each([
    { type: 'FIXED_DATE', name: 'x', month: 13, day: 1 },
    { type: 'FIXED_DATE', name: 'x', month: 4, day: 31 },
    { type: 'NTH_WEEKDAY', name: 'x', month: 1, weekday: 'MON', nth: 5 },
    { type: 'NTH_WEEKDAY', name: 'x', month: 1, weekday: 'FUNDAY', nth: 1 },
    { type: 'EASTER', name: 'x', offsetDays: 1.5 },
    { type: 'LUNAR', name: 'x' },
  ])('rejects $type rule $month/$day/$nth', (rule) => {
    expect(() => BusinessClock.validateCalendar(withRule(rule))).toThrow(InvalidCalendarError);
  });

  it('applies a Feb 29 rule in leap years only', () => {
    const calendar = withRule({ type: 'FIXED_DATE', name: 'Leap day', month: 2, day: 29 });
    expect(closuresIn(2028, calendar)).toEqual(['2028-02-29']);
    expect(closuresIn(2027, calendar)).toEqual([]);
  });

  it('keeps rules and special hours through the request schema and rejects unknown rule keys', () => {
    const policy = {
      ...STANDARD_US_BUSINESS_POLICY,
      calendar: {
        ...US_EASTERN_STANDARD_CALENDAR,
        specialHours: [{ date: '2026-12-24', windows: [{ start: '09:00', end: '12:00' }] }],
      },
    };
    expect(SlaPolicyConfigSchema.parse(policy)).toEqual(policy);
    const typo = withRule({ type: 'EASTER', name: 'x', offsetDays: 1, offset: 2 });
    expect(SlaPolicyConfigSchema.safeParse({ ...policy, calendar: typo }).success).toBe(false);
  });
});
