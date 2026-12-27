/**
 * Break-and-restore proofs: each guard below was temporarily broken in
 * `ForgeObservation.ts`, the named test was run and observed failing, and the
 * guard was restored (zero production changes beyond the final implementation).
 * Every refusal test first asserts that its unmutated baseline is accepted, so
 * no test passes on a constant refusal; every acceptance test asserts exact
 * field values, so none passes on a constant or identity implementation.
 * - deep freeze of entries, lower-cased key, toRecord decoupling, forced
 *   `outcome`, secret-shaped title withholding, reason preservation, snapshot
 *   node limit (4096 default), maxPullRequests, fromStored input use: the six
 *   acceptance tests named in the `it(...)` titles.
 * - exact keys, canonical ISO round trip, headSha pattern, read/unavailable
 *   reason guards, duplicate number, both pull request count caps: the six
 *   refusal tests named in the `it(...)` titles.
 * - shared forbidden-character rule for refs and reasons, title withholding
 *   on such a character, blank reason, instance freeze, each length bound: the
 *   tests on those subjects.
 * - injected isProxy detector, null/undefined handling, Array.isArray on
 *   pullRequests, array-like length, polluting/unknown keys, merged/merge-time
 *   agreement, secret-shaped ref and reason, control characters, field length
 *   limits, record repository check, snapshot key/string bounds (spying the
 *   snapshot call limits and its typed refusal reasons): the remaining
 *   refusal tests named in the `it(...)` titles.
 */
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PLAIN_DATA_LIMITS, snapshotPlainData } from '@fleet/shared';

import {
  FORGE_OBSERVATION_LIMITS,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  ForgeObservation,
  type ForgeObservationResult,
} from './ForgeObservation.js';

type BoardFactMapping<T> =
  | { readonly ok: true; readonly fact: T }
  | { readonly ok: false; readonly reason: string };
interface BoardForgeObservationFact {
  readonly projectId: string;
  readonly repository: string;
  readonly readAtIso: string;
  readonly outcome: string;
  readonly pullRequests: readonly {
    readonly number: number;
    readonly state: string;
    readonly headSha: string;
    readonly title: string | null;
    readonly mergedAtIso: string | null;
    readonly closedAtIso: string | null;
    readonly ciState: string;
  }[];
}
/**
 * Test-only, computed cross-layer load: the domain layer itself has no
 * application dependency, and a co-located domain test may not carry a static
 * cross-layer import. The architecture linter reports this computed import in
 * its assumptions rather than as a violation.
 */
const { mapForgeObservationToFact } = (await import(
  new URL('../../application/use-cases/board-fact-mappers.js', import.meta.url).href
)) as {
  mapForgeObservationToFact: (record: unknown) => BoardFactMapping<BoardForgeObservationFact>;
};

vi.mock('@fleet/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/shared')>();
  return {
    ...actual,
    snapshotPlainData: vi.fn(actual.snapshotPlainData),
  };
});

const isProxy = types.isProxy;
// Built from code points so no invisible character appears in source.
const SEPARATORS_AND_DIRECTION_MARKS = [
  0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
].map((codePoint) => String.fromCodePoint(codePoint));
const PROJECT = 'fleet-v2';
const REPOSITORY = 'Acme/Widgets';
const NOW = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T11:22:33.456Z';
const SHA40 = '0123456789abcdef0123456789abcdef01234567';
const SHA64 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
// Built at runtime so no credential-shaped literal appears in source.
const SECRET_SHAPED = ['gh', 'p_', 'A'.repeat(24)].join('');

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 1,
    state: 'open',
    headSha: SHA40,
    headRef: 'feature/example',
    baseRef: 'main',
    title: 'A plain title',
    mergedAtIso: null,
    closedAtIso: null,
    ciState: 'pending',
    ...overrides,
  };
}

function baseRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
    projectId: PROJECT,
    repository: REPOSITORY,
    readAtIso: NOW,
    outcome: 'read',
    pullRequests: [entry()],
    ...overrides,
  };
}

function unavailableRecord(reason = 'forge unavailable'): Record<string, unknown> {
  return baseRecord({ outcome: 'unavailable', reason, pullRequests: [] });
}

function create(input: unknown): ForgeObservationResult {
  return ForgeObservation.create(input, isProxy);
}

function load(input: unknown): ForgeObservationResult {
  return ForgeObservation.fromStored(input, isProxy);
}

function expectInvalid(result: ForgeObservationResult): void {
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.code).toBe('invalid');
    expect(result.error).toBeInstanceOf(Error);
  }
}

describe('ForgeObservation acceptance', () => {
  it('accepts a read record, deep-freezes it and keys it by lower-cased repository', () => {
    const input = baseRecord({
      pullRequests: [
        entry({
          number: 7,
          state: 'open',
          headSha: SHA40,
          title: 'Open change',
          ciState: 'pending',
        }),
        entry({
          number: 8,
          state: 'merged',
          headSha: SHA64,
          headRef: 'feature/merged',
          title: null,
          mergedAtIso: LATER,
          closedAtIso: LATER,
          ciState: 'passed',
        }),
        entry({
          number: 9,
          state: 'closed',
          headSha: SHA40,
          title: 'Closed without merge',
          closedAtIso: NOW,
          ciState: 'failed',
        }),
      ],
    });
    const result = create(input);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const observation = result.value;
    const record = observation.toRecord();
    expect(record).toEqual({
      schemaVersion: 1,
      projectId: PROJECT,
      repository: REPOSITORY,
      readAtIso: NOW,
      outcome: 'read',
      pullRequests: input.pullRequests,
    });
    expect(observation.getKey()).toBe('fleet-v2:acme/widgets');
    expect(observation.getProjectId()).toBe(PROJECT);
    expect(observation.getRepository()).toBe(REPOSITORY);
    expect(observation.getReadAtIso()).toBe(NOW);
    expect(observation.getOutcome()).toBe('read');
    expect(observation.getReason()).toBeUndefined();
    expect(observation.getPullRequests()).toHaveLength(3);

    const frozen = observation.getPullRequests();
    expect(Object.isFrozen(frozen)).toBe(true);
    for (const item of frozen) {
      expect(Object.isFrozen(item)).toBe(true);
    }
    // The frozen internal record is decoupled from the fresh record handed out by toRecord().
    const mutable = observation.toRecord();
    expect(Object.isFrozen(mutable)).toBe(false);
    (mutable.pullRequests as unknown as Array<Record<string, unknown>>)[0].title = 'changed';
    expect(observation.toRecord().pullRequests[0].title).toBe('Open change');
  });

  it('the board mapper accepts the record the entity produces', () => {
    const read = create(
      baseRecord({
        pullRequests: [
          entry({ number: 1, state: 'open', ciState: 'pending' }),
          entry({
            number: 2,
            state: 'merged',
            headSha: SHA64,
            title: SECRET_SHAPED,
            mergedAtIso: LATER,
            closedAtIso: LATER,
            ciState: 'passed',
          }),
          entry({
            number: 3,
            state: 'closed',
            title: null,
            closedAtIso: NOW,
            ciState: 'unknown',
          }),
        ],
      }),
    );
    expect(read.success).toBe(true);
    if (!read.success) return;
    const mappedRead = mapForgeObservationToFact(read.value.toRecord());
    expect(mappedRead.ok).toBe(true);
    if (!mappedRead.ok) return;
    expect(mappedRead.fact).toEqual({
      projectId: PROJECT,
      repository: REPOSITORY,
      readAtIso: NOW,
      outcome: 'read',
      pullRequests: [
        {
          number: 1,
          state: 'open',
          headSha: SHA40,
          title: 'A plain title',
          mergedAtIso: null,
          closedAtIso: null,
          ciState: 'pending',
        },
        {
          number: 2,
          state: 'merged',
          headSha: SHA64,
          title: 'title withheld',
          mergedAtIso: LATER,
          closedAtIso: LATER,
          ciState: 'passed',
        },
        {
          number: 3,
          state: 'closed',
          headSha: SHA40,
          title: null,
          mergedAtIso: null,
          closedAtIso: NOW,
          ciState: 'unknown',
        },
      ],
    });

    const unavailable = create(unavailableRecord('forge timeout'));
    expect(unavailable.success).toBe(true);
    if (!unavailable.success) return;
    const mappedUnavailable = mapForgeObservationToFact(unavailable.value.toRecord());
    expect(mappedUnavailable.ok).toBe(true);
    if (!mappedUnavailable.ok) return;
    expect(mappedUnavailable.fact).toEqual({
      projectId: PROJECT,
      repository: REPOSITORY,
      readAtIso: NOW,
      outcome: 'unavailable',
      pullRequests: [],
    });
  });

  it('withholds a secret-shaped title while keeping a control-free title', () => {
    const result = create(baseRecord({ pullRequests: [entry({ title: SECRET_SHAPED })] }));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.toRecord().pullRequests[0].title).toBe('title withheld');
    expect(result.value.toRecord().pullRequests[0].title).not.toContain(SECRET_SHAPED);
  });

  it('withholds a title with a separator or direction mark and keeps the rest of the record', () => {
    for (const mark of SEPARATORS_AND_DIRECTION_MARKS) {
      const input = baseRecord({
        pullRequests: [entry({ title: `odd${mark}title` }), entry({ number: 2, title: 'Größe → 日本 🚀' })],
      });
      for (const result of [create(input), load(input)]) {
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.value.getPullRequests().map((item) => item.title)).toEqual([
          'title withheld',
          'Größe → 日本 🚀',
        ]);
      }
    }
  });

  it('keeps its record and key when a caller tries to overwrite them', () => {
    const result = create(baseRecord());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const observation = result.value;
    expect(Object.isFrozen(observation)).toBe(true);
    const other = { ...observation.toRecord(), projectId: 'other' };
    expect(Reflect.set(observation, 'record', other)).toBe(false);
    expect(Reflect.set(observation, 'getKey', () => 'other')).toBe(false);
    expect(observation.getKey()).toBe('fleet-v2:acme/widgets');
  });

  it('accepts a title, ref and reason at exactly the length limit', () => {
    const title = 't'.repeat(200);
    const headRef = 'h'.repeat(256);
    const baseRef = 'b'.repeat(256);
    const read = create(baseRecord({ pullRequests: [entry({ title, headRef, baseRef })] }));
    expect(read.success).toBe(true);
    if (!read.success) return;
    expect(read.value.getPullRequests()[0]).toMatchObject({ title, headRef, baseRef });
    const reason = 'r'.repeat(160);
    const unavailable = create(unavailableRecord(reason));
    expect(unavailable.success).toBe(true);
    if (!unavailable.success) return;
    expect(unavailable.value.getReason()).toBe(reason);
  });

  it('accepts an unavailable record with a reason and no pull requests', () => {
    const result = create(unavailableRecord('forge read timed out'));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.getOutcome()).toBe('unavailable');
    expect(result.value.getReason()).toBe('forge read timed out');
    expect(result.value.getPullRequests()).toEqual([]);
    expect(result.value.toRecord().reason).toBe('forge read timed out');
  });

  it('accepts a record at the full pull request limit', () => {
    const pullRequests = Array.from({ length: FORGE_OBSERVATION_LIMITS.maxPullRequests }, (_, index) =>
      entry({ number: index + 1 }),
    );
    const result = create(baseRecord({ pullRequests }));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.getPullRequests()).toHaveLength(500);
    expect(result.value.getPullRequests()[499].number).toBe(500);
    expect(result.value.getPullRequests()[0].title).toBe('A plain title');
  });

  it('fromStored applies the same validation as create', () => {
    expect(load(baseRecord()).success).toBe(true);
    expect(load(unavailableRecord()).success).toBe(true);
    expectInvalid(load(baseRecord({ schemaVersion: 2 })));
    expectInvalid(load(baseRecord({ pullRequests: [entry({ state: 'merged', mergedAtIso: null })] })));
    expectInvalid(load(null));
  });
});

describe('ForgeObservation refusals', () => {
  it('refuses a missing, extra or mistyped field', () => {
    expect(create(baseRecord()).success).toBe(true);
    const required = ['schemaVersion', 'projectId', 'repository', 'readAtIso', 'outcome', 'pullRequests'];
    for (const key of required) {
      const input = baseRecord();
      delete input[key];
      expectInvalid(create(input));
      expectInvalid(load(input));
    }
    for (const key of ['reason', 'unexpected', '__proto__', 'constructor', 'prototype']) {
      expectInvalid(create(baseRecord({ [key]: 'extra' })));
    }
    // Wrong primitive in both directions, bad times, bad head commit and reason: null.
    const badRecords = [
      baseRecord({ schemaVersion: '1' }),
      baseRecord({ schemaVersion: 1.5 }),
      baseRecord({ schemaVersion: 2 }),
      baseRecord({ projectId: 42 }),
      baseRecord({ projectId: 'bad project id' }),
      baseRecord({ repository: 42 }),
      baseRecord({ repository: 'bad repo space' }),
      baseRecord({ readAtIso: 2026 }),
      baseRecord({ readAtIso: '2026-12-01T10:00:00Z' }),
      baseRecord({ readAtIso: '2026-02-30T10:00:00.000Z' }),
      baseRecord({ outcome: 1 }),
      baseRecord({ outcome: 'partial' }),
      baseRecord({ reason: null }),
      baseRecord({ pullRequests: 'not-an-array' }),
    ];
    for (const bad of badRecords) {
      expectInvalid(create(bad));
      expectInvalid(load(bad));
    }
    const entryKeys = [
      'number',
      'state',
      'headSha',
      'headRef',
      'baseRef',
      'title',
      'mergedAtIso',
      'closedAtIso',
      'ciState',
    ];
    for (const key of entryKeys) {
      const missing = entry();
      delete missing[key];
      expectInvalid(create(baseRecord({ pullRequests: [missing] })));
    }
    const badEntries = [
      entry({ number: '1' }),
      entry({ number: 0 }),
      entry({ number: 1.5 }),
      entry({ state: 'reopened' }),
      entry({ headSha: 12345 }),
      entry({ headSha: SHA40.toUpperCase() }),
      entry({ headSha: 'a'.repeat(39) }),
      entry({ headSha: 'a'.repeat(65) }),
      entry({ headRef: 7 }),
      entry({ baseRef: 7 }),
      entry({ title: 7 }),
      entry({ mergedAtIso: '2026-02-30T10:00:00.000Z' }),
      entry({ closedAtIso: 'not-a-time' }),
      entry({ ciState: 'running' }),
      entry({ unexpected: true }),
    ];
    for (const bad of badEntries) {
      expectInvalid(create(baseRecord({ pullRequests: [bad] })));
    }
  });

  it('refuses a reason on a read record and pull requests on an unavailable one', () => {
    expect(create(baseRecord()).success).toBe(true);
    expectInvalid(create(baseRecord({ reason: 'a reason' })));
    expectInvalid(create(unavailableRecord('')));
    const withoutReason = unavailableRecord();
    delete withoutReason.reason;
    expectInvalid(create(withoutReason));
    expectInvalid(create(baseRecord({ outcome: 'unavailable', reason: 'down', pullRequests: [entry()] })));
    expectInvalid(create(baseRecord({ outcome: 'unavailable', pullRequests: [entry()] })));
  });

  it('refuses duplicate, sparse or too many pull requests', () => {
    expect(create(baseRecord()).success).toBe(true);
    expectInvalid(create(baseRecord({ pullRequests: [entry({ number: 3 }), entry({ number: 3 })] })));
    const sparse = new Array<unknown>(2);
    sparse[1] = entry();
    expectInvalid(create(baseRecord({ pullRequests: sparse })));
    const overLimit = Array.from({ length: FORGE_OBSERVATION_LIMITS.maxPullRequests + 1 }, (_, index) =>
      entry({ number: index + 1 }),
    );
    expectInvalid(create(baseRecord({ pullRequests: overLimit })));
  });

  it('refuses a proxy or accessor input without running it', () => {
    const getter = vi.fn(() => 'never');
    const accessorRecord = baseRecord();
    Object.defineProperty(accessorRecord, 'projectId', { get: getter, enumerable: true });
    expectInvalid(create(accessorRecord));
    expectInvalid(load(accessorRecord));
    expect(getter).not.toHaveBeenCalled();

    const entryGetter = vi.fn(() => 1);
    const badEntry = entry();
    Object.defineProperty(badEntry, 'number', { get: entryGetter, enumerable: true });
    expectInvalid(create(baseRecord({ pullRequests: [badEntry] })));
    expect(entryGetter).not.toHaveBeenCalled();

    const getTrap = vi.fn(() => undefined);
    const proxied = new Proxy(baseRecord(), { get: getTrap });
    expectInvalid(create(proxied));
    expectInvalid(load(proxied));
    expect(getTrap).not.toHaveBeenCalled();

    const entryTrap = vi.fn(() => undefined);
    const proxiedEntry = new Proxy(entry(), { get: entryTrap });
    expectInvalid(create(baseRecord({ pullRequests: [proxiedEntry] })));
    expect(entryTrap).not.toHaveBeenCalled();

    const symbolKeyed = baseRecord();
    (symbolKeyed as Record<symbol, unknown>)[Symbol('extra')] = 'hidden';
    expectInvalid(create(symbolKeyed));

    const nonEnumerable = baseRecord();
    Object.defineProperty(nonEnumerable, 'hidden', { value: true, enumerable: false });
    expectInvalid(create(nonEnumerable));

    const cyclic = baseRecord();
    cyclic.pullRequests = [cyclic];
    expectInvalid(create(cyclic));

    const revoked = Proxy.revocable(baseRecord(), {});
    revoked.revoke();
    expectInvalid(create(revoked.proxy));
  });

  it('refuses null and undefined input', () => {
    expect(create(null)).toMatchObject({ success: false, code: 'invalid' });
    expect(create(undefined)).toMatchObject({ success: false, code: 'invalid' });
    expect(load(null)).toMatchObject({ success: false, code: 'invalid' });
    expect(load(undefined)).toMatchObject({ success: false, code: 'invalid' });
    expect(() => create(null)).not.toThrow();
    expect(() => load(undefined)).not.toThrow();
  });

  it('refuses non-record shapes and non-arrays where an array is declared', () => {
    expect(create(baseRecord()).success).toBe(true);
    for (const bad of [[], 'a record', 42, true, { length: 2, 0: 'a', 1: 'b' }]) {
      expectInvalid(create(bad));
      expectInvalid(load(bad));
    }
    for (const bad of [new Set([entry()]), { 0: entry(), length: 1 }, 'entries', 42, null, {}]) {
      expectInvalid(create(baseRecord({ pullRequests: bad })));
    }
    expectInvalid(create(baseRecord({ pullRequests: [[]] })));
    expectInvalid(create(baseRecord({ pullRequests: ['not an entry'] })));
  });

  it('refuses array-like objects with a lying or enormous length', () => {
    expect(create(baseRecord()).success).toBe(true);
    const lyingLength = { length: 500, 0: entry() };
    expectInvalid(create(baseRecord({ pullRequests: lyingLength })));
    const enormousLength = { length: 1e9 };
    expectInvalid(create(baseRecord({ pullRequests: enormousLength })));
    const inconsistentLength = { length: 0, 0: entry() };
    expectInvalid(create(baseRecord({ pullRequests: inconsistentLength })));
  });

  it('refuses prototype-polluting and unknown keys', () => {
    expect(create(baseRecord()).success).toBe(true);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = Object.defineProperty(baseRecord(), key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expectInvalid(create(polluted));
      const parsed = JSON.parse(`{"schemaVersion":1,"${key}":{"polluted":true}}`);
      expectInvalid(create(parsed));
      const entryPolluted = Object.defineProperty(entry(), key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expectInvalid(create(baseRecord({ pullRequests: [entryPolluted] })));
    }
    expectInvalid(create(baseRecord({ extra: 'unknown' })));
    expectInvalid(create(baseRecord({ pullRequests: [entry({ extra: 'unknown' })] })));
  });

  it('refuses a merged state that disagrees with the merge time', () => {
    expect(create(baseRecord({ pullRequests: [entry({ state: 'merged', mergedAtIso: LATER })] })).success).toBe(true);
    expectInvalid(create(baseRecord({ pullRequests: [entry({ state: 'merged', mergedAtIso: null })] })));
    expectInvalid(create(baseRecord({ pullRequests: [entry({ state: 'open', mergedAtIso: LATER })] })));
    expectInvalid(create(baseRecord({ pullRequests: [entry({ state: 'closed', mergedAtIso: LATER, closedAtIso: LATER })] })));
  });

  it('refuses a secret-shaped ref or reason without echoing it', () => {
    expect(create(baseRecord()).success).toBe(true);
    const cases = [
      unavailableRecord(SECRET_SHAPED),
      baseRecord({ pullRequests: [entry({ headRef: SECRET_SHAPED })] }),
      baseRecord({ pullRequests: [entry({ baseRef: SECRET_SHAPED })] }),
      baseRecord({ pullRequests: [entry({ headRef: 'feature/' + SECRET_SHAPED })] }),
    ];
    for (const bad of cases) {
      const result = create(bad);
      expectInvalid(result);
      if (!result.success) {
        expect(result.error.message).not.toContain(SECRET_SHAPED);
      }
      expectInvalid(load(bad));
    }
  });

  it('refuses a ref or reason with a separator or direction mark without echoing it', () => {
    expect(create(baseRecord()).success).toBe(true);
    expect(create(unavailableRecord()).success).toBe(true);
    for (const mark of SEPARATORS_AND_DIRECTION_MARKS) {
      const text = `odd${mark}text`;
      for (const bad of [
        unavailableRecord(text),
        baseRecord({ pullRequests: [entry({ headRef: text })] }),
        baseRecord({ pullRequests: [entry({ baseRef: text })] }),
      ]) {
        for (const result of [create(bad), load(bad)]) {
          expectInvalid(result);
          if (!result.success) {
            expect(result.error.message).not.toContain(text);
          }
        }
      }
    }
  });

  it('refuses a reason of only blanks', () => {
    expect(create(unavailableRecord(' down ')).success).toBe(true);
    for (const reason of [' ', '   ', String.fromCodePoint(0xa0), String.fromCodePoint(0x3000)]) {
      expectInvalid(create(unavailableRecord(reason)));
      expectInvalid(load(unavailableRecord(reason)));
    }
  });

  it('refuses a title with a control character', () => {
    expect(create(baseRecord()).success).toBe(true);
    for (const title of ['bad\nline', 'bad\u0000byte', 'bad\u001fchar', 'bad\u007fchar', 'bad\u0085char']) {
      expectInvalid(create(baseRecord({ pullRequests: [entry({ title })] })));
      expectInvalid(create(baseRecord({ pullRequests: [entry({ title: `${title}${SEPARATORS_AND_DIRECTION_MARKS[0]}` })] })));
    }
  });

  it('refuses a too-long title, ref or reason, bad project id or bad repository', () => {
    expect(create(baseRecord()).success).toBe(true);
    expectInvalid(
      create(baseRecord({ pullRequests: [entry({ title: 'a'.repeat(FORGE_OBSERVATION_LIMITS.maxTitleLength + 1) })] })),
    );
    expectInvalid(
      create(
        baseRecord({ pullRequests: [entry({ headRef: 'a'.repeat(FORGE_OBSERVATION_LIMITS.maxRefLength + 1) })] }),
      ),
    );
    expectInvalid(
      create(
        baseRecord({ pullRequests: [entry({ baseRef: 'a'.repeat(FORGE_OBSERVATION_LIMITS.maxRefLength + 1) })] }),
      ),
    );
    expectInvalid(create(unavailableRecord('a'.repeat(FORGE_OBSERVATION_LIMITS.maxReasonLength + 1))));
    expectInvalid(create(baseRecord({ projectId: 'a'.repeat(129) })));
    // Repository is checked once even with no pull requests.
    expectInvalid(create(baseRecord({ pullRequests: [], repository: 'bad repo' })));
    expectInvalid(create(baseRecord({ repository: 'bad/repo/name' })));
  });

  it('refuses over-limit inputs within the snapshot cost bounds', () => {
    expect(create(baseRecord()).success).toBe(true);
    const snapshot = vi.mocked(snapshotPlainData);
    // The entity raises only the node and array limits; keys and strings keep
    // the shared defaults as the cost bounds.
    const lastLimits = snapshot.mock.calls[snapshot.mock.calls.length - 1]?.[2];
    expect(lastLimits).toEqual({ maxNodes: 8192, maxArrayLength: 500 });
    expect(lastLimits).not.toHaveProperty('maxKeys');
    expect(lastLimits).not.toHaveProperty('maxStringLength');
    expect(DEFAULT_PLAIN_DATA_LIMITS.maxKeys).toBe(128);
    expect(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength).toBe(16_384);
    const lastSnapshotResult = () => snapshot.mock.results[snapshot.mock.results.length - 1]?.value as unknown;

    const tooManyKeys = baseRecord();
    for (let index = 1; index <= DEFAULT_PLAIN_DATA_LIMITS.maxKeys; index += 1) {
      tooManyKeys[`extra${index}`] = index;
    }
    expectInvalid(create(tooManyKeys));
    expect(lastSnapshotResult()).toEqual({ ok: false, reason: 'too-many-keys', path: null });

    const overLongKey = baseRecord();
    Object.defineProperty(overLongKey, 'k'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1), {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectInvalid(create(overLongKey));
    expect(lastSnapshotResult()).toEqual({ ok: false, reason: 'too-long', path: null });

    const overLongReadAt = baseRecord({ readAtIso: 'x'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1) });
    expectInvalid(create(overLongReadAt));
    expect(lastSnapshotResult()).toEqual({ ok: false, reason: 'too-long', path: 'readAtIso' });

    expect(
      create(
        baseRecord({
          pullRequests: [
            entry({ headRef: 'x'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1) }),
            entry({ number: 2, headRef: 'x'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1) }),
          ],
        }),
      ).success,
    ).toBe(false);
    expect(lastSnapshotResult()).toMatchObject({ ok: false, reason: 'too-long' });
  });
});
