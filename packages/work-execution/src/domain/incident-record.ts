/**
 * DD1: the pure domain incident-record schema (`schemaVersion: 1`), its closed
 * enums and bounds, and the hostile-input validator for records that later
 * tiers persist in the state dir. Untrusted input is read ONCE through the
 * shared descriptor-based snapshot (`snapshotPlainData`), so no Proxy trap and
 * no getter ever runs; every later read uses the frozen snapshot. Every
 * refusal is a typed reason and never echoes the rejected value.
 *
 * Free text (`diagnosis.text`, `label.note`) is length-capped first and then
 * passed through the injected `ScreenTextFn` screening hook (infrastructure
 * wires the lane-diff secret patterns behind it): a hit drops the original
 * text and stores `redacted:<pattern-name>`, never the matched content.
 * Evidence is counts and closed reason codes only, never raw logs.
 */

import { snapshotPlainData, type IsProxy, type PlainDataSnapshot } from '@fleet/shared';

/** The only schema version this module reads or writes. */
export const INCIDENT_RECORD_SCHEMA_VERSION = 1 as const;

/** The closed lifecycle of an incident record. */
export const INCIDENT_TRANSITION_STATES = ['open', 'acknowledged', 'acting', 'recovered', 'stale'] as const;

export type IncidentTransitionState = (typeof INCIDENT_TRANSITION_STATES)[number];

/** The closed set of confirmed causes an owner (or labeller) may record. */
export const CONFIRMED_CAUSES = [
  'seat-quality',
  'review-nonconvergence',
  'collect-dead-end',
  'stuck-intent',
  'reviewer-unavailable',
  'flaky-test',
  'gate-false-positive',
  'infra-disk',
  'infra-server',
  'config',
  'other',
] as const;

export type ConfirmedCause = (typeof CONFIRMED_CAUSES)[number];

/** Who produced a label. */
export const LABEL_SOURCES = ['owner', 'claude', 'agy'] as const;

export type LabelSource = (typeof LABEL_SOURCES)[number];

/** Whether the recorded diagnosis matched what fixed the incident. */
export const DIAGNOSIS_CORRECT_VALUES = ['yes', 'partial', 'no'] as const;

export type DiagnosisCorrect = (typeof DIAGNOSIS_CORRECT_VALUES)[number];

/** The closed set of reason codes an incident may carry. */
export const INCIDENT_REASON_CODES = [
  'probe-failed',
  'probe-timeout',
  'probe-unconfigured',
  'threshold-exceeded',
  'lease-lapsed',
  'lock-busy',
  'credit-low',
  'disk-pressure',
  'worktree-pressure',
  'seat-exhausted',
  'review-stalled',
  'collect-stalled',
  'gate-failed',
  'other',
] as const;

export type IncidentReasonCode = (typeof INCIDENT_REASON_CODES)[number];

/** The closed set of playbook outcome codes. */
export const INCIDENT_PLAYBOOK_RESULT_CODES = ['suggested', 'skipped', 'debounced', 'notified', 'refused', 'noop'] as const;

export type IncidentPlaybookResultCode = (typeof INCIDENT_PLAYBOOK_RESULT_CODES)[number];

/** The closed set of keys any count map (`probeCounts`, `evidence`, `playbook.counts`) may carry. */
export const INCIDENT_COUNT_KEYS = [
  'activeRuns',
  'parkedRuns',
  'failedChecks',
  'unknownChecks',
  'okChecks',
  'worktrees',
  'worktreeLimit',
  'freeBytes',
  'usedPct',
  'attempts',
  'findings',
  'blockers',
  'ageMinutes',
  'retries',
  'other',
] as const;

export type IncidentCountKey = (typeof INCIDENT_COUNT_KEYS)[number];

export const MAX_INCIDENT_ID_LENGTH = 128;
export const MAX_CODE_LENGTH = 64;
export const MAX_TRANSITIONS = 32;
export const MAX_RETRIEVED_INCIDENT_IDS = 16;
export const MAX_DIAGNOSIS_TEXT_LENGTH = 2000;
export const MAX_LABEL_NOTE_LENGTH = 1000;
export const MAX_COUNT_VALUE = 1_000_000_000;

export interface IncidentTransition {
  readonly state: IncidentTransitionState;
  readonly at: string;
}

export interface IncidentDiagnosis {
  readonly modelId: string;
  readonly promptTemplateVersion: string;
  readonly retrievedIncidentIds: readonly string[];
  readonly text: string;
  readonly suggestedAction: string;
}

export interface IncidentPlaybook {
  readonly id: string;
  readonly resultCode: IncidentPlaybookResultCode;
  readonly counts: Readonly<Partial<Record<IncidentCountKey, number>>>;
}

export interface IncidentLabel {
  readonly confirmedCause: ConfirmedCause;
  readonly labelSource: LabelSource;
  readonly linkedBug: string | null;
  readonly diagnosisCorrect: DiagnosisCorrect;
  readonly note: string | null;
}

export interface IncidentRecord {
  readonly incidentId: string;
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly invariantId: string;
  readonly reasonCode: IncidentReasonCode;
  readonly probeCounts: Readonly<Partial<Record<IncidentCountKey, number>>>;
  readonly openedAt: string;
  readonly closedAt: string | null;
  readonly transitions: readonly IncidentTransition[];
  readonly evidence: Readonly<Partial<Record<IncidentCountKey, number>>>;
  readonly diagnosis: IncidentDiagnosis | null;
  readonly playbook: IncidentPlaybook | null;
  readonly label: IncidentLabel | null;
}

/** What the screening hook answers for one free-text value. */
export type ScreenTextResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly patternName: string };

/** The pure screening hook port; infrastructure wires the lane-diff secret patterns behind it. */
export type ScreenTextFn = (text: string) => ScreenTextResult;

export type IncidentRecordRefusalReason =
  | 'malformed'
  | 'hostile-input'
  | 'unknown-schema-version'
  | 'unknown-enum'
  | 'invalid-number'
  | 'oversize-field'
  | 'screen-failed';

export type IncidentRecordValidationResult =
  | { readonly ok: true; readonly record: IncidentRecord }
  | { readonly ok: false; readonly reason: IncidentRecordRefusalReason };

/**
 * The bounded snapshot limits: O(own keys), one enumeration per object, and
 * oversized or hostile inputs refused before any deep traversal.
 */
const INCIDENT_SNAPSHOT_LIMITS = {
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: 64,
  maxNodes: 512,
  maxStringLength: 16_384,
} as const;

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const RECORD_KEYS: readonly string[] = [
  'incidentId',
  'schemaVersion',
  'projectId',
  'invariantId',
  'reasonCode',
  'probeCounts',
  'openedAt',
  'closedAt',
  'transitions',
  'evidence',
  'diagnosis',
  'playbook',
  'label',
];

const TRANSITION_KEYS: readonly string[] = ['state', 'at'];
const DIAGNOSIS_KEYS: readonly string[] = ['modelId', 'promptTemplateVersion', 'retrievedIncidentIds', 'text', 'suggestedAction'];
const PLAYBOOK_KEYS: readonly string[] = ['id', 'resultCode', 'counts'];
const LABEL_KEYS: readonly string[] = ['confirmedCause', 'labelSource', 'linkedBug', 'diagnosisCorrect', 'note'];

/** Hostile snapshot reasons map to `hostile-input`; everything structural maps below. */
function refusalFor(snapshot: Extract<PlainDataSnapshot, { ok: false }>): IncidentRecordRefusalReason {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return 'hostile-input';
    case 'non-finite-number':
    case 'negative-zero':
      return 'invalid-number';
    case 'too-long':
      return 'oversize-field';
    default:
      return 'malformed';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPollutingKeys(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => POLLUTING_KEYS.includes(key));
}

/** Exact own-key set check: every key allowed, every required key present. */
function hasExactKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.every((key) => allowed.includes(key)) && allowed.every((key) => keys.includes(key));
}

/** A wrong primitive type is `malformed`; a string outside the closed set is `unknown-enum`. */
function closedEnum<T extends string>(
  value: unknown,
  values: readonly T[],
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (!(values as readonly unknown[]).includes(value)) {
    return { ok: false, reason: 'unknown-enum' };
  }
  return { ok: true, value: value as T };
}

type CountMap = Readonly<Partial<Record<IncidentCountKey, number>>>;

/** Validates one count map: closed keys, finite non-negative numbers within `MAX_COUNT_VALUE`. */
function validateCountMap(
  value: unknown,
): { readonly ok: true; readonly counts: CountMap } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'malformed' };
  }
  if (hasPollutingKeys(value)) {
    return { ok: false, reason: 'hostile-input' };
  }
  const counts: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!(INCIDENT_COUNT_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: 'unknown-enum' };
    }
    // The snapshot already refused non-finite numbers and `-0` as
    // `invalid-number`, so what reaches here is a finite number or a wrong type.
    if (typeof raw !== 'number') {
      return { ok: false, reason: 'malformed' };
    }
    if (raw < 0 || raw > MAX_COUNT_VALUE) {
      return { ok: false, reason: 'invalid-number' };
    }
    counts[key] = raw;
  }
  return { ok: true, counts: Object.freeze(counts) };
}

type ScreenOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: IncidentRecordRefusalReason };

/**
 * Caps a free-text value to `maxLength`, then passes the capped text through
 * the screening hook. A screen hit drops the original value and yields
 * `redacted:<pattern-name>`; a missing or throwing hook is `screen-failed`.
 */
function screenAndCap(text: string, maxLength: number, screenText: ScreenTextFn): ScreenOutcome {
  const capped = text.length > maxLength ? text.slice(0, maxLength) : text;
  let result: ScreenTextResult;
  try {
    result = screenText(capped);
  } catch {
    return { ok: false, reason: 'screen-failed' };
  }
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: 'screen-failed' };
  }
  if (result.ok === true) {
    if (typeof result.text !== 'string') {
      return { ok: false, reason: 'screen-failed' };
    }
    // The hook's answer is re-capped so no path stores more than the limit.
    const screened = result.text.length > maxLength ? result.text.slice(0, maxLength) : result.text;
    return { ok: true, text: screened };
  }
  if (result.ok === false) {
    if (typeof result.patternName !== 'string') {
      return { ok: false, reason: 'screen-failed' };
    }
    // The pattern name is not content; the placeholder is still capped so no
    // stored free-text value exceeds the field limit.
    const placeholder = `redacted:${result.patternName}`;
    return { ok: true, text: placeholder.length > maxLength ? placeholder.slice(0, maxLength) : placeholder };
  }
  return { ok: false, reason: 'screen-failed' };
}

function validateTransition(
  value: unknown,
): { readonly ok: true; readonly transition: IncidentTransition } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'malformed' };
  }
  if (hasPollutingKeys(value)) {
    return { ok: false, reason: 'hostile-input' };
  }
  if (!hasExactKeys(value, TRANSITION_KEYS)) {
    return { ok: false, reason: 'malformed' };
  }
  const state = closedEnum(value.state, INCIDENT_TRANSITION_STATES);
  if (!state.ok) {
    return state;
  }
  if (typeof value.at !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, transition: Object.freeze({ state: state.value, at: value.at }) };
}

function validateDiagnosis(
  value: unknown,
  screenText: ScreenTextFn,
): { readonly ok: true; readonly diagnosis: IncidentDiagnosis } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'malformed' };
  }
  if (hasPollutingKeys(value)) {
    return { ok: false, reason: 'hostile-input' };
  }
  if (!hasExactKeys(value, DIAGNOSIS_KEYS)) {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof value.modelId !== 'string' || typeof value.promptTemplateVersion !== 'string'
    || typeof value.suggestedAction !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (value.modelId.length > MAX_CODE_LENGTH
    || value.promptTemplateVersion.length > MAX_CODE_LENGTH
    || value.suggestedAction.length > MAX_CODE_LENGTH) {
    return { ok: false, reason: 'oversize-field' };
  }
  if (!Array.isArray(value.retrievedIncidentIds)) {
    return { ok: false, reason: 'malformed' };
  }
  if (value.retrievedIncidentIds.length > MAX_RETRIEVED_INCIDENT_IDS) {
    return { ok: false, reason: 'oversize-field' };
  }
  for (const id of value.retrievedIncidentIds) {
    if (typeof id !== 'string') {
      return { ok: false, reason: 'malformed' };
    }
    if (id.length > MAX_INCIDENT_ID_LENGTH) {
      return { ok: false, reason: 'oversize-field' };
    }
  }
  if (typeof value.text !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  const screened = screenAndCap(value.text, MAX_DIAGNOSIS_TEXT_LENGTH, screenText);
  if (!screened.ok) {
    return screened;
  }
  return {
    ok: true,
    diagnosis: Object.freeze({
      modelId: value.modelId,
      promptTemplateVersion: value.promptTemplateVersion,
      retrievedIncidentIds: Object.freeze([...value.retrievedIncidentIds]),
      text: screened.text,
      suggestedAction: value.suggestedAction,
    }),
  };
}

function validatePlaybook(
  value: unknown,
): { readonly ok: true; readonly playbook: IncidentPlaybook } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'malformed' };
  }
  if (hasPollutingKeys(value)) {
    return { ok: false, reason: 'hostile-input' };
  }
  if (!hasExactKeys(value, PLAYBOOK_KEYS)) {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof value.id !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (value.id.length > MAX_CODE_LENGTH) {
    return { ok: false, reason: 'oversize-field' };
  }
  const resultCode = closedEnum(value.resultCode, INCIDENT_PLAYBOOK_RESULT_CODES);
  if (!resultCode.ok) {
    return resultCode;
  }
  const counts = validateCountMap(value.counts);
  if (!counts.ok) {
    return counts;
  }
  return { ok: true, playbook: Object.freeze({ id: value.id, resultCode: resultCode.value, counts: counts.counts }) };
}

function validateLabel(
  value: unknown,
  screenText: ScreenTextFn,
): { readonly ok: true; readonly label: IncidentLabel } | { readonly ok: false; readonly reason: IncidentRecordRefusalReason } {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'malformed' };
  }
  if (hasPollutingKeys(value)) {
    return { ok: false, reason: 'hostile-input' };
  }
  if (!hasExactKeys(value, LABEL_KEYS)) {
    return { ok: false, reason: 'malformed' };
  }
  const confirmedCause = closedEnum(value.confirmedCause, CONFIRMED_CAUSES);
  if (!confirmedCause.ok) {
    return confirmedCause;
  }
  const labelSource = closedEnum(value.labelSource, LABEL_SOURCES);
  if (!labelSource.ok) {
    return labelSource;
  }
  const diagnosisCorrect = closedEnum(value.diagnosisCorrect, DIAGNOSIS_CORRECT_VALUES);
  if (!diagnosisCorrect.ok) {
    return diagnosisCorrect;
  }
  if (value.linkedBug !== null) {
    if (typeof value.linkedBug !== 'string') {
      return { ok: false, reason: 'malformed' };
    }
    if (value.linkedBug.length > MAX_CODE_LENGTH) {
      return { ok: false, reason: 'oversize-field' };
    }
  }
  let note: string | null = null;
  if (value.note !== null) {
    if (typeof value.note !== 'string') {
      return { ok: false, reason: 'malformed' };
    }
    const screened = screenAndCap(value.note, MAX_LABEL_NOTE_LENGTH, screenText);
    if (!screened.ok) {
      return screened;
    }
    note = screened.text;
  }
  return {
    ok: true,
    label: Object.freeze({
      confirmedCause: confirmedCause.value,
      labelSource: labelSource.value,
      linkedBug: value.linkedBug,
      diagnosisCorrect: diagnosisCorrect.value,
      note,
    }),
  };
}

/**
 * Validates one untrusted incident record. The input is read ONCE through
 * `snapshotPlainData` with the bounded incident limits; every later read uses
 * the frozen snapshot. Every refusal is a typed reason and never throws.
 */
export function validateIncidentRecord(
  input: unknown,
  options: { readonly isProxy: IsProxy; readonly screenText: ScreenTextFn },
): IncidentRecordValidationResult {
  if (typeof options?.screenText !== 'function') {
    return { ok: false, reason: 'screen-failed' };
  }
  const snapshot = snapshotPlainData(input, options.isProxy, INCIDENT_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, reason: refusalFor(snapshot) };
  }
  if (!isPlainRecord(snapshot.value)) {
    return { ok: false, reason: 'malformed' };
  }
  const record = snapshot.value;
  if (hasPollutingKeys(record) || !hasExactKeys(record, RECORD_KEYS)) {
    return { ok: false, reason: hasPollutingKeys(record) ? 'hostile-input' : 'malformed' };
  }
  if (typeof record.schemaVersion !== 'number') {
    return { ok: false, reason: 'malformed' };
  }
  if (record.schemaVersion !== INCIDENT_RECORD_SCHEMA_VERSION) {
    return { ok: false, reason: 'unknown-schema-version' };
  }
  if (typeof record.openedAt !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof record.incidentId !== 'string' || typeof record.projectId !== 'string'
    || typeof record.invariantId !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (record.incidentId.length > MAX_INCIDENT_ID_LENGTH
    || record.projectId.length > MAX_INCIDENT_ID_LENGTH
    || record.invariantId.length > MAX_INCIDENT_ID_LENGTH) {
    return { ok: false, reason: 'oversize-field' };
  }
  const reasonCode = closedEnum(record.reasonCode, INCIDENT_REASON_CODES);
  if (!reasonCode.ok) {
    return reasonCode;
  }
  const probeCounts = validateCountMap(record.probeCounts);
  if (!probeCounts.ok) {
    return probeCounts;
  }
  const evidence = validateCountMap(record.evidence);
  if (!evidence.ok) {
    return evidence;
  }
  if (record.closedAt !== null && typeof record.closedAt !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (!Array.isArray(record.transitions)) {
    return { ok: false, reason: 'malformed' };
  }
  if (record.transitions.length > MAX_TRANSITIONS) {
    return { ok: false, reason: 'oversize-field' };
  }
  const transitions: IncidentTransition[] = [];
  for (const raw of record.transitions) {
    const transition = validateTransition(raw);
    if (!transition.ok) {
      return transition;
    }
    transitions.push(transition.transition);
  }
  let diagnosis: IncidentDiagnosis | null = null;
  if (record.diagnosis !== null) {
    const checked = validateDiagnosis(record.diagnosis, options.screenText);
    if (!checked.ok) {
      return checked;
    }
    diagnosis = checked.diagnosis;
  }
  let playbook: IncidentPlaybook | null = null;
  if (record.playbook !== null) {
    const checked = validatePlaybook(record.playbook);
    if (!checked.ok) {
      return checked;
    }
    playbook = checked.playbook;
  }
  let label: IncidentLabel | null = null;
  if (record.label !== null) {
    const checked = validateLabel(record.label, options.screenText);
    if (!checked.ok) {
      return checked;
    }
    label = checked.label;
  }
  const frozenRecord: IncidentRecord = Object.freeze({
    incidentId: record.incidentId,
    schemaVersion: 1,
    projectId: record.projectId,
    invariantId: record.invariantId,
    reasonCode: reasonCode.value,
    probeCounts: probeCounts.counts,
    openedAt: record.openedAt,
    closedAt: record.closedAt,
    transitions: Object.freeze(transitions),
    evidence: evidence.counts,
    diagnosis,
    playbook,
    label,
  });
  return Object.freeze({ ok: true, record: frozenRecord });
}
