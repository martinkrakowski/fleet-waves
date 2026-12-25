/**
 * The admission verdict of a brief, decided from five named check results. Pure: no I/O, no clock, no store, never
 * throws, never mutates its input. It reads no brief and runs no check.
 *
 * Each untrusted input is read exactly once, through `snapshotPlainData`; every later read is of that snapshot.
 * Cost: one bounded snapshot, then passes over at most `ADMISSION_SNAPSHOT_LIMITS.maxArrayLength` checks. No input
 * text is echoed in a result. `isProxy` is injected (production: `types.isProxy` from `node:util`); omitted or not
 * a function, the input is not read and is refused.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

const ADMISSION_VERDICTS = ['ready', 'done-evidence', 'stale-facts', 'format', 'needs-owner', 'unknown'] as const;

const ADMISSION_CHECK_NAMES = ['intent', 'symbols', 'citations', 'depends', 'done'] as const;

export type AdmissionVerdict = (typeof ADMISSION_VERDICTS)[number];
export type AdmissionReason =
  | 'invalid-input'
  | 'check-unknown'
  | 'check-format'
  | 'check-needs-owner'
  | 'check-stale'
  | 'check-done'
  | 'admitted'
  | 'no-checks';
export type AdmissionCheckName = (typeof ADMISSION_CHECK_NAMES)[number];

export interface BriefAdmissionDecision {
  readonly verdict: AdmissionVerdict;
  readonly reason: AdmissionReason;
}

export interface BriefAdmissionRecord extends BriefAdmissionDecision {
  readonly digest: string;
  readonly base: string;
}

export type BriefAdmissionRecordResult =
  | { readonly ok: true; readonly record: BriefAdmissionRecord }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const ADMISSION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: 8,
  maxNodes: 64,
  maxStringLength: 64,
});

const DIGEST = /^[0-9a-f]{64}$/;
const BASE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function decision(verdict: AdmissionVerdict, reason: AdmissionReason): BriefAdmissionDecision {
  return Object.freeze({ verdict, reason });
}

const INVALID_DECISION = decision('unknown', 'invalid-input');
const UNKNOWN_CHECK = decision('unknown', 'check-unknown');
const NO_CHECKS = decision('format', 'no-checks');
const READY = decision('ready', 'admitted');
/** The non-ready verdicts that follow `unknown`, strongest first. */
const AFTER_COVERAGE: readonly BriefAdmissionDecision[] = [
  decision('format', 'check-format'),
  decision('needs-owner', 'check-needs-owner'),
  decision('stale-facts', 'check-stale'),
  decision('done-evidence', 'check-done'),
];

/** Every verdict and reason pair `decideBriefAdmission` can return. */
const DECISIONS: readonly BriefAdmissionDecision[] = [INVALID_DECISION, UNKNOWN_CHECK, NO_CHECKS, READY, ...AFTER_COVERAGE];

const INVALID_RECORD: BriefAdmissionRecordResult = Object.freeze({ ok: false, reason: 'invalid-input' });

interface Check {
  readonly name: AdmissionCheckName;
  readonly verdict: AdmissionVerdict;
}

function isOneOf<T extends string>(set: readonly T[], value: unknown): value is T {
  return (set as readonly unknown[]).includes(value);
}

function readSnapshot(input: unknown, isProxy: IsProxy | undefined): unknown {
  if (typeof isProxy !== 'function') {
    return undefined;
  }
  const snapshot = snapshotPlainData(input, isProxy, ADMISSION_SNAPSHOT_LIMITS);
  return snapshot.ok ? snapshot.value : undefined;
}

function asExactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const own = Object.keys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readCheck(value: unknown): Check | null {
  const record = asExactRecord(value, ['name', 'verdict']);
  if (record === null) {
    return null;
  }
  const { name, verdict } = record;
  if (!isOneOf(ADMISSION_CHECK_NAMES, name) || !isOneOf(ADMISSION_VERDICTS, verdict)) {
    return null;
  }
  return { name, verdict };
}

function readChecks(value: unknown): readonly Check[] | null {
  const envelope = asExactRecord(value, ['checks']);
  if (envelope === null || !Array.isArray(envelope.checks)) {
    return null;
  }
  const checks = envelope.checks.map(readCheck);
  return checks.every((check) => check !== null) ? (checks as Check[]) : null;
}

function namesEachCheckOnce(checks: readonly Check[]): boolean {
  const distinct = new Set(checks.map((check) => check.name)).size;
  return checks.length === ADMISSION_CHECK_NAMES.length && distinct === ADMISSION_CHECK_NAMES.length;
}

/**
 * One verdict for `{ checks: [{ name, verdict }, ...] }`, first match wins: a refused or misshapen input is
 * `unknown`/`invalid-input`; any `unknown` check is `unknown`; a list that does not name each check exactly once is
 * `format`/`no-checks`; then `format`, `needs-owner`, `stale-facts`, `done-evidence`; only then `ready`.
 */
export function decideBriefAdmission(input: unknown, isProxy?: IsProxy): BriefAdmissionDecision {
  const checks = readChecks(readSnapshot(input, isProxy));
  if (checks === null) {
    return INVALID_DECISION;
  }
  const verdicts = new Set(checks.map((check) => check.verdict));
  if (verdicts.has('unknown')) {
    return UNKNOWN_CHECK;
  }
  if (!namesEachCheckOnce(checks)) {
    return NO_CHECKS;
  }
  return AFTER_COVERAGE.find((candidate) => verdicts.has(candidate.verdict)) ?? READY;
}

/**
 * The frozen `{ digest, base, verdict, reason }` record of an input of exactly that shape, or a refusal. `base` is 40
 * or 64 lowercase hex characters, and `verdict` with `reason` is a pair `decideBriefAdmission` can return.
 */
export function buildAdmissionRecord(input: unknown, isProxy?: IsProxy): BriefAdmissionRecordResult {
  const fields = asExactRecord(readSnapshot(input, isProxy), ['digest', 'base', 'verdict', 'reason']);
  if (fields === null) {
    return INVALID_RECORD;
  }
  const { digest, base, verdict, reason } = fields;
  if (typeof digest !== 'string' || !DIGEST.test(digest) || typeof base !== 'string' || !BASE.test(base)) {
    return INVALID_RECORD;
  }
  const pair = DECISIONS.find((candidate) => candidate.verdict === verdict && candidate.reason === reason);
  if (pair === undefined) {
    return INVALID_RECORD;
  }
  return Object.freeze({ ok: true, record: Object.freeze({ digest, base, ...pair }) });
}
