/**
 * XS03 stored-record compatibility corpus for three more versioned JSON stores
 * in `@fleet/work-execution`: `lane-plans.json`, `relaunch-plans.json` and
 * `seat-observations.json`.
 *
 * The checked-in fixtures under `compat-fixtures/plans/` are exactly the bytes
 * the current writers (`LanePlanRepositoryAdapter.saveLanePlan`,
 * `RelaunchPlanRepositoryAdapter.save`,
 * `SeatObservationRepositoryAdapter.appendSeatObservation`) produce with the
 * `schemaVersion` key removed from every record (D6: an absent `schemaVersion`
 * reads as `1` forever; the seat observation's own `version: 1` body field is
 * kept). They live in `plans/` so the non-recursive `readdir` assertions of the
 * earlier corpora and their fixtures stay untouched.
 *
 * Each store's read path must accept its fixture, rewrite nothing, take no
 * lock and quarantine nothing. A synthetic unknown `schemaVersion: 2` is
 * refused per store: the lane plan and seat observation stores throw
 * `StateFileUnknownVersionError` (never quarantined), and the relaunch plan
 * store — which never throws on a read — answers
 * `{ outcome: 'unreadable', reason: 'unknown-version' }`. Either way the
 * file's bytes stay bit-identical and no quarantine copy or lock file appears.
 *
 * Cost bounds: every fixture is a single minimal record (about a kilobyte, far
 * under `STORE_FILE_MAX_BYTES` = 8 MiB), so fixture parsing, field scans and
 * every per-input check below are O(N) in that small fixture size with no
 * unbounded loops. Each hostile input is a fresh handful of keys, so the
 * per-parser tables are O(1) in record size and O(K) in the K pinned cases.
 *
 * Hostile-input pin: a Proxy whose `getPrototypeOf` or
 * `getOwnPropertyDescriptor` trap throws is handled differently per parser.
 * FINDING: `readStoreRecordSchemaVersion` (file-store.ts) lets a throwing
 * `Object.getPrototypeOf` or `Object.getOwnPropertyDescriptor` reflection trap
 * escape, and `parseVersionedLanePlanStateRecord` has no internal catch, so the
 * throw propagates out of that exported parser even though its doc comment
 * says it never throws. The corpus path itself is unaffected:
 * `inspectVersionedRecordListBytes` wraps every element parse in
 * `parseVersionedElement`, which turns any throw into `{ status: 'invalid' }`,
 * so stored-file reads still fail closed. The seat observation parser wraps its
 * whole body in a catch and answers `{ status: 'invalid' }`; the relaunch plan
 * reader does the same and answers `null`. `file-store.ts` is outside this
 * lane's scope, so it is not edited here; the current behaviour is pinned
 * precisely instead. A Proxy that lies consistently in every trap stays the
 * accepted residual.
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
  LANE_PLAN_STORE_VERSION_POLICY,
  LanePlanRepositoryAdapter,
  parseVersionedLanePlanStateRecord,
} from '../LanePlanRepositoryAdapter.adapter.js';
import {
  RELAUNCH_PLAN_STORE_VERSION_POLICY,
  RelaunchPlanRepositoryAdapter,
  readRelaunchPlanRecord,
} from '../RelaunchPlanRepositoryAdapter.adapter.js';
import {
  SEAT_OBSERVATION_STORE_VERSION_POLICY,
  SeatObservationRepositoryAdapter,
  parseVersionedSeatObservationStateRecord,
} from '../SeatObservationRepositoryAdapter.adapter.js';

const FIXTURE_DIR = fileURLToPath(new URL('./compat-fixtures/plans/', import.meta.url));

type StoreRecord = Record<string, unknown>;

interface PlanStoreSpec {
  readonly basename: string;
  readonly fixture: string;
  readonly policy: StoreSchemaVersionPolicy;
  /**
   * `'throws'`: an unknown `schemaVersion` makes the read throw
   * `StateFileUnknownVersionError` (lane plans, seat observations).
   * `'outcome'`: it makes the read answer `{ outcome: 'unreadable',
   * reason: 'unknown-version' }` without throwing (relaunch plans).
   */
  readonly refusal: 'throws' | 'outcome';
  /**
   * True when the read materializes the absent on-disk `schemaVersion` as `1`
   * on the returned record (the relaunch plan record always carries it).
   */
  readonly stampsSchemaVersionOnRead: boolean;
  /**
   * The record a read yields for one fixture record, minus any materialized
   * `schemaVersion`: the identity unless the reader fills in documented
   * defaults for fields a pre-PV1 record lacks.
   */
  readonly expectedRead: (fixtureRecord: StoreRecord) => StoreRecord;
  /** The records one read of the store's state file yields, one entry per stored record. */
  readonly read: (stateDir: string, fixtureRecords: readonly StoreRecord[]) => Promise<readonly StoreRecord[]>;
  /** The raw answer of one read, for the refusal check. */
  readonly readRaw: (stateDir: string, fixtureRecords: readonly StoreRecord[]) => Promise<unknown>;
}

async function readRelaunchPlans(
  dir: string,
  fixtureRecords: readonly StoreRecord[],
): Promise<readonly StoreRecord[]> {
  const adapter = new RelaunchPlanRepositoryAdapter({ stateDir: dir });
  const plans: StoreRecord[] = [];
  for (const fixtureRecord of fixtureRecords) {
    const found = await adapter.findByDigest(fixtureRecord.planDigest as string);
    if (found.outcome !== 'found') {
      throw new Error(`relaunch store answered outcome ${JSON.stringify(found.outcome)}`);
    }
    plans.push(found.plan as unknown as StoreRecord);
  }
  return plans;
}

const PLAN_STORES: readonly PlanStoreSpec[] = [
  {
    basename: 'lane-plans.json',
    fixture: 'lane-plans.legacy.json',
    policy: LANE_PLAN_STORE_VERSION_POLICY,
    refusal: 'throws',
    stampsSchemaVersionOnRead: false,
    // `LanePlan.create` normalizes the fields pre-PV1 records lack: an absent
    // `featureSet` reads as `null` and an absent lane `rollupOf` as `false`.
    expectedRead: (record) => ({
      ...record,
      featureSet: null,
      lanes: (record.lanes as readonly StoreRecord[]).map((lane) => ({ ...lane, rollupOf: false })),
    }),
    read: async (dir) =>
      (await new LanePlanRepositoryAdapter({ stateDir: dir }).listLanePlans()) as unknown as readonly StoreRecord[],
    readRaw: (dir) => new LanePlanRepositoryAdapter({ stateDir: dir }).listLanePlans(),
  },
  {
    basename: 'relaunch-plans.json',
    fixture: 'relaunch-plans.legacy.json',
    policy: RELAUNCH_PLAN_STORE_VERSION_POLICY,
    refusal: 'outcome',
    stampsSchemaVersionOnRead: true,
    expectedRead: (record) => record,
    read: readRelaunchPlans,
    readRaw: (dir, fixtureRecords) =>
      new RelaunchPlanRepositoryAdapter({ stateDir: dir }).findByDigest(fixtureRecords[0].planDigest as string),
  },
  {
    basename: 'seat-observations.json',
    fixture: 'seat-observations.legacy.json',
    policy: SEAT_OBSERVATION_STORE_VERSION_POLICY,
    refusal: 'throws',
    stampsSchemaVersionOnRead: false,
    expectedRead: (record) => record,
    read: async (dir) =>
      (await new SeatObservationRepositoryAdapter({ stateDir: dir }).listSeatObservations()) as unknown as readonly StoreRecord[],
    readRaw: (dir) => new SeatObservationRepositoryAdapter({ stateDir: dir }).listSeatObservations(),
  },
];

async function makeTempStateDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function removeTempStateDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

function stateFilePath(stateDir: string, basename: string): string {
  return path.join(stateDir, basename);
}

async function readFixtureBytes(fixture: string): Promise<Buffer> {
  return fs.readFile(path.join(FIXTURE_DIR, fixture));
}

function parseFixtureRecords(bytes: Buffer): readonly StoreRecord[] {
  return JSON.parse(bytes.toString('utf8')) as readonly StoreRecord[];
}

function expectNoSchemaVersionKey(record: unknown): void {
  expect(Object.hasOwn(record as StoreRecord, 'schemaVersion')).toBe(false);
}

/**
 * Writes `bytes` as the store's state file in a fresh temp state directory and
 * returns the directory; the caller removes it in `finally`.
 */
async function seedStateFile(prefix: string, basename: string, bytes: Buffer): Promise<string> {
  const dir = await makeTempStateDir(prefix);
  await fs.writeFile(stateFilePath(dir, basename), bytes);
  return dir;
}

async function assertBytesUnchanged(stateFile: string, before: Buffer): Promise<void> {
  const after = await fs.readFile(stateFile);
  expect(Buffer.compare(before, after)).toBe(0);
}

/**
 * Field values whose `String` form can meaningfully appear in an error
 * message at all: strings long enough to be identifiers. Booleans, numbers,
 * nulls and one-character strings collide trivially with ordinary prose and
 * prove nothing about echoing.
 */
function echoedValues(record: StoreRecord): readonly string[] {
  return Object.values(record).filter(
    (value): value is string => typeof value === 'string' && value.length >= 8,
  );
}

/** The only entry next to a state file must be the state file itself: nothing was quarantined or locked. */
async function assertNothingQuarantined(stateDir: string): Promise<void> {
  const entries = await fs.readdir(stateDir);
  expect(entries).toHaveLength(1);
}

/** The record without its own materialized `schemaVersion` key, if the read added one. */
function withoutOwnSchemaVersion(record: StoreRecord): StoreRecord {
  const copy: StoreRecord = { ...record };
  delete copy.schemaVersion;
  return copy;
}

type AnyVersionedParseResult =
  | { readonly status: 'ok'; readonly record: unknown; readonly schemaVersion: number }
  | { readonly status: 'unknown-version' }
  | { readonly status: 'invalid' };

type VersionedRecordParser = (raw: unknown) => AnyVersionedParseResult;

/** The relaunch reader answers `null` where the versioned parsers answer `{ status: 'invalid' }`. */
const RELAUNCH_INVALID = null;

/**
 * Runs one parser and never lets it throw: a throw is reported as a distinct
 * result so every pinned expectation fails loudly against it.
 */
function callParser(parser: (raw: unknown) => unknown, input: unknown): unknown {
  try {
    return parser(input);
  } catch (error) {
    return { status: 'threw', message: (error as Error).message };
  }
}

/** An object whose own `schemaVersion` is an enumerable accessor; the getter counts its invocations. */
function schemaVersionGetterTarget(): {
  readonly target: StoreRecord;
  readonly timesCalled: () => number;
} {
  let calls = 0;
  const target: StoreRecord = {};
  Object.defineProperty(target, 'schemaVersion', {
    enumerable: true,
    get() {
      calls += 1;
      return 2;
    },
  });
  return { target, timesCalled: () => calls };
}

/** A plain copy of `record` with an own enumerable `__proto__` data property. */
function withOwnProtoKey(record: StoreRecord): StoreRecord {
  const copy: StoreRecord = { ...record };
  Object.defineProperty(copy, '__proto__', {
    value: 'polluted',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

function throwingGetPrototypeOfProxy(): object {
  return new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap');
      },
    },
  );
}

function throwingGetOwnPropertyDescriptorProxy(): object {
  return new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('getOwnPropertyDescriptor trap');
      },
    },
  );
}

describe('compat corpus plans/ fixtures', () => {
  it('every legacy fixture in plans/ is a non-empty JSON array whose records carry no schemaVersion key, and there are exactly three', async () => {
    const fixtures = (await fs.readdir(FIXTURE_DIR)).filter((name) => name.endsWith('.legacy.json'));
    expect(fixtures).toHaveLength(PLAN_STORES.length);
    expect([...fixtures].sort()).toStrictEqual(PLAN_STORES.map((spec) => spec.fixture).sort());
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

describe.each(PLAN_STORES)('$basename accepts its pre-schemaVersion fixture', (spec) => {
  it('reads every legacy record as schemaVersion 1 without rewriting the file or writing anything else', async () => {
    const bytes = await readFixtureBytes(spec.fixture);
    const fixtureRecords = parseFixtureRecords(bytes);
    const dir = await seedStateFile('fleet-compat-plans-ok-', spec.basename, bytes);
    try {
      const records = await spec.read(dir, fixtureRecords);
      expect(records.length).toBe(fixtureRecords.length);
      expect(records.length).toBeGreaterThan(0);
      for (const [index, record] of records.entries()) {
        if (spec.stampsSchemaVersionOnRead) {
          // `relaunch-plans.json`: the absent on-disk `schemaVersion` is
          // materialized as `1` on the returned record (D6).
          expect((record as { schemaVersion?: unknown }).schemaVersion).toBe(1);
        } else {
          expectNoSchemaVersionKey(record);
        }
        expect(withoutOwnSchemaVersion(record)).toStrictEqual(spec.expectedRead(fixtureRecords[index]));
      }
      await assertBytesUnchanged(stateFilePath(dir, spec.basename), bytes);
      // Only the state file itself: nothing written, nothing quarantined, no
      // lock file (a healthy read takes the unlocked fast path).
      await assertNothingQuarantined(dir);
    } finally {
      await removeTempStateDir(dir);
    }
  });

  it('refuses a record with an unknown schemaVersion, leaving the bytes untouched and nothing quarantined', async () => {
    const bytes = await readFixtureBytes(spec.fixture);
    const fixtureRecords = parseFixtureRecords(bytes);
    const legacyRecord = fixtureRecords[0];
    const futureRecord = { ...legacyRecord, schemaVersion: 2 };
    const refusingBytes = Buffer.from(JSON.stringify([legacyRecord, futureRecord]), 'utf8');
    const dir = await seedStateFile('fleet-compat-plans-refuse-', spec.basename, refusingBytes);
    try {
      const stateFile = stateFilePath(dir, spec.basename);
      const onDiskBefore = await fs.readFile(stateFile);
      if (spec.refusal === 'outcome') {
        // Pinned: the relaunch store never quarantines and never throws on a
        // read; an unknown `schemaVersion` makes the whole store unreadable
        // with the typed `unknown-version` reason.
        const raw = await spec.readRaw(dir, fixtureRecords);
        expect(raw).toStrictEqual({ outcome: 'unreadable', reason: 'unknown-version' });
      } else {
        let error: unknown;
        try {
          await spec.readRaw(dir, fixtureRecords);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(StateFileUnknownVersionError);
        const unknownVersionError = error as StateFileUnknownVersionError;
        expect(unknownVersionError.recordIndex).toBe(1);
        expect(unknownVersionError.message).toContain('unsupported schemaVersion');
        expect(unknownVersionError.message).toContain('record 1');
        // No stored string value of length >= 8 is echoed into the refusal.
        for (const value of echoedValues(legacyRecord)) {
          expect(unknownVersionError.message).not.toContain(String(value));
        }
      }
      await assertNothingQuarantined(dir);
      await assertBytesUnchanged(stateFile, onDiskBefore);
    } finally {
      await removeTempStateDir(dir);
    }
  });

  it('declares a policy that accepts the writer version and the previous version, and refuses a version-dropping bump', () => {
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

describe('hostile inputs on the plan and seat observation parsers', () => {
  const laneParser: VersionedRecordParser = parseVersionedLanePlanStateRecord;
  const seatParser: VersionedRecordParser = parseVersionedSeatObservationStateRecord;

  it('returns typed invalid or null for null, undefined, wrong primitives, [], array-likes and an uninvoked schemaVersion getter', () => {
    const typedParsers: readonly (readonly [string, VersionedRecordParser])[] = [
      ['parseVersionedLanePlanStateRecord', laneParser],
      ['parseVersionedSeatObservationStateRecord', seatParser],
    ];
    for (const [parserName, parser] of typedParsers) {
      // Non-objects and empty arrays carry no own `schemaVersion` and no body:
      // both parsers answer the typed `invalid` result.
      for (const input of [null, undefined, 5, 'x', true, []]) {
        expect(callParser(parser, input)).toStrictEqual({ status: 'invalid' });
      }
      // Array-likes are plain objects with a `length` own property, so the
      // schemaVersion check passes (absent reads as 1, D6) and the body check
      // refuses. Pinned precisely: the lane plan parser answers
      // `{ status: 'invalid' }` (missing body), while the seat observation
      // parser answers `{ status: 'unknown-version' }` because its body check
      // treats a record without `version: 1` as an unsupported version. A
      // typed refusal either way, never a pass and never a throw.
      for (const input of [{ length: 1 }, { length: Number.MAX_SAFE_INTEGER }]) {
        const result = callParser(parser, input);
        if (parserName === 'parseVersionedSeatObservationStateRecord') {
          expect(result).toStrictEqual({ status: 'unknown-version' });
        } else {
          expect(result).toStrictEqual({ status: 'invalid' });
        }
      }
      // The descriptor-based version check never invokes the getter.
      const { target, timesCalled } = schemaVersionGetterTarget();
      expect(callParser(parser, target)).toStrictEqual({ status: 'invalid' });
      expect(timesCalled()).toBe(0);
    }

    // The relaunch reader answers `null` for every one of those inputs and
    // never invokes the getter either.
    for (const input of [null, undefined, 5, 'x', true, [], { length: 1 }, { length: Number.MAX_SAFE_INTEGER }]) {
      expect(callParser((raw) => readRelaunchPlanRecord(raw, true), input)).toBe(RELAUNCH_INVALID);
    }
    const { target, timesCalled } = schemaVersionGetterTarget();
    expect(callParser((raw) => readRelaunchPlanRecord(raw, true), target)).toBe(RELAUNCH_INVALID);
    expect(timesCalled()).toBe(0);
  });

  it('pins throwing Proxy trap behavior across plan and seat observation parsers', () => {
    // FINDING (see the file header): `readStoreRecordSchemaVersion` in
    // `file-store.ts` (outside this lane's scope) lets a throwing reflection
    // trap escape, and `parseVersionedLanePlanStateRecord` has no internal
    // catch, so the throw propagates. Pinned precisely as the current
    // behaviour; the corpus path is unaffected because
    // `inspectVersionedRecordListBytes` wraps every element parse in
    // `parseVersionedElement`, which turns any throw into
    // `{ status: 'invalid' }`.
    expect(() => parseVersionedLanePlanStateRecord(throwingGetPrototypeOfProxy())).toThrowError('getPrototypeOf trap');
    expect(() => parseVersionedLanePlanStateRecord(throwingGetOwnPropertyDescriptorProxy())).toThrowError(
      'getOwnPropertyDescriptor trap',
    );
    // The seat observation parser wraps its whole body in a catch: every
    // throwing trap is the typed `invalid` result, never an escape.
    expect(callParser(seatParser, throwingGetPrototypeOfProxy())).toStrictEqual({ status: 'invalid' });
    expect(callParser(seatParser, throwingGetOwnPropertyDescriptorProxy())).toStrictEqual({ status: 'invalid' });
    // The relaunch reader catches everything and answers `null`.
    expect(readRelaunchPlanRecord(throwingGetPrototypeOfProxy(), true)).toBeNull();
    expect(readRelaunchPlanRecord(throwingGetOwnPropertyDescriptorProxy(), true)).toBeNull();
  });

  it('handles own __proto__ keys without polluting Object.prototype', async () => {
    const pollutedLane = withOwnProtoKey(parseFixtureRecords(await readFixtureBytes('lane-plans.legacy.json'))[0]);
    const pollutedRelaunch = withOwnProtoKey({
      ...parseFixtureRecords(await readFixtureBytes('relaunch-plans.legacy.json'))[0],
      schemaVersion: 1,
    });
    const pollutedSeat = withOwnProtoKey(parseFixtureRecords(await readFixtureBytes('seat-observations.legacy.json'))[0]);
    // Pinned: the lane plan and seat observation readers copy only declared
    // fields (the lane plan reader skips the own `__proto__` string key on
    // assignment), so the key is ignored rather than copied — the parsed
    // record carries no `__proto__` key and `Object.prototype` stays clean.
    const laneResult = parseVersionedLanePlanStateRecord(pollutedLane);
    expect(laneResult.status).toBe('ok');
    if (laneResult.status === 'ok') {
      expect(Object.hasOwn(laneResult.record as unknown as StoreRecord, '__proto__')).toBe(false);
    }
    const seatResult = parseVersionedSeatObservationStateRecord(pollutedSeat);
    expect(seatResult.status).toBe('ok');
    if (seatResult.status === 'ok') {
      expect(Object.hasOwn(seatResult.record as unknown as StoreRecord, '__proto__')).toBe(false);
    }
    // The relaunch reader allows only its declared keys and refuses a
    // `__proto__` key outright.
    expect(readRelaunchPlanRecord(pollutedRelaunch, true)).toBeNull();
    // Nothing was ever assigned onto `Object.prototype`.
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
