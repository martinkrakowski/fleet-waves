/** Longest owner or repository segment accepted. */
const MAX_SEGMENT_LENGTH = 100;
const SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * One GitHub owner or repository segment that is safe to place in an API path:
 * 1 to 100 characters of letters, digits, `_`, `.` and `-`, and never `.` or `..`.
 */
export function isValidRepositorySegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_SEGMENT_LENGTH &&
    SEGMENT_PATTERN.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}
