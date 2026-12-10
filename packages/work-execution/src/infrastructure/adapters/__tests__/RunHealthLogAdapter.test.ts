/**
 * DOC1a tests for the run-health log: per-run JSONL under `run-health/`, input validated before any
 * filesystem call, lock-free appends, compaction past 64 KiB (including a file past the 1 MiB read
 * cap, compacted from a bounded tail window), bounded no-symlink reads that skip corrupt lines, and
 * pruning by file mtime.
 */

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RUN_HEALTH_PRUNE_AGE_MS,
  type RunHealthSample,
} from '../../../domain/run-health-sample.js';
import { RunHealthLogAdapter } from '../RunHealthLogAdapter.adapter.js';

const RUN_A = 'run-01M9A4ANY2YAN6D37F25YS9TF3';
const RUN_B = 'run-01M9A4ANY2YAN6D37F25YS9TF4';
const NOW_MS = Date.parse('2026-12-08T12:00:00.000Z');

function sample(over: Partial<RunHealthSample> = {}): RunHealthSample {
  return {
    runId: RUN_A,
    atIso: '2026-12-08T10:00:00.000Z',
    state: 'running',
    step: 'dispatch',
    minutesInState: 1,
    lastProgressAtIso: '2026-12-08T09:55:00.000Z',
    gateJobAlive: true,
    sessionAlive: null,
    worktreeDirty: false,
    seat: 'openrouter/gpt-6-luna',
    costUsd: 0.5,
    ...over,
  };
}

function line(over: Partial<RunHealthSample> = {}): string {
  return JSON.stringify(sample(over));
}

function lines(count: number, runId = RUN_A): string {
  return Array.from({ length: count }, (_, index) => line({ runId, minutesInState: index })).join('\n') + '\n';
}

const FS_METHODS = [
  'lstat', 'stat', 'open', 'mkdir', 'appendFile', 'readdir', 'unlink', 'writeFile', 'rename', 'readFile',
  'access', 'rm', 'chmod', 'realpath',
] as const;

function spyOnFilesystem() {
  return FS_METHODS.map((name) => vi.spyOn(fsp, name));
}

function expectNoFilesystemCalls(spies: ReturnType<typeof spyOnFilesystem>): void {
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
  }
}

let dir: string;
let logDir: string;

function fileOf(runId: string): string {
  return join(logDir, `${runId}.jsonl`);
}

function lineCount(path: string): number {
  return readFileSync(path, 'utf8').split('\n').filter((row) => row.length > 0).length;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-health-'));
  logDir = join(dir, 'run-health');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('RunHealthLogAdapter', () => {
  it('appends JSONL under run-health/<runId>.jsonl at mode 0600 and reads the samples back in order', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    expect(await log.append([sample({ minutesInState: 1 }), sample({ minutesInState: 2 })])).toEqual({ outcome: 'appended' });
    expect(await log.append([sample({ minutesInState: 3 })])).toEqual({ outcome: 'appended' });
    expect(statSync(fileOf(RUN_A)).mode & 0o777).toBe(0o600);
    expect(lineCount(fileOf(RUN_A))).toBe(3);
    const read = await log.read(RUN_A);
    expect(read).toEqual({
      outcome: 'read',
      samples: [sample({ minutesInState: 1 }), sample({ minutesInState: 2 }), sample({ minutesInState: 3 })],
      skippedCorruptLines: 0,
    });
  });

  it('writes each wire line with exactly the 11 keys and keeps unknown as null', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    await log.append([sample({ step: null, minutesInState: null, gateJobAlive: null, seat: null, costUsd: null })]);
    const row = JSON.parse(readFileSync(fileOf(RUN_A), 'utf8').trim()) as Record<string, unknown>;
    expect(Object.keys(row)).toEqual([
      'runId', 'atIso', 'state', 'step', 'minutesInState', 'lastProgressAtIso',
      'gateJobAlive', 'sessionAlive', 'worktreeDirty', 'seat', 'costUsd',
    ]);
    expect(row).toMatchObject({ step: null, minutesInState: null, gateJobAlive: null, sessionAlive: null, seat: null, costUsd: null });
  });

  it('splits a batch across runs into one file per run and reads each run only', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    await log.append([sample({ minutesInState: 1 }), sample({ runId: RUN_B, minutesInState: 2 }), sample({ minutesInState: 3 })]);
    const a = await log.read(RUN_A);
    const b = await log.read(RUN_B);
    expect(a.outcome === 'read' && a.samples.map((s) => s.minutesInState)).toEqual([1, 3]);
    expect(b.outcome === 'read' && b.samples.map((s) => s.minutesInState)).toEqual([2]);
  });

  it('keeps every sample of concurrent lock-free appends to one run', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => log.append([sample({ minutesInState: index })])),
    );
    expect(results.every((result) => result.outcome === 'appended')).toBe(true);
    const read = await log.read(RUN_A);
    expect(read.outcome === 'read' && read.samples.map((s) => s.minutesInState).sort((x, y) => (x ?? 0) - (y ?? 0)))
      .toEqual(Array.from({ length: 12 }, (_, index) => index));
  });

  it('never takes a per-run lock file', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    await log.append([sample()]);
    expect(existsSync(`${fileOf(RUN_A)}.lock`)).toBe(false);
  });

  it('refuses non-array, sparse array, hostile, and malformed samples with invalid-input before touching the filesystem', async () => {
    const unwritable = join(dir, 'a-file');
    writeFileSync(unwritable, 'x');
    const spies = spyOnFilesystem();
    const log = new RunHealthLogAdapter({ stateDir: join(unwritable, 'state') });
    const throwingGetter = sample() as unknown as Record<string, unknown>;
    Object.defineProperty(throwingGetter, 'seat', { enumerable: true, get() { throw new Error('boom'); } });
    const sparse = new Array(2) as unknown[];
    const cases: readonly unknown[] = [
      null,
      undefined,
      'text',
      42,
      {},
      sample(),
      { length: 1, 0: sample() },
      { length: 1_000_000_000 },
      { length: Number.MAX_SAFE_INTEGER, 0: sample() },
      { [Symbol.iterator]: () => [sample()][Symbol.iterator]() },
      sparse,
      [sample(), undefined],
      [null],
      [[sample()]],
      [new Proxy(sample(), {})],
      new Proxy([sample()], {}),
      [throwingGetter],
      [{ ...sample(), extra: 1 }],
      [{ ...sample(), costUsd: -0 }],
      [{ ...sample(), minutesInState: '1' }],
      [{ ...sample(), state: 'nope' }],
      [],
      Array.from({ length: 65 }, () => sample()),
      Array.from({ length: 5000 }, () => sample()),
    ];
    for (const input of cases) {
      expect(await log.append(input as readonly RunHealthSample[])).toEqual({ outcome: 'refused', reason: 'invalid-input' });
    }
    expectNoFilesystemCalls(spies);
  });

  it('accepts a full batch of 64 samples', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    expect(await log.append(Array.from({ length: 64 }, (_, index) => sample({ minutesInState: index })))).toEqual({ outcome: 'appended' });
    expect(lineCount(fileOf(RUN_A))).toBe(64);
  });

  it('refuses invalid runId in append with invalid-run-id before touching the filesystem', async () => {
    const unwritable = join(dir, 'a-file');
    writeFileSync(unwritable, 'x');
    const spies = spyOnFilesystem();
    const log = new RunHealthLogAdapter({ stateDir: join(unwritable, 'state') });
    for (const runId of ['../foo', 'a/b', 'run-short', '', RUN_A.toLowerCase(), `${RUN_A}/../x`, `${RUN_A}\n`]) {
      expect(await log.append([sample(), { ...sample(), runId }])).toEqual({ outcome: 'refused', reason: 'invalid-run-id' });
    }
    expectNoFilesystemCalls(spies);
    expect(existsSync(join(dir, 'foo'))).toBe(false);
  });

  it('writes nothing for any sample of a batch that carries one bad sample', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    expect(await log.append([sample(), sample({ runId: '../foo' })])).toEqual({ outcome: 'refused', reason: 'invalid-run-id' });
    expect(await log.append([sample(), { ...sample(), extra: 1 } as RunHealthSample])).toEqual({ outcome: 'refused', reason: 'invalid-input' });
    expect(existsSync(logDir)).toBe(false);
  });

  it('returns write-failed when stateDir is unwritable or target is a symlink', async () => {
    const blocker = join(dir, 'a-file');
    writeFileSync(blocker, 'x');
    expect(await new RunHealthLogAdapter({ stateDir: join(blocker, 'state') }).append([sample()]))
      .toEqual({ outcome: 'refused', reason: 'write-failed' });

    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const linkedState = join(dir, 'linked-state');
    mkdirSync(linkedState);
    symlinkSync(outside, join(linkedState, 'run-health'));
    expect(await new RunHealthLogAdapter({ stateDir: linkedState }).append([sample()]))
      .toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(existsSync(join(outside, `${RUN_A}.jsonl`))).toBe(false);

    mkdirSync(logDir);
    const victim = join(outside, 'victim.jsonl');
    writeFileSync(victim, 'before\n');
    symlinkSync(victim, fileOf(RUN_A));
    expect(await new RunHealthLogAdapter({ stateDir: dir }).append([sample()]))
      .toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(readFileSync(victim, 'utf8')).toBe('before\n');
  });

  it('returns write-failed when the append itself fails', async () => {
    vi.spyOn(fsp, 'appendFile').mockRejectedValueOnce(Object.assign(new Error('disk'), { code: 'ENOSPC' }));
    expect(await new RunHealthLogAdapter({ stateDir: dir }).append([sample()])).toEqual({ outcome: 'refused', reason: 'write-failed' });
  });

  it('refuses invalid runId in read before touching the filesystem', async () => {
    const unwritable = join(dir, 'a-file');
    writeFileSync(unwritable, 'x');
    const spies = spyOnFilesystem();
    const log = new RunHealthLogAdapter({ stateDir: join(unwritable, 'state') });
    for (const runId of ['../foo', 'a/b', '', 'run-short', `${RUN_A}/..`, 42, null, undefined, {}, [RUN_A]]) {
      expect(await log.read(runId as string)).toEqual({ outcome: 'unreadable', reason: 'invalid-run-id' });
    }
    expectNoFilesystemCalls(spies);
  });

  it('returns missing when no log exists for runId', async () => {
    expect(await new RunHealthLogAdapter({ stateDir: dir }).read(RUN_A)).toEqual({ outcome: 'missing' });
    expect(await new RunHealthLogAdapter().read(RUN_A)).toEqual({ outcome: 'missing' });
    mkdirSync(logDir);
    expect(await new RunHealthLogAdapter({ stateDir: dir }).read(RUN_A)).toEqual({ outcome: 'missing' });
  });

  it('returns read-failed for symlinks, oversized files, and unreadable files', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    mkdirSync(logDir);
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, lines(2));
    symlinkSync(outside, fileOf(RUN_A));
    expect(await log.read(RUN_A)).toEqual({ outcome: 'unreadable', reason: 'read-failed' });

    mkdirSync(fileOf(RUN_B));
    expect(await log.read(RUN_B)).toEqual({ outcome: 'unreadable', reason: 'read-failed' });

    const big = 'run-01M9A4ANY2YAN6D37F25YS9TF5';
    writeFileSync(fileOf(big), lines(5000, big));
    expect(statSync(fileOf(big)).size).toBeGreaterThan(1_048_576);
    expect(await log.read(big)).toEqual({ outcome: 'unreadable', reason: 'read-failed' });

    const fine = 'run-01M9A4ANY2YAN6D37F25YS9TF6';
    writeFileSync(fileOf(fine), lines(2, fine));
    vi.spyOn(fsp, 'open').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    expect(await log.read(fine)).toEqual({ outcome: 'unreadable', reason: 'read-failed' });
    expect((await log.read(fine)).outcome).toBe('read');
  });

  it('skips corrupt lines and reports skippedCorruptLines', async () => {
    mkdirSync(logDir);
    writeFileSync(
      fileOf(RUN_A),
      [
        line({ minutesInState: 1 }),
        'not json',
        '{"runId":',
        JSON.stringify({ ...sample(), extra: 1 }),
        JSON.stringify({ ...sample(), costUsd: -0 }).replace('"costUsd":0', '"costUsd":-0'),
        line({ runId: RUN_B, minutesInState: 99 }),
        '',
        line({ minutesInState: 2 }),
        line({ minutesInState: 3 }).slice(0, 40),
      ].join('\n'),
    );
    const read = await new RunHealthLogAdapter({ stateDir: dir }).read(RUN_A);
    expect(read).toEqual({
      outcome: 'read',
      samples: [sample({ minutesInState: 1 }), sample({ minutesInState: 2 })],
      skippedCorruptLines: 6,
    });
  });

  it('refuses invalid nowMs with invalid-timestamp', async () => {
    const unwritable = join(dir, 'a-file');
    writeFileSync(unwritable, 'x');
    const spies = spyOnFilesystem();
    const log = new RunHealthLogAdapter({ stateDir: join(unwritable, 'state') });
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, -1, '1', null, undefined]) {
      expect(await log.prune(nowMs as number)).toEqual({ outcome: 'refused', reason: 'invalid-timestamp' });
    }
    expectNoFilesystemCalls(spies);
  });

  it('prunes by mtime older than 24 hours and leaves newer, boundary, foreign, and symlinked files', async () => {
    mkdirSync(logDir);
    const old = 'run-01M9A4ANY2YAN6D37F25YS9TF5';
    const boundary = 'run-01M9A4ANY2YAN6D37F25YS9TF6';
    const linked = 'run-01M9A4ANY2YAN6D37F25YS9TF7';
    const cutoffSeconds = Math.floor((NOW_MS - RUN_HEALTH_PRUNE_AGE_MS) / 1000);
    const touch = (path: string, seconds: number) => utimesSync(path, seconds, seconds);
    writeFileSync(fileOf(old), lines(1, old));
    touch(fileOf(old), cutoffSeconds - 1);
    writeFileSync(fileOf(RUN_A), lines(1));
    touch(fileOf(RUN_A), cutoffSeconds + 3600);
    writeFileSync(fileOf(boundary), lines(1, boundary));
    touch(fileOf(boundary), cutoffSeconds);
    const orphan = `${fileOf(old)}.123-456-7.tmp`;
    writeFileSync(orphan, 'half');
    touch(orphan, cutoffSeconds - 100);
    const randomOrphan = `${fileOf(old)}.123-0123456789abcdef.tmp`;
    writeFileSync(randomOrphan, 'half');
    touch(randomOrphan, cutoffSeconds - 100);
    const foreign = join(logDir, 'notes.txt');
    writeFileSync(foreign, 'keep');
    touch(foreign, cutoffSeconds - 100);
    const target = join(dir, 'target.jsonl');
    writeFileSync(target, 'keep');
    touch(target, cutoffSeconds - 100);
    symlinkSync(target, fileOf(linked));

    const log = new RunHealthLogAdapter({ stateDir: dir });
    expect(await log.prune(NOW_MS)).toEqual({ outcome: 'pruned', removedCount: 3 });
    expect(existsSync(fileOf(old))).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(randomOrphan)).toBe(false);
    expect(existsSync(fileOf(RUN_A))).toBe(true);
    expect(existsSync(fileOf(boundary))).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep');
    expect(statSync(fileOf(linked)).isFile()).toBe(true);
    expect((await log.read(RUN_A)).outcome).toBe('read');
  });

  it('prunes without knowing the run state and treats a missing run-health directory as nothing to prune', async () => {
    const log = new RunHealthLogAdapter({ stateDir: dir });
    expect(await log.prune(NOW_MS)).toEqual({ outcome: 'pruned', removedCount: 0 });
    await log.append([sample({ state: 'running' })]);
    expect(await log.prune(Date.now() - 3_600_000)).toEqual({ outcome: 'pruned', removedCount: 0 });
    expect(await log.prune(Date.now() + RUN_HEALTH_PRUNE_AGE_MS + 3_600_000)).toEqual({ outcome: 'pruned', removedCount: 1 });
    expect(await log.read(RUN_A)).toEqual({ outcome: 'missing' });
  });

  it('refuses to prune through a symlinked run-health directory with prune-failed', async () => {
    // The run-health directory itself is a symlink to a foreign directory holding a stale,
    // prunable-looking file; pruning must refuse rather than readdir/unlink through the link.
    rmSync(logDir, { force: true, recursive: true });
    const foreign = join(dir, 'foreign');
    mkdirSync(foreign);
    const stale = join(foreign, `${RUN_A}.jsonl`);
    writeFileSync(stale, 'keep\n');
    utimesSync(stale, 1_000, 1_000);
    symlinkSync(foreign, logDir);
    expect(await new RunHealthLogAdapter({ stateDir: dir }).prune(NOW_MS)).toEqual({ outcome: 'refused', reason: 'prune-failed' });
    expect(readFileSync(stale, 'utf8')).toBe('keep\n');
    rmSync(foreign, { recursive: true });
    rmSync(logDir);
  });

  it('returns prune-failed when run-health directory cannot be read or file cannot be unlinked', async () => {
    writeFileSync(logDir, 'not a directory');
    expect(await new RunHealthLogAdapter({ stateDir: dir }).prune(NOW_MS)).toEqual({ outcome: 'refused', reason: 'prune-failed' });
    rmSync(logDir);

    mkdirSync(logDir);
    writeFileSync(fileOf(RUN_A), lines(1));
    utimesSync(fileOf(RUN_A), 1_000, 1_000);
    vi.spyOn(fsp, 'unlink').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }));
    expect(await new RunHealthLogAdapter({ stateDir: dir }).prune(NOW_MS)).toEqual({ outcome: 'refused', reason: 'prune-failed' });
    expect(existsSync(fileOf(RUN_A))).toBe(true);
  });

  describe('compaction', () => {
    it('compacts a file over 64 KiB down to the newest 200 valid lines on the next append', async () => {
      mkdirSync(logDir);
      writeFileSync(fileOf(RUN_A), lines(400));
      expect(statSync(fileOf(RUN_A)).size).toBeGreaterThan(65_536);
      expect(statSync(fileOf(RUN_A)).size).toBeLessThan(262_144);
      const log = new RunHealthLogAdapter({ stateDir: dir });
      expect(await log.append([sample({ minutesInState: 400 })])).toEqual({ outcome: 'appended' });
      expect(lineCount(fileOf(RUN_A))).toBe(200);
      const read = await log.read(RUN_A);
      expect(read.outcome === 'read' && read.skippedCorruptLines).toBe(0);
      const minutes = read.outcome === 'read' ? read.samples.map((s) => s.minutesInState) : [];
      expect(minutes).toEqual(Array.from({ length: 200 }, (_, index) => 201 + index));
    });

    it('does not compact a file at or under 64 KiB', async () => {
      mkdirSync(logDir);
      writeFileSync(fileOf(RUN_A), lines(150));
      expect(statSync(fileOf(RUN_A)).size).toBeLessThanOrEqual(65_536);
      await new RunHealthLogAdapter({ stateDir: dir }).append([sample({ minutesInState: 150 })]);
      expect(lineCount(fileOf(RUN_A))).toBe(151);
    });

    it('compacts a file over 1 MiB from a bounded tail window instead of skipping compaction', async () => {
      mkdirSync(logDir);
      writeFileSync(fileOf(RUN_A), lines(5000));
      expect(statSync(fileOf(RUN_A)).size).toBeGreaterThan(1_048_576);
      const log = new RunHealthLogAdapter({ stateDir: dir });
      expect(await log.read(RUN_A)).toEqual({ outcome: 'unreadable', reason: 'read-failed' });
      expect(await log.append([sample({ minutesInState: 5000 })])).toEqual({ outcome: 'appended' });
      expect(lineCount(fileOf(RUN_A))).toBe(200);
      const read = await log.read(RUN_A);
      expect(read.outcome === 'read' && read.skippedCorruptLines).toBe(0);
      const minutes = read.outcome === 'read' ? read.samples.map((s) => s.minutesInState) : [];
      expect(minutes).toEqual(Array.from({ length: 200 }, (_, index) => 4801 + index));
    });

    it('keeps the log bounded across many appends', async () => {
      const log = new RunHealthLogAdapter({ stateDir: dir });
      for (let batch = 0; batch < 8; batch += 1) {
        await log.append(Array.from({ length: 64 }, (_, index) => sample({ minutesInState: batch * 64 + index })));
      }
      expect(statSync(fileOf(RUN_A)).size).toBeLessThan(65_536 + 64 * 400);
      const read = await log.read(RUN_A);
      const minutes = read.outcome === 'read' ? read.samples.map((s) => s.minutesInState ?? -1) : [];
      expect(minutes.length).toBeLessThan(512);
      expect(minutes.at(-1)).toBe(511);
      expect(minutes).toEqual(Array.from({ length: minutes.length }, (_, index) => 512 - minutes.length + index));
    });

    it('still reports appended when compaction cannot rewrite the file', async () => {
      mkdirSync(logDir);
      writeFileSync(fileOf(RUN_A), lines(400));
      vi.spyOn(fsp, 'rename').mockRejectedValue(new Error('rename failed'));
      expect(await new RunHealthLogAdapter({ stateDir: dir }).append([sample({ minutesInState: 400 })])).toEqual({ outcome: 'appended' });
      expect(lineCount(fileOf(RUN_A))).toBe(401);
    });
  });

  describe('in memory (no stateDir)', () => {
    for (const stateDir of [undefined, '', '   ']) {
      it(`behaves like the file store with stateDir ${JSON.stringify(stateDir)} and touches no filesystem`, async () => {
        const spies = spyOnFilesystem();
        const log = new RunHealthLogAdapter({ stateDir });
        expect(await log.read(RUN_A)).toEqual({ outcome: 'missing' });
        expect(await log.append([sample({ minutesInState: 1 }), sample({ runId: RUN_B, minutesInState: 2 })])).toEqual({ outcome: 'appended' });
        expect(await log.append([sample({ minutesInState: 3 })])).toEqual({ outcome: 'appended' });
        expect(await log.read(RUN_A)).toEqual({
          outcome: 'read',
          samples: [sample({ minutesInState: 1 }), sample({ minutesInState: 3 })],
          skippedCorruptLines: 0,
        });
        expect(await log.read('../foo')).toEqual({ outcome: 'unreadable', reason: 'invalid-run-id' });
        expect(await log.append([sample({ runId: 'a/b' })])).toEqual({ outcome: 'refused', reason: 'invalid-run-id' });
        expect(await log.append(null as unknown as RunHealthSample[])).toEqual({ outcome: 'refused', reason: 'invalid-input' });
        expect(await log.prune(-1)).toEqual({ outcome: 'refused', reason: 'invalid-timestamp' });
        expectNoFilesystemCalls(spies);
      });
    }

    it('compacts to the newest 200 samples once past 64 KiB', async () => {
      const log = new RunHealthLogAdapter();
      for (let batch = 0; batch < 8; batch += 1) {
        await log.append(Array.from({ length: 64 }, (_, index) => sample({ minutesInState: batch * 64 + index })));
      }
      const read = await log.read(RUN_A);
      const minutes = read.outcome === 'read' ? read.samples.map((s) => s.minutesInState ?? -1) : [];
      expect(minutes.length).toBeLessThan(512);
      expect(minutes.length).toBeGreaterThanOrEqual(200);
      expect(minutes.at(-1)).toBe(511);
      expect(minutes).toEqual(Array.from({ length: minutes.length }, (_, index) => 512 - minutes.length + index));
    });

    it('prunes by the injected write clock and not by run state', async () => {
      let clock = NOW_MS - RUN_HEALTH_PRUNE_AGE_MS - 1;
      const log = new RunHealthLogAdapter({ now: () => clock });
      await log.append([sample()]);
      clock = NOW_MS;
      await log.append([sample({ runId: RUN_B })]);
      expect(await log.prune(NOW_MS)).toEqual({ outcome: 'pruned', removedCount: 1 });
      expect(await log.read(RUN_A)).toEqual({ outcome: 'missing' });
      expect((await log.read(RUN_B)).outcome).toBe('read');
    });
  });
});
