/**
 * `conductor run --dry-run` and the segmented journal: the scratch copy carries `journal/` beside the
 * sentinel `journal.json`, a legacy state directory without `journal/` still dry-runs, and a symlinked
 * or non-regular `journal/` entry refuses with exit 1, a fixed message and no scratch directory left.
 * The single-file stores are copied under the same rules, in chunks and without a size limit.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrateJournalToSegments } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import type { ConductorCliOptions } from '../conductor.js';

const NOW = '2026-10-27T10:00:00.000Z';
const NOW_ISO = '2026-12-09T10:20:30.400Z';

function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function captureIo(): CliIo & { readonly outLines: string[]; readonly errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

async function runDryRun(
  runtime: FleetCliRuntime,
  cliOptions: Omit<ConductorCliOptions, 'now'>,
  onStdout?: () => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const captured = captureIo();
  const io: CliIo = {
    stdout: (text: string) => {
      onStdout?.();
      captured.stdout(text);
    },
    stderr: captured.stderr,
  };
  const code = await runCli(
    ['conductor', 'run', '--dry-run', '--once'],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, ...cliOptions },
  );
  return { code, stdout: captured.outLines.join(''), stderr: captured.errLines.join('') };
}

const COPY_REFUSED = 'conductor run --dry-run could not copy the state stores';

/** A multi-chunk store: valid JSON, longer than several 64 KiB stream chunks, with no repeating chunk. */
function largeStoreText(): string {
  const lines = Array.from({ length: 30_000 }, (_unused, index) => `  ${index}`);
  return `[\n${lines.join(',\n')}\n]\n`;
}

/** The prototype every `FileHandle` shares, so a test can inject a fault into one descriptor call. */
async function fileHandlePrototype(directory: string): Promise<FileHandle> {
  const probe = await fs.open(directory, 'r');
  try {
    return Object.getPrototypeOf(probe) as FileHandle;
  } finally {
    await probe.close();
  }
}

/** Record the source and destination descriptors the store copy streams through. */
function trackStreamedHandles(prototype: FileHandle): { sources: FileHandle[]; destinations: FileHandle[] } {
  const tracked = { sources: [] as FileHandle[], destinations: [] as FileHandle[] };
  const { createReadStream, createWriteStream } = prototype;
  vi.spyOn(prototype, 'createReadStream').mockImplementation(function (this: FileHandle, options) {
    tracked.sources.push(this);
    return createReadStream.call(this, options);
  });
  vi.spyOn(prototype, 'createWriteStream').mockImplementation(function (this: FileHandle, options) {
    tracked.destinations.push(this);
    return createWriteStream.call(this, options);
  });
  return tracked;
}

/** Record every descriptor that is inspected with `fstat`, including one refused before it is streamed. */
function trackInspectedHandles(prototype: FileHandle): FileHandle[] {
  const inspected: FileHandle[] = [];
  const stat = prototype.stat as (...args: unknown[]) => Promise<unknown>;
  vi.spyOn(prototype, 'stat').mockImplementation(function (this: FileHandle, ...args: unknown[]) {
    inspected.push(this);
    return stat.apply(this, args);
  } as never);
  return inspected;
}

/** Run `onCall` before each call of a descriptor method; a throw from it becomes that call's failure. */
function beforeHandleCall(
  prototype: FileHandle,
  method: 'read' | 'write',
  onCall: (call: number) => Promise<void>,
): void {
  const original = prototype[method] as (...args: unknown[]) => Promise<unknown>;
  let calls = 0;
  vi.spyOn(prototype, method).mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
    calls += 1;
    await onCall(calls);
    return original.apply(this, args);
  } as never);
}

const ENTRY = (id: string) => ({
  id,
  attemptId: 'attempt-1',
  workOrderId: 'wo-1',
  action: 'dispatch',
  baseCommit: 'abc123',
  recordedAtIso: '2026-10-25T00:00:00.000Z',
  status: 'intent-recorded',
  sessionId: null,
  detail: null,
});

async function seedSegmentedJournal(dir: string): Promise<void> {
  await fs.writeFile(path.join(dir, 'journal.json'), `${JSON.stringify([ENTRY('e1'), ENTRY('e2')])}\n`, 'utf8');
  const migrated = await migrateJournalToSegments(dir, { nowIso: NOW_ISO });
  if (migrated.status !== 'migrated') {
    throw new Error('fixture migration did not migrate');
  }
  await fs.appendFile(path.join(dir, 'journal', 'active-1.jsonl'), `${JSON.stringify(ENTRY('e3'))}\n`, 'utf8');
}

async function hashTree(root: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const item of await fs.readdir(current, { withFileTypes: true })) {
      const target = path.join(current, item.name);
      if (item.isDirectory()) {
        hashes.set(`${prefix}${item.name}/`, '');
        await walk(target, `${prefix}${item.name}/`);
      } else {
        hashes.set(`${prefix}${item.name}`, createHash('sha256').update(await fs.readFile(target)).digest('hex'));
      }
    }
  };
  await walk(root, '');
  return hashes;
}

/** Content hash of every file directly inside a journal directory, by name. */
function journalFiles(directory: string): Map<string, string> {
  return new Map(
    readdirSync(directory).map((name) => [
      name,
      createHash('sha256').update(readFileSync(path.join(directory, name))).digest('hex'),
    ]),
  );
}

/** Scratch directories of the dry-run currently present under the (private) temp directory. */
function dryRunScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-v2-conductor-dry-run-'));
}

describe('conductor run --dry-run copies state stores safely', { timeout: 30_000 }, () => {
  const savedTmpdir = process.env.TMPDIR;
  let privateTmp = '';
  let dir = '';
  beforeEach(() => {
    privateTmp = mkdtempSync(path.join(tmpdir(), 'fleet-v2-dry-run-journal-scope-'));
    process.env.TMPDIR = privateTmp;
    dir = mkdtempSync(path.join(privateTmp, 'state-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = savedTmpdir;
    }
    rmSync(privateTmp, { recursive: true, force: true });
  });

  it('copies journal/ into the scratch directory, exits 0, and leaves the real state hashes unchanged', async () => {
    await seedSegmentedJournal(dir);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const before = await hashTree(dir);
    const expected = journalFiles(path.join(dir, 'journal'));
    const scratchBefore = dryRunScratchDirs();
    let scratchJournal = new Map<string, string>();
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const [scratch] = dryRunScratchDirs();
      scratchJournal = journalFiles(path.join(tmpdir(), scratch!, 'journal'));
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect([...expected.keys()].sort()).toEqual([
      'MANIFEST.json',
      'active-1.jsonl',
      'sealed-1.idx.json',
      'sealed-1.jsonl',
    ]);
    expect(scratchJournal).toEqual(expected);
    expect(await hashTree(dir)).toEqual(before);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('exits 0 on a legacy state directory without journal/, copying no journal directory', async () => {
    await fs.writeFile(path.join(dir, 'journal.json'), `${JSON.stringify([ENTRY('e1')])}\n`, 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let scratchEntries: string[] = [];
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const [scratch] = dryRunScratchDirs();
      scratchEntries = readdirSync(path.join(tmpdir(), scratch!));
    });
    expect(result.code).toBe(0);
    expect(scratchEntries).toContain('journal.json');
    expect(scratchEntries).not.toContain('journal');
  });

  it('refuses a symlinked journal/ with exit 1, a fixed message naming no path, and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    const elsewhere = path.join(privateTmp, 'elsewhere');
    await fs.rename(path.join(dir, 'journal'), elsewhere);
    await fs.symlink(elsewhere, path.join(dir, 'journal'));
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const before = await hashTree(elsewhere);
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
    expect(await hashTree(elsewhere)).toEqual(before);
  });

  it('refuses a symlinked file inside journal/ with exit 1 and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    const outside = path.join(privateTmp, 'outside-active.jsonl');
    await fs.writeFile(outside, '', 'utf8');
    await fs.rm(path.join(dir, 'journal', 'active-1.jsonl'));
    await fs.symlink(outside, path.join(dir, 'journal', 'active-1.jsonl'));
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses a directory inside journal/ with exit 1 and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    await fs.mkdir(path.join(dir, 'journal', 'nested'));
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses an entry swapped for a symlink after inspection, with exit 1 and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    const outside = path.join(privateTmp, 'outside-swapped.jsonl');
    await fs.writeFile(outside, 'outside bytes\n', 'utf8');
    const journalDir = path.join(dir, 'journal');
    // The copy loop walks readdir order, so the swap of the entry after this
    // one lands exactly between that entry's inspection and its own copy.
    const names = readdirSync(journalDir);
    expect(names.length).toBeGreaterThan(1);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      beforeJournalEntryCopy: async (name) => {
        const next = names[names.indexOf(name) + 1];
        if (next !== undefined) {
          await fs.rm(path.join(journalDir, next));
          await fs.symlink(outside, path.join(journalDir, next));
        }
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses a journal/ directory swapped for a symlink during the copy, with exit 1 and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    const outside = path.join(privateTmp, 'outside-journal');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'sealed-1.jsonl'), 'stolen bytes\n', 'utf8');
    const journalDir = path.join(dir, 'journal');
    let swapped = false;
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      beforeJournalEntryCopy: async () => {
        if (!swapped) {
          swapped = true;
          await fs.rm(journalDir, { recursive: true });
          await fs.symlink(outside, journalDir);
        }
      },
    });
    expect(swapped).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses when copying a journal/ file fails with exit 1 and no scratch directory left', async () => {
    await seedSegmentedJournal(dir);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      beforeJournalEntryCopy: async () => {
        throw Object.assign(new Error('example journal copy failure'), { code: 'ENOENT' });
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses a journal/ replaced by a symlink to the same directory during the copy, with exit 1', async () => {
    await seedSegmentedJournal(dir);
    const journalDir = path.join(dir, 'journal');
    const moved = path.join(privateTmp, 'moved-journal');
    let swapped = false;
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      beforeJournalEntryCopy: async () => {
        if (!swapped) {
          swapped = true;
          await fs.rename(journalDir, moved);
          await fs.symlink(moved, journalDir);
        }
      },
    });
    expect(swapped).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('copies the bytes of the opened entry when its path is replaced after inspection', async () => {
    await seedSegmentedJournal(dir);
    const journalDir = path.join(dir, 'journal');
    const original = journalFiles(journalDir);
    const replacement = path.join(privateTmp, 'replacement');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let replaced: string | null = null;
    let copiedHash: string | undefined;
    const result = await runDryRun(
      runtime,
      {
        stateDir: dir,
        sleep: async () => undefined,
        beforeJournalEntryCopy: async (name) => {
          if (replaced === null) {
            replaced = name;
            await fs.writeFile(replacement, 'different bytes\n', 'utf8');
            await fs.rename(replacement, path.join(journalDir, name));
          }
        },
      },
      () => {
        const [scratch] = dryRunScratchDirs();
        copiedHash = journalFiles(path.join(tmpdir(), scratch!, 'journal')).get(replaced!);
      },
    );
    expect(result.code).toBe(0);
    expect(replaced).not.toBeNull();
    expect(journalFiles(journalDir).get(replaced!)).not.toBe(original.get(replaced!));
    expect(copiedHash).toBe(original.get(replaced!));
  });

  it('refuses a symlinked store file', async () => {
    const storePath = path.join(dir, 'attempts.json');
    const existingTarget = path.join(privateTmp, 'outside-attempts.json');
    await fs.writeFile(existingTarget, '[]\n', 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

    for (const target of [existingTarget, path.join(privateTmp, 'missing-attempts.json')]) {
      await fs.symlink(target, storePath);
      const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
      expect(result.stderr).not.toContain(dir);
      expect((await fs.lstat(storePath)).isSymbolicLink()).toBe(true);
      expect(dryRunScratchDirs()).toEqual([]);
      await fs.unlink(storePath);
    }
    expect(await fs.readFile(existingTarget, 'utf8')).toBe('[]\n');
  });

  // A copy that blocks on the FIFO never settles, so the suite's timeout is what fails it.
  it('refuses a non-regular store file without hanging', async () => {
    const storePath = path.join(dir, 'attempts.json');
    const inspected = trackInspectedHandles(await fileHandlePrototype(dir));
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

    for (const create of [() => fs.mkdir(storePath), async () => execFileSync('mkfifo', [storePath])]) {
      await create();
      const kind = (await fs.lstat(storePath)).mode;
      const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
      expect(result.stderr).not.toContain(dir);
      expect((await fs.lstat(storePath)).mode).toBe(kind);
      expect(dryRunScratchDirs()).toEqual([]);
      expect(inspected.splice(0).map((handle) => handle.fd)).toEqual([-1]);
      await fs.rm(storePath, { recursive: true });
    }
  });

  it('still skips a missing store file', async () => {
    await fs.writeFile(path.join(dir, 'work-orders.json'), '[]\n', 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let scratchEntries: string[] = [];
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const [scratch] = dryRunScratchDirs();
      scratchEntries = readdirSync(path.join(tmpdir(), scratch!));
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(scratchEntries).toContain('work-orders.json');
    expect(scratchEntries).not.toContain('attempts.json');
  });

  /** Dry-run with `reservations.json`, a store the pass never rewrites, and return its scratch bytes. */
  async function copiedReservations(): Promise<{ code: number; stderr: string; copied: Buffer | undefined }> {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let copied: Buffer | undefined;
    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const [scratch] = dryRunScratchDirs();
      copied = readFileSync(path.join(tmpdir(), scratch!, 'reservations.json'));
    });
    return { code: result.code, stderr: result.stderr, copied };
  }

  it('copies a store file larger than one chunk byte for byte, closes both descriptors and leaves the live files unchanged', async () => {
    const live = Buffer.from(largeStoreText(), 'utf8');
    expect(live.length).toBeGreaterThan(3 * 65_536);
    await fs.writeFile(path.join(dir, 'reservations.json'), live);
    const before = await hashTree(dir);
    const prototype = await fileHandlePrototype(dir);
    const tracked = trackStreamedHandles(prototype);
    let largestRead = 0;
    const read = prototype.read as (...args: unknown[]) => Promise<{ bytesRead: number }>;
    vi.spyOn(prototype, 'read').mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
      const outcome = await read.apply(this, args);
      largestRead = Math.max(largestRead, outcome.bytesRead);
      return outcome;
    } as never);

    const result = await copiedReservations();

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.copied?.equals(live)).toBe(true);
    expect(largestRead).toBeGreaterThan(0);
    expect(largestRead).toBeLessThan(live.length);
    expect(tracked.sources.map((handle) => handle.fd)).toEqual([-1]);
    expect(tracked.destinations.map((handle) => handle.fd)).toEqual([-1]);
    expect(await hashTree(dir)).toEqual(before);
  });

  it('copies every byte when the descriptor accepts only part of each write', async () => {
    const live = Buffer.from(largeStoreText(), 'utf8');
    await fs.writeFile(path.join(dir, 'reservations.json'), live);
    const prototype = await fileHandlePrototype(dir);
    const write = prototype.write as (...args: unknown[]) => Promise<unknown>;
    let shortened = 0;
    vi.spyOn(prototype, 'write').mockImplementation(function (
      this: FileHandle,
      data: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ) {
      const accepted = Math.min(length, 40_000);
      shortened += accepted < length ? 1 : 0;
      return write.call(this, data, offset, accepted, position);
    } as never);

    const result = await copiedReservations();

    expect(result.code).toBe(0);
    expect(shortened).toBeGreaterThan(0);
    expect(result.copied?.equals(live)).toBe(true);
  });

  it('copies an empty store file as an empty file', async () => {
    await fs.writeFile(path.join(dir, 'reservations.json'), '');
    const result = await copiedReservations();
    expect(result.code).toBe(0);
    expect(result.copied?.length).toBe(0);
  });

  it('leaves out bytes appended to a store file after it was inspected', async () => {
    const live = Buffer.from(largeStoreText(), 'utf8');
    const storePath = path.join(dir, 'reservations.json');
    await fs.writeFile(storePath, live);
    beforeHandleCall(await fileHandlePrototype(dir), 'read', async (call) => {
      if (call === 1) {
        await fs.appendFile(storePath, 'appended after the inspection\n');
      }
    });

    const result = await copiedReservations();

    expect((await fs.stat(storePath)).size).toBeGreaterThan(live.length);
    expect(result.code).toBe(0);
    expect(result.copied?.equals(live)).toBe(true);
  });

  // ENOENT is the code a missing source is skipped for: raised midway, it must refuse all the same.
  it.each([
    ['read', 'EIO'],
    ['read', 'ENOENT'],
    ['write', 'ENOSPC'],
    ['write', 'ENOENT'],
  ] as const)(
    'refuses when a %s fails midway with %s, closing both descriptors and leaving no partial copy',
    async (method, code) => {
      await fs.writeFile(path.join(dir, 'reservations.json'), largeStoreText(), 'utf8');
      const before = await hashTree(dir);
      const prototype = await fileHandlePrototype(dir);
      const tracked = trackStreamedHandles(prototype);
      let partialBytes = 0;
      beforeHandleCall(prototype, method, async (call) => {
        if (call === 3) {
          const [scratch] = dryRunScratchDirs();
          partialBytes = readFileSync(path.join(tmpdir(), scratch!, 'reservations.json')).length;
          throw Object.assign(new Error('example descriptor failure'), { code });
        }
      });
      const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

      const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

      expect(partialBytes).toBeGreaterThan(0);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
      expect(result.stderr).not.toContain(dir);
      expect(tracked.sources.map((handle) => handle.fd)).toEqual([-1]);
      expect(tracked.destinations.map((handle) => handle.fd)).toEqual([-1]);
      expect(dryRunScratchDirs()).toEqual([]);
      expect(await hashTree(dir)).toEqual(before);
    },
  );

  it('refuses when the scratch destination file already exists', async () => {
    await fs.writeFile(path.join(dir, 'reservations.json'), largeStoreText(), 'utf8');
    const before = await hashTree(dir);
    const prototype = await fileHandlePrototype(dir);
    const tracked = trackStreamedHandles(prototype);
    // The first inspected descriptor is the store's source: before the copy's
    // exclusive open runs, a file already sits at the scratch destination.
    const inspected: FileHandle[] = [];
    let precreated = false;
    const stat = prototype.stat as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(prototype, 'stat').mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
      inspected.push(this);
      if (!precreated) {
        precreated = true;
        const [scratch] = dryRunScratchDirs();
        writeFileSync(path.join(tmpdir(), scratch!, 'reservations.json'), 'seed\n');
      }
      return stat.apply(this, args);
    } as never);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(precreated).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(tracked.destinations).toEqual([]);
    expect(inspected.map((handle) => handle.fd)).toEqual([-1]);
    expect(dryRunScratchDirs()).toEqual([]);
    expect(await hashTree(dir)).toEqual(before);
  });

  it('refuses when a store file shrinks below its inspected size during the copy', async () => {
    const storePath = path.join(dir, 'reservations.json');
    await fs.writeFile(storePath, largeStoreText(), 'utf8');
    const prototype = await fileHandlePrototype(dir);
    const tracked = trackStreamedHandles(prototype);
    // The shrink lands on the store's own first read, after the copy has
    // inspected its size: the stream ends cleanly at the early end of file,
    // so only the copied byte count can catch it — and the shrunken text is
    // valid JSON, so the store reader would never refuse it either.
    beforeHandleCall(prototype, 'read', async (call) => {
      if (call === 1) {
        await fs.writeFile(storePath, '[]\n', 'utf8');
      }
    });
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(tracked.sources.map((handle) => handle.fd)).toEqual([-1]);
    expect(tracked.destinations.map((handle) => handle.fd)).toEqual([-1]);
    expect(dryRunScratchDirs()).toEqual([]);
  });

  it.each([
    ['text that does not parse', '{"half":', 'not valid JSON'],
    ['a missing field', '[{}]', 'record 0 failed validation'],
    ['a null', 'null', 'expects a record list'],
    ['a wrong type', '"text"', 'expects a record list'],
    ['an unknown key', '[{"unexpected":1}]', 'record 0 failed validation'],
    ['reserved keys', '[{"__proto__":{},"constructor":{},"prototype":{}}]', 'record 0 failed validation'],
    ['an array-like object', '{"0":{},"length":1}', 'expects a record list'],
  ])('copies %s unparsed and leaves the refusal to the store reader', async (_label, text, reason) => {
    const storePath = path.join(dir, 'lane-runs.json');
    await fs.writeFile(storePath, text, 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`lane-runs.json is unreadable (${reason})`);
    expect(result.stderr).not.toContain(COPY_REFUSED);
    expect(await fs.readFile(storePath, 'utf8')).toBe(text);
    expect(dryRunScratchDirs()).toEqual([]);
  });
});
