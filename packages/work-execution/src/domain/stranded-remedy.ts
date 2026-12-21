/**
 * STRAND-4: the remedy for a stranded unit.
 *
 * A unit is stranded when its attempt ended without a verdict: no seat was free, the
 * process was lost, the run never started, a prerequisite is dead, the work was merged
 * elsewhere, or a review, the owner or a security finding stopped it. This module reads
 * the case and names the remedy and the mode. It applies nothing, reads no policy key and
 * knows no conductor: nothing calls it yet.
 *
 * The rules:
 * - `requeue` for `no-seat`, `process-lost` and `never-started`, and only while the unit
 *   was not requeued before: a unit goes back to the queue once, never twice;
 * - `mark-prerequisite-satisfied` for `merged-elsewhere`, because the work is done and the
 *   prerequisite that waited on it may be released;
 * - `ask-operator` for every other cause, and for every cause the module does not know: a
 *   review blocker, an owner stop, a security finding and an undetermined cause are never
 *   requeued and never applied.
 *
 * The mode is `apply` only when the installation allows a remedy to be applied and the
 * remedy is not `ask-operator`; every other reading is `suggest`. The module is therefore
 * off by default, and a suggestion never changes anything on its own.
 *
 * Pure: no I/O, no port, no clock and no state. Every refusal is the typed answer
 * `ask-operator` / `suggest`; the function never throws and echoes no input value.
 *
 * Hostile input: each untrusted input is snapshotted exactly once through the shared
 * `snapshotPlainData` kernel. The case snapshot is a flat frozen record with at most two
 * own keys; the flag snapshot admits only a root primitive. Every later read comes from
 * that frozen copy. Cost: O(own keys) for the case's one bounded snapshot enumeration,
 * O(1) for the flag snapshot, plus O(1) over the closed list of nine causes. No
 * caller-sized loop exists.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

/** The causes a stranded unit may carry. */
export const STRANDED_CAUSES = [
  'no-seat',
  'process-lost',
  'never-started',
  'dead-prerequisite',
  'merged-elsewhere',
  'review-blocker',
  'owner-stop',
  'security-finding',
  'unknown',
] as const;

/** A cause the module knows; any other cause reads as unrecognised. */
export type StrandedCause = (typeof STRANDED_CAUSES)[number];

/** The remedies a stranded unit may be given. */
export const STRANDED_REMEDIES = ['requeue', 'mark-prerequisite-satisfied', 'ask-operator'] as const;

/** The remedy a stranded unit is given. */
export type StrandedRemedy = (typeof STRANDED_REMEDIES)[number];

/** `apply` when the remedy may be applied now, `suggest` when it may only be proposed. */
export type StrandedRemedyMode = 'apply' | 'suggest';

/** The decision: the remedy, and whether it may be applied now. */
export interface StrandedRemedyDecision {
  readonly remedy: StrandedRemedy;
  readonly mode: StrandedRemedyMode;
}

/**
 * The bounds of one case: a flat frozen record of at most two own keys. Its values may
 * only be primitives, its cause is bounded to 64 characters, and it may contain no array.
 */
const CASE_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 3,
  maxStringLength: 64,
});

/** The bounds of the flag: the root primitive only, so anything deeper reads as off. */
const FLAG_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 0,
  maxKeys: 0,
  maxArrayLength: 0,
  maxNodes: 1,
  maxStringLength: 0,
});

/** The refusal: ask the operator, and suggest nothing more. */
const ASK_OPERATOR: StrandedRemedyDecision = Object.freeze({ remedy: 'ask-operator', mode: 'suggest' });

/** Whether a value names one of the closed causes. */
function isStrandedCause(value: unknown): value is StrandedCause {
  return typeof value === 'string' && (STRANDED_CAUSES as readonly string[]).includes(value);
}

/**
 * The remedy for a known cause. A unit that was already requeued goes back to the queue
 * once only; a merged unit releases its prerequisite; every other known cause, and any
 * cause that slipped past the closed list, asks the operator.
 */
function remedyOf(cause: StrandedCause, requeuedBefore: boolean): StrandedRemedy {
  switch (cause) {
    case 'merged-elsewhere':
      return 'mark-prerequisite-satisfied';
    case 'no-seat':
    case 'process-lost':
    case 'never-started':
      if (requeuedBefore) {
        return 'ask-operator';
      }
      return 'requeue';
    case 'dead-prerequisite':
    case 'review-blocker':
    case 'owner-stop':
    case 'security-finding':
    case 'unknown':
    default:
      return 'ask-operator';
  }
}

/** The mode of a remedy: `apply` only when the remedy may be applied and may be applied now. */
function modeOf(remedy: StrandedRemedy, apply: boolean): StrandedRemedyMode {
  if (remedy === 'ask-operator') {
    return 'suggest';
  }
  return apply ? 'apply' : 'suggest';
}

/**
 * Choose the remedy for a stranded unit.
 *
 * `strandedCase` is `{ cause, requeuedBefore }` as untrusted input: anything that is not
 * exactly that record (a null, a primitive, an array, an array-like, a record with an
 * unexpected or missing key, a prototype-polluting key, an accessor, a Proxy or an
 * over-wide value) is refused as `ask-operator` / `suggest`. `applyEnabled` is the
 * installation's switch: only exactly `true` applies a remedy, every other value only
 * suggests. `isProxy` is the runtime's Proxy detector, injected by the caller because a
 * domain module may not import a runtime-specific specifier; without one every case is
 * refused, because a Proxy could not then be told apart from a record.
 */
export function chooseStrandedRemedy(
  strandedCase: unknown,
  applyEnabled: unknown,
  isProxy: IsProxy,
): StrandedRemedyDecision {
  const caseSnapshot = snapshotPlainData(strandedCase, isProxy, CASE_LIMITS);
  const flagSnapshot = snapshotPlainData(applyEnabled, isProxy, FLAG_LIMITS);
  if (!caseSnapshot.ok) {
    return ASK_OPERATOR;
  }
  const value = caseSnapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ASK_OPERATOR;
  }
  // The snapshot is frozen and bounds the record to two own keys. Reading the two
  // required fields from that copy handles every extra, missing or malformed key.
  const record = value as Readonly<Record<string, unknown>>;
  const cause = record['cause'];
  const requeuedBefore = record['requeuedBefore'];
  if (!isStrandedCause(cause) || typeof requeuedBefore !== 'boolean') {
    return ASK_OPERATOR;
  }
  const remedy = remedyOf(cause, requeuedBefore);
  const apply = flagSnapshot.ok && flagSnapshot.value === true;
  return Object.freeze({ remedy, mode: modeOf(remedy, apply) });
}
