/**
 * XS03 stored-record compatibility corpus for `compat-fixtures/plans/`:
 * `lane-plans.json` (`LanePlanRepositoryAdapter`), `relaunch-plans.json`
 * (`RelaunchPlanRepositoryAdapter`) and `seat-observations.json`
 * (`SeatObservationRepositoryAdapter`). Each checked-in fixture is the
 * on-disk shape the current writer produces with the `schemaVersion` key
 * removed from every record (D6: an absent `schemaVersion` reads as `1`
 * forever) — the bytes a pre-Q5a build wrote. Each store's read path must
 * accept its fixture, stamp nothing on the records it hands back (the lane
 * and seat readers return the records bare; the relaunch reader attaches
 * `schemaVersion: 1` on the in-memory record it returns), rewrite nothing
 * and quarantine nothing. A synthetic unknown `schemaVersion: 2` refuses the
 * record and the file's bytes stay bit-identical.
 *
 * Cost bounds: each checked-in fixture is one minimal record (a few hundred
 * bytes, far under `STORE_FILE_MAX_BYTES`), so fixture parsing, the key scans
 * and every per-input check below are O(N) in that small fixture size with no
 * unbounded loops. Each hostile input is a fresh handful of keys, so the
 * per-parser checks are O(1) in record size and O(K) in the K pinned cases.
 *
 * Hostile-input pin: the seat-observation parser (`parseVersionedSeatObservationStateRecord`)
 * wraps its whole body in a catch, so even a throwing `getPrototypeOf` or
 * `getOwnPropertyDescriptor` Proxy trap answers the typed `{ status: 'invalid' }`
 * and never escapes; and every body field is read through its own property
 * descriptor, so a getter anywhere in the record is never invoked and a record
 * carrying a prototype-polluting own key is refused outright. The relaunch
 * parser (`readRelaunchPlanRecord`) is descriptor-based and refuses any key
 * outside its declared key list, which already covers polluting keys.
 */

import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  assertValidSchemaVersionPolicy,
  StateFileUnknownVersionError,
  type StoreSchemaVersionPolicy,
} from '../file-store.js';
import {
  parseVersionedSeatObservationStateRecord,
  SEAT_OBSERVATION_STORE_VERSION_POLICY,
  SeatObservationRepositoryAdapter,
} from '../SeatObservationRepositoryAdapter.adapter.js';
import {
  LANE_PLAN_STORE_VERSION_POLICY,
  LanePlanRepositoryAdapter,
} from '../LanePlanRepositoryAdapter.adapter.js';
import {
  RELAUNCH_PLAN_STORE_VERSION_POLICY,
  RelaunchPlanRepositoryAdapter,
} from '../RelaunchPlanRepositoryAdapter.adapter.js';

const FIXTURE_DIR = fileURLToPath(new URL('./compat-fixtures/plans/', import.meta.url));

/** What a store's read does with a record whose `schemaVersion` is unknown. */
interface RefusalOutcome {
  readonly kind: 'throw';
  readonly error: unknown;
}

interface RefusalResult {
  readonly kind: 'result';
  readonly result: unknown;
}

interface StoreSpec {
  readonly basename: string;
  readonly fixture: string;
  readonly policy: StoreSchemaVersionPolicy;
  /** The future `schemaVersion` seeded for the refusal case. */
  readonly futureVersion: number;
  /**
   * Legacy read of the seeded fixture bytes: the records the reader hands
   * out (for the digest-keyed relaunch store, the single found plan).
   */
  readonly read: (stateDir: string) => Promise<readonly Record<string, unknown>[]>;
  /**
   * True when the reader hands stored records back with no `schemaVersion`
   * key at all (lane plans and seat observations keep `version: 1`); false
   * for the relaunch reader, which attaches `schemaVersion: 1` in memory.
   */
  readonly returnsWithoutSchemaVersion: boolean;
  /**
   * How the reader materializes fields the legacy record stored as absent
   * (defaults to the identity): applied to each fixture record before the
   * deep-equal with what the reader handed back.
   */
  readonly materialize?: (fixtureRecord: Record<string, unknown>) => Record<string, unknown>;
  /** How the unknown-`schemaVersion` refusal is observed. */
  readonly refusalKind: 'throw' | 'result';
  /**
   * Performs the read against a store seeded with
   * `[legacyRecord, { ...legacyRecord, schemaVersion: futureVersion }]`.
   */
  readonly refuse: (
    stateDir: string,
    legacyRecord: Record<string, unknown>,
  ) => Promise<RefusalOutcome | RefusalResult>;
}

/** Reads the fixture's first record's `planDigest` for the digest-keyed lookup. */
async function firstFixtureDigest(fixture: string): Promise<string> {
  const records = JSON.parse((await readFixtureBytes(fixture)).toString('utf8')) as Array<{
    planDigest?: unknown;
  }>;
  const digest = records[0]?.planDigest;
  expect(typeof digest).toBe('string');
  return digest as string;
}

const STORES: readonly StoreSpec[] = [
  {
    basename: 'lane-plans.json',
    fixture: 'lane-plans.legacy.json',
    policy: LANE_PLAN_STORE_VERSION_POLICY,
    futureVersion: 2,
    returnsWithoutSchemaVersion: true,
    refusalKind: 'throw',
    // PV1: the reader materializes the absent optional `featureSet` as null
    // and each lane's absent optional `rollupOf` as false; every other byte
    // of the legacy record is returned as stored.
    materialize: (record) => ({
      ...record,
      featureSet: null,
      lanes: (record.lanes as Record<string, unknown>[]).map((lane) => ({ ...lane, rollupOf: false })),
    }),
    read: (dir) =>
      new LanePlanRepositoryAdapter({ stateDir: dir }).listLanePlans() as unknown as Promise<
        readonly Record<string, unknown>[]
      >,
    refuse: async (dir) => {
      try {
        await new LanePlanRepositoryAdapter({ stateDir: dir }).listLanePlans();
        return { kind: 'result', result: 'no refusal' };
      } catch (error: unknown) {
        return { kind: 'throw', error };
      }
    },
  },
  {
    basename: 'relaunch-plans.json',
    fixture: 'relaunch-plans.legacy.json',
    policy: RELAUNCH_PLAN_STORE_VERSION_POLICY,
    futureVersion: 2,
    returnsWithoutSchemaVersion: false,
    refusalKind: 'result',
    read: async (dir) => {
      const digest = await firstFixtureDigest('relaunch-plans.legacy.json');
      const result = await new RelaunchPlanRepositoryAdapter({ stateDir: dir }).findByDigest(digest);
      if (result.outcome !== 'found') {
        throw new Error(`expected the legacy plan to be found, got outcome ${result.outcome}`);
      }
      return [result.plan as unknown as Record<string, unknown>];
    },
    refuse: async (dir, legacyRecord) => ({
      kind: 'result',
      result: await new RelaunchPlanRepositoryAdapter({ stateDir: dir }).findByDigest(
        legacyRecord.planDigest as string,
      ),
    }),
  },
  {
    basename: 'seat-observations.json',
    fixture: 'seat-observations.legacy.json',
    policy: SEAT_OBSERVATION_STORE_VERSION_POLICY,
    futureVersion: 2,
    returnsWithoutSchemaVersion: true,
    refusalKind: 'throw',
    read: (dir) =>
      new SeatObservationRepositoryAdapter({ stateDir: dir }).listSeatObservations() as unknown as Promise<
        readonly Record<string, unknown>[]
      >,
    refuse: async (dir) => {
      try {
        await new SeatObservationRepositoryAdapter({ stateDir: dir }).listSeatObservations();
        return { kind: 'result', result: 'no refusal' };
      } catch (error: unknown) {
        return { kind: 'throw', error };
      }
    },
  },
];

/** Fixture bytes, read once for the whole suite. */
const fixtureCache = new Map<string, Buffer>();

async function readFixtureBytes(fixture: string): Promise<Buffer> {
  const cached = fixtureCache.get(fixture);
  if (cached !== undefined) return cached;
  const bytes = await fs.readFile(path.join(FIXTURE_DIR, fixture));
  fixtureCache.set(fixture, bytes);
  return bytes;
}

async function makeTempStateDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function removeTempStateDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

function stateFilePath(stateDir: string, basename: string): string {
  return path.join(stateDir, basename);
}

function expectNoSchemaVersionKey(record: unknown): void {
  expect(Object.hasOwn(record as Record<string, unknown>, 'schemaVersion')).toBe(false);
}

/**
 * Field values whose `String` form can meaningfully appear in an error
 * message at all: strings long enough to be identifiers. Booleans, numbers,
 * nulls and one-character strings collide trivially with ordinary prose and
 * prove nothing about echoing.
 */
function echoedValues(record: Record<string, unknown>): readonly string[] {
  return Object.values(record)
    .filter((value): value is string => typeof value === 'string' && value.length >= 8);
}

/** The only entry next to a state file must be the state file itself: nothing was quarantined or locked. */
async function assertNothingQuarantined(stateDir: string): Promise<void> {
  const entries = await fs.readdir(stateDir);
  expect(entries).toHaveLength(1);
}

/**
 * Writes `bytes` as the store's state file in a fresh temp state directory and
 * returns the directory; the caller removes it in `finally`.
 */
async function seedStateFile(
  prefix: string,
  basename: string,
  bytes: Buffer,
): Promise<string> {
  const dir = await makeTempStateDir(prefix);
  await fs.writeFile(stateFilePath(dir, basename), bytes);
  return dir;
}

async function assertBytesUnchanged(stateFile: string, before: Buffer): Promise<void> {
  const after = await fs.readFile(stateFile);
  expect(Buffer.compare(before, after)).toBe(0);
}

/** A plain copy of `record` with an own enumerable `key` data property. */
function withOwnKey(record: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  Object.defineProperty(copy, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

describe('compat corpus plans/ fixtures', () => {
  it('every legacy fixture in plans/ is a non-empty JSON array whose records carry no schemaVersion key, and there is exactly one per store', async () => {
    // Cost: O(fixtures * records per fixture), bounded by the 3 small
    // checked-in fixtures.
    const fixtures = (await fs.readdir(FIXTURE_DIR)).filter((name) => name.endsWith('.legacy.json')).sort();
    expect(fixtures).toHaveLength(STORES.length);
    for (const fixture of fixtures) {
      const fixtureBytes = await readFixtureBytes(fixture);
      const parsed: unknown = JSON.parse(fixtureBytes.toString('utf8'));
      expect(Array.isArray(parsed)).toBe(true);
      const records = parsed as unknown[];
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) {
        expectNoSchemaVersionKey(record);
      }
    }
  });
});

describe.each(STORES)('$basename accepts its pre-Q5a fixture', (spec) => {
  it('reads every legacy record without rewriting the file or writing anything else', async () => {
    // Cost: O(fixture size) parse plus one bounded store read.
    const bytes = await readFixtureBytes(spec.fixture);
    const fixtureRecords = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>[];
    const dir = await seedStateFile('fleet-compat-plans-ok-', spec.basename, bytes);
    try {
      const records = (await spec.read(dir)) as readonly Record<string, unknown>[];
      expect(records).toHaveLength(fixtureRecords.length);
      for (const record of records) {
        if (spec.returnsWithoutSchemaVersion) {
          // The returned records carry no `schemaVersion` key and keep
          // `version: 1` exactly as the pre-Q5a build wrote them.
          expectNoSchemaVersionKey(record);
          expect(record.version).toBe(1);
        }
      }
      // Every byte of the legacy record is returned as stored (deep-equal to
      // the fixture, so a constant or identity implementation fails here);
      // the reader may materialize absent optional fields, per `materialize`.
      const materialize = spec.materialize ?? ((record: Record<string, unknown>) => record);
      const expected = spec.returnsWithoutSchemaVersion
        ? fixtureRecords.map(materialize)
        : fixtureRecords.map((record) => ({ ...materialize(record), schemaVersion: 1 }));
      expect(records).toStrictEqual(expected);
      await assertBytesUnchanged(stateFilePath(dir, spec.basename), bytes);
      // Only the state file itself: nothing written, nothing quarantined, no
      // lock file (a healthy read takes the unlocked fast path).
      await assertNothingQuarantined(dir);
    } finally {
      await removeTempStateDir(dir);
    }
  });

  it(`refuses a record with an unknown schemaVersion ${spec.futureVersion}, leaving the bytes untouched and nothing quarantined`, async () => {
    // Cost: O(fixture size) parse plus one bounded store read.
    const bytes = await readFixtureBytes(spec.fixture);
    const legacyRecords = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>[];
    const futureRecord = { ...legacyRecords[0], schemaVersion: spec.futureVersion };
    const refusingBytes = Buffer.from(JSON.stringify([legacyRecords[0], futureRecord]), 'utf8');
    const dir = await seedStateFile('fleet-compat-plans-refuse-', spec.basename, refusingBytes);
    try {
      const stateFile = stateFilePath(dir, spec.basename);
      const onDiskBefore = await fs.readFile(stateFile);
      const refusal = await spec.refuse(dir, legacyRecords[0]);
      if (spec.refusalKind === 'throw') {
        expect(refusal.kind).toBe('throw');
        const error = (refusal as RefusalOutcome).error;
        expect(error).toBeInstanceOf(StateFileUnknownVersionError);
        const unknownVersionError = error as StateFileUnknownVersionError;
        expect(unknownVersionError.recordIndex).toBe(1);
        expect(unknownVersionError.message).toContain('unsupported schemaVersion');
        expect(unknownVersionError.message).toContain('record 1');
        // No stored string value of length >= 8 is echoed into the refusal.
        for (const value of echoedValues(legacyRecords[0])) {
          expect(unknownVersionError.message).not.toContain(String(value));
        }
      } else {
        // The digest-keyed relaunch reader reports the refusal as a result
        // instead of throwing, matching its header contract.
        expect((refusal as RefusalResult).result).toStrictEqual({
          outcome: 'unreadable',
          reason: 'unknown-version',
        });
      }
      await assertNothingQuarantined(dir);
      await assertBytesUnchanged(stateFile, onDiskBefore);
    } finally {
      await removeTempStateDir(dir);
    }
  });

  it('declares a policy that accepts the writer version and the previous version, and refuses a version-dropping bump', () => {
    // Cost: O(acceptedVersions) per check, both policies tiny.
    const checked = assertValidSchemaVersionPolicy(spec.basename, spec.policy);
    expect(checked.acceptedVersions).toContain(checked.writerVersion);
    if (checked.writerVersion > 1) {
      expect(checked.acceptedVersions).toContain(checked.writerVersion - 1);
    }
    // Bumping `writerVersion` to 2 without keeping 1 in `acceptedVersions` is
    // refused, naming the store and the missing previous version 1.
    let bumpError: unknown;
    try {
      assertValidSchemaVersionPolicy(spec.basename, { writerVersion: 2, acceptedVersions: [2] });
    } catch (caught) {
      bumpError = caught;
    }
    expect(bumpError).toBeInstanceOf(Error);
    const bumpMessage = (bumpError as Error).message;
    expect(bumpMessage).toContain(spec.basename);
    expect(bumpMessage).toContain('schemaVersion 1');
  });
});

describe('hostile inputs on the seat-observation parser', () => {
  it('returns the typed invalid refusal for null, undefined, wrong primitives, sparse arrays, array-likes and a schemaVersion getter it never invokes', () => {
    // Cost: O(1) per input, O(K) over the K pinned inputs.
    const parser = parseVersionedSeatObservationStateRecord;
    // Non-objects and empty arrays carry no own `schemaVersion` and no body:
    // the parser answers the typed `invalid` refusal, never a pass and never
    // a throw. The sparse array (a hole at index 0) is built at runtime
    // because a `[,]` literal is lint-refused.
    const sparseArray: unknown[] = new Array(2);
    for (const input of [null, undefined, 5, 'x', true, [], sparseArray]) {
      expect(parser(input)).toStrictEqual({ status: 'invalid' });
    }
    // Array-likes are plain objects with a `length` own property, so the
    // schemaVersion check passes (absent reads as 1, D6); the record body's
    // own `version` check is what refuses them — even with an enormous
    // `length`, which is never dereferenced. Pinned result: `unknown-version`.
    for (const input of [{ length: 1 }, { length: Number.MAX_SAFE_INTEGER }]) {
      expect(parser(input)).toStrictEqual({ status: 'unknown-version' });
    }
    // The descriptor-based version check never invokes the getter.
    let getterCalls = 0;
    const getterTarget: Record<string, unknown> = {};
    Object.defineProperty(getterTarget, 'schemaVersion', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 2;
      },
    });
    expect(parser(getterTarget)).toStrictEqual({ status: 'invalid' });
    expect(getterCalls).toBe(0);
  });

  it('never invokes a getter on a body field: a version getter is refused as unknown-version and an observationId getter as invalid, each with zero getter calls', () => {
    // Cost: O(1) per pinned input.
    const parser = parseVersionedSeatObservationStateRecord;
    // A `version` accessor is never read: the parser sees no `version`
    // data property and refuses the record as `unknown-version`.
    let versionGetterCalls = 0;
    const versionGetterTarget: Record<string, unknown> = {
      observationId: 'obs-example-1',
      seatId: 'seat-example-1',
      outcome: 'rate-limited',
      observedAtIso: '2026-01-01T00:00:00.000Z',
      subject: { attemptId: 'attempt-example-1' },
      via: 'cli',
    };
    Object.defineProperty(versionGetterTarget, 'version', {
      enumerable: true,
      get() {
        versionGetterCalls += 1;
        return 1;
      },
    });
    expect(parser(versionGetterTarget)).toStrictEqual({ status: 'unknown-version' });
    expect(versionGetterCalls).toBe(0);
    // An `observationId` accessor is never read either: the body validation
    // sees no observation id and refuses the record as `invalid`.
    let idGetterCalls = 0;
    const idGetterTarget: Record<string, unknown> = {
      version: 1,
      seatId: 'seat-example-1',
      outcome: 'rate-limited',
      observedAtIso: '2026-01-01T00:00:00.000Z',
      subject: { attemptId: 'attempt-example-1' },
      via: 'cli',
    };
    Object.defineProperty(idGetterTarget, 'observationId', {
      enumerable: true,
      get() {
        idGetterCalls += 1;
        return 'obs-example-1';
      },
    });
    expect(parser(idGetterTarget)).toStrictEqual({ status: 'invalid' });
    expect(idGetterCalls).toBe(0);
  });

  it('wraps throwing Proxy reflection traps as the typed invalid refusal (never an escape)', () => {
    // Pinned: the seat parser wraps its whole body in a catch, so a Proxy
    // whose `getPrototypeOf` or `getOwnPropertyDescriptor` trap throws is
    // `{ status: 'invalid' }`. Cost: O(1) per trap.
    const protoTrap = new Proxy(
      {},
      { getPrototypeOf() { throw new Error('getPrototypeOf trap'); } },
    );
    expect(parseVersionedSeatObservationStateRecord(protoTrap)).toStrictEqual({ status: 'invalid' });
    const descriptorTrap = new Proxy(
      {},
      { getOwnPropertyDescriptor() { throw new Error('getOwnPropertyDescriptor trap'); } },
    );
    expect(parseVersionedSeatObservationStateRecord(descriptorTrap)).toStrictEqual({ status: 'invalid' });
  });

  it('refuses a valid-looking record carrying an own prototype-polluting key, leaving Object.prototype clean', () => {
    // The parser refuses any record (or nested subject) with an own
    // `__proto__`, `constructor` or `prototype` key, so a polluting key can
    // neither reach the parsed record nor `Object.prototype`. Cost: O(own
    // keys) per record, tiny for these pinned inputs.
    const parser = parseVersionedSeatObservationStateRecord;
    const base = {
      version: 1,
      observationId: 'obs-example-1',
      seatId: 'seat-example-1',
      outcome: 'rate-limited',
      observedAtIso: '2026-01-01T00:00:00.000Z',
      subject: { attemptId: 'attempt-example-1' },
      via: 'cli',
    };
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(parser(withOwnKey(base, key, 'polluted'))).toStrictEqual({ status: 'invalid' });
      // The nested subject is refused the same way.
      const pollutedSubject = { ...base, subject: withOwnKey(base.subject, key, 'polluted') };
      expect(parser(pollutedSubject)).toStrictEqual({ status: 'invalid' });
    }
    // Nothing leaked onto `Object.prototype`.
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
