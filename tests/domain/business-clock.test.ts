import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { BusinessClock } from '../../src/domain/business-clock.js';
import { InvalidCalendarError } from '../../src/domain/errors.js';
import { US_EASTERN_STANDARD_CALENDAR } from '../../src/domain/default-policies.js';
import type { BusinessCalendar } from '../../src/domain/types.js';

describe('BusinessClock', () => {
  it('computes exact business minutes within a single business day', () => {
    // Mon 2025-03-10 is EDT (UTC-4). 09:30 EDT = 13:30Z, 12:00 EDT = 16:00Z -> 150 min
    const start = DateTime.fromISO('2025-03-10T13:30:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-03-10T16:00:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, US_EASTERN_STANDARD_CALENDAR);

    expect(calc.businessMinutes).toBe(150);
    expect(calc.rolledOverFromAfterHours).toBe(false);
    expect(calc.holidayDatesSkipped).toEqual([]);
  });

  it('rolls after-hours weekday ticket creation cleanly to the next business-window open', () => {
    // Mon 2025-03-10 18:30 EDT = 22:30Z (after 17:00 close)
    // Tue 2025-03-11 10:15 EDT = 14:15Z -> 75 min elapsed starting from Tue 09:00 EDT (13:00Z)
    const start = DateTime.fromISO('2025-03-10T22:30:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-03-11T14:15:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, US_EASTERN_STANDARD_CALENDAR);

    expect(calc.businessMinutes).toBe(75);
    expect(calc.rolledOverFromAfterHours).toBe(true);
    expect(calc.effectiveStartUtc).toBe('2025-03-11T13:00:00.000Z');
  });

  it('rolls weekend ticket creation cleanly to Monday 09:00 local open', () => {
    // Sat 2025-03-15 15:00Z -> Mon 2025-03-17 10:30 EDT (14:30Z) -> 90 business minutes
    const start = DateTime.fromISO('2025-03-15T15:00:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-03-17T14:30:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, US_EASTERN_STANDARD_CALENDAR);

    expect(calc.businessMinutes).toBe(90);
    expect(calc.rolledOverFromAfterHours).toBe(true);
    expect(calc.effectiveStartUtc).toBe('2025-03-17T13:00:00.000Z');
  });

  it('skips multi-day holidays and blackout dates and reports them', () => {
    // US Thanksgiving 2025: Thu 2025-11-27 & Fri 2025-11-28 are holidays (EST = UTC-5)
    // Wed 2025-11-26 16:00 EST (21:00Z) -> Mon 2025-12-01 10:00 EST (15:00Z)
    // Wed 16:00-17:00 = 60 min; Thu/Fri skipped (holiday); Sat/Sun closed; Mon 09:00-10:00 = 60 min => 120 min
    const start = DateTime.fromISO('2025-11-26T21:00:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-12-01T15:00:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, US_EASTERN_STANDARD_CALENDAR);

    expect(calc.businessMinutes).toBe(120);
    expect(calc.holidayDatesSkipped).toEqual(['2025-11-27', '2025-11-28']);
  });

  it('handles DST spring-forward accurately in America/New_York (23-hour day)', () => {
    // 2025-03-09 in America/New_York springs forward at 02:00 EST -> 03:00 EDT
    const dstCalendar: BusinessCalendar = {
      id: 'ny-24x7',
      name: 'NY 24x7',
      timezone: 'America/New_York',
      weeklyWindows: {
        SUN: [{ start: '00:00', end: '06:00' }],
      },
      holidays: [],
    };
    // 2025-03-09 00:00 EST = 05:00Z, 2025-03-09 06:00 EDT = 10:00Z -> real elapsed time is 5h = 300 min
    const start = DateTime.fromISO('2025-03-09T05:00:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-03-09T10:00:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, dstCalendar);
    expect(calc.businessMinutes).toBe(300);
  });

  it('handles DST fall-back accurately in America/New_York (25-hour day)', () => {
    // 2025-11-02 in America/New_York falls back at 02:00 EDT -> 01:00 EST
    const dstCalendar: BusinessCalendar = {
      id: 'ny-24x7',
      name: 'NY 24x7',
      timezone: 'America/New_York',
      weeklyWindows: {
        SUN: [{ start: '00:00', end: '06:00' }],
      },
      holidays: [],
    };
    // 2025-11-02 00:00 EDT = 04:00Z, 2025-11-02 06:00 EST = 11:00Z -> real elapsed time is 7h = 420 min
    const start = DateTime.fromISO('2025-11-02T04:00:00Z', { zone: 'utc' });
    const end = DateTime.fromISO('2025-11-02T11:00:00Z', { zone: 'utc' });

    const calc = BusinessClock.calculateBusinessMinutes(start, end, dstCalendar);
    expect(calc.businessMinutes).toBe(420);
  });

  it('handles DST transitions across Europe/London business windows', () => {
    // Fri 2025-03-28 (GMT, UTC+0) 16:30 -> Mon 2025-03-31 (BST, UTC+1) 09:30
    // London calendar 08:30-17:30: Fri 16:30-17:30 = 60 min; Mon 08:30-09:30 = 60 min => 120 min
    const londonCalendar: BusinessCalendar = {
      id: 'london-test',
      name: 'London Test',
      timezone: 'Europe/London',
      weeklyWindows: {
        FRI: [{ start: '08:30', end: '17:30' }],
        MON: [{ start: '08:30', end: '17:30' }],
      },
      holidays: [],
    };
    const start = DateTime.fromISO('2025-03-28T16:30:00Z', { zone: 'utc' }); // 16:30 GMT
    const end = DateTime.fromISO('2025-03-31T08:30:00Z', { zone: 'utc' }); // 09:30 BST

    const calc = BusinessClock.calculateBusinessMinutes(start, end, londonCalendar);
    expect(calc.businessMinutes).toBe(120);
  });

  it('rejects invalid IANA timezones and invalid window ranges', () => {
    const badTz: BusinessCalendar = {
      ...US_EASTERN_STANDARD_CALENDAR,
      timezone: 'Mars/Olympus_Mons',
    };
    expect(() => BusinessClock.validateCalendar(badTz)).toThrow(InvalidCalendarError);

    const badWindow: BusinessCalendar = {
      ...US_EASTERN_STANDARD_CALENDAR,
      weeklyWindows: { MON: [{ start: '17:00', end: '09:00' }] },
    };
    expect(() => BusinessClock.validateCalendar(badWindow)).toThrow(InvalidCalendarError);
  });

  it('finds exact threshold trigger UTC timestamp across active intervals and day boundaries', () => {
    // Mon 2025-03-10 16:00 EDT (20:00Z) -> 60 min on Mon, then Tue 2025-03-11 09:00 EDT (13:00Z)
    // Threshold = 90 business minutes -> triggers at Tue 09:30 EDT = 2025-03-11T13:30:00.000Z
    const triggeredAt = BusinessClock.findThresholdTriggerUtc(
      [{ startUtc: '2025-03-10T20:00:00.000Z', endUtc: '2025-03-11T16:00:00.000Z' }],
      90,
      US_EASTERN_STANDARD_CALENDAR,
    );

    expect(triggeredAt).toBe('2025-03-11T13:30:00.000Z');
  });
});
