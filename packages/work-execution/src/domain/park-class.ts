/**
 * PT1a: the class of a park, the conductor's own answer to "why is this run
 * parked and who must act". It is computed once, when the park is raised, from
 * data the conductor already holds (the park reason and qualifier, the bounded
 * findings view, the screened failing file of the gate and the work order's
 * owned paths), and stored on the park record as `class`. Ids and codes only:
 * never finding text, never a path. Unknown stays unknown: a park the rules do
 * not recognise is `other`, and a record without `class` reads as `other`.
 * The triage answer for the park's findings (POL-TRIAGE) is one more input: it
 * names the class `robustness` for a blocker-after-round-2 park whose blocking
 * findings are robustness-shaped, and `other` for a dispute.
 * Pure: no I/O, never throws.
 */

import type { ParkTriageKind } from './park-triage.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

export const LANE_RUN_PARK_CLASSES = [
  'transport-busy',
  'minor-only-fail',
  'gate-outside-owned',
  'blocker',
  'step-refused',
  // POL-TRIAGE: the blocking findings are robustness-shaped, not a real blocker.
  'robustness',
  'other',
] as const;
export type LaneRunParkClass = (typeof LANE_RUN_PARK_CLASSES)[number];

/** The class a record without one reads as. */
export const DEFAULT_PARK_CLASS: LaneRunParkClass = 'other';

/** A declared class, or `undefined` for anything else (a stored value is never repaired). */
export function parseParkClass(value: unknown): LaneRunParkClass | undefined {
  return typeof value === 'string' && (LANE_RUN_PARK_CLASSES as readonly string[]).includes(value)
    ? (value as LaneRunParkClass)
    : undefined;
}

/** The class of a stored park: its own declared class, else `other`. Own data property only. */
export function parkClassOf(parked: unknown): LaneRunParkClass {
  try {
    if (typeof parked !== 'object' || parked === null) {
      return DEFAULT_PARK_CLASS;
    }
    const descriptor = Object.getOwnPropertyDescriptor(parked, 'class');
    return parseParkClass(descriptor?.value) ?? DEFAULT_PARK_CLASS;
  } catch {
    return DEFAULT_PARK_CLASS;
  }
}

/** What the classifier reads. Every field is a code, an id or a count; none is free text. */
export interface ParkClassInput {
  readonly reason: string;
  readonly qualifier: string | null;
  readonly parkedFrom: LaneRunStateValue;
  /** The bounded findings view at park time: severities only are read. `null`/`undefined`: unread or none. */
  readonly findingSeverities?: readonly string[] | null;
  /** The screened repo-relative file the failing gate check named; null/undefined when unknown. */
  readonly gateFailingFile?: string | null;
  /** The work order's owned paths; null/undefined when the work order could not be read. */
  readonly ownedPaths?: readonly string[] | null;
  /**
   * The triage answer for the park's findings (POL-TRIAGE); absent or `unknown`
   * applies the existing rules unchanged. `robustness` classifies the park as
   * `robustness`, `dispute` as `other`.
   */
  readonly triage?: ParkTriageKind;
}

/** Whether `file` is one of `owned` or lies under an owned directory (a trailing slash is allowed). */
export function isOwnedPath(file: string, owned: readonly string[]): boolean {
  return owned.some((path) => {
    const root = path.endsWith('/') ? path.slice(0, -1) : path;
    return root.length > 0 && (file === root || file.startsWith(root + '/'));
  });
}

const REVIEW_STEPS: readonly string[] = ['brief-check', 'code-review'];
const FINDING_PARKS: readonly string[] = ['blocker-after-round-2', 'acceptance-rejected'];

/** The class of a park that needs no finding view, or `undefined` when the findings decide. */
function parkClassWithoutFinding(input: ParkClassInput): LaneRunParkClass | undefined {
  const { reason, qualifier } = input;
  if (reason === 'step-refused') {
    return qualifier === 'prepare' || qualifier === 'dispatch' ? 'step-refused' : 'other';
  }
  if (reason === 'review-seat-unavailable' || reason === 'second-review-unavailable') {
    return 'transport-busy';
  }
  if (reason === 'ambiguous' && qualifier !== null && REVIEW_STEPS.includes(qualifier)) {
    return 'transport-busy';
  }
  return undefined;
}

/**
 * The class the triage answer names for a blocker-after-round-2 park, or
 * `undefined` when it decides nothing.
 */
function parkClassFromTriage(input: ParkClassInput): LaneRunParkClass | undefined {
  // The triage answer is about the findings that caused the park, so it is
  // the more specific answer for a blocker-after-round-2 park: `robustness`
  // names the class, a `dispute` is no blocker at all. Every other answer
  // (including an absent one) applies the existing rules unchanged.
  if (input.reason !== 'blocker-after-round-2') {
    return undefined;
  }
  if (input.triage === 'robustness') {
    return 'robustness';
  }
  if (input.triage === 'dispute') {
    return 'other';
  }
  return undefined;
}

/** Whether a gated blocker-after-round-2 park named a failing gate file outside the owned paths. */
function isGateOutsideOwned(input: ParkClassInput): boolean {
  const file = input.gateFailingFile;
  const owned = input.ownedPaths;
  return (
    input.reason === 'blocker-after-round-2' &&
    input.parkedFrom === 'gating' &&
    typeof file === 'string' &&
    Array.isArray(owned) &&
    owned.length > 0 &&
    !isOwnedPath(file, owned)
  );
}

/** The class the finding severities name, or `undefined` when they decide nothing. */
function parkClassFromSeverities(severities: readonly string[] | null | undefined): LaneRunParkClass | undefined {
  if (!Array.isArray(severities) || severities.length === 0) {
    return undefined;
  }
  if (severities.some((severity) => severity === 'blocker' || severity === 'major')) {
    return 'blocker';
  }
  if (severities.every((severity) => severity === 'minor' || severity === 'nit')) {
    return 'minor-only-fail';
  }
  return undefined;
}

/** The class of a park about to be recorded. Total. */
export function classifyPark(input: ParkClassInput): LaneRunParkClass {
  try {
    const decided = parkClassWithoutFinding(input);
    if (decided !== undefined) {
      return decided;
    }
    if (!FINDING_PARKS.includes(input.reason)) {
      return 'other';
    }
    const triageClass = parkClassFromTriage(input);
    if (triageClass !== undefined) {
      return triageClass;
    }
    if (isGateOutsideOwned(input)) {
      return 'gate-outside-owned';
    }
    return parkClassFromSeverities(input.findingSeverities) ?? 'other';
  } catch {
    return DEFAULT_PARK_CLASS;
  }
}
