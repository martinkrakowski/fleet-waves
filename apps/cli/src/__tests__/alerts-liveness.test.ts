import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const lstatCalls = vi.hoisted(() => [] as string[]);
const shortReadLimits = vi.hoisted(() => new Map<string, number>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = (async (...args: unknown[]) => {
    const handle = await (actual.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(...args);
    const limit = typeof args[0] === 'string' ? shortReadLimits.get(args[0]) : undefined;
    if (limit === undefined) return handle;
    const originalRead = handle.read.bind(handle);
    const read = (async (...readArgs: unknown[]) => {
      const [buffer, offset, length, position] = readArgs as [Buffer, number, number, number];
      return originalRead(buffer, offset, Math.min(length, limit), position);
    }) as typeof handle.read;
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'read') return read;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as unknown as typeof actual.open;
  const lstat = (async (...args: unknown[]) => {
    lstatCalls.push(String(args[0]));
    return (actual.lstat as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as unknown as typeof actual.lstat;
  return { ...actual, open, lstat };
});

import type {
  ConductorHaltPort,
  ConductorHaltState,
  ConductorPassTraceListResult,
  ConductorPassTracePort,
  ConductorPassTraceRecord,
} from '@fleet/work-execution';

import { readOwnerAlertLivenessSignals } from '../alerts-liveness.js';

const NOW = '2026-12-29T14:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const PASS_ISO = '2026-12-29T13:59:00.000Z';
const TICK_ISO = '2026-12-29T13:58:30Z';

const dirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'alerts-liveness-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakePassTrace(answer: ConductorPassTraceListResult): ConductorPassTracePort {
  return {
    async append() {
      return { outcome: 'not-recorded', reason: 'read-only' };
    },
    async list() {
      return answer;
    },
  };
}

function fakeHalt(state: ConductorHaltState): ConductorHaltPort {
  return {
    async read() {
      return state;
    },
    async set() {
      throw new Error('a reader never sets the halt marker');
    },
  };
}

const CLEAR: ConductorHaltState = { state: 'clear', record: null };

function validTraceRow(nowIso: string): ConductorPassTraceRecord {
  return {
    schemaVersion: 1,
    passId: 'pass-test',
    nowIso,
    holderId: 'driver-test',
    halted: false,
    progressed: true,
    maxActiveRuns: 1,
    passConcurrency: 1,
    dispatchStaggerMs: 0,
    runs: [],
    attention: [],
  } as unknown as ConductorPassTraceRecord;
}

function validReleaseResultLine(at: string, outcome: 'ok' | 'failed', consecutiveFailures: number): string {
  return JSON.stringify({ at, outcome, consecutiveFailures }) + '\n';
}

describe('readOwnerAlertLivenessSignals', () => {
  it('reads conductor pass trace, deliberate halt, train status, release result, and agy activity when valid', async () => {
    const stateDir = makeStateDir();
    const trainStateDir = makeStateDir();
    const releaseResultFile = join(stateDir, 'release-result.json');
    const agyActivityPath = join(stateDir, 'agy-activity');
    writeFileSync(trainStateDir + '/status.json', JSON.stringify({ at: TICK_ISO, current: '', chains: [] }));
    writeFileSync(releaseResultFile, validReleaseResultLine('2026-12-29T13:57:00Z', 'failed', 2));
    writeFileSync(agyActivityPath, 'x');
    utimesSync(agyActivityPath, new Date(NOW_MS - 120_000), new Date(NOW_MS - 120_000));

    const signals = await readOwnerAlertLivenessSignals({
      stateDir,
      nowIso: NOW,
      trainStateDir,
      releaseResultFile,
      agyActivityPath,
      agyExpectedOn: '1',
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt(CLEAR),
    });

    expect(signals.conductorLastFinishedPassAtIso).toBe(PASS_ISO);
    expect(signals.haltedOnPurpose).toBeUndefined();
    expect(signals.trainLastTickAtIso).toBe(TICK_ISO);
    expect(signals.releaseConsecutiveFailures).toBe(2);
    expect(signals.agyExpectedOn).toBe(true);
    expect(signals.agyLastActivityAtIso).toBe(new Date(NOW_MS - 120_000).toISOString());
    expect(signals.unreadableSources ?? []).toEqual([]);
  });

  it('marks a deliberate halt as haltedOnPurpose without treating it as quiet', async () => {
    const stateDir = makeStateDir();
    const halted = await readOwnerAlertLivenessSignals({
      stateDir,
      nowIso: NOW,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt({ state: 'halted', record: { version: 1, halted: true, changedAtIso: PASS_ISO } }),
    });
    expect(halted.haltedOnPurpose).toBe(true);
    expect(halted.conductorLastFinishedPassAtIso).toBe(PASS_ISO);

    const clear = await readOwnerAlertLivenessSignals({
      stateDir,
      nowIso: NOW,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt(CLEAR),
    });
    expect(clear.haltedOnPurpose).toBeUndefined();
  });

  it('emits no agy signal unless agyExpectedOn is exactly 1', async () => {
    const stateDir = makeStateDir();
    // A symlink: if the implementation ever looked at this path it would be named unreadable.
    const unreadablePath = join(stateDir, 'agy-activity');
    symlinkSync(join(stateDir, 'no-such-target'), unreadablePath);

    for (const agyExpectedOn of ['0', '', undefined]) {
      lstatCalls.length = 0;
      const signals = await readOwnerAlertLivenessSignals({
        stateDir,
        nowIso: NOW,
        agyActivityPath: unreadablePath,
        agyExpectedOn,
      });
      expect(signals.agyExpectedOn).toBeUndefined();
      expect(signals.agyLastActivityAtIso).toBeUndefined();
      expect(signals.unreadableSources ?? []).not.toContain('agy-activity');
      expect(lstatCalls).not.toContain(unreadablePath);
    }

    lstatCalls.length = 0;
    const on = await readOwnerAlertLivenessSignals({
      stateDir,
      nowIso: NOW,
      agyActivityPath: unreadablePath,
      agyExpectedOn: '1',
    });
    expect(on.agyExpectedOn).toBe(true);
    expect(on.unreadableSources).toContain('agy-activity');
    expect(lstatCalls).toContain(unreadablePath);
  });

  it('leaves an unreadable halt marker in place and names it', async () => {
    const stateDir = makeStateDir();
    const haltFile = join(stateDir, 'conductor-halt.json');
    const bytes = '{ this is not json';
    writeFileSync(haltFile, bytes);

    const signals = await readOwnerAlertLivenessSignals({ stateDir, nowIso: NOW });

    expect(signals.unreadableSources).toContain('conductor-halt');
    expect(signals.haltedOnPurpose).toBeUndefined();
    expect(readFileSync(haltFile, 'utf8')).toBe(bytes);
  });

  it('reports missing, symlinked, oversized, malformed, and future-dated sources in unreadableSources', async () => {
    const missingDir = makeStateDir();
    const missing = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: missingDir,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt(CLEAR),
    });
    expect(missing.unreadableSources).toContain('train-status');
    expect(missing.trainLastTickAtIso).toBeUndefined();
    expect(missing.conductorLastFinishedPassAtIso).toBe(PASS_ISO);

    const symlinkDir = makeStateDir();
    const releaseTarget = join(symlinkDir, 'release-target');
    writeFileSync(releaseTarget, validReleaseResultLine('2026-12-29T13:57:00Z', 'ok', 0));
    symlinkSync(releaseTarget, join(symlinkDir, 'release-result.json'));
    const symlinked = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      releaseResultFile: join(symlinkDir, 'release-result.json'),
    });
    expect(symlinked.unreadableSources).toContain('release-result');
    expect(symlinked.releaseConsecutiveFailures).toBeUndefined();

    const oversizedDir = makeStateDir();
    writeFileSync(join(oversizedDir, 'status.json'), 'x'.repeat(64 * 1024 + 1));
    const oversized = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: oversizedDir,
    });
    expect(oversized.unreadableSources).toContain('train-status');

    const malformedFile = join(makeStateDir(), 'release-result.json');
    writeFileSync(malformedFile, '{"at": nope');
    const malformed = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      releaseResultFile: malformedFile,
    });
    expect(malformed.unreadableSources).toContain('release-result');

    const futureDir = makeStateDir();
    const futureIso = new Date(NOW_MS + 61_000).toISOString();
    writeFileSync(join(futureDir, 'status.json'), JSON.stringify({ at: futureIso }));
    const future = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: futureDir,
    });
    expect(future.unreadableSources).toContain('train-status');

    const throwing = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      passTrace: {
        async list() {
          throw new Error('boom');
        },
      },
    });
    expect(throwing.unreadableSources).toContain('conductor-passes');
    expect(throwing.conductorLastFinishedPassAtIso).toBeUndefined();

    const empty = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [] }),
    });
    expect(empty.unreadableSources).toContain('conductor-passes');
  });

  it('refuses impossible calendar dates like February 30 and accepts leap day February 29', async () => {
    const impossibleDir = makeStateDir();
    writeFileSync(join(impossibleDir, 'status.json'), JSON.stringify({ at: '2026-02-30T12:00:00Z' }));
    const impossible = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: impossibleDir,
    });
    expect(impossible.unreadableSources).toContain('train-status');
    expect(impossible.trainLastTickAtIso).toBeUndefined();

    const badClock = await readOwnerAlertLivenessSignals({ stateDir: makeStateDir(), nowIso: '2026-02-30T14:00:00.000Z' });
    expect(badClock).toEqual({ unreadableSources: ['clock'] });

    const leapDir = makeStateDir();
    writeFileSync(join(leapDir, 'status.json'), JSON.stringify({ at: '2024-02-29T12:00:00Z' }));
    const leap = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: leapDir,
    });
    expect(leap.trainLastTickAtIso).toBe('2024-02-29T12:00:00Z');
    expect(leap.unreadableSources ?? []).not.toContain('train-status');

    const leapRelease = join(makeStateDir(), 'release-result.json');
    writeFileSync(leapRelease, validReleaseResultLine('2024-02-29T12:00:00Z', 'ok', 0));
    const leapResult = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      releaseResultFile: leapRelease,
    });
    expect(leapResult.releaseConsecutiveFailures).toBe(0);
  });

  it('enforces exact keys, reserved keys, and outcome consistency on the release result file', async () => {
    const read = (line: string) => {
      const file = join(makeStateDir(), 'release-result.json');
      writeFileSync(file, line);
      return readOwnerAlertLivenessSignals({ stateDir: makeStateDir(), nowIso: NOW, releaseResultFile: file });
    };

    const extraKey = await read('{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":0,"extra":1}');
    expect(extraKey.unreadableSources).toContain('release-result');
    expect(extraKey.releaseConsecutiveFailures).toBeUndefined();

    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const reservedKey = await read(
        `{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":0,"${reserved}":{}}`,
      );
      expect(reservedKey.unreadableSources).toContain('release-result');
      expect(reservedKey.releaseConsecutiveFailures).toBeUndefined();
    }

    const wrongShape = await read('["not","an","object"]');
    expect(wrongShape.unreadableSources).toContain('release-result');

    const okWithFailures = await read('{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":1}');
    expect(okWithFailures.unreadableSources).toContain('release-result');

    const failedWithZero = await read('{"at":"2026-12-29T13:57:00Z","outcome":"failed","consecutiveFailures":0}');
    expect(failedWithZero.unreadableSources).toContain('release-result');

    const failedWithTwo = await read('{"at":"2026-12-29T13:57:00Z","outcome":"failed","consecutiveFailures":2}');
    expect(failedWithTwo.releaseConsecutiveFailures).toBe(2);
    expect(failedWithTwo.unreadableSources ?? []).not.toContain('release-result');

    const okWithZero = await read('{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":0}');
    expect(okWithZero.releaseConsecutiveFailures).toBe(0);
    expect(okWithZero.unreadableSources ?? []).not.toContain('release-result');
  });

  it('refuses reserved keys on train status even when its at field is valid', async () => {
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const dir = makeStateDir();
      writeFileSync(
        join(dir, 'status.json'),
        `{"at":"${TICK_ISO}","${reserved}":{}}`,
      );
      const signals = await readOwnerAlertLivenessSignals({
        stateDir: makeStateDir(),
        nowIso: NOW,
        trainStateDir: dir,
      });
      expect(signals.unreadableSources).toContain('train-status');
      expect(signals.trainLastTickAtIso).toBeUndefined();
    }
  });

  it('refuses FIFO and directory sources, oversized release results, and short reads of oversized files', async () => {
    const fifoDir = makeStateDir();
    execFileSync('mkfifo', [join(fifoDir, 'status.json')]);
    const fifo = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      trainStateDir: fifoDir,
    });
    expect(fifo.unreadableSources).toContain('train-status');
    expect(fifo.trainLastTickAtIso).toBeUndefined();

    const directoryFile = join(makeStateDir(), 'release-result.json');
    mkdirSync(directoryFile);
    const directory = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      releaseResultFile: directoryFile,
    });
    expect(directory.unreadableSources).toContain('release-result');
    expect(directory.releaseConsecutiveFailures).toBeUndefined();

    const prefix = '{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":0}';
    const oversizedFile = join(makeStateDir(), 'release-result.json');
    writeFileSync(oversizedFile, prefix + ' '.repeat(1024));
    const oversized = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      releaseResultFile: oversizedFile,
    });
    expect(oversized.unreadableSources).toContain('release-result');
    expect(oversized.releaseConsecutiveFailures).toBeUndefined();

    const shortReadFile = join(makeStateDir(), 'release-result.json');
    writeFileSync(shortReadFile, prefix + ' '.repeat(1024));
    shortReadLimits.set(shortReadFile, prefix.length);
    try {
      const shortRead = await readOwnerAlertLivenessSignals({
        stateDir: makeStateDir(),
        nowIso: NOW,
        releaseResultFile: shortReadFile,
      });
      expect(shortRead.unreadableSources).toContain('release-result');
      expect(shortRead.releaseConsecutiveFailures).toBeUndefined();
    } finally {
      shortReadLimits.delete(shortReadFile);
    }
  });

  it('refuses missing, null, and wrong-typed fields and array-shaped train status', async () => {
    const trainCases = ['{}', '{"at":null}', '{"at":123}', '[]', '["at"]'];
    for (const text of trainCases) {
      const dir = makeStateDir();
      writeFileSync(join(dir, 'status.json'), text);
      const signals = await readOwnerAlertLivenessSignals({
        stateDir: makeStateDir(),
        nowIso: NOW,
        trainStateDir: dir,
      });
      expect(signals.unreadableSources).toContain('train-status');
      expect(signals.trainLastTickAtIso).toBeUndefined();
    }

    const releaseCases = [
      '{}',
      '{"at":null,"outcome":"ok","consecutiveFailures":0}',
      '{"at":"2026-12-29T13:57:00Z","outcome":"maybe","consecutiveFailures":0}',
      '{"at":"2026-12-29T13:57:00Z","outcome":"ok","consecutiveFailures":"0"}',
      '{"at":"2026-12-29T13:57:00Z","outcome":"failed","consecutiveFailures":1.5}',
      '{"at":"2026-12-29T13:57:00Z","outcome":"failed","consecutiveFailures":-1}',
      '{"at":"2026-12-29T13:57:00Z","outcome":"failed","consecutiveFailures":1001}',
      '[]',
    ];
    for (const text of releaseCases) {
      const file = join(makeStateDir(), 'release-result.json');
      writeFileSync(file, text);
      const signals = await readOwnerAlertLivenessSignals({
        stateDir: makeStateDir(),
        nowIso: NOW,
        releaseResultFile: file,
      });
      expect(signals.unreadableSources).toContain('release-result');
      expect(signals.releaseConsecutiveFailures).toBeUndefined();
    }
  });

  it('refuses a directory or other non-regular path as agy activity', async () => {
    const activityDir = makeStateDir();
    const past = new Date(NOW_MS - 120_000);
    utimesSync(activityDir, past, past);
    const signals = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      agyExpectedOn: '1',
      agyActivityPath: activityDir,
    });
    expect(signals.agyExpectedOn).toBe(true);
    expect(signals.agyLastActivityAtIso).toBeUndefined();
    expect(signals.unreadableSources).toContain('agy-activity');

    const fifoDir = makeStateDir();
    const fifo = join(fifoDir, 'agy-fifo');
    execFileSync('mkfifo', [fifo]);
    utimesSync(fifo, past, past);
    const fifoSignals = await readOwnerAlertLivenessSignals({
      stateDir: makeStateDir(),
      nowIso: NOW,
      agyExpectedOn: '1',
      agyActivityPath: fifo,
    });
    expect(fifoSignals.unreadableSources).toContain('agy-activity');
    expect(fifoSignals.agyLastActivityAtIso).toBeUndefined();
  });
});
