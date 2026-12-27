/**
 * StallAttentionAdapter implements StallAttentionPort by delegating in-process
 * to operator-coordination's record, clear and list attention use cases, bound
 * by the composition root (the delegate pattern of ChainAttentionAdapter).
 *
 * One item per stalled run: kind `conductor-stall`, subject `{ kind: 'run',
 * ref: <runId> }`, so a repeat refreshes the open item and a second never
 * appears. The summary is fixed text composed here from ids, the park class or the state
 * and the age rounded down to five minutes (so an item is not rewritten every
 * pass for a minute's change), and starts with the stall key `stall:<runId>`.
 * Never caller text, never a path. Clear resolves by key as `resolved` via
 * `machine`. A refused or thrown delegate call is a refusal value; the
 * adapter never throws. A delegate answer is read once through the
 * plain-data snapshot and must carry exactly the keys its outcome declares:
 * an unknown key, a reserved key or a missing key is a malformed answer and
 * is refused as `unreadable`, never read as a success.
 */

import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { PlainDataLimits } from '@fleet/shared';

import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import { parseParkClass } from '../../domain/park-class.js';
import {
  RESERVATION_STALL_ATTENTION_KIND,
  STALL_ATTENTION_KIND,
  stallAttentionKey,
} from '../../domain/stall-attention.js';
import { LANE_RUN_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import type {
  ClearReservationStallCommand,
  ClearStallAttentionCommand,
  ClearStallAttentionResult,
  ListOpenReservationStallsResult,
  ListOpenRunAttentionResult,
  ListOpenStallAttentionResult,
  LoadHeldReservationsResult,
  OpenRunAttentionItem,
  RaiseReservationStallCommand,
  RaiseStallAttentionCommand,
  RaiseStallAttentionResult,
  StallAttentionPort,
} from '../../application/ports/out/StallAttentionPort.out-port.js';

/** The actor stall items are raised and resolved as. */
export const STALL_ATTENTION_ACTOR = 'conductor';

const CLEAR_VIA = 'machine';
const AGE_BUCKET_MINUTES = 5;
const UNKNOWN_STATE = 'unknown';
const SLUG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ATTENTION_KIND_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SLOT_INDEX = 100_000;
const RAISE_RESERVATION_KEYS: readonly string[] = [
  'projectId',
  'workOrderId',
  'reservationId',
  'slotIndex',
  'attemptId',
];
const CLEAR_RESERVATION_KEYS: readonly string[] = ['projectId', 'reservationId'];
const COMMAND_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 256,
});
const OPEN_RESERVATION_STALLS_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: 1000,
  maxNodes: 35_000,
  maxStringLength: 2048,
});
/**
 * The bounds of one delegate answer: the clear answer carries the cleared
 * items, so the array bound matches the open-item bound of one pass.
 */
const RESERVATION_ANSWER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: 1000,
  maxNodes: 35_000,
  maxStringLength: 2048,
});
/**
 * The exact keys a delegate answer carries for each outcome. A raise answer
 * names the stored item, its revision and the previous raise time; a clear
 * answer names the cleared items; a refusal names its code and its reason.
 * An answer with an unknown key, a reserved key or a missing key is
 * malformed: it is refused, never read as a success.
 */
const RAISE_ANSWER_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['raised', ['outcome', 'item', 'revision', 'previousRaisedAtIso']],
  ['refreshed', ['outcome', 'item', 'revision', 'previousRaisedAtIso']],
  ['reopened', ['outcome', 'item', 'revision', 'previousRaisedAtIso']],
  ['refused', ['outcome', 'code', 'reason']],
]);
const CLEAR_ANSWER_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['cleared', ['outcome', 'items']],
  ['unchanged', ['outcome', 'items']],
  ['not-found', ['outcome']],
  ['refused', ['outcome', 'code', 'reason']],
]);

export interface StallAttentionDelegate {
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem?: (request: unknown, via: string, actor: string) => Promise<unknown>;
  readonly listAttentionItems?: (request: {
    readonly kind?: string;
    readonly state: 'open';
  }) => Promise<unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own data property only: an accessor reads as undefined and never runs. */
function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(source, key)?.value;
}

/** Whether `source` has the key as an own data property, `undefined` included; a non-object has none. */
function hasOwnField(source: unknown, key: string): boolean {
  if (typeof source !== 'object' || source === null) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(source, key);
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && LANE_RUN_ID_PATTERN.test(value);
}

function validSlugId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SLUG_ID_PATTERN.test(value) &&
    !containsSecretShape(value) &&
    !RESERVED_KEYS.has(value)
  );
}

function validProjectId(value: unknown): value is string {
  return validSlugId(value);
}

function validWorkOrderId(value: unknown): value is string {
  return validSlugId(value);
}

function validAttentionKind(value: unknown): value is string {
  return typeof value === 'string' && ATTENTION_KIND_PATTERN.test(value) && !containsSecretShape(value);
}

/** The command as a plain-data snapshot with exactly the declared keys; null unless valid. */
function snapshotCommand(raw: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | null {
  const snapshot = snapshotPlainData(raw, types.isProxy, COMMAND_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !isPlainObject(snapshot.value)) {
    return null;
  }
  const record = snapshot.value;
  if (Object.keys(record).length !== keys.length) {
    return null;
  }
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) {
      return null;
    }
  }
  return record;
}

/**
 * The answer as a plain-data snapshot with exactly the keys its outcome
 * declares: an unknown key, a reserved key or a missing key is malformed, so
 * the answer is refused instead of read as a success.
 */
function snapshotAnswer(
  answer: unknown,
  expectedKeys: ReadonlyMap<string, readonly string[]>,
): Readonly<Record<string, unknown>> | null {
  const snapshot = snapshotPlainData(answer, types.isProxy, RESERVATION_ANSWER_LIMITS);
  if (!snapshot.ok || !isPlainObject(snapshot.value)) {
    return null;
  }
  const record = snapshot.value;
  const outcome = record['outcome'];
  if (typeof outcome !== 'string') {
    return null;
  }
  const keys = expectedKeys.get(outcome);
  if (keys === undefined) {
    return null;
  }
  const ownKeys = Object.keys(record);
  if (ownKeys.length !== keys.length) {
    return null;
  }
  for (const key of ownKeys) {
    if (RESERVED_KEYS.has(key) || !keys.includes(key)) {
      return null;
    }
  }
  return record;
}

/** The stored item a raise answer names, its revision and its previous raise time. */
function isRaisePayload(record: Readonly<Record<string, unknown>>): boolean {
  const revision = record['revision'];
  const previousRaisedAtIso = record['previousRaisedAtIso'];
  return (
    isPlainObject(record['item']) &&
    typeof revision === 'number' &&
    Number.isSafeInteger(revision) &&
    revision >= 0 &&
    (previousRaisedAtIso === null || typeof previousRaisedAtIso === 'string')
  );
}

/** The refusal code and reason a refusal answer names. */
function isRefusalPayload(
  record: Readonly<Record<string, unknown>>,
): record is { readonly code: string; readonly reason: string } {
  return typeof record['code'] === 'string' && typeof record['reason'] === 'string';
}

function raiseAnswerOf(answer: unknown): RaiseStallAttentionResult {
  const record = snapshotAnswer(answer, RAISE_ANSWER_KEYS);
  if (record === null) {
    return { outcome: 'refused', reasonCode: 'unreadable' };
  }
  const outcome = record['outcome'];
  if (outcome === 'raised' || outcome === 'refreshed' || outcome === 'reopened') {
    return isRaisePayload(record) ? { outcome, reasonCode: null } : { outcome: 'refused', reasonCode: 'unreadable' };
  }
  if (isRefusalPayload(record)) {
    return { outcome: 'refused', reasonCode: record['code'] };
  }
  return { outcome: 'refused', reasonCode: 'unreadable' };
}

function clearAnswerOf(answer: unknown): ClearStallAttentionResult {
  const record = snapshotAnswer(answer, CLEAR_ANSWER_KEYS);
  if (record === null) {
    return { outcome: 'refused', reasonCode: 'unreadable' };
  }
  const outcome = record['outcome'];
  if (outcome === 'cleared' || outcome === 'unchanged') {
    return Array.isArray(record['items']) ? { outcome, reasonCode: null } : { outcome: 'refused', reasonCode: 'unreadable' };
  }
  if (outcome === 'not-found') {
    return { outcome: 'not-found', reasonCode: null };
  }
  if (isRefusalPayload(record)) {
    return { outcome: 'refused', reasonCode: record['code'] };
  }
  return { outcome: 'refused', reasonCode: 'unreadable' };
}

function summaryOf(runId: string, workOrderId: string, parkClass: string, ageMinutes: number): string {
  const bucket = Math.floor(ageMinutes / AGE_BUCKET_MINUTES) * AGE_BUCKET_MINUTES;
  return `${stallAttentionKey(runId)} class=${parkClass} parked>=${bucket}m work-order=${workOrderId}`;
}

/** An unknown state carries no age; every other idle state carries whole minutes. */
function isIdleAge(state: string, value: unknown): value is number | null {
  if (state === UNKNOWN_STATE) {
    return value === null;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function idleSummaryOf(runId: string, workOrderId: string, state: string, ageMinutes: number | null): string {
  if (ageMinutes === null) {
    return `${stallAttentionKey(runId)} state=unknown idle=unknown work-order=${workOrderId}`;
  }
  const bucket = Math.floor(ageMinutes / AGE_BUCKET_MINUTES) * AGE_BUCKET_MINUTES;
  return `${stallAttentionKey(runId)} state=${state} idle>=${bucket}m work-order=${workOrderId}`;
}

export class StallAttentionAdapter implements StallAttentionPort {
  constructor(
    private readonly delegate?: StallAttentionDelegate,
    private readonly executionJournal?: Pick<ExecutionJournalPort, 'listActiveReservations'>,
  ) {}

  async raiseStallAttention(raw: RaiseStallAttentionCommand): Promise<RaiseStallAttentionResult> {
    try {
      const projectId = ownValue(raw, 'projectId');
      const runId = ownValue(raw, 'runId');
      const workOrderId = ownValue(raw, 'workOrderId');
      const ageMinutes = ownValue(raw, 'ageMinutes');
      const parkClass = parseParkClass(ownValue(raw, 'parkClass'));
      const state = ownValue(raw, 'state');
      // Presence is an own data property: a field set to `undefined` is still a field, so a
      // command carrying both `parkClass` and `state` (even as `undefined`) is malformed.
      const hasParkClass = hasOwnField(raw, 'parkClass');
      const hasState = hasOwnField(raw, 'state');
      // Exactly one of `parkClass` (parked) and `state` (idle) is allowed; both or neither is malformed.
      if (hasParkClass === hasState) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      let summary: string;
      if (hasParkClass) {
        if (
          !validProjectId(projectId) ||
          !validRunId(runId) ||
          !validWorkOrderId(workOrderId) ||
          parkClass === undefined ||
          typeof ageMinutes !== 'number' ||
          !Number.isSafeInteger(ageMinutes) ||
          ageMinutes < 0
        ) {
          return { outcome: 'refused', reasonCode: 'invalid-request' };
        }
        summary = summaryOf(runId, workOrderId, parkClass, ageMinutes);
      } else {
        if (
          !validProjectId(projectId) ||
          !validRunId(runId) ||
          !validWorkOrderId(workOrderId) ||
          typeof state !== 'string' ||
          (state !== UNKNOWN_STATE && !LANE_RUN_STATES.includes(state as LaneRunStateValue)) ||
          !isIdleAge(state, ageMinutes)
        ) {
          return { outcome: 'refused', reasonCode: 'invalid-request' };
        }
        summary = idleSummaryOf(runId, workOrderId, state, ageMinutes);
      }
      const record = this.delegate?.recordAttentionItem;
      if (record === undefined) {
        return { outcome: 'refused', reasonCode: 'not-configured' };
      }
      const answer = await record(
        {
          projectId,
          kind: STALL_ATTENTION_KIND,
          subject: { kind: 'run', ref: runId },
          workOrderId,
          summary,
        },
        STALL_ATTENTION_ACTOR,
      );
      if (
        isPlainObject(answer) &&
        (answer.outcome === 'raised' || answer.outcome === 'refreshed' || answer.outcome === 'reopened')
      ) {
        return { outcome: answer.outcome, reasonCode: null };
      }
      if (isPlainObject(answer) && answer.outcome === 'refused') {
        return { outcome: 'refused', reasonCode: typeof answer.code === 'string' ? answer.code : 'unreadable' };
      }
      return { outcome: 'refused', reasonCode: 'unreadable' };
    } catch {
      return { outcome: 'refused', reasonCode: 'unreadable' };
    }
  }

  async clearStallAttention(raw: ClearStallAttentionCommand): Promise<ClearStallAttentionResult> {
    try {
      const projectId = ownValue(raw, 'projectId');
      const runId = ownValue(raw, 'runId');
      if (!validProjectId(projectId) || !validRunId(runId)) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const clear = this.delegate?.clearAttentionItem;
      if (clear === undefined) {
        return { outcome: 'refused', reasonCode: 'not-configured' };
      }
      const answer = await clear(
        {
          action: 'resolve',
          projectId,
          kind: STALL_ATTENTION_KIND,
          subject: { kind: 'run', ref: runId },
          reason: 'resolved',
        },
        CLEAR_VIA,
        STALL_ATTENTION_ACTOR,
      );
      if (
        isPlainObject(answer) &&
        (answer.outcome === 'cleared' || answer.outcome === 'unchanged' || answer.outcome === 'not-found')
      ) {
        return { outcome: answer.outcome, reasonCode: null };
      }
      if (isPlainObject(answer) && answer.outcome === 'refused') {
        return { outcome: 'refused', reasonCode: typeof answer.code === 'string' ? answer.code : 'unreadable' };
      }
      return { outcome: 'refused', reasonCode: 'unreadable' };
    } catch {
      return { outcome: 'refused', reasonCode: 'unreadable' };
    }
  }

  async listOpenStallAttention(): Promise<ListOpenStallAttentionResult> {
    try {
      const list = this.delegate?.listAttentionItems;
      if (list === undefined) {
        return { outcome: 'unavailable' };
      }
      const answer = await list({ kind: STALL_ATTENTION_KIND, state: 'open' });
      const entries = ownValue(answer, 'items');
      if (!Array.isArray(entries)) {
        return { outcome: 'unavailable' };
      }
      const items: ClearStallAttentionCommand[] = [];
      for (const entry of entries) {
        const item = ownValue(entry, 'item');
        const projectId = ownValue(item, 'projectId');
        const subject = ownValue(item, 'subject');
        const runId = ownValue(subject, 'ref');
        if (ownValue(item, 'kind') === STALL_ATTENTION_KIND && ownValue(subject, 'kind') === 'run' && validProjectId(projectId) && validRunId(runId)) {
          items.push({ projectId, runId });
        }
      }
      return { outcome: 'found', items };
    } catch {
      return { outcome: 'unavailable' };
    }
  }

  /**
   * U7: every open attention item whose subject is a run, across all item
   * kinds. Lists with no kind filter so park notices and any later run-scoped
   * kind come through the same read. An unreadable store is a value, never a
   * throw; entries whose ids or kind fail screening are dropped.
   */
  async listOpenRunAttention(): Promise<ListOpenRunAttentionResult> {
    try {
      const list = this.delegate?.listAttentionItems;
      if (list === undefined) {
        return { outcome: 'unavailable' };
      }
      const answer = await list({ state: 'open' });
      const entries = ownValue(answer, 'items');
      if (!Array.isArray(entries)) {
        return { outcome: 'unavailable' };
      }
      const items: OpenRunAttentionItem[] = [];
      for (const entry of entries) {
        const item = ownValue(entry, 'item');
        const projectId = ownValue(item, 'projectId');
        const kind = ownValue(item, 'kind');
        const subject = ownValue(item, 'subject');
        const runId = ownValue(subject, 'ref');
        if (ownValue(subject, 'kind') === 'run' && validProjectId(projectId) && validAttentionKind(kind) && validRunId(runId)) {
          items.push({ projectId, kind, runId });
        }
      }
      return { outcome: 'found', items };
    } catch {
      return { outcome: 'unavailable' };
    }
  }

  /**
   * U7: resolve one open run-subject attention item by key as `resolved` via
   * `machine`, whatever its kind. The store never deletes: the item moves to
   * `cleared` and keeps its audit record. A refused or thrown delegate call is
   * a refusal value; the adapter never throws.
   */
  async resolveRunAttention(raw: OpenRunAttentionItem): Promise<ClearStallAttentionResult> {
    try {
      const projectId = ownValue(raw, 'projectId');
      const kind = ownValue(raw, 'kind');
      const runId = ownValue(raw, 'runId');
      if (!validProjectId(projectId) || !validAttentionKind(kind) || !validRunId(runId)) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const clear = this.delegate?.clearAttentionItem;
      if (clear === undefined) {
        return { outcome: 'refused', reasonCode: 'not-configured' };
      }
      const answer = await clear(
        {
          action: 'resolve',
          projectId,
          kind,
          subject: { kind: 'run', ref: runId },
          reason: 'resolved',
        },
        CLEAR_VIA,
        STALL_ATTENTION_ACTOR,
      );
      if (
        isPlainObject(answer) &&
        (answer.outcome === 'cleared' || answer.outcome === 'unchanged' || answer.outcome === 'not-found')
      ) {
        return { outcome: answer.outcome, reasonCode: null };
      }
      if (isPlainObject(answer) && answer.outcome === 'refused') {
        return { outcome: 'refused', reasonCode: typeof answer.code === 'string' ? answer.code : 'unreadable' };
      }
      return { outcome: 'refused', reasonCode: 'unreadable' };
    } catch {
      return { outcome: 'refused', reasonCode: 'unreadable' };
    }
  }

  /** The held reservations read from the execution journal; absent or unreadable is `unavailable`. */
  async loadHeldReservations(): Promise<LoadHeldReservationsResult> {
    try {
      if (this.executionJournal === undefined) {
        return { outcome: 'unavailable' };
      }
      const reservations = await this.executionJournal.listActiveReservations();
      if (!Array.isArray(reservations)) {
        return { outcome: 'unavailable' };
      }
      return { outcome: 'read', reservations };
    } catch {
      return { outcome: 'unavailable' };
    }
  }

  /**
   * Raises one `reservation-stall` item keyed by the held reservation. The
   * command is read once through the plain-data snapshot; invalid or hostile
   * input is refused without calling the delegate.
   */
  async raiseReservationStall(raw: RaiseReservationStallCommand): Promise<RaiseStallAttentionResult> {
    try {
      const command = snapshotCommand(raw, RAISE_RESERVATION_KEYS);
      if (command === null) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const projectId = command['projectId'];
      const workOrderId = command['workOrderId'];
      const reservationId = command['reservationId'];
      const slotIndex = command['slotIndex'];
      const attemptId = command['attemptId'];
      if (
        !validSlugId(projectId) ||
        !validSlugId(workOrderId) ||
        !validSlugId(reservationId) ||
        typeof slotIndex !== 'number' ||
        !Number.isSafeInteger(slotIndex) ||
        slotIndex < 0 ||
        slotIndex > MAX_SLOT_INDEX ||
        !validSlugId(attemptId)
      ) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const record = this.delegate?.recordAttentionItem;
      if (record === undefined) {
        return { outcome: 'refused', reasonCode: 'not-configured' };
      }
      const summary = `reservation-stall reservation=${reservationId} slot=${slotIndex} attempt=${attemptId}`;
      const answer = await record(
        {
          projectId,
          kind: RESERVATION_STALL_ATTENTION_KIND,
          subject: { kind: 'reservation', ref: reservationId },
          workOrderId,
          summary,
        },
        STALL_ATTENTION_ACTOR,
      );
      return raiseAnswerOf(answer);
    } catch {
      return { outcome: 'refused', reasonCode: 'unreadable' };
    }
  }

  /** Resolves one open `reservation-stall` item keyed by the held reservation. */
  async clearReservationStall(raw: ClearReservationStallCommand): Promise<ClearStallAttentionResult> {
    try {
      const command = snapshotCommand(raw, CLEAR_RESERVATION_KEYS);
      if (command === null) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const projectId = command['projectId'];
      const reservationId = command['reservationId'];
      if (!validSlugId(projectId) || !validSlugId(reservationId)) {
        return { outcome: 'refused', reasonCode: 'invalid-request' };
      }
      const clear = this.delegate?.clearAttentionItem;
      if (clear === undefined) {
        return { outcome: 'refused', reasonCode: 'not-configured' };
      }
      const answer = await clear(
        {
          action: 'resolve',
          projectId,
          kind: RESERVATION_STALL_ATTENTION_KIND,
          subject: { kind: 'reservation', ref: reservationId },
          reason: 'resolved',
        },
        CLEAR_VIA,
        STALL_ATTENTION_ACTOR,
      );
      return clearAnswerOf(answer);
    } catch {
      return { outcome: 'refused', reasonCode: 'unreadable' };
    }
  }

  /**
   * The open `reservation-stall` attention items: the delegate's answer is
   * read once through the plain-data snapshot, and only reservation subjects
   * with valid slug ids are kept. A missing delegate, throw, snapshot refusal
   * or non-array list is `unavailable`.
   */
  async listOpenReservationStalls(): Promise<ListOpenReservationStallsResult> {
    try {
      const list = this.delegate?.listAttentionItems;
      if (list === undefined) {
        return { outcome: 'unavailable' };
      }
      const answer = await list({ kind: RESERVATION_STALL_ATTENTION_KIND, state: 'open' });
      const snapshot = snapshotPlainData(answer, types.isProxy, OPEN_RESERVATION_STALLS_LIMITS);
      if (!snapshot.ok || !isPlainObject(snapshot.value)) {
        return { outcome: 'unavailable' };
      }
      const entries = snapshot.value['items'];
      if (!Array.isArray(entries)) {
        return { outcome: 'unavailable' };
      }
      const items: ClearReservationStallCommand[] = [];
      for (const entry of entries) {
        if (!isPlainObject(entry)) {
          continue;
        }
        const item = entry['item'];
        if (!isPlainObject(item)) {
          continue;
        }
        const subject = item['subject'];
        if (!isPlainObject(subject)) {
          continue;
        }
        const projectId = item['projectId'];
        const reservationId = subject['ref'];
        if (
          item['kind'] === RESERVATION_STALL_ATTENTION_KIND &&
          subject['kind'] === 'reservation' &&
          validSlugId(projectId) &&
          validSlugId(reservationId)
        ) {
          items.push({ projectId, reservationId });
        }
      }
      return { outcome: 'found', items };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}
