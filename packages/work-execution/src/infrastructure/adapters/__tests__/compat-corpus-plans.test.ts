/**
 * XS03 stored-record compatibility corpus for `compat-fixtures/plans/`:
 * `seat-observations.json` (`SeatObservationRepositoryAdapter`). The checked-in
 * fixture is the on-disk shape the current writer produces with the
 * `schemaVersion` key removed from every record (D6: an absent `schemaVersion`
 * reads as `1` forever) — the bytes a pre-Q5a build wrote. The store's read
 * path must accept the fixture, stamp nothing (the returned records carry no
 * `schemaVersion` key and keep `version: 1`), rewrite nothing and quarantine
 * nothing. A synthetic unknown `schemaVersion: 2` throws
 * `StateFileUnknownVersionError` and the file's bytes stay bit-identical.
 *
 * Scope note: `lane-plans.json` and `relaunch-plans.json` legacy fixtures and
 * their corpus suites already exist on `origin/main` under
 * `compat-fixtures/remaining/` (FC1C, `compat-corpus-remaining-stores.test.ts`),
 * so this suite covers only the store that had no legacy fixture yet.
 *
 * Cost bounds: the single checked-in fixture is one minimal record (a few
 * hundred bytes, far under `STORE_FILE_MAX_BYTES`), so fixture parsing, the
 * key scans and every per-input check below are O(N) in that small fixture
 * size with no unbounded loops. Each hostile input is a fresh handful of keys,
 * so the per-parser checks are O(1) in record size and O(K) in the K pinned
 * cases.
 *
 * Hostile-input pin: unlike the lane-plan and cutover parsers (FC1C pinned
 * their reflection-trap escape), `parseVersionedSeatObservationStateRecord`
 * wraps its whole body in a catch, so even a throwing `getPrototypeOf` or
 * `getOwnPropertyDescriptor` Proxy trap answers the typed
 * `{ status: 'invalid' }` and never escapes.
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

const FIXTURE_DIR = fileURLToPath(new URL('./compat-fixtures/plans/', import.meta.url));

interface StoreSpec {
  readonly basename: string;
  readonly fixture: string;
  readonly policy: StoreSchemaVersionPolicy;
  /** The future `schemaVersion` seeded for the refusal case. */
  readonly futureVersion: number;
  readonly read: (stateDir: string) => Promise<readonly unknown[]>;
}

const STORES: readonly StoreSpec[] = [
  {
    basename: 'seat-observations.json',
    fixture: 'seat-observations.legacy.json',
    policy: SEAT_OBSERVATION_STORE_VERSION_POLICY,
    futureVersion: 2,
    read: (dir) => new SeatObservationRepositoryAdapter({ stateDir: dir }).listSeatObservations(),
  },
];

/** Fixture bytes and their parsed records, read once for the whole suite. */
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

/** A plain copy of `record` with an own enumerable `__proto__` data property. */
function withOwnProtoKey(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  Object.defineProperty(copy, '__proto__', {
    value: 'polluted',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return copy;
}

describe('compat corpus plans/ fixtures', () => {
  it('every legacy fixture in plans/ is a non-empty JSON array whose records carry no schemaVersion key, and there is exactly one', async () => {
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
    const bytes = await readFixtureBytes(spec.fixture);
    const fixtureRecords = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>[];
    const dir = await seedStateFile('fleet-compat-plans-ok-', spec.basename, bytes);
    try {
      const records = (await spec.read(dir)) as readonly Record<string, unknown>[];
      expect(records).toHaveLength(fixtureRecords.length);
      for (const record of records) {
        // The returned records carry no `schemaVersion` key and keep
        // `version: 1` exactly as the pre-Q5a build wrote them.
        expectNoSchemaVersionKey(record);
        expect((record as { version?: unknown }).version).toBe(1);
      }
      // Every byte of the legacy record is returned as stored (deep-equal to
      // the fixture, so a constant or identity implementation fails here).
      expect(records).toStrictEqual(fixtureRecords);
      await assertBytesUnchanged(stateFilePath(dir, spec.basename), bytes);
      // Only the state file itself: nothing written, nothing quarantined, no
      // lock file (a healthy read takes the unlocked fast path).
      await assertNothingQuarantined(dir);
    } finally {
      await removeTempStateDir(dir);
    }
  });

  it(`refuses a record with an unknown schemaVersion ${spec.futureVersion}, leaving the bytes untouched and nothing quarantined`, async () => {
    const bytes = await readFixtureBytes(spec.fixture);
    const legacyRecords = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>[];
    const futureRecord = { ...legacyRecords[0], schemaVersion: spec.futureVersion };
    const refusingBytes = Buffer.from(JSON.stringify([legacyRecords[0], futureRecord]), 'utf8');
    const dir = await seedStateFile('fleet-compat-plans-refuse-', spec.basename, refusingBytes);
    try {
      const stateFile = stateFilePath(dir, spec.basename);
      const onDiskBefore = await fs.readFile(stateFile);
      let error: unknown;
      try {
        await spec.read(dir);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(StateFileUnknownVersionError);
      const unknownVersionError = error as StateFileUnknownVersionError;
      expect(unknownVersionError.recordIndex).toBe(1);
      expect(unknownVersionError.message).toContain('unsupported schemaVersion');
      expect(unknownVersionError.message).toContain('record 1');
      // No stored string value of length >= 8 is echoed into the refusal.
      for (const value of echoedValues(legacyRecords[0])) {
        expect(unknownVersionError.message).not.toContain(String(value));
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

describe('hostile inputs on the seat-observation parser', () => {
  it('returns the typed invalid refusal for null, undefined, wrong primitives, sparse arrays, array-likes and a schemaVersion getter it never invokes', () => {
    const parser = parseVersionedSeatObservationStateRecord;
    // Non-objects and empty arrays carry no own `schemaVersion` and no body:
    // the parser answers the typed `invalid` refusal, never a pass and never
    // a throw. The sparse array (a hole at index 0) is built at runtime
    // because a `[,]` literal is lint-refused. Cost: O(1) per input, O(K) over
    // the K pinned inputs.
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

  it('wraps throwing Proxy reflection traps as the typed invalid refusal (never an escape)', () => {
    // Pinned: the seat parser wraps its whole body in a catch, so a Proxy
    // whose `getPrototypeOf` or `getOwnPropertyDescriptor` trap throws is
    // `{ status: 'invalid' }`, unlike the lane-plan and cutover parsers whose
    // escape FC1C pinned. Cost: O(1) per trap.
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

  it('refuses nothing about a valid record with an own __proto__ key but copies only its declared fields, leaving Object.prototype clean', () => {
    // The parser copies only its declared, own, enumerable data fields, so an
    // own `__proto__` data property is never copied onto the parsed record
    // and `Object.prototype` stays clean. Cost: O(1) in record size.
    const polluted = withOwnProtoKey({
      version: 1,
      observationId: 'obs-example-1',
      seatId: 'seat-example-1',
      outcome: 'rate-limited',
      observedAtIso: '2026-01-01T00:00:00.000Z',
      subject: { attemptId: 'attempt-example-1' },
      via: 'cli',
    });
    const result = parseVersionedSeatObservationStateRecord(polluted);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(Object.hasOwn(result.record as unknown as Record<string, unknown>, '__proto__')).toBe(false);
      expect(result.record.outcome).toBe('rate-limited');
    }
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
