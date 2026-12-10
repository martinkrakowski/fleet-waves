import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  GATE_FLAKE_QUARANTINE_FILES,
  GATE_FLAKE_QUARANTINE_MANIFEST,
  GATE_FLAKE_QUARANTINE_SCHEMA_VERSION,
  classifyQuarantinedGateFailure,
  isQuarantinedGateFailure,
} from '../gate-flake-quarantine.js';

const isProxy = types.isProxy;

const SETUP_ROUTES = 'apps/api/test/setup-routes.test.ts';

const QUARANTINED_FILES = [
  'apps/api/test/setup-routes.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/relaunch-plan-repository.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/lane-diff-check-batched.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/gate-receipt-reuse-adapter.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/WorktreeProbeBatch.test.ts',
  'apps/cli/src/__tests__/conductor-driver-crash-resume.test.ts',
  'packages/work-execution/test/LaneDiffCommitRange.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/DetachedGateJobs.list.test.ts',
  'apps/cli/src/__tests__/conductor-reap.test.ts',
  'apps/cli/src/__tests__/e2e/shadow-kill-recovery.e2e.test.ts',
  'packages/work-execution/src/infrastructure/adapters/TelemetryDispositionAdapter.test.ts',
  'packages/work-execution/src/infrastructure/adapters/journal-segments/__tests__/segmented-journal.test.ts',
  'packages/work-execution/src/infrastructure/adapters/ExecutionJournalAdapter.segmented.test.ts',
  'packages/work-execution/src/infrastructure/adapters/ReleaseStoreAdapter.test.ts',
  'packages/work-execution/src/infrastructure/adapters/ConductorPassTraceAdapter.test.ts',
  'packages/work-execution/src/infrastructure/adapters/journal-segments/__tests__/migrate-journal.test.ts',
  'apps/cli/src/daemon.test.ts',
  'packages/work-execution/src/infrastructure/adapters/__tests__/GateFailingFile.test.ts',
] as const;

describe('gate flake quarantine list', () => {
  it('is schema version 1 and lists exactly the eighteen known files, each once, in manifest order', () => {
    expect(GATE_FLAKE_QUARANTINE_SCHEMA_VERSION).toBe(1);
    expect(GATE_FLAKE_QUARANTINE_MANIFEST.schemaVersion).toBe(1);
    expect(GATE_FLAKE_QUARANTINE_FILES).toEqual([...QUARANTINED_FILES]);
    expect(new Set(GATE_FLAKE_QUARANTINE_FILES).size).toBe(18);
    expect(GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => e.path)).toEqual([...GATE_FLAKE_QUARANTINE_FILES]);
  });

  it('gives every entry an explicit, well-formed expiry on an already-normalized path', () => {
    // A fixed-width ISO calendar date (YYYY-MM-DD) so entries compare as plain strings.
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    for (const e of GATE_FLAKE_QUARANTINE_MANIFEST.entries) {
      expect(isoDate.test(e.expiresOn)).toBe(true);
      // A path that normalization would change could never be matched, so the
      // manifest must carry each file already normalized.
      expect(e.path).toBe(e.path.split('/').filter((s) => s !== '' && s !== '.').join('/'));
      // An expiry in the past would fail loudly on the first flake, so the
      // shipped manifest must live ahead of the round that wrote it.
      expect(e.expiresOn > '2026-12-08').toBe(true);
    }
    expect(new Set(GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => e.expiresOn)).size).toBe(1);
  });

  it('records the finding ids that name a file', () => {
    const findings = Object.fromEntries(GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => [e.path, e.finding]));
    expect(findings[SETUP_ROUTES]).toBe('F230');
    expect(findings[QUARANTINED_FILES[1]]).toBe('F231');
    expect(findings[QUARANTINED_FILES[2]]).toBe('F235');
    expect(findings[QUARANTINED_FILES[3]]).toBeNull();
    expect(findings[QUARANTINED_FILES[9]]).toBeNull();
    expect(findings[QUARANTINED_FILES[10]]).toBeNull();
    expect(findings[QUARANTINED_FILES[11]]).toBeNull();
    expect(findings[QUARANTINED_FILES[12]]).toBeNull();
    expect(findings[QUARANTINED_FILES[13]]).toBeNull();
    expect(findings[QUARANTINED_FILES[14]]).toBeNull();
    expect(findings[QUARANTINED_FILES[15]]).toBeNull();
    expect(findings[QUARANTINED_FILES[16]]).toBeNull();
    expect(findings[QUARANTINED_FILES[17]]).toBeNull();
  });

  it('is frozen at every level so a caller cannot extend it', () => {
    expect(Object.isFrozen(GATE_FLAKE_QUARANTINE_MANIFEST)).toBe(true);
    expect(Object.isFrozen(GATE_FLAKE_QUARANTINE_MANIFEST.entries)).toBe(true);
    expect(Object.isFrozen(GATE_FLAKE_QUARANTINE_FILES)).toBe(true);
    for (const e of GATE_FLAKE_QUARANTINE_MANIFEST.entries) {
      expect(Object.isFrozen(e)).toBe(true);
    }
    expect(() => (GATE_FLAKE_QUARANTINE_FILES as string[]).push('apps/x.test.ts')).toThrow(TypeError);
    expect(isQuarantinedGateFailure('apps/x.test.ts', isProxy)).toBe(false);
  });
});

describe('isQuarantinedGateFailure', () => {
  it.each(QUARANTINED_FILES)('matches the quarantined file %s', (file) => {
    expect(isQuarantinedGateFailure(file, isProxy)).toBe(true);
  });

  it('matches without an injected detector for a plain string', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES)).toBe(true);
  });

  it('matches normalized ./ and duplicate-slash forms of every quarantined file', () => {
    for (const file of QUARANTINED_FILES) {
      expect(isQuarantinedGateFailure(`./${file}`, isProxy)).toBe(true);
      expect(isQuarantinedGateFailure(`././${file}`, isProxy)).toBe(true);
      expect(isQuarantinedGateFailure(file.replace(/\//g, '//'), isProxy)).toBe(true);
    }
    expect(isQuarantinedGateFailure('./apps/api//test/setup-routes.test.ts', isProxy)).toBe(true);
  });

  it('does not match unrelated test files', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    for (const file of [
      'apps/api/test/other.test.ts',
      'packages/work-execution/src/domain/__tests__/gate-flake-quarantine.test.ts',
      'packages/work-execution/src/domain/__tests__/gate-receipt-key.test.ts',
      'apps/cli/src/__tests__/conductor-halt.test.ts',
      'packages/work-execution/test/LaneDiffCommit.test.ts',
    ]) {
      expect(isQuarantinedGateFailure(file, isProxy)).toBe(false);
    }
  });

  it('refuses null, undefined, and non-string inputs as false', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    for (const input of [null, undefined, 0, 1, 42, true, false, Symbol('x'), 10n, () => SETUP_ROUTES]) {
      expect(isQuarantinedGateFailure(input, isProxy)).toBe(false);
    }
    expect(isQuarantinedGateFailure(undefined)).toBe(false);
    expect(isQuarantinedGateFailure(null)).toBe(false);
  });

  it('refuses a quarantined path wrapped in an array, record, or String object', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    expect(isQuarantinedGateFailure([SETUP_ROUTES], isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(new Set([SETUP_ROUTES]), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure({ path: SETUP_ROUTES }, isProxy)).toBe(false);
    // eslint-disable-next-line no-new-wrappers -- the wrapper object is the hostile input under test
    expect(isQuarantinedGateFailure(new String(SETUP_ROUTES), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure({ toString: () => SETUP_ROUTES }, isProxy)).toBe(false);
  });

  it('refuses Proxy, throwing getter, sparse array, enormous array-like, and prototype-polluting keys without invoking traps', () => {
    const trapCalls: string[] = [];
    const record = (name: string) => () => {
      trapCalls.push(name);
      return undefined;
    };
    const trapped = new Proxy([SETUP_ROUTES], {
      get: record('get'),
      has: record('has') as never,
      ownKeys: record('ownKeys') as never,
      getOwnPropertyDescriptor: record('getOwnPropertyDescriptor') as never,
      getPrototypeOf: record('getPrototypeOf') as never,
    });
    expect(isQuarantinedGateFailure(trapped, isProxy)).toBe(false);
    const stringProxy = new Proxy({ path: SETUP_ROUTES }, { get: record('get') });
    expect(isQuarantinedGateFailure(stringProxy, isProxy)).toBe(false);
    // With no detector injected an object is refused outright, still untouched.
    expect(isQuarantinedGateFailure(trapped)).toBe(false);
    expect(trapCalls).toEqual([]);

    let getterRuns = 0;
    const hostile = {
      get path(): string {
        getterRuns += 1;
        throw new Error('getter ran');
      },
    };
    expect(isQuarantinedGateFailure(hostile, isProxy)).toBe(false);
    const arrayWithGetter: string[] = [];
    Object.defineProperty(arrayWithGetter, 0, {
      enumerable: true,
      get() {
        getterRuns += 1;
        return SETUP_ROUTES;
      },
    });
    expect(isQuarantinedGateFailure(arrayWithGetter, isProxy)).toBe(false);
    expect(getterRuns).toBe(0);

    // eslint-disable-next-line no-sparse-arrays -- the hole is the hostile input under test
    expect(isQuarantinedGateFailure([SETUP_ROUTES, , SETUP_ROUTES], isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(new Array<string>(3), isProxy)).toBe(false);

    expect(isQuarantinedGateFailure(new Array<string>(2 ** 32 - 1), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure({ length: 2 ** 32, 0: SETUP_ROUTES }, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure({ length: 1, 0: SETUP_ROUTES }, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(Array.from({ length: 1025 }, () => SETUP_ROUTES), isProxy)).toBe(false);

    expect(isQuarantinedGateFailure(JSON.parse(`{"__proto__":"${SETUP_ROUTES}"}`), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(JSON.parse(`{"constructor":"${SETUP_ROUTES}"}`), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(JSON.parse(`{"prototype":"${SETUP_ROUTES}"}`), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(JSON.parse(`{"__proto__":{"path":"${SETUP_ROUTES}"}}`), isProxy)).toBe(false);

    // A non-iterable where an array is declared, and a symbol-keyed iterable.
    expect(isQuarantinedGateFailure({ length: 1, [Symbol.iterator]: 1 }, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure({ [Symbol.iterator]: () => [SETUP_ROUTES][Symbol.iterator]() }, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
  });

  it('refuses a deep or wide structure and a cyclic one', () => {
    let deep: unknown = SETUP_ROUTES;
    for (let i = 0; i < 40; i += 1) {
      deep = [deep];
    }
    expect(isQuarantinedGateFailure(deep, isProxy)).toBe(false);
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, SETUP_ROUTES]));
    expect(isQuarantinedGateFailure(wide, isProxy)).toBe(false);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(isQuarantinedGateFailure(cyclic, isProxy)).toBe(false);
  });

  it('refuses when the detector throws or is not a function', () => {
    const throwing = (): boolean => {
      throw new Error('detector');
    };
    expect(isQuarantinedGateFailure({ path: SETUP_ROUTES }, throwing)).toBe(false);
    expect(isQuarantinedGateFailure(SETUP_ROUTES, 'nope' as never)).toBe(false);
    // The detector also vets the snapshot's own limits argument, so a throwing
    // detector refuses even a plain path (fail closed), while a working one matches it.
    expect(isQuarantinedGateFailure(SETUP_ROUTES, throwing)).toBe(false);
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
  });

  it('refuses empty, whitespace-only, over-long, and NUL-containing paths', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    expect(isQuarantinedGateFailure('', isProxy)).toBe(false);
    expect(isQuarantinedGateFailure('   ', isProxy)).toBe(false);
    expect(isQuarantinedGateFailure('\t\n', isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(`${SETUP_ROUTES}\0`, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(`apps/api/test/setup-routes\0.test.ts`, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(` ${SETUP_ROUTES}`, isProxy)).toBe(false);
    expect(isQuarantinedGateFailure(`${SETUP_ROUTES} `, isProxy)).toBe(false);

    // The 4096 boundary: padding duplicate slashes normalise away, so only the
    // length bound can tell these two apart.
    const pad = (total: number): string => {
      const head = 'apps/api/';
      const tail = 'test/setup-routes.test.ts';
      return `${head}${'/'.repeat(total - head.length - tail.length)}${tail}`;
    };
    expect(pad(4096).length).toBe(4096);
    expect(isQuarantinedGateFailure(pad(4096), isProxy)).toBe(true);
    expect(isQuarantinedGateFailure(pad(4097), isProxy)).toBe(false);
    expect(isQuarantinedGateFailure('a'.repeat(1_000_000), isProxy)).toBe(false);
  });

  it('refuses absolute paths, backslashes, drive prefixes, and parent-directory traversals', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    for (const path of [
      '/apps/api/test/setup-routes.test.ts',
      '//apps/api/test/setup-routes.test.ts',
      'apps\\api\\test\\setup-routes.test.ts',
      'apps/api\\test/setup-routes.test.ts',
      'C:apps/api/test/setup-routes.test.ts',
      'C:/apps/api/test/setup-routes.test.ts',
      'c:\\apps\\api\\test\\setup-routes.test.ts',
      'apps/api/test/../test/setup-routes.test.ts',
      '../apps/api/test/setup-routes.test.ts',
      'apps/../apps/api/test/setup-routes.test.ts',
      './../apps/api/test/setup-routes.test.ts',
    ]) {
      expect(isQuarantinedGateFailure(path, isProxy)).toBe(false);
    }
  });

  it('refuses bare basenames, prefixes, suffixes, extra segments, and wrong case', () => {
    expect(isQuarantinedGateFailure(SETUP_ROUTES, isProxy)).toBe(true);
    for (const path of [
      'setup-routes.test.ts',
      'test/setup-routes.test.ts',
      'api/test/setup-routes.test.ts',
      'apps/api/test/setup-routes.test.ts.bak',
      'apps/api/test/setup-routes.test.t',
      'extra/apps/api/test/setup-routes.test.ts',
      'xapps/api/test/setup-routes.test.ts',
      'apps/api/test/setup-routes.test.ts/extra',
      'apps/api/test/setup-routes.test.ts/',
      'apps/api/./test/setup-routes.test.ts',
      'APPS/api/test/setup-routes.test.ts',
      'apps/api/test/Setup-Routes.test.ts',
      'apps/api/test/SETUP-ROUTES.TEST.TS',
      '.',
      './',
      './.',
      '',
    ]) {
      expect(isQuarantinedGateFailure(path, isProxy)).toBe(false);
    }
  });
});

describe('classifyQuarantinedGateFailure', () => {
  /** The expiry of the first manifest entry, read as data, never hardcoded. */
  const EXPIRES_ON = GATE_FLAKE_QUARANTINE_MANIFEST.entries[0]!.expiresOn;
  const dayAfter = (iso: string): string =>
    new Date(Date.parse(iso + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10);
  const dayBefore = (iso: string): string =>
    new Date(Date.parse(iso + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);

  it.each(QUARANTINED_FILES)('answers active for the quarantined file %s while its entry is in force', (file) => {
    expect(classifyQuarantinedGateFailure(file, dayBefore(EXPIRES_ON), isProxy)).toEqual({
      outcome: 'active',
      path: file,
      expiresOn: EXPIRES_ON,
    });
  });

  it('answers active on the expiry day itself and expired the day after (inclusive expiry)', () => {
    // On the boundary the entry is still in force; one day later it has lapsed.
    // If the comparison were replaced by a constant or dropped, both outcomes
    // would collapse to the same value and this pair of assertions would fail.
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, EXPIRES_ON, isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, dayAfter(EXPIRES_ON), isProxy)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2999-12-31', isProxy)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
  });

  it('carries the matching entry expiry, not the first entry', () => {
    const third = GATE_FLAKE_QUARANTINE_MANIFEST.entries[2]!;
    expect(classifyQuarantinedGateFailure(third.path, dayBefore(third.expiresOn), isProxy)).toEqual({
      outcome: 'active',
      path: third.path,
      expiresOn: third.expiresOn,
    });
  });

  it('answers null for files that are not on the list, at any date', () => {
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2026-12-08', isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    expect(classifyQuarantinedGateFailure('apps/api/test/other.test.ts', '2026-12-08', isProxy)).toBeNull();
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES + '.bak', '2999-12-31', isProxy)).toBeNull();
  });

  it('answers expired, never silent, when the current date is unreadable or malformed (fail-safe)', () => {
    // An unknown "today" must not read as an indefinitely renewed quarantine:
    // the loud outcome is the only safe one.
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2026-12-08', isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    for (const today of [null, undefined, 42, true, '', '   ', '2026-12-8', '2026-02-31', '2026-13-01x', 'x', '2026/12/08', '2026-12-08T00:00:00Z']) {
      expect(classifyQuarantinedGateFailure(SETUP_ROUTES, today, isProxy)).toEqual({
        outcome: 'expired',
        path: SETUP_ROUTES,
        expiresOn: EXPIRES_ON,
      });
    }
  });

  it('refuses a hostile current date (Proxy, getter, structure) without invoking traps', () => {
    const trapCalls: string[] = [];
    const record = (name: string) => () => {
      trapCalls.push(name);
      return undefined;
    };
    const trapped = new Proxy({ today: '2026-12-08' }, { get: record('get') });
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, trapped, isProxy)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    let getterRuns = 0;
    const hostile = {
      get today(): string {
        getterRuns += 1;
        return '2026-12-08';
      },
    };
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, hostile, isProxy)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    // With no detector injected an object is refused outright, still untouched.
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, trapped)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    expect(trapCalls).toEqual([]);
    expect(getterRuns).toBe(0);
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2026-12-08', isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
  });

  it('refuses a hostile current date that is an array, sparse, prototype-polluted, or deep without reading it as a date', () => {
    let deep: unknown = '2026-12-08';
    for (let i = 0; i < 40; i += 1) {
      deep = [deep];
    }
    const sparse = new Array<string>(2);
    sparse[1] = '2026-12-08';
    for (const today of [['2026-12-08'], sparse, new Array<string>(1), { length: 1, 0: '2026-12-08' }, JSON.parse('{"__proto__":"2026-12-08"}'), deep]) {
      expect(classifyQuarantinedGateFailure(SETUP_ROUTES, today, isProxy)).toEqual({
        outcome: 'expired',
        path: SETUP_ROUTES,
        expiresOn: EXPIRES_ON,
      });
    }
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2026-12-08', isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
  });

  it('inherits the failing-file refusals: hostile and malformed paths answer null at any date', () => {
    expect(classifyQuarantinedGateFailure(SETUP_ROUTES, '2026-12-08', isProxy)).not.toBeNull();
    for (const file of [
      null,
      undefined,
      0,
      true,
      Symbol('x'),
      '/apps/api/test/setup-routes.test.ts',
      'apps\\api\\test\\setup-routes.test.ts',
      'apps/api/test/../test/setup-routes.test.ts',
      `apps/api/test/setup-routes.test.ts\0`,
      ' '.repeat(4097),
      'a'.repeat(4097),
      [SETUP_ROUTES],
      { path: SETUP_ROUTES },
      // eslint-disable-next-line no-sparse-arrays -- the hole is the hostile input under test
      [SETUP_ROUTES, ,],
      new Proxy([SETUP_ROUTES], {}),
      { get path(): string { throw new Error('getter ran'); } },
      { length: 2 ** 32, 0: SETUP_ROUTES },
      JSON.parse(`{"__proto__":"${SETUP_ROUTES}"}`),
      JSON.parse(`{"constructor":"${SETUP_ROUTES}"}`),
      JSON.parse(`{"prototype":"${SETUP_ROUTES}"}`),
    ]) {
      expect(classifyQuarantinedGateFailure(file, '2026-12-08', isProxy)).toBeNull();
      expect(classifyQuarantinedGateFailure(file, '2999-12-31', isProxy)).toBeNull();
    }
  });

  it('still matches normalized ./ and duplicate-slash forms, with the expiry kept', () => {
    expect(classifyQuarantinedGateFailure(`./${SETUP_ROUTES}`, dayBefore(EXPIRES_ON), isProxy)).toEqual({
      outcome: 'active',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
    expect(classifyQuarantinedGateFailure('./apps/api//test/setup-routes.test.ts', dayAfter(EXPIRES_ON), isProxy)).toEqual({
      outcome: 'expired',
      path: SETUP_ROUTES,
      expiresOn: EXPIRES_ON,
    });
  });
});
