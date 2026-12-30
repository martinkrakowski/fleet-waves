/**
 * `fleet-v2 conductor pass-health`: a read-only check that recent `conductor run --live`
 * passes are succeeding. It lists the recorded pass outcomes (F281c1) through a store opened
 * `readOnly`, judges them against a freshness window, prints one JSON document with fixed keys
 * and exits 0 only when healthy, 1 for unhealthy or unknown, 2 for a usage error.
 *
 * Unknown is never healthy: an unset state directory, an unreadable or malformed store, an
 * unreadable clock, a record dated in the future and a store with nothing inside the window are
 * all `unknown`. It writes nothing, takes no lock and never throws into the CLI.
 */

import { types } from 'node:util';

import { snapshotPlainDataRecord } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP } from './conductor.js';
import {
  CONDUCTOR_PASS_OUTCOMES_RING_LENGTH,
  ConductorPassOutcomeStore,
  readPassOutcomeRing,
  type ConductorPassOutcomeRecord,
} from './conductor-pass-outcomes.js';
import type { ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const DEFAULT_MAX_AGE_MINUTES = 30;
const MAX_MAX_AGE_MINUTES = 10_080;
const DEFAULT_READ_TIMEOUT_MS = 10_000;
/**
 * Reason codes of failures a manual `conductor run --live` records without the driver having failed:
 * another process held the driver lease, a renewal of the lease was refused, the invocation was misused,
 * or the conductor is disabled. They are counted apart and never as a driver pass or a driver failure.
 */
const NON_DRIVER_REASON_CODES: ReadonlySet<string> = new Set([
  'driver-lease-held', 'driver-lease-refused', 'usage-error', 'conductor-disabled',
]);

/** Test seams; production defaults are a read-only store under the state directory and the system clock. */
export interface PassHealthOptions {
  /** Anything with a `list()` answering the store's list result. */
  readonly store?: { readonly list?: unknown };
  readonly now?: () => string;
  readonly readTimeoutMs?: number;
}

export type PassHealthReason =
  | 'recent-ok'
  | 'recent-pass-failures'
  | 'no-recent-pass'
  | 'missing-state-dir'
  | 'store-unreadable'
  | 'invalid-store-record'
  | 'unknown-schema-version'
  | 'invalid-clock'
  | 'future-dated-evidence';

export interface PassHealthDocument {
  readonly outcome: 'healthy' | 'unhealthy' | 'unknown';
  readonly reason: PassHealthReason;
  readonly checkedAt: string | null;
  readonly recentCount: number;
  readonly okCount: number;
  readonly failedCount: number;
  /** Records set aside as not driver passes (a manual run refused or misused); never counted. */
  readonly excludedCount: number;
  readonly newestOutcome: 'ok' | 'failed' | null;
  readonly newestAgeSeconds: number | null;
}

type Parsed =
  | { readonly kind: 'help' }
  | { readonly kind: 'usage' }
  | { readonly kind: 'flags'; readonly maxAgeMinutes: number };

function parseFlags(argv: readonly string[]): Parsed {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { kind: 'help' };
  }
  let minutes: number | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag !== '--max-age-minutes' || value === undefined || minutes !== undefined) {
      return { kind: 'usage' };
    }
    if (!/^[0-9]{1,5}$/.test(value)) {
      return { kind: 'usage' };
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_MAX_AGE_MINUTES) {
      return { kind: 'usage' };
    }
    minutes = parsed;
  }
  return { kind: 'flags', maxAgeMinutes: minutes ?? DEFAULT_MAX_AGE_MINUTES };
}

function unknownDocument(reason: PassHealthReason, checkedAt: string | null): PassHealthDocument {
  return {
    outcome: 'unknown',
    reason,
    checkedAt,
    recentCount: 0,
    okCount: 0,
    failedCount: 0,
    excludedCount: 0,
    newestOutcome: null,
    newestAgeSeconds: null,
  };
}

/** The clock as epoch milliseconds, or `null` when it throws or does not answer a parseable timestamp. */
function readClock(now: (() => string) | undefined): number | null {
  try {
    const raw: unknown = now === undefined ? new Date().toISOString() : now();
    if (typeof raw !== 'string') {
      return null;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * The pure judgement over records already validated by `readPassOutcomeRing`.
 * Order: a future-dated record, then nothing inside the window, then every recent record failed,
 * else healthy (at least one recent `ok`).
 *
 * An `ok` record is stamped with the pass START time and a failure with the time it was recorded, so
 * an age is the age of the start for `ok` and of the failure for `failed`; the window is applied to
 * those stamps as recorded. A store with nothing inside the window, empty or stale only, is
 * `unknown` with `no-recent-pass`: there is no recent evidence either way, and unknown is never healthy.
 */
export function evaluatePassHealth(
  records: readonly ConductorPassOutcomeRecord[],
  nowMs: number,
  maxAgeMinutes: number,
): PassHealthDocument {
  const checkedAt = new Date(nowMs).toISOString();
  const windowMs = maxAgeMinutes * 60_000;
  let okCount = 0;
  let failedCount = 0;
  let excludedCount = 0;
  let newest: { readonly atMs: number; readonly outcome: 'ok' | 'failed' } | null = null;
  for (const record of records) {
    const atMs = Date.parse(record.atIso);
    if (atMs > nowMs) {
      return unknownDocument('future-dated-evidence', checkedAt);
    }
    if (nowMs - atMs > windowMs) {
      continue;
    }
    if (record.outcome === 'failed' && NON_DRIVER_REASON_CODES.has(record.reasonCode)) {
      excludedCount += 1;
      continue;
    }
    if (record.outcome === 'ok') {
      okCount += 1;
    } else {
      failedCount += 1;
    }
    if (newest === null || atMs >= newest.atMs) {
      newest = { atMs, outcome: record.outcome };
    }
  }
  const recentCount = okCount + failedCount;
  const base = {
    checkedAt,
    recentCount,
    okCount,
    failedCount,
    excludedCount,
    newestOutcome: newest?.outcome ?? null,
    newestAgeSeconds: newest === null ? null : Math.floor((nowMs - newest.atMs) / 1000),
  };
  if (recentCount === 0) {
    return { outcome: 'unknown', reason: 'no-recent-pass', ...base };
  }
  if (okCount === 0) {
    return { outcome: 'unhealthy', reason: 'recent-pass-failures', ...base };
  }
  return { outcome: 'healthy', reason: 'recent-ok', ...base };
}

function ownData(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

const LIST_FAILED = Symbol('list-failed');

/** `list()` bounded by a timeout; a rejection, a throw or a timeout is `store-unreadable` (as `LIST_FAILED`). */
async function listStore(store: { readonly list?: unknown }, timeoutMs: number): Promise<unknown> {
  const list = (() => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(store, 'list');
      if (descriptor !== undefined && 'value' in descriptor) {
        return descriptor.value;
      }
      const proto: unknown = Object.getPrototypeOf(store);
      const inherited = proto === null ? undefined : Object.getOwnPropertyDescriptor(proto, 'list');
      return inherited !== undefined && 'value' in inherited ? inherited.value : undefined;
    } catch {
      return undefined;
    }
  })();
  if (typeof list !== 'function') {
    return LIST_FAILED;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof LIST_FAILED>((resolve) => {
      timer = setTimeout(() => resolve(LIST_FAILED), timeoutMs);
    });
    const answer: unknown = await Promise.race([
      Promise.resolve().then(() => (list as () => unknown).call(store)),
      timeout,
    ]);
    return answer;
  } catch {
    return LIST_FAILED;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function judge(
  store: { readonly list?: unknown },
  nowMs: number,
  maxAgeMinutes: number,
  timeoutMs: number,
): Promise<PassHealthDocument> {
  const checkedAt = new Date(nowMs).toISOString();
  const answer = await listStore(store, timeoutMs);
  if (answer === LIST_FAILED) {
    return unknownDocument('store-unreadable', checkedAt);
  }
  if (answer === null || answer === undefined || typeof answer !== 'object' || types.isProxy(answer)) {
    return unknownDocument('invalid-store-record', checkedAt);
  }
  const snapshot = snapshotPlainDataRecord(answer);
  if (snapshot === null) {
    return unknownDocument('invalid-store-record', checkedAt);
  }
  const outcome = ownData(snapshot, 'outcome');
  if (outcome === 'unreadable') {
    return unknownDocument(
      ownData(snapshot, 'reason') === 'unknown-schema-version' ? 'unknown-schema-version' : 'store-unreadable',
      checkedAt,
    );
  }
  if (outcome !== 'listed') {
    return unknownDocument('invalid-store-record', checkedAt);
  }
  const ring = readPassOutcomeRing(ownData(snapshot, 'outcomes'));
  if (!ring.ok) {
    return unknownDocument(ring.reason === 'unknown-schema-version' ? 'unknown-schema-version' : 'invalid-store-record', checkedAt);
  }
  if (ring.records.length > CONDUCTOR_PASS_OUTCOMES_RING_LENGTH) {
    return unknownDocument('invalid-store-record', checkedAt);
  }
  return evaluatePassHealth(ring.records, nowMs, maxAgeMinutes);
}

export async function passHealthCommand(
  argv: readonly string[],
  io: CliIo,
  _runtime: FleetCliRuntime,
  options: ConductorCliOptions & PassHealthOptions = {},
): Promise<number> {
  const parsed = parseFlags(argv);
  if (parsed.kind === 'help') {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  if (parsed.kind === 'usage') {
    io.stderr(`conductor pass-health: usage\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowMs = readClock(options.now);
  let document: PassHealthDocument;
  if (nowMs === null) {
    document = unknownDocument('invalid-clock', null);
  } else {
    let store: { readonly list?: unknown } | undefined = options.store;
    if (store === undefined) {
      const stateDir = options.stateDir;
      if (typeof stateDir !== 'string' || stateDir.trim() === '') {
        store = undefined;
      } else {
        try {
          store = new ConductorPassOutcomeStore({ stateDir, readOnly: true });
        } catch {
          store = { list: undefined };
        }
      }
    }
    document =
      store === undefined
        ? unknownDocument('missing-state-dir', new Date(nowMs).toISOString())
        : await judge(store, nowMs, parsed.maxAgeMinutes, options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
  }
  io.stdout(`${JSON.stringify(document)}\n`);
  return document.outcome === 'healthy' ? 0 : 1;
}
