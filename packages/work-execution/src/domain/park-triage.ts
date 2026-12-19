/**
 * POL-TRIAGE: the triage answer for the findings of a blocker-after-round-2
 * park. One of four kinds: `robustness` (every blocking finding is about a
 * hostile input shape and sits outside the security paths), `true-blocker` (a
 * blocking finding is something else), `dispute` (the citation was cleared or
 * every finding was refuted) or `unknown` (the park's findings could not be
 * read, or no blocking finding is among them).
 *
 * Pure: no I/O, no clock, never throws. The answer carries a kind and nothing
 * else: no finding text, no path and no id ever leaves this module.
 *
 * Hostile input: the root input is read ONCE through `snapshotPlainData`
 * with fixed limits, and the findings, the owned paths and the refuted ids
 * are read from that frozen copy through their own bounded snapshots. A getter is never run (an accessor reads as
 * absent), a Proxy is refused before any reflection trap runs, a hole, a wrong
 * primitive, a non-array and an over-long input are typed refusals, and every
 * refusal answers `unknown` — never a throw and never a success.
 *
 * Cost bound: three snapshots (at most `PARK_FINDINGS_MAX_COUNT` findings of
 * five bounded fields, at most 64 owned paths, at most 256 refuted ids), one
 * enumeration each, plus one pass over the at most five findings. Nothing
 * recurses over the input.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { isOwnedPath } from './park-class.js';
import { PARK_FINDINGS_MAX_COUNT } from './park-findings-view.js';
import type { LaneRunParkFindingView } from './park-findings-view.js';

/** What the triage answers. */
export type ParkTriageKind = 'robustness' | 'true-blocker' | 'dispute' | 'unknown';

/** The triage answer: the kind and nothing else. */
export interface ParkTriageResult {
  readonly kind: ParkTriageKind;
}

/** What the triage reads. Every field is a code, a path or a list of them. */
export interface ParkTriageInput {
  /** The bounded findings view at park time; null/undefined when it could not be read. */
  readonly findings: readonly LaneRunParkFindingView[] | null | undefined;
  /** The work order's owned paths; null/undefined when they could not be read (unknown). */
  readonly ownedPaths?: readonly string[] | null;
  /** True when the run's latest code-review head had a cleared citation. */
  readonly citationCleared: boolean;
  /** The ids of the findings the evidence records as refuted; null/undefined when none is known. */
  readonly refutedFindingIds?: readonly string[] | null;
}

/**
 * The path segments that mark a file as security-relevant: a robustness-shaped
 * finding there is a real blocker, never a robustness gap.
 */
export const SECURITY_PATH_SEGMENTS: readonly string[] = Object.freeze([
  'auth',
  'credential',
  'secret',
  'security',
  'migration',
  'acceptance',
  'review',
  '.github',
  'lane-diff',
  'protected',
]);

/**
 * Whether `path` lies in a security path: one of its `/`-separated segments
 * contains one of `SECURITY_PATH_SEGMENTS` (case-insensitive). A null or empty
 * path is no security path, and never a robustness path either.
 */
export function isSecurityPath(path: string | null | undefined): boolean {
  if (typeof path !== 'string' || path.length === 0) {
    return false;
  }
  const lower = path.toLowerCase();
  for (const segment of lower.split('/')) {
    for (const marker of SECURITY_PATH_SEGMENTS) {
      if (segment.includes(marker)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The hostile-input shapes a finding summary may name, matched on the whole
 * word (a letter, a digit and `_` are word characters, so `proxies` and
 * `getters` are not the shapes `proxy` and `getter`).
 */
const HOSTILE_INPUT_SHAPES: readonly RegExp[] = Object.freeze([
  /(?<![\p{L}\p{N}_])proxy(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])getter(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])-0(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])snapshot(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])array\s+hole(?![\p{L}\p{N}_])/iu,
  /(?<![\p{L}\p{N}_])prototype(?![\p{L}\p{N}_])/iu,
]);

const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;

/** The limits of the findings snapshot: at most `PARK_FINDINGS_MAX_COUNT` findings of five bounded fields. */
const FINDINGS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 5,
  maxArrayLength: PARK_FINDINGS_MAX_COUNT,
  maxNodes: 64,
  maxStringLength: 256,
});

/** The limits of the owned-paths snapshot: a bounded list of bounded paths. */
const OWNED_PATHS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 1,
  maxArrayLength: 64,
  maxNodes: 128,
  maxStringLength: 256,
});

/** The limits of the refuted-ids snapshot: a bounded list of bounded ids. */
const REFUTED_IDS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 1,
  maxArrayLength: 256,
  maxNodes: 512,
  maxStringLength: 128,
});

/**
 * The limits of the root snapshot: the four input keys, at most
 * `PARK_FINDINGS_MAX_COUNT` findings of five bounded fields, at most 64 owned
 * paths and 256 refuted ids. Cost: one enumeration bounded by `maxNodes`.
 */
const ROOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 5,
  maxArrayLength: 256,
  maxNodes: 512,
  maxStringLength: 256,
});

const TRIAGE_ROBUSTNESS: ParkTriageResult = Object.freeze({ kind: 'robustness' });
const TRIAGE_TRUE_BLOCKER: ParkTriageResult = Object.freeze({ kind: 'true-blocker' });
const TRIAGE_DISPUTE: ParkTriageResult = Object.freeze({ kind: 'dispute' });
const TRIAGE_UNKNOWN: ParkTriageResult = Object.freeze({ kind: 'unknown' });

/** One finding as the triage reads it: only the four fields it may look at. */
interface ReadFinding {
  readonly id: string | null;
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit' | null;
  readonly summary: string | null;
  readonly filePath: string | null;
}

type FindingsRead =
  | { readonly state: 'unreadable' }
  | { readonly state: 'read'; readonly findings: readonly ReadFinding[] };

type OwnedPathsRead =
  | { readonly state: 'unknown' }
  | { readonly state: 'malformed' }
  | { readonly state: 'known'; readonly paths: readonly string[] };

/** The one finding field the triage reads as a code: a severity of the four. */
function readSeverity(value: unknown): ReadFinding['severity'] {
  if (typeof value !== 'string') {
    return null;
  }
  return (FINDING_SEVERITIES as readonly string[]).includes(value)
    ? (value as ReadFinding['severity'])
    : null;
}

/** One finding of the frozen snapshot, read field by field. Never throws. */
function readFinding(value: unknown): ReadFinding {
  if (typeof value !== 'object' || value === null) {
    return { id: null, severity: null, summary: null, filePath: null };
  }
  const record = value as Record<string, unknown>;
  return {
    id: typeof record.findingId === 'string' ? record.findingId : null,
    severity: readSeverity(record.severity),
    summary: typeof record.summary === 'string' ? record.summary : null,
    filePath: typeof record.filePath === 'string' ? record.filePath : null,
  };
}

/** The findings of the input, read once through the bounded snapshot. */
function readFindings(value: unknown, detector: IsProxy): FindingsRead {
  // Do not read `length` before the snapshot: on a Proxy that would run its
  // `get` trap before the detector can refuse the value.
  if (!Array.isArray(value)) {
    return { state: 'unreadable' };
  }
  const snapshot = snapshotPlainData(value, detector, FINDINGS_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return { state: 'unreadable' };
  }
  const findings: ReadFinding[] = [];
  for (const entry of snapshot.value) {
    findings.push(readFinding(entry));
  }
  return { state: 'read', findings };
}

/**
 * The owned paths of the input: `unknown` when they were not read at all (the
 * verdict is then decided on the finding alone), `malformed` when they were
 * read but are not a list of paths, `known` otherwise. An empty list is known:
 * nothing is owned, so no finding of that lane may be a robustness gap.
 */
function readOwnedPaths(value: unknown, detector: IsProxy): OwnedPathsRead {
  if (value === undefined || value === null) {
    return { state: 'unknown' };
  }
  const snapshot = snapshotPlainData(value, detector, OWNED_PATHS_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return { state: 'malformed' };
  }
  const paths: string[] = [];
  for (const entry of snapshot.value) {
    if (typeof entry !== 'string') {
      return { state: 'malformed' };
    }
    paths.push(entry);
  }
  return { state: 'known', paths };
}

/**
 * Whether every finding of the park is among the refuted ids. The refuted ids
 * are read once through the bounded snapshot; ids that could not be read claim
 * no dispute, because a dispute is the answer that clears the park.
 */
function isDispute(findings: readonly ReadFinding[], refuted: unknown, detector: IsProxy): boolean {
  if (refuted === undefined || refuted === null) {
    return false;
  }
  const snapshot = snapshotPlainData(refuted, detector, REFUTED_IDS_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return false;
  }
  const ids = new Set<string>();
  for (const entry of snapshot.value) {
    if (typeof entry === 'string') {
      ids.add(entry);
    }
  }
  if (ids.size === 0) {
    return false;
  }
  // A dispute is the "every finding refuted" answer: an empty finding list has
  // no finding to refute, so it is never a dispute here. `every` over an empty
  // list is vacuously true, so the empty case must be refused explicitly or the
  // park would slide to `dispute` when there is no blocking finding at all.
  if (findings.length === 0) {
    return false;
  }
  return findings.every((finding) => finding.id !== null && ids.has(finding.id));
}

/**
 * Whether a finding is robustness-shaped: its bounded summary names one of the
 * hostile-input shapes, its path is known and is not a security path, and the
 * path lies inside the owned paths when they are known.
 */
function isRobustnessShaped(finding: ReadFinding, owned: readonly string[] | null): boolean {
  const summary = finding.summary;
  const filePath = finding.filePath;
  if (summary === null || filePath === null) {
    return false;
  }
  if (isSecurityPath(filePath)) {
    return false;
  }
  if (owned !== null && !isOwnedPath(filePath, owned)) {
    return false;
  }
  return HOSTILE_INPUT_SHAPES.some((shape) => shape.test(summary));
}

/**
 * The verdict over the findings: a blocking finding that is not
 * robustness-shaped makes the park a true blocker, every blocking finding
 * robustness-shaped makes it a robustness gap, and findings that are only
 * minor or nit never make a verdict worse — they leave it unknown.
 */
function classifyFindings(findings: readonly ReadFinding[], owned: readonly string[] | null): ParkTriageResult {
  let blocking = 0;
  let robustness = 0;
  for (const finding of findings) {
    if (finding.severity !== 'blocker' && finding.severity !== 'major') {
      continue;
    }
    blocking += 1;
    if (isRobustnessShaped(finding, owned)) {
      robustness += 1;
    }
  }
  if (blocking === 0) {
    return TRIAGE_UNKNOWN;
  }
  return robustness === blocking ? TRIAGE_ROBUSTNESS : TRIAGE_TRUE_BLOCKER;
}

/**
 * The triage of a park's findings.
 *
 * The rules, in order: a cleared citation is a `dispute`; every finding of the
 * park being refuted is a `dispute`; findings that cannot be read, and owned
 * paths that are not a list of paths, are `unknown`; a blocking finding that
 * is not robustness-shaped is a `true-blocker`; every blocking finding being
 * robustness-shaped is a `robustness`; findings that are only minor or nit
 * leave the answer `unknown`.
 *
 * `isProxy` is the caller's required Proxy detector (`types.isProxy` in
 * production). There is no default: without a trusted detector the input
 * cannot be shown to hold no Proxy, so the answer is `unknown` before the
 * input is read. The answer never throws.
 */
export function triageParkFindings(input: ParkTriageInput, isProxy: IsProxy): ParkTriageResult {
  try {
    if (typeof isProxy !== 'function') {
      return TRIAGE_UNKNOWN;
    }
    // The root input is read ONCE through a bounded snapshot, and only the
    // frozen copy is interpreted: an own accessor anywhere on it (for example a
    // getter for `citationCleared`) or a Proxy is refused without running, and a
    // refused input answers `unknown`. A field read straight from the input
    // would run the getter and let a hostile input report `true` and clear a
    // real blocker as a dispute.
    const root = snapshotPlainData(input, isProxy, ROOT_LIMITS);
    if (!root.ok || typeof root.value !== 'object' || root.value === null || Array.isArray(root.value)) {
      return TRIAGE_UNKNOWN;
    }
    const fields = root.value as Record<string, unknown>;
    if (fields.citationCleared === true) {
      return TRIAGE_DISPUTE;
    }
    const findings = readFindings(fields.findings, isProxy);
    if (findings.state === 'unreadable') {
      return TRIAGE_UNKNOWN;
    }
    if (isDispute(findings.findings, fields.refutedFindingIds, isProxy)) {
      return TRIAGE_DISPUTE;
    }
    const owned = readOwnedPaths(fields.ownedPaths, isProxy);
    if (owned.state === 'malformed') {
      return TRIAGE_UNKNOWN;
    }
    return classifyFindings(findings.findings, owned.state === 'known' ? owned.paths : null);
  } catch {
    return TRIAGE_UNKNOWN;
  }
}
