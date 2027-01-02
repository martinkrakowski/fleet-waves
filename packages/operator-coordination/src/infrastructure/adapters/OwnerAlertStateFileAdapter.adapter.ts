// @generated adapter scaffold — refined for the owner-alert state store.
/**
 * OwnerAlertStateFileAdapter: the owner-alert delivery state as one versioned
 * JSON file under the store's own lock. The file is always
 * `<stateDir>/alerts/state.json`, a folder no other store uses, and the lock of
 * the store is `<file>.lock`: by default every read and every save happens under
 * that lock, and every write replaces the whole file atomically. A store opened
 * read-only reads the file directly without a lock and refuses every save, so it
 * creates nothing and never waits on a running tick. A damaged, truncated,
 * wrong-version or oversized file is unreadable: it is never read as an empty
 * state and never overwritten by a save.
 *
 * The size of this store is bounded by its byte budget alone. How many sends
 * the store remembers is the planner's business: the planner keeps the sends
 * of the window its policy allows, and that window grows with the policy, so a
 * count of sends fixed here would refuse states the planner produced and then
 * stall every later save.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  initialOwnerAlertStoreState,
  OWNER_ALERT_STATE_SCHEMA_VERSION,
  type OwnerAlertStatePort,
  type OwnerAlertStateReadResult,
  type OwnerAlertStateSaveResult,
  type OwnerAlertStateUnreadableReason,
  type OwnerAlertStoreState,
} from '../../application/ports/out/OwnerAlertStatePort.out-port.js';
import {
  LATER_OWNER_ALERT_TOPICS,
  MAX_HELD_MERGES,
  OWNER_ALERT_TOPICS,
  initialOwnerAlertPlanState,
  isHeldMergeKey,
  type OwnerAlertMessageKind,
  type OwnerAlertTopic,
  type OwnerAlertTopicState,
} from '../../domain/owner-alert-plan.js';
import { FileLockTimeoutError, withFileLock, writeJsonAtomically } from './file-store.js';

/** The one file this store owns, relative to the state directory. */
export const OWNER_ALERT_STATE_FILE = 'alerts/state.json';

/** A store file larger than this is refused rather than read into memory. */
export const OWNER_ALERT_STATE_MAX_BYTES = 256 * 1024;

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const MAX_LOCK_TIMEOUT_MS = 60_000;
const MAX_UNREADABLE_STREAK = 1_000_000;
const MAX_TIMESTAMP_LENGTH = 64;
const CLAIM_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const FAILURE_CODE_PATTERN = /^[a-z][a-z-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** An ISO time that names its zone; without one it would be read in the zone of the host. */
const ZONED_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const MESSAGE_KINDS: readonly OwnerAlertMessageKind[] = ['alert', 'reminder', 'solved', 'morning'];

/** One field of a fixed shape: its name and how its value is judged. */
type Shape = readonly (readonly [string, (value: unknown) => boolean])[];

/** A plain object with no inherited payload: an array or a class instance is refused. */
function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  return value as Record<string, unknown>;
}

/** An object whose own keys are exactly the fields of the shape, each one acceptable. */
function hasShape(value: unknown, shape: Shape): boolean {
  const record = asPlainObject(value);
  if (record === null) return false;
  const keys = Object.keys(record);
  if (keys.length !== shape.length) return false;
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false;
    const rule = shape.find(([name]) => name === key);
    if (rule === undefined || !rule[1](record[key])) return false;
  }
  return true;
}

/** Whether the text is a day of the calendar: parsing alone turns 30 February into 2 March. */
function isCalendarDay(day: string): boolean {
  const time = DATE_PATTERN.test(day) ? Date.parse(`${day}T00:00:00.000Z`) : Number.NaN;
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}

/** An ISO time with a zone, on a day of the calendar, that parses; anything else is not a time. */
function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_TIMESTAMP_LENGTH) return false;
  return ZONED_TIME_PATTERN.test(value) && isCalendarDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
const isNullableIso = (value: unknown): boolean => value === null || isIsoTime(value);
const isCount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isStreak = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_UNREADABLE_STREAK;
const isFailureCode = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && FAILURE_CODE_PATTERN.test(value));
const isClaimId = (value: unknown): boolean =>
  typeof value === 'string' && CLAIM_ID_PATTERN.test(value);
const isKind = (value: unknown): boolean =>
  typeof value === 'string' && MESSAGE_KINDS.includes(value as OwnerAlertMessageKind);
const isDate = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && isCalendarDay(value));
const isToldHolds = (value: unknown): boolean =>
  Array.isArray(value) && value.length <= MAX_HELD_MERGES && value.every(isHeldMergeKey);
const isVersion = (value: unknown): boolean => value === OWNER_ALERT_STATE_SCHEMA_VERSION;
const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The fields of one topic and the rule of each. */
const TOPIC_STATE_SHAPE: Shape = [
  ['active', isBoolean], ['announced', isBoolean],
  ['firstEmptyAtIso', isNullableIso], ['lastSentAtIso', isNullableIso],
  ['unreadableStreak', isStreak],
];
const isTopicState = (value: unknown): boolean => hasShape(value, TOPIC_STATE_SHAPE);

/** The parsed state with each later topic and the told holds filled in when its file leaves them out. */
function withLaterState(state: unknown): unknown {
  const root = asPlainObject(state);
  const plan = asPlainObject(root?.['planState']);
  const topics = asPlainObject(plan?.['topics']);
  if (root === null || plan === null || topics === null) return state;
  const empty = initialOwnerAlertPlanState().topics;
  const missing = LATER_OWNER_ALERT_TOPICS.filter((topic) => !Object.hasOwn(topics, topic));
  const filled = Object.fromEntries(missing.map((topic) => [topic, empty[topic]]));
  return { ...root, planState: { toldHolds: [], ...plan, topics: { ...topics, ...filled } } };
}

/** The state as it is written: without each later topic that says nothing and without an empty list of told holds. */
function stateForDisk(state: OwnerAlertStoreState): unknown {
  const topics: Partial<Record<OwnerAlertTopic, OwnerAlertTopicState>> = { ...state.planState.topics };
  for (const topic of LATER_OWNER_ALERT_TOPICS) {
    const later = state.planState.topics[topic];
    if (!later.active && !later.announced && later.firstEmptyAtIso === null && later.lastSentAtIso === null) {
      delete topics[topic];
    }
  }
  const { toldHolds, ...planState } = state.planState;
  return { ...state, planState: { ...planState, topics, ...(toldHolds.length === 0 ? {} : { toldHolds }) } };
}

/** Every known topic, with its own state; no other topic may be there. */
const TOPICS_SHAPE: Shape = OWNER_ALERT_TOPICS.map((topic) => [topic, isTopicState]);
const isTopics = (value: unknown): boolean => hasShape(value, TOPICS_SHAPE);

/**
 * The times of the recent sends, each one a time with a zone.
 *
 * No count of them is refused here: the planner decides how many sends it
 * keeps, and a number fixed in this store could be smaller than what the
 * planner produces. The byte budget of the file bounds how many there can be.
 */
const isRecent = (value: unknown): boolean =>
  Array.isArray(value) && value.every((entry) => isIsoTime(entry));

/** The fields of the planning state and the rule of each. */
const PLAN_STATE_SHAPE: Shape = [
  ['topics', isTopics],
  ['recentSentAtIsos', isRecent],
  ['lastMorningLineDate', isDate],
  ['toldHolds', isToldHolds],
];
const isPlanState = (value: unknown): boolean => hasShape(value, PLAN_STATE_SHAPE);

/** The topics of a claim: known topics, each one once. */
const isClaimTopics = (value: unknown): boolean => {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  return value.every((topic) => {
    const known = typeof topic === 'string' && OWNER_ALERT_TOPICS.includes(topic as OwnerAlertTopic);
    if (!known || seen.has(topic)) return false;
    seen.add(topic);
    return true;
  });
};

/** The fields of the claim of the message being sent and the rule of each. */
const CLAIM_SHAPE: Shape = [
  ['claimId', isClaimId],
  ['kind', isKind],
  ['topics', isClaimTopics],
  ['claimedAtIso', isIsoTime],
];
const isPendingClaim = (value: unknown): boolean => value === null || hasShape(value, CLAIM_SHAPE);

/** The fields of the whole store state and the rule of each. */
const STATE_SHAPE: Shape = [
  ['schemaVersion', isVersion], ['planState', isPlanState], ['pendingClaim', isPendingClaim],
  ['consecutiveSendFailures', isCount], ['lastFailureCode', isFailureCode],
  ['lastFailureAtIso', isNullableIso], ['lastSuccessAtIso', isNullableIso],
];
const isState = (value: unknown): value is OwnerAlertStoreState => hasShape(value, STATE_SHAPE);

/** The fields of the envelope on disk and the rule of each. */
const ENVELOPE_SHAPE: Shape = [
  ['schemaVersion', isVersion], ['revision', isRevision], ['state', isState],
];

/** What one read of the file on disk found. */
type DiskRead =
  | { readonly kind: 'ok'; readonly revision: number; readonly state: OwnerAlertStoreState }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly reason: OwnerAlertStateUnreadableReason };

/** The bytes of the file, parsed once and checked against the schema. */
function parseStoreBytes(bytes: Buffer): DiskRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { kind: 'unreadable', reason: 'corrupt-json' };
  }
  const root = asPlainObject(parsed);
  if (root === null) return { kind: 'unreadable', reason: 'invalid-schema' };
  const version = root['schemaVersion'];
  const wrongVersion =
    typeof version === 'number' && Number.isInteger(version) && version !== OWNER_ALERT_STATE_SCHEMA_VERSION;
  if (wrongVersion) return { kind: 'unreadable', reason: 'unknown-schema-version' };
  const revision = root['revision'];
  const state = withLaterState(root['state']);
  if (version !== OWNER_ALERT_STATE_SCHEMA_VERSION) return { kind: 'unreadable', reason: 'invalid-schema' };
  if (!hasShape({ ...root, state }, ENVELOPE_SHAPE) || !isRevision(revision) || !isState(state)) {
    return { kind: 'unreadable', reason: 'invalid-schema' };
  }
  return { kind: 'ok', revision, state };
}

/** The file on disk, opened once and read through that one handle. */
async function readStoreFile(filePath: string): Promise<DiskRead> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW;
    handle = await fs.open(filePath, flags);
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', reason: 'io-error' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: 'unreadable', reason: 'io-error' };
    if (stat.size > OWNER_ALERT_STATE_MAX_BYTES) return { kind: 'unreadable', reason: 'file-too-large' };
    const buffer = Buffer.alloc(OWNER_ALERT_STATE_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > OWNER_ALERT_STATE_MAX_BYTES) return { kind: 'unreadable', reason: 'file-too-large' };
    return parseStoreBytes(buffer.subarray(0, total));
  } catch {
    return { kind: 'unreadable', reason: 'io-error' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The state of the next save, checked before anything is written. */
function prepareState(expectedRevision: unknown, nextState: unknown): OwnerAlertStoreState | null {
  if (!isRevision(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER) return null;
  let parsed: unknown;
  try {
    const serialised: unknown = JSON.stringify(nextState);
    if (typeof serialised !== 'string') return null;
    // The state is refused before it is parsed when it is already over the
    // budget, so the work of a save stays inside the budget of the store.
    if (Buffer.byteLength(serialised, 'utf8') > OWNER_ALERT_STATE_MAX_BYTES) return null;
    parsed = JSON.parse(serialised);
  } catch {
    return null;
  }
  if (!isState(parsed)) return null;
  const revision = expectedRevision + 1;
  const envelope = { schemaVersion: OWNER_ALERT_STATE_SCHEMA_VERSION, revision, state: parsed };
  if (Buffer.byteLength(`${JSON.stringify(envelope, null, 2)}\n`, 'utf8') > OWNER_ALERT_STATE_MAX_BYTES) {
    return null;
  }
  return parsed;
}

export interface OwnerAlertStateFileAdapterOptions {
  /** The directory that holds the `alerts` folder of this store. */
  readonly stateDir: string;
  /** Wait budget for the lock of the store; defaults to 10s, bounded 1s–60s. */
  readonly lockTimeoutMs?: number;
  /** Read without taking a lock or creating any folder or file; refuses every save. Defaults to `false`. */
  readonly readOnly?: boolean;
}

export class OwnerAlertStateFileAdapter implements OwnerAlertStatePort {
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly readOnly: boolean;

  constructor(options: OwnerAlertStateFileAdapterOptions) {
    const stateDir = options?.stateDir;
    if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
      throw new TypeError('OwnerAlertStateFileAdapter requires a non-empty stateDir string');
    }
    if (stateDir.includes('\0')) {
      throw new TypeError('OwnerAlertStateFileAdapter refuses a stateDir with a NUL byte');
    }
    const timeout = options?.lockTimeoutMs === undefined ? DEFAULT_LOCK_TIMEOUT_MS : options.lockTimeoutMs;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_LOCK_TIMEOUT_MS) {
      throw new TypeError('OwnerAlertStateFileAdapter requires a lockTimeoutMs integer from 1 to 60000');
    }
    const resolved = path.resolve(stateDir);
    this.filePath = path.join(resolved, OWNER_ALERT_STATE_FILE);
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = timeout;
    this.readOnly = options?.readOnly === true;
  }

  async read(): Promise<OwnerAlertStateReadResult> {
    const lock = { timeoutMs: this.lockTimeoutMs };
    try {
      const disk = this.readOnly
        ? await readStoreFile(this.filePath)
        : await withFileLock(this.lockPath, () => readStoreFile(this.filePath), lock);
      if (disk.kind === 'missing') return { outcome: 'ok', revision: 0, state: initialOwnerAlertStoreState() };
      if (disk.kind === 'ok') return { outcome: 'ok', revision: disk.revision, state: disk.state };
      return { outcome: 'unreadable', reason: disk.reason };
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) return { outcome: 'unreadable', reason: 'lock-timeout' };
      return { outcome: 'unreadable', reason: 'io-error' };
    }
  }

  async save(expectedRevision: number, nextState: OwnerAlertStoreState): Promise<OwnerAlertStateSaveResult> {
    if (this.readOnly) return { outcome: 'write-failed', reason: 'io-error' };
    const state = prepareState(expectedRevision, nextState);
    if (state === null) return { outcome: 'invalid-input' };
    const lock = { timeoutMs: this.lockTimeoutMs };
    try {
      return await withFileLock(
        this.lockPath,
        async () => {
          const disk = await readStoreFile(this.filePath);
          if (disk.kind === 'unreadable') return { outcome: 'unreadable', reason: disk.reason };
          const currentRevision = disk.kind === 'missing' ? 0 : disk.revision;
          if (currentRevision !== expectedRevision) return { outcome: 'conflict', currentRevision };
          const revision = expectedRevision + 1;
          const envelope = { schemaVersion: OWNER_ALERT_STATE_SCHEMA_VERSION, revision, state: stateForDisk(state) };
          await writeJsonAtomically(this.filePath, envelope);
          return { outcome: 'saved', revision };
        },
        lock,
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) return { outcome: 'write-failed', reason: 'lock-timeout' };
      return { outcome: 'write-failed', reason: 'io-error' };
    }
  }
}
