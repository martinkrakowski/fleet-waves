/**
 * Manual action records say that a person or the orchestrator stepped into a
 * run by hand — ids, enums, codes and one time, never free text or a
 * credential. They are pure facts and grant nothing. Both functions copy their
 * argument once through `snapshotPlainData` and read only the copy; a refusal
 * carries no input value.
 */

import { containsSecretShape, snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import { readPlainObject } from './record-input.js';

export const MANUAL_ACTION_RECORD_VERSION = 1 as const;

export const MANUAL_ACTION_KINDS = [
  'forced-fix', 'verdict-reversed', 'finding-dismissed', 'manual-rescue', 'manual-action',
] as const;
export type ManualActionKind = (typeof MANUAL_ACTION_KINDS)[number];

export const MANUAL_ACTION_RULE_STATUSES = ['candidate', 'linked', 'dismissed'] as const;
export type ManualActionRuleStatus = (typeof MANUAL_ACTION_RULE_STATUSES)[number];

export interface ManualActionRecord {
  readonly version: typeof MANUAL_ACTION_RECORD_VERSION;
  readonly id: string;
  readonly recordedAtIso: string;
  readonly actor: string;
  readonly kind: ManualActionKind;
  readonly reasonCode: string;
  readonly runId: string | null;
  readonly unitId: string | null;
  /** Required for every kind but `manual-action`. */
  readonly findingId: string | null;
  readonly ruleStatus: ManualActionRuleStatus;
  /** A string exactly when `ruleStatus` is `linked`. */
  readonly ruleRef: string | null;
}

export type ManualActionRefusal = { readonly ok: false; readonly reason: 'invalid-input' };

export type ManualActionParseResult =
  | { readonly ok: true; readonly record: ManualActionRecord }
  | ManualActionRefusal;

export type ManualActionSummaryResult =
  | {
      readonly ok: true;
      readonly total: number;
      readonly byKind: Readonly<Record<ManualActionKind, number>>;
      readonly byReason: readonly { readonly reasonCode: string; readonly count: number }[];
      /** Ids of counted `candidate` records, oldest first, then by id. */
      readonly openCandidates: readonly string[];
    }
  | ManualActionRefusal;

const RECORD_KEYS = [
  'version', 'id', 'recordedAtIso', 'actor', 'kind', 'reasonCode',
  'runId', 'unitId', 'findingId', 'ruleStatus', 'ruleRef',
] as const;
const SUMMARY_KEYS = ['records', 'sinceIso', 'untilIso'] as const;

const MAX_RECORDS = 1024;
/** Sized for a summary of `MAX_RECORDS` records: the root, its values, then each record's values. */
const LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: RECORD_KEYS.length,
  maxArrayLength: MAX_RECORDS,
  maxNodes: 1 + SUMMARY_KEYS.length + MAX_RECORDS * (1 + RECORD_KEYS.length),
  maxStringLength: 128,
});

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const ISO_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{3})?Z$/;

const REFUSAL: ManualActionRefusal = Object.freeze({ ok: false, reason: 'invalid-input' });

/** The instant in milliseconds, or null unless the value is a real zoned date-time. */
function parseInstant(value: unknown): number | null {
  const match = typeof value === 'string' ? ISO_PATTERN.exec(value) : null;
  if (match === null) {
    return null;
  }
  const millis = Date.parse(match[0]);
  // A rolled-over date (31 February, hour 24) does not print back as it was written.
  const canonical = `${match[1]}${match[2] ?? '.000'}Z`;
  return Number.isFinite(millis) && new Date(millis).toISOString() === canonical ? millis : null;
}

function isText(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value) && !containsSecretShape(value);
}

function isOptionalId(value: unknown): value is string | null {
  return value === null || isText(value, ID_PATTERN);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

type Identity = Pick<ManualActionRecord, 'id' | 'recordedAtIso' | 'actor' | 'kind' | 'reasonCode'>;

function readIdentity(fields: Record<string, unknown>): Identity | null {
  const { id, recordedAtIso, actor, kind, reasonCode } = fields;
  if (!isText(id, ID_PATTERN) || !isText(actor, ID_PATTERN) || !isText(reasonCode, REASON_CODE_PATTERN)) {
    return null;
  }
  if (typeof recordedAtIso !== 'string' || parseInstant(recordedAtIso) === null) {
    return null;
  }
  return isOneOf(MANUAL_ACTION_KINDS, kind) ? { id, recordedAtIso, actor, kind, reasonCode } : null;
}

type Links = Pick<ManualActionRecord, 'runId' | 'unitId' | 'findingId' | 'ruleStatus' | 'ruleRef'>;

function readLinks(fields: Record<string, unknown>): Links | null {
  const { runId, unitId, findingId, ruleStatus, ruleRef } = fields;
  if (!isOptionalId(runId) || !isOptionalId(unitId) || !isOptionalId(findingId) || !isOptionalId(ruleRef)) {
    return null;
  }
  if (!isOneOf(MANUAL_ACTION_RULE_STATUSES, ruleStatus) || (ruleStatus === 'linked') !== (ruleRef !== null)) {
    return null;
  }
  return { runId, unitId, findingId, ruleStatus, ruleRef };
}

/** One record from an already-snapshotted value. */
function readRecord(value: unknown): ManualActionRecord | null {
  const fields = readPlainObject(value, RECORD_KEYS);
  if (fields === null || fields.version !== MANUAL_ACTION_RECORD_VERSION) {
    return null;
  }
  const identity = readIdentity(fields);
  const links = readLinks(fields);
  if (identity === null || links === null) {
    return null;
  }
  if (identity.kind !== 'manual-action' && links.findingId === null) {
    return null;
  }
  return Object.freeze({ version: MANUAL_ACTION_RECORD_VERSION, ...identity, ...links });
}

export function parseManualActionRecord(input: unknown, isProxy: IsProxy): ManualActionParseResult {
  const snapshot = snapshotPlainData(input, isProxy, LIMITS);
  const record = snapshot.ok ? readRecord(snapshot.value) : null;
  return record === null ? REFUSAL : Object.freeze({ ok: true, record });
}

/** Every record, or null when one is bad or two share an id. */
function readRecords(value: unknown): ManualActionRecord[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const records: ManualActionRecord[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    const record = readRecord(item);
    if (record === null || ids.has(record.id)) {
      return null;
    }
    ids.add(record.id);
    records.push(record);
  }
  return records;
}

interface SummaryRequest {
  readonly records: readonly ManualActionRecord[];
  readonly since: number;
  readonly until: number;
}

function readSummaryRequest(value: unknown): SummaryRequest | null {
  const fields = readPlainObject(value, SUMMARY_KEYS);
  if (fields === null) {
    return null;
  }
  const since = parseInstant(fields.sinceIso);
  const until = parseInstant(fields.untilIso);
  if (since === null || until === null || since > until) {
    return null;
  }
  const records = readRecords(fields.records);
  return records === null ? null : { records, since, until };
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function summarize({ records, since, until }: SummaryRequest): ManualActionSummaryResult {
  const counted = records
    .map((record) => ({ record, at: Date.parse(record.recordedAtIso) }))
    .filter(({ at }) => at >= since && at < until)
    .sort((left, right) => left.at - right.at || compareText(left.record.id, right.record.id));
  const byKind: Record<ManualActionKind, number> = {
    'forced-fix': 0,
    'verdict-reversed': 0,
    'finding-dismissed': 0,
    'manual-rescue': 0,
    'manual-action': 0,
  };
  const reasons = new Map<string, number>();
  for (const { record } of counted) {
    byKind[record.kind] += 1;
    reasons.set(record.reasonCode, (reasons.get(record.reasonCode) ?? 0) + 1);
  }
  const byReason = [...reasons]
    .sort(([left], [right]) => compareText(left, right))
    .map(([reasonCode, count]) => Object.freeze({ reasonCode, count }));
  const openCandidates = counted
    .filter(({ record }) => record.ruleStatus === 'candidate')
    .map(({ record }) => record.id);
  return Object.freeze({
    ok: true,
    total: counted.length,
    byKind: Object.freeze(byKind),
    byReason: Object.freeze(byReason),
    openCandidates: Object.freeze(openCandidates),
  });
}

export function summarizeManualActions(input: unknown, isProxy: IsProxy): ManualActionSummaryResult {
  const snapshot = snapshotPlainData(input, isProxy, LIMITS);
  const request = snapshot.ok ? readSummaryRequest(snapshot.value) : null;
  return request === null ? REFUSAL : summarize(request);
}
