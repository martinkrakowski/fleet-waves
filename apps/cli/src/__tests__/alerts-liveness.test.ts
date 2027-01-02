import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const lstatCalls = vi.hoisted(() => [] as string[]);
const shortReadLimits = vi.hoisted(() => new Map<string, number>());
const mtimes = vi.hoisted(() => new Map<string, number>());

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
    const stat = await (actual.lstat as (...a: unknown[]) => Promise<object>)(...args);
    const mtimeMs = mtimes.get(String(args[0]));
    return mtimeMs === undefined ? stat : Object.assign(stat, { mtimeMs });
  }) as unknown as typeof actual.lstat;
  return { ...actual, open, lstat };
});

import { initialOwnerAlertPlanState, planOwnerAlerts, type OwnerAlertSignals } from '@fleet/operator-coordination';
import type {
  ConductorHaltPort,
  ConductorHaltState,
  ConductorPassTraceListResult,
  ConductorPassTracePort,
  ConductorPassTraceRecord,
  ShellTrainStopPort,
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
  mtimes.clear();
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

  it('names no pass source for a conductor halted on purpose before its first pass', async () => {
    const stateDir = makeStateDir();
    const read = (passes: ConductorPassTraceListResult, halt: ConductorHaltState) => readOwnerAlertLivenessSignals({
      stateDir, nowIso: NOW, passTrace: fakePassTrace(passes), halt: fakeHalt(halt),
    });
    const halted: ConductorHaltState = { state: 'halted', record: { version: 1, halted: true, changedAtIso: PASS_ISO } };
    expect(await read({ outcome: 'listed', traces: [] }, halted)).toEqual({ haltedOnPurpose: true });
    // A conductor that should run and a list that cannot be read stay named.
    expect((await read({ outcome: 'listed', traces: [] }, CLEAR)).unreadableSources).toEqual(['conductor-passes']);
    expect((await read({ outcome: 'unreadable' } as ConductorPassTraceListResult, halted)).unreadableSources)
      .toEqual(['conductor-passes']);
  });

  it('emits no agy signal unless agyExpectedOn is exactly 1', async () => {
    const stateDir = makeStateDir();
    // A symlink: if the implementation ever looked at this path it would be named unreadable.
    const unreadablePath = join(stateDir, 'agy-activity');
    symlinkSync(join(stateDir, 'no-such-target'), unreadablePath);

    for (const agyExpectedOn of ['0', '', 'true', '1 ', '01', undefined]) {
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

  it('names a release result older than six hours instead of reporting its count', async () => {
    const releaseResultFile = join(makeStateDir(), 'release-result.json');
    const read = (atMs: number) => {
      writeFileSync(releaseResultFile, validReleaseResultLine(new Date(atMs).toISOString(), 'ok', 0));
      return readOwnerAlertLivenessSignals({ stateDir: makeStateDir(), nowIso: NOW, releaseResultFile });
    };
    const limitMs = 6 * 60 * 60 * 1000;

    const atLimit = await read(NOW_MS - limitMs);
    expect(atLimit.releaseConsecutiveFailures).toBe(0);
    expect(atLimit.unreadableSources ?? []).not.toContain('release-result');

    const tooOld = await read(NOW_MS - limitMs - 1);
    expect(tooOld.releaseConsecutiveFailures).toBeUndefined();
    expect(tooOld.unreadableSources).toContain('release-result');
  });

  it('accepts a time up to one minute ahead in every source and names the source beyond it', async () => {
    const read = async (aheadMs: number) => {
      const iso = new Date(NOW_MS + aheadMs).toISOString();
      const dir = makeStateDir();
      const releaseResultFile = join(dir, 'release-result.json');
      const agyActivityPath = join(dir, 'agy-activity');
      writeFileSync(join(dir, 'status.json'), JSON.stringify({ at: iso }));
      writeFileSync(releaseResultFile, validReleaseResultLine(iso, 'ok', 0));
      writeFileSync(agyActivityPath, '');
      mtimes.set(agyActivityPath, NOW_MS + aheadMs);
      return readOwnerAlertLivenessSignals({
        stateDir: dir,
        nowIso: NOW,
        trainStateDir: dir,
        releaseResultFile,
        agyActivityPath,
        agyExpectedOn: '1',
        passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(iso)] }),
        halt: fakeHalt(CLEAR),
      });
    };

    expect((await read(60_000)).unreadableSources ?? []).toEqual([]);
    expect(await read(60_001)).toEqual({
      agyExpectedOn: true,
      unreadableSources: ['conductor-passes', 'train-status', 'release-result', 'agy-activity'],
    });
  });

  it('names an activity time outside the calendar range, an unreadable pass list and a halt read that throws', async () => {
    const stateDir = makeStateDir();
    const agyActivityPath = join(stateDir, 'agy-activity');
    writeFileSync(agyActivityPath, '');
    for (const mtimeMs of [-8.64e15 - 1, Number.NaN]) {
      mtimes.set(agyActivityPath, mtimeMs);
      const signals = await readOwnerAlertLivenessSignals({
        stateDir,
        nowIso: NOW,
        agyActivityPath,
        agyExpectedOn: '1',
        passTrace: fakePassTrace({ outcome: 'unreadable', reason: 'store-unreadable' }),
        halt: {
          async read() {
            throw new Error('boom');
          },
        },
      });
      expect(signals).toEqual({
        agyExpectedOn: true,
        unreadableSources: ['conductor-passes', 'conductor-halt', 'agy-activity'],
      });
    }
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
      nowIso: '2024-02-29T13:00:00.000Z',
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

describe('the stop mark of the train', () => {
  const MARK = 'platform 2 2026-12-29T12:00:00.000Z\n';
  const OLD_ANSWER = 'platform 1 2026-12-28T12:00:00.000Z\n';
  const LIFTED = 'shell 3 2026-12-29T13:00:00.000Z\n';
  const OLD_TICK = '2026-12-29T13:00:00.000Z';
  const QUIET = ['The merge train has been quiet for an hour.'];
  const SWITCHED_RECORD_REV2 = {
    schemaVersion: 1,
    revision: 2,
    state: 'switched',
    updatedAtIso: '2026-12-29T12:00:00.000Z',
    switchedAtIso: '2026-12-29T12:00:00.000Z',
    rolledBackAtIso: null,
    retiredAtIso: null,
    relaunchPlanDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    trainPauseSetByCutover: true,
  };

  /** A train folder with its last tick, and the mark and the answer when given. */
  function trainDir(files: { tick?: string; mark?: string; answer?: string; cutover?: unknown }): string {
    const dir = makeStateDir();
    if (files.tick !== undefined) writeFileSync(join(dir, 'status.json'), JSON.stringify({ at: files.tick }));
    if (files.mark !== undefined) writeFileSync(join(dir, 'merge-owner'), files.mark);
    if (files.answer !== undefined) writeFileSync(join(dir, 'merge-owner.ack'), files.answer);
    if (files.cutover !== undefined) writeFileSync(join(dir, 'cutover.json'), JSON.stringify(files.cutover));
    return dir;
  }

  function readTrain(trainStateDir: string, trainStop?: Pick<ShellTrainStopPort, 'read'>): Promise<OwnerAlertSignals> {
    return readOwnerAlertLivenessSignals({
      stateDir: trainStateDir,
      nowIso: NOW,
      trainStateDir,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt(CLEAR),
      ...(trainStop === undefined ? {} : { trainStop }),
    });
  }

  /** What the owner hears about these signals at the first tick. */
  function told(signals: OwnerAlertSignals): string[] {
    const state = { ...initialOwnerAlertPlanState(), lastMorningLineDate: '2026-12-29' };
    return planOwnerAlerts(signals, { enabled: true }, state, NOW).messages.map(({ text }) => text);
  }

  const watched = (at: string) => ({ conductorLastFinishedPassAtIso: PASS_ISO, trainLastTickAtIso: at });
  const STOPPED = { conductorLastFinishedPassAtIso: PASS_ISO, trainStoppedOnPurpose: true };

  it('reads the train as today without a stop mark', async () => {
    const running = { read: async () => ({ status: 'running' as const, revision: null }) };
    for (const dir of [trainDir({ tick: OLD_TICK }), trainDir({ tick: OLD_TICK, mark: LIFTED, answer: MARK })]) {
      const signals = await readTrain(dir);
      expect(signals).toStrictEqual(watched(OLD_TICK));
      expect(signals).toStrictEqual(await readTrain(dir, running));
      expect(told(signals)).toEqual(QUIET);
    }
  });

  it('keeps watching a train that has not answered the stop', async () => {
    for (const answer of [undefined, OLD_ANSWER]) {
      const signals = await readTrain(trainDir({ tick: OLD_TICK, mark: MARK, answer }));
      expect(signals).toStrictEqual(watched(OLD_TICK));
      expect(told(signals)).toEqual(QUIET);
    }
  });

  it('reports no quiet train once the stop is answered', async () => {
    for (const tick of [TICK_ISO, OLD_TICK, undefined]) {
      const signals = await readTrain(trainDir({ tick, mark: MARK, answer: MARK, cutover: SWITCHED_RECORD_REV2 }));
      expect(signals).toStrictEqual(STOPPED);
      expect(told(signals)).toEqual([]);
    }
    // The record decides: the same answered mark is not a stop on purpose when no platform merge owns it.
    const noRecord = await readTrain(trainDir({ tick: OLD_TICK, mark: MARK, answer: MARK }));
    expect(noRecord).toStrictEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
    });
    expect(told(noRecord)).toEqual(['The merge train has been quiet for 2 hours.']);
  });

  it('watches the train again after the stop is lifted', async () => {
    const dir = trainDir({ tick: OLD_TICK, mark: MARK, answer: MARK, cutover: SWITCHED_RECORD_REV2 });
    expect(await readTrain(dir)).toStrictEqual(STOPPED);

    writeFileSync(join(dir, 'merge-owner'), LIFTED);
    const lifted = await readTrain(dir);
    expect(lifted).toStrictEqual(watched(OLD_TICK));
    expect(told(lifted)).toEqual(QUIET);
  });

  it('names a damaged stop mark as unreadable', async () => {
    const throwing = {
      read: async () => {
        throw new Error('no answer');
      },
    };
    const damaged = { ...watched(OLD_TICK), unreadableSources: ['train-stop'] };
    for (const signals of [
      await readTrain(trainDir({ tick: OLD_TICK, mark: '', answer: '' })),
      await readTrain(trainDir({ tick: OLD_TICK, mark: 'stop\n', answer: 'stop\n' })),
      await readTrain(trainDir({ tick: OLD_TICK, mark: MARK, answer: 'stop\n' })),
      await readTrain(trainDir({ tick: OLD_TICK }), throwing),
    ]) {
      expect(signals).toStrictEqual(damaged);
      expect(told(signals)).toEqual(QUIET);
    }
    const missing = await readTrain(join(makeStateDir(), 'missing'));
    expect(missing.unreadableSources).toEqual(['train-status', 'train-stop']);
  });

  it('finds the mark in a folder named by a link or by a relative path', async () => {
    const plain = trainDir({ tick: TICK_ISO });
    const stopped = trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK, cutover: SWITCHED_RECORD_REV2 });
    for (const [dir, expected] of [[plain, watched(TICK_ISO)], [stopped, STOPPED]] as const) {
      const link = join(makeStateDir(), 'train');
      symlinkSync(dir, link);
      expect(await readTrain(link)).toStrictEqual(expected);
      expect(await readTrain(relative(process.cwd(), dir))).toStrictEqual(expected);
    }
  });

  it('reports no quiet train while the platform merges', async () => {
    const retiredRecordRev3 = {
      schemaVersion: 1,
      revision: 3,
      state: 'retired',
      updatedAtIso: '2026-12-29T12:30:00.000Z',
      switchedAtIso: '2026-12-29T12:00:00.000Z',
      rolledBackAtIso: null,
      retiredAtIso: '2026-12-29T12:30:00.000Z',
      relaunchPlanDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      trainPauseSetByCutover: false,
    };
    for (const cutover of [SWITCHED_RECORD_REV2, retiredRecordRev3]) {
      const signals = await readTrain(trainDir({ tick: OLD_TICK, mark: MARK, answer: MARK, cutover }));
      expect(signals).toEqual(STOPPED);
      expect(told(signals)).toEqual([]);
    }
  });

  it('reports a stopped train that still ticks while nobody merges', async () => {
    const shadow = {
      schemaVersion: 1,
      revision: 1,
      state: 'shadow',
      updatedAtIso: '2026-12-29T11:00:00.000Z',
      switchedAtIso: null,
      rolledBackAtIso: null,
      retiredAtIso: null,
      relaunchPlanDigest: null,
      trainPauseSetByCutover: false,
    };
    const rolledBack = {
      schemaVersion: 1,
      revision: 3,
      state: 'rolled-back',
      updatedAtIso: '2026-12-29T11:30:00.000Z',
      switchedAtIso: '2026-12-29T11:00:00.000Z',
      rolledBackAtIso: '2026-12-29T11:30:00.000Z',
      retiredAtIso: null,
      relaunchPlanDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      trainPauseSetByCutover: false,
    };
    const switchedLower = { ...SWITCHED_RECORD_REV2, revision: 1, updatedAtIso: '2026-12-29T11:00:00.000Z', switchedAtIso: '2026-12-29T11:00:00.000Z' };
    const switchedHigher = { ...SWITCHED_RECORD_REV2, revision: 3, updatedAtIso: '2026-12-29T11:00:00.000Z', switchedAtIso: '2026-12-29T11:00:00.000Z' };
    for (const cutover of [undefined, shadow, rolledBack, switchedLower, switchedHigher]) {
      const signals = await readTrain(
        trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK, ...(cutover === undefined ? {} : { cutover }) }),
      );
      expect(signals).toEqual({
        conductorLastFinishedPassAtIso: PASS_ISO,
        trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
      });
      expect(told(signals)).toEqual(['The merge train has been quiet for 2 hours.']);
    }
  });

  it('waits for the limit after a fresh stop mark', async () => {
    const recentMark = 'platform 2 2026-12-29T13:30:01.000Z\n';
    const recentAnswer = recentMark;
    const below = await readTrain(trainDir({ tick: TICK_ISO, mark: recentMark, answer: recentAnswer }));
    expect(below).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T13:30:01.000Z',
    });
    expect(told(below)).toEqual([]);

    const atMark = 'platform 2 2026-12-29T13:30:00.000Z\n';
    const at = await readTrain(trainDir({ tick: TICK_ISO, mark: atMark, answer: atMark }));
    expect(at).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T13:30:00.000Z',
    });
    expect(told(at)).toEqual(['The merge train has been quiet for 30 minutes.']);
  });

  it('counts a rollback under way from its record and not from the old mark', async () => {
    const oldMark = 'platform 2 2026-12-29T12:00:00.000Z\n';
    const rolledBack = {
      schemaVersion: 1,
      revision: 3,
      state: 'rolled-back',
      updatedAtIso: '2026-12-29T13:30:01.000Z',
      switchedAtIso: '2026-12-29T11:00:00.000Z',
      rolledBackAtIso: '2026-12-29T13:30:01.000Z',
      retiredAtIso: null,
      relaunchPlanDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      trainPauseSetByCutover: false,
    };
    const below = await readTrain(trainDir({ tick: TICK_ISO, mark: oldMark, answer: oldMark, cutover: rolledBack }));
    expect(below).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T13:30:01.000Z',
    });
    expect(told(below)).toEqual([]);

    const atLimit = {
      ...rolledBack,
      updatedAtIso: '2026-12-29T13:30:00.000Z',
      rolledBackAtIso: '2026-12-29T13:30:00.000Z',
    };
    const at = await readTrain(trainDir({ tick: TICK_ISO, mark: oldMark, answer: oldMark, cutover: atLimit }));
    expect(at).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T13:30:00.000Z',
    });
    expect(told(at)).toEqual(['The merge train has been quiet for 30 minutes.']);

    const beforeMark = {
      ...rolledBack,
      updatedAtIso: '2026-12-29T11:00:00.000Z',
      rolledBackAtIso: '2026-12-29T11:00:00.000Z',
    };
    const olderRecord = await readTrain(trainDir({ tick: TICK_ISO, mark: oldMark, answer: oldMark, cutover: beforeMark }));
    expect(olderRecord).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
    });
    expect(told(olderRecord)).toEqual(['The merge train has been quiet for 2 hours.']);

    const futureRecord = {
      ...rolledBack,
      updatedAtIso: '2026-12-29T14:05:00.000Z',
      rolledBackAtIso: '2026-12-29T14:05:00.000Z',
    };
    const future = await readTrain(trainDir({ tick: TICK_ISO, mark: oldMark, answer: oldMark, cutover: futureRecord }));
    expect(future).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
    });
    expect(told(future)).toEqual(['The merge train has been quiet for 2 hours.']);
  });

  it('names a stop mark without a usable time', async () => {
    const futureAt = new Date(NOW_MS + 5 * 60_000).toISOString();
    const cases: Array<Pick<ShellTrainStopPort, 'read'>> = [
      { read: async () => ({ status: 'stopped', revision: 2, atIso: futureAt }) },
      { read: async () => ({ status: 'stopped', revision: 2 }) },
      { read: async () => ({ status: 'stopped', revision: 2, atIso: 'not-a-time' }) },
    ];
    for (const trainStop of cases) {
      const signals = await readTrain(trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK }), trainStop);
      expect(signals).toEqual({
        conductorLastFinishedPassAtIso: PASS_ISO,
        unreadableSources: ['train-stop'],
      });
      let state = { ...initialOwnerAlertPlanState(), lastMorningLineDate: '2026-12-29' as string | null };
      const ticks = ['2026-12-29T14:00:00.000Z', '2026-12-29T14:15:00.000Z', '2026-12-29T14:30:00.000Z'];
      let messages: string[] = [];
      for (const nowIso of ticks) {
        const plan = planOwnerAlerts(signals, { enabled: true }, state, nowIso);
        messages = plan.messages.map(({ text }) => text);
        state = plan.nextState;
      }
      expect(messages).toEqual(['I cannot read the list of problems.']);
    }
  });

  it('names an unreadable cutover record', async () => {
    const damaged = trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK });
    writeFileSync(join(damaged, 'cutover.json'), '{not json');
    const damagedSignals = await readTrain(damaged);
    expect(damagedSignals).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
      unreadableSources: ['cutover-record'],
    });

    const unknown = trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK, cutover: { ...SWITCHED_RECORD_REV2, schemaVersion: 99 } });
    const unknownSignals = await readTrain(unknown);
    expect(unknownSignals).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
      unreadableSources: ['cutover-record'],
    });

    const throwing = trainDir({ tick: TICK_ISO, mark: MARK, answer: MARK });
    const throwingSignals = await readOwnerAlertLivenessSignals({
      stateDir: throwing,
      nowIso: NOW,
      trainStateDir: throwing,
      passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
      halt: fakeHalt(CLEAR),
      cutoverRecord: {
        read: async () => {
          throw new Error('boom');
        },
      },
    });
    expect(throwingSignals).toEqual({
      conductorLastFinishedPassAtIso: PASS_ISO,
      trainLastTickAtIso: '2026-12-29T12:00:00.000Z',
      unreadableSources: ['cutover-record'],
    });
  });

  it('does not read the cutover record without an answered mark', async () => {
    let calls = 0;
    const cutoverRecord = {
      read: async () => {
        calls += 1;
        return { status: 'unreadable' as const };
      },
    };
    const cases = [
      trainDir({ tick: OLD_TICK }),
      trainDir({ tick: OLD_TICK, mark: LIFTED, answer: MARK }),
      trainDir({ tick: OLD_TICK, mark: MARK }),
      trainDir({ tick: OLD_TICK, mark: '', answer: '' }),
    ];
    for (const dir of cases) {
      const signals = await readOwnerAlertLivenessSignals({
        stateDir: dir,
        nowIso: NOW,
        trainStateDir: dir,
        passTrace: fakePassTrace({ outcome: 'listed', traces: [validTraceRow(PASS_ISO)] }),
        halt: fakeHalt(CLEAR),
        cutoverRecord,
      });
      expect(signals.trainStoppedOnPurpose).toBeUndefined();
    }
    expect(calls).toBe(0);
  });
});
