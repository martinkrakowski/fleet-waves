/**
 * Pure rules of the auto-merge policy (auto-merge plan A4, A7, A8, A11, §4). Nothing here reads
 * a store or decides a merge on its own; unknown is never eligible.
 */

import { readExactPlainRecord } from './plain-record-reads.js';
import { head12Of } from './lane-run-keys.js';
import { isFixedProtectedPath, pathUnderPrefix } from './lane-diff-check.js';

export const AUTO_MERGE_REASONS = [
  'invalid-request', 'settings-unreadable', 'attempt-missing', 'work-order-missing', 'records-unreadable',
  'work-order-closed', 'no-head', 'forge-history-unreadable', 'forge-suspended', 'already-attempted',
  'door-named', 'doors-unreadable', 'high-risk', 'forge-mode', 'gate-not-passed', 'acceptance-unreadable',
  'acceptance-blocked', 'ci-pending-second-look', 'first-look-unrecorded', 'merge-not-wired',
  'grant-refused', 'grant-superseded', 'grant-revision-mismatch', 'setting-changed', 'head-moved',
  'forge-refused', 'forge-ambiguous', 'forge-refused-before-grant',
] as const;
export type AutoMergeReason = (typeof AUTO_MERGE_REASONS)[number];

/** Where a not-merged outcome is sent (§4). `on-blocked` means the setting's onBlocked decides. */
export type AutoMergeRouteRule = 'none' | 'attention' | 'owner-question' | 'on-blocked';

export const AUTO_MERGE_ROUTE_RULE: Readonly<Record<AutoMergeReason, AutoMergeRouteRule>> = Object.freeze({
  'invalid-request': 'none',
  'attempt-missing': 'none',
  'work-order-missing': 'none',
  // Routes to attention when the project is known; the work order is unreadable before it is known, so then there is no project id to address and it is otherwise not routable.
  'records-unreadable': 'attention',
  'work-order-closed': 'none',
  'no-head': 'none',
  'already-attempted': 'none',
  'first-look-unrecorded': 'none',
  'merge-not-wired': 'none',
  'grant-superseded': 'none',
  'setting-changed': 'none',
  'head-moved': 'none',
  'settings-unreadable': 'attention',
  'forge-history-unreadable': 'attention',
  'forge-suspended': 'attention',
  'door-named': 'attention',
  'doors-unreadable': 'attention',
  'high-risk': 'attention',
  'forge-mode': 'attention',
  'acceptance-unreadable': 'attention',
  'grant-refused': 'attention',
  'grant-revision-mismatch': 'attention',
  'forge-ambiguous': 'attention',
  // A forge refusal is already on record for this head: the run that met it asked the owner (forge-refused);
  // a repeat run never issues a second grant and only raises attention.
  'forge-refused-before-grant': 'attention',
  'forge-refused': 'owner-question',
  'gate-not-passed': 'on-blocked',
  'acceptance-blocked': 'on-blocked',
  'ci-pending-second-look': 'on-blocked',
});

/**
 * The conductor's own decision machinery: diffs touching these paths must never auto-merge unattended.
 * All lowercase; ASCII A-Z is folded before matching (parity with `lane-diff-check.ts` on
 * case-insensitive volumes).
 */
export const AUTO_MERGE_DECISION_MACHINERY_PATHS: readonly string[] = Object.freeze([
  'packages/work-execution/src/domain/lane-run-decider.ts',
  'packages/work-execution/src/domain/lane-run-journal.ts',
  'packages/work-execution/src/domain/lane-run-keys.ts',
  'packages/work-execution/src/domain/lane-run-transitions.ts',
  'packages/work-execution/src/domain/lane-run-review-facts.ts',
  'packages/work-execution/src/domain/auto-merge.ts',
  'packages/work-execution/src/domain/lane-diff-check.ts',
  'packages/evidence-and-acceptance/src/domain/review-selection.ts',
  'apps/cli/src/conductor.ts',
  // Gate code run from the lane's own copy: lane-editable, never auto-merged.
  'scripts/check-turbo-env.mjs',
]);

/** Lower-cases ASCII A-Z only, as `grep -i` does in the C locale. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const LANE_RUN_DOMAIN_STEM = 'packages/work-execution/src/domain/lane-run-';
const ADVANCE_LANE_RUN_DIR_PREFIXES: readonly string[] = [
  'packages/work-execution/src/application/use-cases/advance-lane-run',
  'packages/work-execution/src/application/advance-lane-run',
];

/**
 * True when a touched path is a fixed protected path or the conductor's own decision machinery:
 * such a diff is an implicit architectural owner door and must raise attention, never auto-merge.
 */
export function isAutoMergeDoorPath(path: string): boolean {
  if (isFixedProtectedPath(path)) {
    return true;
  }
  const lower = asciiLower(path);
  if (AUTO_MERGE_DECISION_MACHINERY_PATHS.includes(lower)) {
    return true;
  }
  if (lower.startsWith(LANE_RUN_DOMAIN_STEM)) {
    return true;
  }
  return ADVANCE_LANE_RUN_DIR_PREFIXES.some((prefix) => pathUnderPrefix(lower, prefix));
}

/** One auto-merge action per (attempt, head): `auto-merge:<attemptId>:<headSha>`. */
export function autoMergeActionId(attemptId: string, headSha: string): string {
  return 'auto-merge:' + attemptId + ':' + headSha;
}

/** The journal-entry prefix of every forge entry of one auto-merge action. */
export function autoMergeForgeEntryPrefix(attemptId: string, headSha: string): string {
  return 'forge:' + autoMergeActionId(attemptId, headSha) + ':';
}

/** The execution-journal entry id of a first look; distinct from the accept-entry prefix and suffix. */
export function autoMergeFirstLookEntryId(attemptId: string, headSha: string): string {
  return attemptId + ':auto-merge-first-look:' + headSha;
}

/** Stable notice key per (attempt, head, reason); missing or malformed head reads as `no-head`. */
export function autoMergeRoutingKey(attemptId: string, headSha: string | null, reason: AutoMergeReason): string {
  return 'auto-merge/' + attemptId + '/' + (head12Of(headSha) ?? 'no-head') + '/' + reason;
}

/** Prefix of the authorised-by value of a policy merge: `policy:autoMerge@<12 hex>`. */
export const AUTO_MERGE_DECISION_PREFIX = 'policy:autoMerge@';

/** The provider decision revision that authorises a policy merge. */
export function autoMergeDecisionRevision(revision: string): string {
  return AUTO_MERGE_DECISION_PREFIX + revision;
}

/** The installation's auto-merge revision: exactly 12 lowercase hex. */
export const AUTO_MERGE_REVISION_PATTERN = /^[0-9a-f]{12}$/;

/** A full 40- or 64-hex commit id (the same shape AM3a's grant requires). */
export const AUTO_MERGE_HEAD_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** An authorised-by value naming a policy revision (`autoMerge` or `conductor`). */
export const AUTHORIZED_BY_PATTERN = /^policy:(?:autoMerge|conductor)@[0-9a-f]{12}$/;

export type AutoMergeOnBlocked = 'ask-owner' | 'hold';

export type AutoMergeForgeMode = 'github' | 'none' | 'unknown';

export interface AutoMergeSettings {
  readonly allowHighRisk: boolean;
  readonly onBlocked: AutoMergeOnBlocked;
  readonly revision: string;
  readonly forgeMode: AutoMergeForgeMode;
}

export type AutoMergeSettingsRead =
  | { readonly kind: 'off' }
  | { readonly kind: 'on'; readonly settings: AutoMergeSettings }
  | { readonly kind: 'unreadable'; readonly reason: string };

const AUTO_MERGE_SETTINGS_READ_KEYS = ['outcome', 'enabled', 'allowHighRisk', 'onBlocked', 'revision', 'forgeMode'];
const AUTO_MERGE_SETTINGS_READ_DEFAULT_HIGH_RISK_KEYS = ['outcome', 'enabled', 'onBlocked', 'revision', 'forgeMode'];
const AUTO_MERGE_SETTINGS_UNREADABLE_KEYS = ['outcome', 'reason'];
const AUTO_MERGE_SETTINGS_NOT_PLAIN = 'settings answer is not a plain record';
const AUTO_MERGE_SETTINGS_UNREADABLE = 'settings could not be read';

/**
 * Read the port's settings answer. `enabled` is read first: `false` is off whatever the other fields
 * say; only an enabled block must be fully well-typed. A non-boolean `enabled` is unreadable.
 */
export function readAutoMergeSettingsAnswer(answer: unknown): AutoMergeSettingsRead {
  let record = readExactPlainRecord(answer, AUTO_MERGE_SETTINGS_READ_KEYS);
  if (record === null) {
    record = readExactPlainRecord(answer, AUTO_MERGE_SETTINGS_READ_DEFAULT_HIGH_RISK_KEYS);
  }
  if (record === null) {
    record = readExactPlainRecord(answer, AUTO_MERGE_SETTINGS_UNREADABLE_KEYS);
    if (record !== null && record.outcome === 'unreadable') {
      return { kind: 'unreadable', reason: AUTO_MERGE_SETTINGS_UNREADABLE };
    }
    return { kind: 'unreadable', reason: AUTO_MERGE_SETTINGS_NOT_PLAIN };
  }
  if (record.outcome !== 'read') {
    return { kind: 'unreadable', reason: AUTO_MERGE_SETTINGS_NOT_PLAIN };
  }
  if (record.enabled === false) {
    return { kind: 'off' };
  }
  if (record.enabled !== true) {
    return { kind: 'unreadable', reason: 'enabled is not a boolean' };
  }
  const allowHighRisk = record.allowHighRisk === undefined ? false : record.allowHighRisk;
  if (typeof allowHighRisk !== 'boolean') {
    return { kind: 'unreadable', reason: 'allowHighRisk is not a boolean' };
  }
  if (record.onBlocked !== 'ask-owner' && record.onBlocked !== 'hold') {
    return { kind: 'unreadable', reason: 'onBlocked is not ask-owner or hold' };
  }
  if (typeof record.revision !== 'string' || !AUTO_MERGE_REVISION_PATTERN.test(record.revision)) {
    return { kind: 'unreadable', reason: 'revision does not match the 12-hex pattern' };
  }
  if (record.forgeMode !== 'github' && record.forgeMode !== 'none' && record.forgeMode !== 'unknown') {
    return { kind: 'unreadable', reason: 'forgeMode is not github, none or unknown' };
  }
  return {
    kind: 'on',
    settings: Object.freeze({
      allowHighRisk,
      onBlocked: record.onBlocked as AutoMergeOnBlocked,
      revision: record.revision as string,
      forgeMode: record.forgeMode as AutoMergeForgeMode,
    }),
  };
}

export interface AutoMergeBlocker {
  readonly kind: string;
  readonly text: string;
}

const AUTO_MERGE_MAX_BLOCKERS = 20;
const AUTO_MERGE_MAX_BLOCKER_TEXT = 300;
const AUTO_MERGE_OTHER_BLOCKER = 'other';

/**
 * Read the acceptance port's `blockerDetails`. Absent, non-array, empty, or containing a non-record
 * reads as one `other` blocker. EVERY entry is validated before any cap; texts are capped for display.
 * A list longer than 20 keeps its first 19 entries and ends with one `other` entry naming how many more
 * there are, so a truncated list is never "only ci-pending" (fail-closed).
 */
export function autoMergeBlockersOf(details: unknown, fallbackText: string): readonly AutoMergeBlocker[] {
  const fallback: AutoMergeBlocker = { kind: AUTO_MERGE_OTHER_BLOCKER, text: fallbackText.slice(0, AUTO_MERGE_MAX_BLOCKER_TEXT) };
  if (!Array.isArray(details) || details.length === 0) {
    return [fallback];
  }
  const blockers: AutoMergeBlocker[] = [];
  for (const element of details) {
    const record = readExactPlainRecord(element, ['kind', 'text']);
    if (record === null || typeof record.kind !== 'string' || typeof record.text !== 'string') {
      return [fallback];
    }
    blockers.push({ kind: record.kind, text: record.text.slice(0, AUTO_MERGE_MAX_BLOCKER_TEXT) });
  }
  if (blockers.length <= AUTO_MERGE_MAX_BLOCKERS) {
    return blockers;
  }
  const kept = blockers.slice(0, AUTO_MERGE_MAX_BLOCKERS - 1);
  const more = blockers.length - kept.length;
  return [...kept, { kind: AUTO_MERGE_OTHER_BLOCKER, text: `${more} more blockers` }];
}

/**
 * True only for a non-empty list whose every entry is `ci-pending`. Written with `.some`, never
 * `.every`, so an empty list is never "only ci-pending".
 */
export function isCiPendingOnly(blockers: readonly AutoMergeBlocker[]): boolean {
  return blockers.length > 0 && !blockers.some((blocker) => blocker.kind !== 'ci-pending');
}

export type AutoMergeDoors =
  | { readonly kind: 'none' }
  | { readonly kind: 'named'; readonly count: number }
  | { readonly kind: 'unreadable' };

function autoMergeDoorsFromReferences(references: unknown): AutoMergeDoors {
  if (!Array.isArray(references)) {
    return { kind: 'unreadable' };
  }
  for (const reference of references) {
    if (typeof reference !== 'string') {
      return { kind: 'unreadable' };
    }
  }
  return references.length === 0 ? { kind: 'none' } : { kind: 'named', count: references.length };
}

/**
 * Read an AttemptOwnerDecisionPort answer: only `{ outcome: 'recorded', ownerDecisionReferences: string[] }` is
 * readable (empty → none, else named). Anything else, a bare array included, is unreadable — never stricter at
 * the merge than here.
 */
export function autoMergeDoorsOf(answer: unknown): AutoMergeDoors {
  const record = readExactPlainRecord(answer, ['outcome', 'ownerDecisionReferences']);
  if (record === null || record.outcome !== 'recorded') {
    return { kind: 'unreadable' };
  }
  return autoMergeDoorsFromReferences(record.ownerDecisionReferences);
}

export interface AutoMergeEligibilityFacts {
  readonly doors: AutoMergeDoors;
  readonly risk: 'standard' | 'high';
  readonly allowHighRisk?: boolean;
  readonly forgeMode: AutoMergeForgeMode;
  readonly touchedPaths?: readonly string[];
}

/** True when every touched-path entry is a well-formed non-hostile relative path. */
function isWellFormedTouchedPath(path: unknown): path is string {
  if (typeof path !== 'string' || path === '') {
    return false;
  }
  if (path.includes('\0') || path.includes('\\')) {
    return false;
  }
  if (path.startsWith('/') || path.endsWith('/')) {
    return false;
  }
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return false;
    }
  }
  return true;
}

/**
 * The first failing A4 fact, in this order: doors (unreadable, then named), touched auto-merge door
 * paths, risk, forge mode; else null. Total on hostile inputs: a malformed facts object, doors,
 * touchedPaths, or any accessor property on facts (doors, touchedPaths, risk, allowHighRisk,
 * forgeMode) fail closed to `doors-unreadable` without throwing, before the door-named return.
 * Every read goes through own property descriptors — no getter, iterator or array element is ever
 * invoked — and descriptor traps are caught, so proxies, accessor properties and hostile array
 * iteration fail closed instead of throwing.
 */
export function autoMergeIneligibility(facts: AutoMergeEligibilityFacts): AutoMergeReason | null {
  if (facts === null || typeof facts !== 'object') {
    return 'doors-unreadable';
  }
  try {
    const doorsDescriptor = Object.getOwnPropertyDescriptor(facts, 'doors');
    const touchedPathsDescriptor = Object.getOwnPropertyDescriptor(facts, 'touchedPaths');
    const riskDescriptor = Object.getOwnPropertyDescriptor(facts, 'risk');
    const allowHighRiskDescriptor = Object.getOwnPropertyDescriptor(facts, 'allowHighRisk');
    const forgeModeDescriptor = Object.getOwnPropertyDescriptor(facts, 'forgeMode');
    // Every own property read below must be a plain data property. Any accessor descriptor — a
    // getter on doors, touchedPaths, risk, allowHighRisk or forgeMode — is hostile and fails
    // closed to `doors-unreadable` before the door-named return, so a getter is never invoked
    // and never skipped by a named door or protected touched path.
    if (doorsDescriptor === undefined || !('value' in doorsDescriptor)) {
      return 'doors-unreadable';
    }
    if (
      (touchedPathsDescriptor !== undefined && !('value' in touchedPathsDescriptor)) ||
      (riskDescriptor !== undefined && !('value' in riskDescriptor)) ||
      (allowHighRiskDescriptor !== undefined && !('value' in allowHighRiskDescriptor)) ||
      (forgeModeDescriptor !== undefined && !('value' in forgeModeDescriptor))
    ) {
      return 'doors-unreadable';
    }
    const doors = doorsDescriptor.value as AutoMergeDoors;
    if (doors === null || typeof doors !== 'object') {
      return 'doors-unreadable';
    }
    const kindDescriptor = Object.getOwnPropertyDescriptor(doors, 'kind');
    if (kindDescriptor === undefined || !('value' in kindDescriptor)) {
      return 'doors-unreadable';
    }
    const kind = kindDescriptor.value;
    if (kind === 'unreadable' || (kind !== 'none' && kind !== 'named')) {
      return 'doors-unreadable';
    }
    let touchedDoorPath = false;
    if (touchedPathsDescriptor !== undefined) {
      const touchedPaths = touchedPathsDescriptor.value;
      if (!Array.isArray(touchedPaths)) {
        return 'doors-unreadable';
      }
      const lengthDescriptor = Object.getOwnPropertyDescriptor(touchedPaths, 'length');
      if (
        lengthDescriptor === undefined || !('value' in lengthDescriptor) ||
        typeof lengthDescriptor.value !== 'number' || !Number.isSafeInteger(lengthDescriptor.value) ||
        lengthDescriptor.value < 0
      ) {
        return 'doors-unreadable';
      }
      const validPaths: string[] = [];
      for (let index = 0; index < lengthDescriptor.value; index += 1) {
        const elementDescriptor = Object.getOwnPropertyDescriptor(touchedPaths, index);
        if (
          elementDescriptor === undefined || !('value' in elementDescriptor) ||
          !isWellFormedTouchedPath(elementDescriptor.value)
        ) {
          return 'doors-unreadable';
        }
        validPaths.push(elementDescriptor.value);
      }
      // Every element is validated before any door classification.
      touchedDoorPath = validPaths.some((path) => isAutoMergeDoorPath(path));
    }
    if (kind === 'named' || touchedDoorPath) {
      return 'door-named';
    }
    const risk = riskDescriptor === undefined ? undefined : riskDescriptor.value;
    const allowHighRisk = allowHighRiskDescriptor === undefined ? undefined : allowHighRiskDescriptor.value;
    const forgeMode = forgeModeDescriptor === undefined ? undefined : forgeModeDescriptor.value;
    // An allow-list (plan A5: absent or unknown risk is high): only `standard`, or `high` with an explicit opt-in.
    const riskAllowed = risk === 'standard' || (risk === 'high' && allowHighRisk === true);
    if (!riskAllowed) {
      return 'high-risk';
    }
    if (forgeMode !== 'github') {
      return 'forge-mode';
    }
    return null;
  } catch {
    // A proxy descriptor trap (or any other hostile runtime behaviour) fails closed.
    return 'doors-unreadable';
  }
}
