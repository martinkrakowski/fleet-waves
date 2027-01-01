/**
 * The summary that a turbo command prints at the end of its output:
 *
 * ```text
 * Cached:    10 cached, 12 total
 * ```
 *
 * The gate record keeps the count in the stored detail text; no decision reads it. The text is
 * plain command output, not JSON: it is decoded once here and never parsed again. Output lines of
 * a task start with `<package>:<task>:` and never match, and only the end of the output is read,
 * so a task's own summary line earlier in the output cannot be confused with turbo's.
 */

/** The count of tasks a turbo command took from the cache. */
export interface TurboCacheCount {
  readonly cached: number;
  readonly total: number;
}

/** Only the last 8 KiB of the UTF-8 output is parsed; a summary before it gives no count. */
const SUMMARY_WINDOW_BYTES = 8 * 1024;

const OUTPUT_ENCODER = new TextEncoder();
const OUTPUT_DECODER = new TextDecoder();

/** The tail of the output whose UTF-8 encoding fits in the window. */
function outputWindow(stdout: string): string {
  const bytes = OUTPUT_ENCODER.encode(stdout);
  if (bytes.byteLength <= SUMMARY_WINDOW_BYTES) {
    return stdout;
  }
  return OUTPUT_DECODER.decode(bytes.subarray(bytes.byteLength - SUMMARY_WINDOW_BYTES));
}

/** ANSI colour codes are removed before the lines are matched. */
const ANSI_CODES = new RegExp(String.fromCharCode(27) + '\\[[0-?]*[ -/]*[@-~]', 'g');

/** One exact summary line. `Cached:` then the counts, nothing else on the line. */
const SUMMARY_LINE = /^\s*Cached:\s+(\d+) cached, (\d+) total\s*$/;

/**
 * The cache count in the last summary turbo printed, or `undefined` when the text holds no exactly
 * one summary line or numbers that cannot be right (more cached than total, or beyond the safe
 * integer range). Never throws.
 */
export function turboCacheCount(stdout: string): TurboCacheCount | undefined {
  const text = outputWindow(stdout).replace(ANSI_CODES, '');
  let match: RegExpMatchArray | null = null;
  for (const line of text.split('\n')) {
    const found = line.match(SUMMARY_LINE);
    if (found === null) continue;
    if (match !== null) {
      return undefined;
    }
    match = found;
  }
  if (match === null) {
    return undefined;
  }
  const cached = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(cached) || !Number.isSafeInteger(total) || cached > total) {
    return undefined;
  }
  return { cached, total };
}
