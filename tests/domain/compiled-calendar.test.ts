import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { BusinessClock, type BusinessCalendar } from '../../src/index.js';

const allDay = [{ start: '00:00', end: '24:00' }];
const calendarIn = (timezone: string, windows = allDay): BusinessCalendar => ({
  id: 'c',
  name: 'c',
  timezone,
  weeklyWindows: { MON: windows, TUE: windows, WED: windows, THU: windows, FRI: windows, SAT: windows, SUN: windows },
  holidays: [],
});

describe('CompiledCalendar', () => {
  // Includes zones with midnight DST changes, 30-minute shifts, a skipped date and extreme offsets.
  it.each([
    'America/New_York',
    'America/Santiago',
    'Africa/Cairo',
    'Asia/Beirut',
    'Australia/Lord_Howe',
    'Pacific/Apia',
    'Pacific/Kiritimati',
    'Pacific/Pago_Pago',
  ])('matches Luxon day by day in %s', (timezone) => {
    const windows = [
      { start: '00:00', end: '01:30' },
      { start: '09:00', end: '24:00' },
    ];
    const compiled = BusinessClock.compileCalendar(calendarIn(timezone, windows));
    for (const year of [2011, 2024, 2026]) {
      const start = DateTime.fromObject({ year, month: 1, day: 1 }, { zone: timezone });
      const end = start.plus({ years: 1 });
      const days = [...compiled.daysBetween(start.toMillis(), end.toMillis())];
      let cursor = start;
      for (const day of days) {
        const next = cursor.plus({ days: 1 }).startOf('day');
        expect([day.startMs, day.endMs]).toEqual([cursor.toMillis(), next.toMillis()]);
        expect(day.windows).toEqual([
          { startMs: cursor.toMillis(), endMs: cursor.set({ hour: 1, minute: 30 }).toMillis() },
          { startMs: cursor.set({ hour: 9, minute: 0 }).toMillis(), endMs: next.toMillis() },
        ]);
        cursor = next;
      }
      expect(cursor.toMillis()).toBe(end.toMillis());
    }
  });
});
