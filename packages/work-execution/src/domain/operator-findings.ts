/**
 * EXTFIND-1: the pure validation half of operator-supplied review findings.
 *
 * The operator's file is untrusted text. Its size is checked before it is
 * parsed; its parsed value is snapshotted once and every later read is of that
 * frozen copy. A refusal is a fixed reason and never carries the file text.
 * The admission rule is pure as well: it accepts only the two review states
 * where a failed review is still a verdict the conductor can consume.
 *
 * Both entry points take the caller's trusted Proxy detector as a required
 * argument with no default. The domain may not import `node:util`, so it
 * cannot detect a Proxy on its own; a detector that never reports one would
 * let a Proxy around a valid record be snapshotted and admitted. A call
 * without a usable detector is refused before any untrusted value is decoded.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { containsAnySecretPattern, pureSha256Hex } from './held-work-order.js';
import { LANE_RUN_MAX_ROUND } from './lane-run-records.js';

export const MAX_OPERATOR_FINDINGS_FILE_CHARS = 262_144 as const;
export const MAX_OPERATOR_FINDINGS_COUNT = 20 as const;
export const MAX_OPERATOR_FINDING_FILE_CHARS = 512 as const;
export const MAX_OPERATOR_FINDING_TEXT_CHARS = 2_000 as const;
export const MAX_OPERATOR_FINDING_LINE = 10_000_000 as const;

const OPERATOR_FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;
export type OperatorFindingSeverity = (typeof OPERATOR_FINDING_SEVERITIES)[number];

/** The work-execution mirror of the evidence context's `ReviewFindingRecord`. */
export interface OperatorFindingRecord {
  readonly findingId: string;
  readonly severity: OperatorFindingSeverity;
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly state: 'open';
  readonly dispositionReason: null;
  readonly dispositionEvidenceRef: null;
}

export type OperatorFindingsParseRefusalReason =
  | 'file-too-large'
  | 'invalid-input'
  | 'invalid-json'
  | 'too-many-findings'
  | 'duplicate-finding'
  | 'secret-shaped';

export type OperatorFindingsRefusal = {
  readonly ok: false;
  readonly reason: OperatorFindingsParseRefusalReason;
};

export type OperatorFindingsParseResult =
  | {
      readonly ok: true;
      readonly findings: readonly OperatorFindingRecord[];
      readonly digest: string;
    }
  | OperatorFindingsRefusal;

export interface OperatorFindingsAdmissionInput {
  readonly runState: string;
  readonly currentHead12: string;
  readonly givenHead12: string;
  readonly round: number;
  readonly maxRound: number;
  readonly reviewInFlight: boolean;
}

export type OperatorFindingsAdmissionRefusalReason =
  | 'state-not-accepted'
  | 'head-moved'
  | 'rounds-exhausted'
  | 'review-in-flight';

export type OperatorFindingsAdmissionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: OperatorFindingsAdmissionRefusalReason;
    };

const OPERATOR_FINDINGS_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 4,
  maxArrayLength: MAX_OPERATOR_FINDINGS_COUNT,
  maxNodes: 128,
  maxStringLength: MAX_OPERATOR_FINDINGS_FILE_CHARS,
});

const OPERATOR_ADMISSION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 6,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: 32,
});

const ROOT_KEYS = ['findings'] as const;
const FINDING_KEYS = ['severity', 'file', 'line', 'text'] as const;
const ADMISSION_KEYS = [
  'runState',
  'currentHead12',
  'givenHead12',
  'round',
  'maxRound',
  'reviewInFlight',
] as const;

const OPERATOR_FILE_PATTERN = /^[A-Za-z0-9_./-]+$/;
const HEAD12_PATTERN = /^[0-9a-f]{12}$/;

/**
 * This module is the one bounded reader for the operator's JSON format. It
 * uses the platform parser and immediately snapshots the result; the typed
 * facade keeps that one decode local to this format.
 */
const JSON_PARSER: { readonly parse: (text: string) => unknown } = JSON;

const INVALID_INPUT: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'invalid-input',
});
const INVALID_JSON: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'invalid-json',
});
const FILE_TOO_LARGE: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'file-too-large',
});
const TOO_MANY_FINDINGS: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'too-many-findings',
});
const DUPLICATE_FINDING: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'duplicate-finding',
});
const SECRET_SHAPED: OperatorFindingsRefusal = Object.freeze({
  ok: false,
  reason: 'secret-shaped',
});

const STATE_NOT_ACCEPTED: OperatorFindingsAdmissionResult = Object.freeze({
  ok: false,
  reason: 'state-not-accepted',
});
const HEAD_MOVED: OperatorFindingsAdmissionResult = Object.freeze({
  ok: false,
  reason: 'head-moved',
});
const ROUNDS_EXHAUSTED: OperatorFindingsAdmissionResult = Object.freeze({
  ok: false,
  reason: 'rounds-exhausted',
});
const REVIEW_IN_FLIGHT: OperatorFindingsAdmissionResult = Object.freeze({
  ok: false,
  reason: 'review-in-flight',
});
const ADMITTED: OperatorFindingsAdmissionResult = Object.freeze({ ok: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a value can serve as the trusted Proxy detector. A missing or
 * non-function detector is a malformed call: it is refused before any input
 * is read, because no input can be trusted without a detector behind it.
 */
function isDetector(value: unknown): value is IsProxy {
  return typeof value === 'function';
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isSeverity(value: unknown): value is OperatorFindingSeverity {
  return typeof value === 'string' && (OPERATOR_FINDING_SEVERITIES as readonly string[]).includes(value);
}

function isFile(value: unknown): value is string | null {
  if (value === null) {
    return true;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_OPERATOR_FINDING_FILE_CHARS) {
    return false;
  }
  if (value.startsWith('/') || !OPERATOR_FILE_PATTERN.test(value)) {
    return false;
  }
  return !value.split('/').includes('..');
}

function isLine(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= MAX_OPERATOR_FINDING_LINE)
  );
}

/** True for a Unicode C0 or C1 control character. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      return true;
    }
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_OPERATOR_FINDING_TEXT_CHARS &&
    !hasControlCharacter(value)
  );
}

function findingIdOf(file: string | null, line: number | null, text: string): string {
  return `op-${pureSha256Hex(`${file}|${line}|${text}`).slice(0, 12)}`;
}

/** The snapshot refusal as the parser's fixed refusal; an over-count list is distinct. */
function snapshotRefusal(
  reason: string,
  path: string | null,
): OperatorFindingsRefusal {
  if (reason === 'too-many-items' && path === 'findings') {
    return TOO_MANY_FINDINGS;
  }
  return INVALID_INPUT;
}

type ParsedFinding =
  | { readonly ok: true; readonly value: OperatorFindingRecord }
  | { readonly ok: false; readonly reason: OperatorFindingsParseRefusalReason };

type ParsedFindings =
  | { readonly ok: true; readonly findings: readonly OperatorFindingRecord[] }
  | { readonly ok: false; readonly reason: OperatorFindingsParseRefusalReason };

function parseFinding(
  value: unknown,
  ids: Set<string>,
): ParsedFinding {
  if (!isRecord(value) || !hasExactKeys(value, FINDING_KEYS)) {
    return INVALID_INPUT;
  }
  const severity = value['severity'];
  const file = value['file'];
  const line = value['line'];
  const text = value['text'];
  if (!isSeverity(severity) || !isFile(file) || !isLine(line) || !isText(text)) {
    return INVALID_INPUT;
  }
  if (containsAnySecretPattern(text) || (file !== null && containsAnySecretPattern(file))) {
    return SECRET_SHAPED;
  }
  const findingId = findingIdOf(file, line, text);
  if (ids.has(findingId)) {
    return DUPLICATE_FINDING;
  }
  ids.add(findingId);
  return {
    ok: true,
    value: Object.freeze({
      findingId,
      severity,
      summary: text,
      filePath: file,
      line,
      state: 'open',
      dispositionReason: null,
      dispositionEvidenceRef: null,
    }),
  };
}

function parseFindings(value: readonly unknown[]): ParsedFindings {
  const findings: OperatorFindingRecord[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    const parsed = parseFinding(entry, ids);
    if (!parsed.ok) {
      return parsed;
    }
    findings.push(parsed.value);
  }
  return Object.freeze({
    ok: true,
    findings: Object.freeze(findings),
  });
}

/**
 * Parse and validate one operator findings file.
 *
 * The file is at most `MAX_OPERATOR_FINDINGS_FILE_CHARS` characters; that
 * check happens before JSON parsing. The parsed value is snapshotted exactly
 * once with the bounds of this format. Every finding has exactly the four
 * declared keys and is rebuilt into the work-execution mirror of a review
 * finding; no caller-owned object escapes. A finding id is `op-` followed by
 * the first 12 hex characters of the SHA-256 of `file|line|text`.
 *
 * Every failure is a fixed refusal. In particular, a secret-shaped finding is
 * refused as a whole and is never redacted, echoed, or stored.
 *
 * `isProxy` is the caller's trusted Proxy detector (production:
 * `types.isProxy` from `node:util`), required with no default; a call
 * without a usable detector is refused before the file is parsed.
 */
export function parseOperatorFindings(text: unknown, isProxy: IsProxy): OperatorFindingsParseResult {
  if (typeof text !== 'string') {
    return INVALID_INPUT;
  }
  if (text.length > MAX_OPERATOR_FINDINGS_FILE_CHARS) {
    return FILE_TOO_LARGE;
  }
  if (!isDetector(isProxy)) {
    return INVALID_INPUT;
  }

  let parsed: unknown;
  try {
    parsed = JSON_PARSER.parse(text);
  } catch {
    return INVALID_JSON;
  }

  const snapshot = snapshotPlainData(parsed, isProxy, OPERATOR_FINDINGS_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return snapshotRefusal(snapshot.reason, snapshot.path);
  }
  if (!isRecord(snapshot.value) || !hasExactKeys(snapshot.value, ROOT_KEYS)) {
    return INVALID_INPUT;
  }
  const rawFindings = snapshot.value['findings'];
  if (!Array.isArray(rawFindings)) {
    return INVALID_INPUT;
  }

  const result = parseFindings(rawFindings);
  if (!result.ok) {
    return result;
  }
  return Object.freeze({
    ok: true,
    findings: result.findings,
    digest: pureSha256Hex(text),
  });
}

function validAdmissionState(value: unknown): boolean {
  return value === 'gating' || value === 'code-review';
}

function validHead(value: unknown): value is string {
  return typeof value === 'string' && HEAD12_PATTERN.test(value);
}

function validRound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Decide whether an operator finding may be admitted to a run.
 *
 * Only `gating` and `code-review` are accepted. The supplied head must be
 * the run's current head, an exhausted round budget is refused, and a review
 * already in flight at that head is refused. The input is snapshotted once.
 *
 * `isProxy` is the caller's trusted Proxy detector (production:
 * `types.isProxy` from `node:util`), injected because the domain may not
 * import a runtime builtin. It is REQUIRED and has no default: the domain
 * cannot tell a Proxy from a plain record on its own, and a detector that
 * never reports a Proxy would let a Proxy around a valid record be
 * snapshotted and admitted. A call without a usable detector is a malformed
 * call and is refused with `state-not-accepted` before the input is read, so
 * nothing is ever admitted without a truthful detector behind it.
 */
export function operatorFindingsAdmission(
  input: OperatorFindingsAdmissionInput,
  isProxy: IsProxy,
): OperatorFindingsAdmissionResult {
  if (!isDetector(isProxy)) {
    return STATE_NOT_ACCEPTED;
  }
  const snapshot = snapshotPlainData(input, isProxy, OPERATOR_ADMISSION_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !isRecord(snapshot.value) || !hasExactKeys(snapshot.value, ADMISSION_KEYS)) {
    return STATE_NOT_ACCEPTED;
  }

  const runState = snapshot.value['runState'];
  const currentHead12 = snapshot.value['currentHead12'];
  const givenHead12 = snapshot.value['givenHead12'];
  const round = snapshot.value['round'];
  const maxRound = snapshot.value['maxRound'];
  const reviewInFlight = snapshot.value['reviewInFlight'];
  if (!validAdmissionState(runState) || typeof reviewInFlight !== 'boolean') {
    return STATE_NOT_ACCEPTED;
  }
  if (!validHead(currentHead12) || !validHead(givenHead12) || currentHead12 !== givenHead12) {
    return HEAD_MOVED;
  }
  if (!validRound(round) || !validRound(maxRound) || maxRound > LANE_RUN_MAX_ROUND) {
    return STATE_NOT_ACCEPTED;
  }
  if (round >= maxRound) {
    return ROUNDS_EXHAUSTED;
  }
  if (reviewInFlight) {
    return REVIEW_IN_FLIGHT;
  }
  return ADMITTED;
}
