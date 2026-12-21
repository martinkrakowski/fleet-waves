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
 * Hostile input: the injected detector runs before the case's first reflection. The exact
 * two-field case is copied once by the descriptor-based `readExactPlainRecord`, whose single
 * `Reflect.ownKeys` call is the case's only key enumeration; each copied field and the flag
 * are then snapshotted once through `snapshotPlainData` with a depth-zero bound, so only
 * frozen primitive values are read afterwards. Cost: O(own keys) for the case's one
 * enumeration, O(1) for the three primitive snapshots, plus O(1) over the closed list of
 * nine causes. No caller-sized loop exists.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import { readExactPlainRecord } from './plain-record-reads.js';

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

/** A frozen copy of the two case fields. */
interface StrandedCaseSnapshot {
  readonly cause: unknown;
  readonly requeuedBefore: unknown;
}

/** The exact fields a stranded case carries; every other own key is refused. */
const CASE_KEYS: readonly string[] = ['cause', 'requeuedBefore'];

/**
 * The bounds of one copied field: a root primitive only, so an object or array reads as
 * absent without entering a record or array enumeration.
 */
const VALUE_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 0,
  maxKeys: 0,
  maxArrayLength: 0,
  maxNodes: 1,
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
 * Copy one untrusted case after the detector has run. The exact-record reader performs the
 * case's one key enumeration and reads both values through descriptors, so no getter runs.
 * Each copied value is then snapshotted separately with a depth-zero bound; only the frozen
 * snapshots are read afterwards. Any malformed or hostile shape is null, never an exception.
 */
function snapshotStrandedCase(
  strandedCase: unknown,
  isProxy: IsProxy,
): StrandedCaseSnapshot | null {
  try {
    if (typeof isProxy !== 'function' || isProxy(strandedCase) !== false) {
      return null;
    }
    const record = readExactPlainRecord(strandedCase, CASE_KEYS);
    if (record === null) {
      return null;
    }
    const frozenRecord = Object.freeze(record);
    const cause = snapshotPlainData(frozenRecord['cause'], isProxy, VALUE_LIMITS);
    const requeuedBefore = snapshotPlainData(frozenRecord['requeuedBefore'], isProxy, VALUE_LIMITS);
    if (!cause.ok || !requeuedBefore.ok) {
      return null;
    }
    return Object.freeze({ cause: cause.value, requeuedBefore: requeuedBefore.value });
  } catch {
    return null;
  }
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

/** Whether the installation allows a remedy to be applied: only exactly `true` does. */
function applyAllowed(applyEnabled: unknown, isProxy: IsProxy): boolean {
  const flag = snapshotPlainData(applyEnabled, isProxy, FLAG_LIMITS);
  return flag.ok && flag.value === true;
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
  const snapshot = snapshotStrandedCase(strandedCase, isProxy);
  if (snapshot === null) {
    return ASK_OPERATOR;
  }
  const cause = snapshot.cause;
  const requeuedBefore = snapshot.requeuedBefore;
  if (!isStrandedCause(cause) || typeof requeuedBefore !== 'boolean') {
    return ASK_OPERATOR;
  }
  const remedy = remedyOf(cause, requeuedBefore);
  return Object.freeze({ remedy, mode: modeOf(remedy, applyAllowed(applyEnabled, isProxy)) });
}
