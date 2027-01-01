/**
 * Whether the output of a lane session ends with the runner's own record of a provider rate limit. Only the last line
 * counts, and only as a record of exactly this session: a limit that was followed by work is not how the lane ended, and
 * the same words inside a model's answer or a tool result sit in a record of another type.
 */

/** `tail` is the end of the session's output. Everything that is not clearly such a record reads false. */
export function endedOnProviderRateLimit(tail: string, sessionId: string): boolean {
  // A last line without its line feed may be cut off.
  if (!tail.endsWith('\n')) {
    return false;
  }
  const lines = tail.trimEnd().split('\n');
  const last = recordOf(parsed(lines[lines.length - 1] ?? ''));
  const error = recordOf(last?.['error']);
  return (
    last?.['type'] === 'error' &&
    last['sessionID'] === sessionId &&
    error?.['type'] === 'provider.rate-limit' &&
    error['status'] === 429
  );
}

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}
