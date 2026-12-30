// `conductor pass-health` CLI tests. The store is a plain fake except in the temp-dir tests, which
// read a real file through a read-only store. Unknown is never exit 0, and nothing is ever written.

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { ConductorPassOutcomeStore } from '../conductor-pass-outcomes.js';
import { evaluatePassHealth, passHealthCommand, type PassHealthOptions } from '../conductor-pass-health.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-12T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const runtime = {} as unknown as FleetCliRuntime;

interface Captured extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
}

/** An ISO timestamp `minutes` before NOW (negative: after). */
function ago(minutes: number): string {
  return new Date(NOW_MS - minutes * 60_000).toISOString();
}

function rec(outcome: 'ok' | 'failed', minutesAgo: number, id = `pass-${outcome}-${minutesAgo}`) {
  return { schemaVersion: 1, passId: id, atIso: ago(minutesAgo), outcome, reasonCode: outcome === 'ok' ? 'pass-completed' : 'pass-refused' };
}

/** The fields `append` takes: a record without its schema version. */
function appendInput(record: ReturnType<typeof rec>) {
  return { passId: record.passId, atIso: record.atIso, outcome: record.outcome, reasonCode: record.reasonCode };
}

function listed(outcomes: unknown) {
  return { outcome: 'listed', outcomes };
}

async function run(argv: readonly string[], options: ConductorCliOptions & PassHealthOptions = { now: () => NOW }) {
  const io = captureIo();
  const code = await passHealthCommand(argv, io, runtime, options);
  const doc = io.out.length === 0 ? null : (JSON.parse(io.out.join('')) as Record<string, unknown>);
  return { code, io, doc };
}

function withStore(answer: unknown, extra: PassHealthOptions = {}) {
  return { now: () => NOW, store: { list: async () => answer }, ...extra };
}

describe('usage', () => {
  it('rejects unknown, repeated, valueless, positional and out-of-range flags with exit 2', async () => {
    const hostile = 'TOKEN-SHAPED-FLAG-xyz';
    const cases: readonly (readonly string[])[] = [
      ['--bogus', '5'],
      [hostile],
      ['--max-age-minutes'],
      ['--max-age-minutes', '5', '--max-age-minutes', '6'],
      ['positional'],
      ['--max-age-minutes', '0'],
      ['--max-age-minutes', '10081'],
      ['--max-age-minutes', '-3'],
      ['--max-age-minutes', '1.5'],
      ['--max-age-minutes', '0x10'],
      ['--max-age-minutes', ''],
      ['--help', '--max-age-minutes', '5'],
    ];
    for (const argv of cases) {
      const { code, io } = await run(argv, withStore(listed([])));
      expect(code, argv.join(' ')).toBe(2);
      expect(io.out, argv.join(' ')).toEqual([]);
      expect(io.err.join('')).not.toContain(hostile);
    }
  });

  it('prints the help text and exits 0 for --help or -h alone', async () => {
    for (const flag of ['--help', '-h']) {
      const io = captureIo();
      const code = await passHealthCommand([flag], io, runtime, withStore(listed([])));
      expect(code).toBe(0);
      expect(io.out.join('')).toContain('conductor pass-health');
    }
  });

  it('is reached through the subcommand table before the generic help shortcut', async () => {
    const io = captureIo();
    const code = await conductorCommand(['pass-health', '--zz-unknown'], io, runtime, {} as ConductorCliOptions);
    expect(code).toBe(2);
    expect(io.err.join('')).toContain('conductor pass-health: usage');
    expect(io.out).toEqual([]);
  });
});

describe('verdicts', () => {
  it('returns unknown missing-state-dir with exit 1 when no stateDir is given', async () => {
    for (const stateDir of [undefined, '', '   ']) {
      const { code, doc } = await run([], { now: () => NOW, ...(stateDir === undefined ? {} : { stateDir }) });
      expect(code).toBe(1);
      expect(doc).toMatchObject({ outcome: 'unknown', reason: 'missing-state-dir' });
    }
  });

  it('returns healthy with exit 0 when a recent pass succeeded, even after a newer failure', async () => {
    const { code, doc } = await run([], withStore(listed([rec('failed', 40), rec('ok', 29), rec('failed', 10), rec('failed', 1)])));
    expect(code).toBe(0);
    expect(doc).toEqual({
      outcome: 'healthy',
      reason: 'recent-ok',
      checkedAt: NOW,
      recentCount: 3,
      okCount: 1,
      failedCount: 2,
      excludedCount: 0,
      newestOutcome: 'failed',
      newestAgeSeconds: 60,
    });
  });

  it('reads a halted pass recorded as ok as healthy', async () => {
    const halted = { ...rec('ok', 2), reasonCode: 'halted' };
    const { code, doc } = await run([], withStore(listed([halted])));
    expect(code).toBe(0);
    expect(doc).toMatchObject({ outcome: 'healthy', newestOutcome: 'ok', newestAgeSeconds: 120 });
  });

  it('returns unhealthy recent-pass-failures with exit 1 when status traces exist and every recent pass outcome is failed', async () => {
    const { code, doc } = await run([], withStore(listed([rec('ok', 120), rec('failed', 20), rec('failed', 10), rec('failed', 1)])));
    expect(code).toBe(1);
    expect(doc).toMatchObject({ outcome: 'unhealthy', reason: 'recent-pass-failures', recentCount: 3, okCount: 0, failedCount: 3 });
  });

  it('returns unknown no-recent-pass with exit 1 for an empty store, and unknown no-recent-pass with exit 1 when records exist but all are stale', async () => {
    const empty = await run([], withStore(listed([])));
    expect(empty.code).toBe(1);
    expect(empty.doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass', recentCount: 0 });
    for (const outcomes of [[rec('ok', 31), rec('ok', 600)], [rec('failed', 31)]]) {
      const { code, doc } = await run([], withStore(listed(outcomes)));
      expect(code).toBe(1);
      expect(doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass', recentCount: 0 });
    }
  });

  it('sets aside manual-run refusals (lease held, usage error, disabled) and never counts them as driver failures or passes', async () => {
    const manual = (code: string, minutes: number) => ({ ...rec('failed', minutes, `pass-${code}-${minutes}`), reasonCode: code });
    const only = await run([], withStore(listed([manual('driver-lease-held', 2), manual('usage-error', 1), manual('conductor-disabled', 3)])));
    expect(only.code).toBe(1);
    expect(only.doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass', recentCount: 0, failedCount: 0, excludedCount: 3 });
    const mixed = await run([], withStore(listed([rec('ok', 20), manual('driver-lease-held', 1)])));
    expect(mixed.code).toBe(0);
    expect(mixed.doc).toMatchObject({ outcome: 'healthy', okCount: 1, failedCount: 0, excludedCount: 1, newestOutcome: 'ok' });
    const real = await run([], withStore(listed([manual('driver-lease-held', 1), rec('failed', 2)])));
    expect(real.doc).toMatchObject({ outcome: 'unhealthy', reason: 'recent-pass-failures', failedCount: 1, excludedCount: 1 });
  });

  it('a streak of driver-lease-refused records is unknown, including at the window edge, and a real failure beside one stays unhealthy', async () => {
    const refused = (minutes: number, id = `pass-stored-${minutes}`) => ({
      ...rec('failed', minutes, id),
      reasonCode: 'driver-lease-refused',
    });
    const only = await run([], withStore(listed([refused(1), refused(2), refused(3)])));
    expect(only.code).toBe(1);
    expect(only.doc).toEqual({
      outcome: 'unknown',
      reason: 'no-recent-pass',
      checkedAt: NOW,
      recentCount: 0,
      okCount: 0,
      failedCount: 0,
      excludedCount: 3,
      newestOutcome: null,
      newestAgeSeconds: null,
    });
    const mixed = await run([], withStore(listed([refused(1), rec('failed', 2)])));
    expect(mixed.code).toBe(1);
    expect(mixed.doc).toMatchObject({
      outcome: 'unhealthy',
      reason: 'recent-pass-failures',
      failedCount: 1,
      excludedCount: 1,
      newestOutcome: 'failed',
      newestAgeSeconds: 120,
    });
    const edge = await run([], withStore(listed([refused(30)])));
    expect(edge.code).toBe(1);
    expect(edge.doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass', excludedCount: 1, failedCount: 0 });
    const stale = await run([], withStore(listed([refused(31)])));
    expect(stale.code).toBe(1);
    expect(stale.doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass', excludedCount: 0, failedCount: 0 });
  });

  it('applies the window: a stale-only store never reads healthy, and the boundary minute is inside', async () => {
    expect((await run(['--max-age-minutes', '30'], withStore(listed([rec('ok', 30)])))).doc).toMatchObject({ outcome: 'healthy' });
    expect((await run(['--max-age-minutes', '30'], withStore(listed([rec('ok', 31)])))).doc).toMatchObject({
      outcome: 'unknown',
      reason: 'no-recent-pass',
    });
    expect((await run(['--max-age-minutes', '60'], withStore(listed([rec('ok', 31)])))).doc).toMatchObject({ outcome: 'healthy' });
  });

  it('returns unknown future-dated-evidence with exit 1 when an outcome timestamp is ahead of now', async () => {
    const { code, doc } = await run([], withStore(listed([rec('ok', 5), rec('ok', -5)])));
    expect(code).toBe(1);
    expect(doc).toMatchObject({ outcome: 'unknown', reason: 'future-dated-evidence' });
  });

  it('returns unknown invalid-clock with exit 1 when clock throws or returns invalid timestamp', async () => {
    const answers: readonly (() => string)[] = [
      () => {
        throw new Error('clock');
      },
      () => 'not a date',
      () => 5 as unknown as string,
    ];
    for (const now of answers) {
      const { code, doc } = await run([], { now, store: { list: async () => listed([rec('ok', 1)]) } });
      expect(code).toBe(1);
      expect(doc).toMatchObject({ outcome: 'unknown', reason: 'invalid-clock', checkedAt: null });
    }
  });

  it('is not a constant: healthy, unhealthy and unknown stores give three different documents', async () => {
    const docs = [
      (await run([], withStore(listed([rec('ok', 1)])))).doc,
      (await run([], withStore(listed([rec('failed', 1)])))).doc,
      (await run([], withStore(listed([])))).doc,
    ];
    expect(new Set(docs.map((doc) => doc?.reason)).size).toBe(3);
    expect(docs.map((doc) => doc?.outcome)).toEqual(['healthy', 'unhealthy', 'unknown']);
  });
});

describe('unreadable stores', () => {
  it('returns unknown store-unreadable with exit 1 on missing, unreadable, throwing or timed-out store read', async () => {
    const stores: readonly PassHealthOptions[] = [
      { store: { list: async () => ({ outcome: 'unreadable', reason: 'store-unreadable' }) } },
      { store: { list: async () => { throw new Error('boom'); } } },
      { store: { list: () => { throw new Error('boom'); } } },
      { store: { list: () => new Promise(() => undefined) }, readTimeoutMs: 20 },
    ];
    for (const extra of stores) {
      const { code, doc } = await run([], { now: () => NOW, ...extra });
      expect(code).toBe(1);
      expect(doc, JSON.stringify(Object.keys(extra))).toMatchObject({ outcome: 'unknown', reason: 'store-unreadable' });
    }
  });

  it('returns unknown invalid-store-record when list answers null or undefined', async () => {
    for (const answer of [null, undefined]) {
      const { code, doc } = await run([], { now: () => NOW, store: { list: async () => answer } });
      expect(code).toBe(1);
      expect(doc).toMatchObject({ outcome: 'unknown', reason: 'invalid-store-record' });
    }
  });

  it('treats an unreadable store as unknown and never as an empty (no-recent-pass) store', async () => {
    const { doc } = await run([], withStore({ outcome: 'unreadable', reason: 'store-unreadable' }));
    expect(doc?.reason).toBe('store-unreadable');
    expect(doc?.reason).not.toBe('no-recent-pass');
  });

  it('returns unknown store-unreadable with exit 1 when the store read method is missing', async () => {
    const getter: Record<string, unknown> = {};
    let ran = 0;
    Object.defineProperty(getter, 'list', { enumerable: true, get: () => { ran += 1; return async () => listed([]); } });
    for (const store of [{}, { list: 'nope' }, getter]) {
      const { code, doc } = await run([], { now: () => NOW, store });
      expect(code).toBe(1);
      expect(doc).toMatchObject({ outcome: 'unknown', reason: 'store-unreadable' });
    }
    expect(ran).toBe(0);
  });

  it('reports unknown-schema-version, whether the list or a record names it, and never reads it as healthy', async () => {
    const listedUnknown = await run([], withStore({ outcome: 'unreadable', reason: 'unknown-schema-version' }));
    expect(listedUnknown.code).toBe(1);
    expect(listedUnknown.doc).toMatchObject({ outcome: 'unknown', reason: 'unknown-schema-version' });
    const record = await run([], withStore(listed([{ ...rec('ok', 1), schemaVersion: 2 }])));
    expect(record.code).toBe(1);
    expect(record.doc).toMatchObject({ outcome: 'unknown', reason: 'unknown-schema-version' });
  });
});

describe('hostile store input', () => {
  const sparse = new Array<unknown>(2);
  sparse[0] = rec('ok', 1);
  const throwing: Record<string, unknown> = { ...rec('ok', 1) };
  Object.defineProperty(throwing, 'outcome', { enumerable: true, get: () => { throw new Error('getter'); } });
  const polluted = JSON.parse(
    `{"schemaVersion":1,"passId":"pass-1","atIso":"${ago(1)}","outcome":"ok","reasonCode":"x","__proto__":{"a":1}}`,
  ) as unknown;
  const lying = { length: 1_000_000_000, 0: rec('ok', 1) };
  const proxyRecord = new Proxy(rec('ok', 1), {});
  const cases: readonly [string, unknown][] = [
    ['null result', null],
    ['own constructor key', listed([{ ...rec('ok', 1), constructor: 'x' }])],
    ['own prototype key', listed([{ ...rec('ok', 1), prototype: {} }])],
    ['non-array outcomes', listed('x')],
    ['null outcomes', listed(null)],
    ['undefined outcomes', listed(undefined)],
    ['sparse outcomes', listed(sparse)],
    ['array-like with lying length', listed(lying)],
    ['Proxy outcomes', listed(new Proxy([rec('ok', 1)], {}))],
    ['Proxy record', listed([proxyRecord])],
    ['throwing getter record', listed([throwing])],
    ['prototype-polluting key', listed([polluted])],
    ['null record', listed([null])],
    ['wrong primitive: number outcome', listed([{ ...rec('ok', 1), outcome: 1 }])],
    ['wrong primitive: string atIso number', listed([{ ...rec('ok', 1), atIso: 12345 }])],
    ['unknown outcome word', listed([{ ...rec('ok', 1), outcome: 'succeeded' }])],
    ['unparseable timestamp', listed([{ ...rec('ok', 1), atIso: 'tomorrow' }])],
    ['unknown result outcome', { outcome: 'weird', outcomes: [] }],
    ['Proxy result', new Proxy(listed([rec('ok', 1)]), {})],
  ];

  it('returns unknown invalid-store-record with exit 1 for null, undefined, non-array, sparse array, wrong primitives, throwing getter, Proxy, lying length and polluting keys', async () => {
    for (const [label, answer] of cases) {
      const { code, doc } = await run([], withStore(answer));
      expect(code, label).toBe(1);
      expect(doc, label).toMatchObject({ outcome: 'unknown' });
      expect(doc?.reason, label).toBe('invalid-store-record');
    }
  });

  it('returns unknown invalid-store-record with exit 1 when outcome count exceeds the bounded cap', async () => {
    const many = Array.from({ length: 65 }, (_, index) => rec('ok', 1, `pass-${index}`));
    const { code, doc } = await run([], withStore(listed(many)));
    expect(code).toBe(1);
    expect(doc).toMatchObject({ outcome: 'unknown', reason: 'invalid-store-record' });
    const fit = await run([], withStore(listed(many.slice(0, 64))));
    expect(fit.code).toBe(0);
  });

  it('never runs a getter or a Proxy trap on hostile input', async () => {
    let ran = 0;
    const record = rec('ok', 1) as Record<string, unknown>;
    Object.defineProperty(record, 'passId', { enumerable: true, get: () => { ran += 1; return 'pass-1'; } });
    const trapped = new Proxy([rec('ok', 1)], {
      get() { ran += 1; throw new Error('trap'); },
      getOwnPropertyDescriptor() { ran += 1; throw new Error('trap'); },
    });
    await run([], withStore(listed([record])));
    await run([], withStore(listed(trapped)));
    expect(ran).toBe(0);
  });
});

describe('evaluatePassHealth', () => {
  it('counts a record exactly at now as recent and a record one millisecond ahead as future-dated', () => {
    const at = (offset: number) => ({ ...rec('ok', 0), atIso: new Date(NOW_MS + offset).toISOString() });
    expect(evaluatePassHealth([at(0) as never], NOW_MS, 30).outcome).toBe('healthy');
    expect(evaluatePassHealth([at(1) as never], NOW_MS, 30).reason).toBe('future-dated-evidence');
  });
});

describe('real store directory', () => {
  function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'pass-health-'));
  }

  function snapshot(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (current: string, prefix: string): void => {
      for (const name of readdirSync(current).sort()) {
        const full = join(current, name);
        const key = `${prefix}${name}`;
        if (statSync(full).isDirectory()) {
          out[`${key}/`] = '';
          walk(full, `${key}/`);
        } else {
          out[key] = readFileSync(full, 'utf8');
        }
      }
    };
    walk(dir, '');
    return out;
  }

  it('leaves a real temp-dir store byte-identical when invoked with readOnly true', async () => {
    const dir = tempDir();
    const writer = new ConductorPassOutcomeStore({ stateDir: dir });
    for (const record of [rec('failed', 20), rec('ok', 10), rec('failed', 1)]) {
      expect((await writer.append(appendInput(record))).outcome).toBe('recorded');
    }
    const before = snapshot(dir);
    expect(Object.keys(before)).toContain('conductor-pass-outcomes.json');
    const { code, doc } = await run([], { now: () => NOW, stateDir: dir });
    expect(code).toBe(0);
    expect(doc).toMatchObject({ outcome: 'healthy', recentCount: 3 });
    expect(snapshot(dir)).toEqual(before);
  });

  it('reports no-recent-pass for a state directory with no outcomes file, and creates nothing', async () => {
    const dir = tempDir();
    const { code, doc } = await run([], { now: () => NOW, stateDir: dir });
    expect(code).toBe(1);
    expect(doc).toMatchObject({ outcome: 'unknown', reason: 'no-recent-pass' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('reports a corrupt outcomes file as unreadable and leaves its bytes alone', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'conductor-pass-outcomes.json'), '{not json');
    const before = snapshot(dir);
    const { code, doc } = await run([], { now: () => NOW, stateDir: dir });
    expect(code).toBe(1);
    expect(doc).toMatchObject({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(snapshot(dir)).toEqual(before);
  });

  it('gives the same verdict and the same stdout from an unwritable state directory', async () => {
    const dir = tempDir();
    const writer = new ConductorPassOutcomeStore({ stateDir: dir });
    await writer.append(appendInput(rec('ok', 3)));
    const writable = await run([], { now: () => NOW, stateDir: dir });
    mkdirSync(join(dir, 'sub'));
    chmodSync(dir, 0o500);
    try {
      const readOnly = await run([], { now: () => NOW, stateDir: dir });
      expect(readOnly.code).toBe(writable.code);
      expect(readOnly.io.out.join('')).toBe(writable.io.out.join(''));
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
