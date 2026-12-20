/**
 * Strict ISO-8601 instant parsing with an explicit zone and calendar-date check,
 * shared across installation validation and domain seat-availability checks.
 */

const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses `value` as a zoned ISO-8601 instant and returns epoch milliseconds, or `null`
 * when `value` is not a string, lacks a time/zone, has an invalid offset, or names an
 * impossible calendar date (e.g. `2027-02-30`).
 */
export function parseIsoInstantMs(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_INSTANT_PATTERN.test(value)) {
    return null;
  }
  const offsetMatch = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (offsetMatch !== null) {
    const hours = Number(offsetMatch[2]);
    const minutes = Number(offsetMatch[3]);
    if (hours > 23 || minutes > 59) {
      return null;
    }
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return null;
  }
  const day = value.slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight) || !new Date(midnight).toISOString().startsWith(day)) {
    return null;
  }
  return parsed;
}
