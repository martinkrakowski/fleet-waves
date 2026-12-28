/**
 * What one check of the agy lane host's guard is allowed to leave behind: the
 * exit code, how long it took, where it ran, whether it ran before or after
 * the lane, and which checks failed as closed codes. Guard output is read here
 * once to pick the codes and never kept: no path, hash, process or other text
 * of it reaches a record. Pure, no I/O.
 */

import { isCalendarDateTime, readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';

export const AGY_GUARD_CALL_POINTS = ['before-run', 'after-run'] as const;
export type AgyGuardCallPoint = (typeof AGY_GUARD_CALL_POINTS)[number];

/**
 * `changed` only when the guard itself says a pin differs; `failed` when it
 * did not pass for any other reason. Neither is clean and neither is retried.
 */
export const AGY_GUARD_OUTCOMES = ['clean', 'busy', 'changed', 'failed', 'unavailable'] as const;
export type AgyGuardOutcome = (typeof AGY_GUARD_OUTCOMES)[number];

/** The first text of the line the host guard writes for each failed check, in the order records list them. */
const GUARD_LINES: readonly (readonly [code: string, line: RegExp])[] = [
  ['pins-changed', /^HASHES DIFFER:/],
  ['settings-rule', /^\S+ BREAKS THE RULE \(/],
  ['process-left', /^\S+ PROCESS LEFT \(/],
  ['updater-leftovers', /^\d+ bin\.bak\.\* entries in /],
  ['install-dir', /^ {2}FAIL {2}\S+ inside \S+ is /],
  ['stat-failed', /^ {2}FAIL {2}could not stat /],
  ['hashes-unreadable', /^STOP: could not read the hashes inside /],
  ['no-baseline', /^STOP: no \S+: run --harden first/],
  ['processes-unreadable', /^STOP: could not list \S+ processes inside /],
  ['scan-failed', /^STOP: could not scan /],
];

export const AGY_GUARD_CHECK_CODES = [
  'pins-changed', 'settings-rule', 'process-left', 'updater-leftovers', 'install-dir', 'stat-failed',
  'hashes-unreadable', 'no-baseline', 'processes-unreadable', 'scan-failed',
  // Any other `STOP:` line: the guard refused its own set-up before it checked anything.
  'guard-setup',
  // A failing exit whose text names no known check, or holds a failure line that names none.
  'unclassified',
  // The check gave no verdict: ssh failed, no exit status came back, or it was never started.
  'ssh-failed', 'no-exit-status', 'not-run',
] as const;
export type AgyGuardCheckCode = (typeof AGY_GUARD_CHECK_CODES)[number];

/** The longest duration a record may hold, one day: far past any real check, and always a valid end instant. */
export const AGY_GUARD_DURATION_MS_MAX = 86_400_000;

/** What one completed check measured. */
export interface AgyGuardEvidence {
  readonly checkedAtIso: string;
  readonly durationMs: number;
  /** The guard's exit code; null when none came back. */
  readonly exitCode: number | null;
  /** The failed checks, each once and in the fixed order; empty when none failed. */
  readonly checks: readonly AgyGuardCheckCode[];
}

/** One check as a dispatch records it. */
export interface AgyGuardCheckRecord extends AgyGuardEvidence {
  readonly callPoint: AgyGuardCallPoint;
  readonly outcome: AgyGuardOutcome;
  /** The installation's name of the lane host the check guards, added by the dispatch; null when it has none. */
  readonly hostName: string | null;
}

/** The record of one check from what the guard port answered; null when the answer carries no evidence. */
export function agyGuardCheckRecord(
  callPoint: AgyGuardCallPoint,
  answer: { readonly outcome: 'clean' | 'busy' | 'changed' | 'unavailable'; readonly evidence?: AgyGuardEvidence },
): AgyGuardCheckRecord | null {
  const { outcome, evidence } = answer;
  if (evidence === undefined) return null;
  const pinsHold = outcome === 'changed' && !evidence.checks.includes('pins-changed');
  return { ...evidence, callPoint, outcome: pinsHold ? 'failed' : outcome, hostName: null };
}

/** The guard writes a few lines and a short listing; no more than this much of its text is read. */
const GUARD_TEXT_MAX = 65_536;

/** How the guard indents the listings under a failure line (changed files, left processes). */
const GUARD_DETAIL_INDENT = '    ';

/**
 * The failed checks named in the text a failing guard wrote to standard error. `unclassified` when it names
 * none, and beside the named ones when any other line is not a listing, or the text is too long to read whole.
 */
export function agyGuardFailedChecks(text: string): readonly AgyGuardCheckCode[] {
  const found = new Set<string>();
  for (const line of text.slice(0, GUARD_TEXT_MAX).split('\n')) {
    const known = GUARD_LINES.find(([, pattern]) => pattern.test(line));
    if (known !== undefined) {
      found.add(known[0]);
    } else if (line.startsWith('STOP: ')) {
      found.add('guard-setup');
    } else if (line.trim() !== '' && !line.startsWith(GUARD_DETAIL_INDENT)) {
      found.add('unclassified');
    }
  }
  if (text.length > GUARD_TEXT_MAX) found.add('unclassified');
  return found.size === 0 ? ['unclassified'] : AGY_GUARD_CHECK_CODES.filter((code) => found.has(code));
}

/** A dispatch checks before and after its run, so a stored list is never longer than this. */
export const AGY_GUARD_CHECKS_MAX = 8;
const RECORD_KEYS = ['callPoint', 'outcome', 'hostName', 'checkedAtIso', 'durationMs', 'exitCode', 'checks'] as const;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isMember<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function isIntegerIn(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function readRecord(value: unknown): AgyGuardCheckRecord | null {
  const read = readExactPlainRecord(value, RECORD_KEYS);
  const listed = read === null ? null : readBoundedDenseArray(read.checks, AGY_GUARD_CHECK_CODES.length);
  if (read === null || listed === null) return null;
  const { callPoint, outcome, hostName, checkedAtIso, durationMs, exitCode } = read;
  const checks = listed.array;
  if (
    !isMember(AGY_GUARD_CALL_POINTS, callPoint) ||
    !isMember(AGY_GUARD_OUTCOMES, outcome) ||
    !(hostName === null || (typeof hostName === 'string' && HOST_NAME.test(hostName))) ||
    !(typeof checkedAtIso === 'string' && UTC_INSTANT.test(checkedAtIso) && isCalendarDateTime(checkedAtIso)) ||
    !isIntegerIn(durationMs, AGY_GUARD_DURATION_MS_MAX) ||
    !(exitCode === null || isIntegerIn(exitCode, 255)) ||
    !checks.every((code) => isMember(AGY_GUARD_CHECK_CODES, code)) ||
    new Set(checks).size !== checks.length
  ) {
    return null;
  }
  return { callPoint, outcome, hostName, checkedAtIso, durationMs, exitCode, checks: checks as AgyGuardCheckCode[] };
}

/**
 * The guard checks of a list as fresh records, or null when the value is not a short plain list or any one
 * entry is outside the declared shape. For a boundary that refuses a bad text whole; an empty list is valid.
 */
export function readEveryAgyGuardCheck(value: unknown): readonly AgyGuardCheckRecord[] | null {
  try {
    const records = readBoundedDenseArray(value, AGY_GUARD_CHECKS_MAX)?.array.map(readRecord) ?? null;
    return records !== null && records.every((record) => record !== null) ? records : null;
  } catch {
    return null;
  }
}

/**
 * The guard checks of a stored or returned list as fresh records. An entry
 * outside the declared shape is dropped; a list with none left, or anything
 * but a short plain list, reads as absent, so it never makes the record that
 * holds it unreadable.
 */
export function readAgyGuardChecks(value: unknown): readonly AgyGuardCheckRecord[] | undefined {
  try {
    const entries = readBoundedDenseArray(value, AGY_GUARD_CHECKS_MAX)?.array ?? [];
    const records = entries.map(readRecord).filter((record) => record !== null);
    return records.length === 0 ? undefined : records;
  } catch {
    return undefined;
  }
}

/** `exit 1; process-left`: the exit code and the failed checks, for a refusal reason or a notice. */
export function agyGuardCheckText(evidence: Pick<AgyGuardEvidence, 'exitCode' | 'checks'>): string {
  const exit = evidence.exitCode === null ? 'no exit status' : `exit ${evidence.exitCode}`;
  return evidence.checks.length === 0 ? exit : `${exit}; ${evidence.checks.join('+')}`;
}
