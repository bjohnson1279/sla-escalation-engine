import { DateTime } from 'luxon';
import { InvalidTimestampError } from './errors.js';

/**
 * Requires full ISO-8601 date-time with explicit UTC designator ("Z") or numeric offset ("±HH:MM").
 * Offset-less strings such as "2025-03-10T14:00:00" are strictly rejected.
 */
const EXPLICIT_ISO_UTC_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseUtcIsoTimestamp(raw: string): DateTime {
  if (typeof raw !== 'string' || !EXPLICIT_ISO_UTC_REGEX.test(raw)) {
    throw new InvalidTimestampError(
      String(raw),
      'Timestamp must be an explicit ISO-8601 date-time with "Z" or "±HH:MM" offset (offset-less strings are rejected).',
    );
  }

  const parsed = DateTime.fromISO(raw, { setZone: true });
  if (!parsed.isValid) {
    throw new InvalidTimestampError(raw, parsed.invalidExplanation ?? 'Unparseable ISO-8601 date.');
  }

  return parsed.toUTC();
}

export function formatUtcIso(dt: DateTime): string {
  const iso = dt.toUTC().toISO({ includeOffset: true });
  if (!iso) {
    throw new InvalidTimestampError(String(dt), 'Failed to format DateTime as UTC ISO-8601.');
  }
  return iso;
}
