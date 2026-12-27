/**
 * `conductor run --dry-run` and the segmented journal: the scratch copy carries `journal/` beside the
 * sentinel `journal.json`, a legacy state directory without `journal/` still dry-runs, and a symlinked
 * or non-regular `journal/` entry refuses with exit 1, a fixed message and no scratch directory left.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrateJournalToSegments, STORE_FILE_MAX_BYTES } from '@fleet/work-execution';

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

/** The dry-run must finish promptly even when a FIFO stands in for a state store. */
async function runDryRunWithinTwoSeconds(
  runtime: FleetCliRuntime,
  cliOptions: Omit<ConductorCliOptions, 'now'>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('the dry-run did not finish within two seconds')), 2_000);
  });
  try {
    return await Promise.race([runDryRun(runtime, cliOptions), deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
    const missingTarget = path.join(privateTmp, 'missing-attempts.json');
    await fs.symlink(missingTarget, storePath);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stderr.split('\n')[0]).toBe('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect((await fs.lstat(storePath)).isSymbolicLink()).toBe(true);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses a non-regular store file without hanging', async () => {
    const storePath = path.join(dir, 'attempts.json');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();

    await fs.mkdir(storePath);
    const directoryResult = await runDryRunWithinTwoSeconds(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
    });
    expect(directoryResult.code).toBe(1);
    expect(directoryResult.stderr.split('\n')[0]).toBe('conductor run --dry-run could not copy the state stores');
    expect(directoryResult.stderr).not.toContain(dir);
    expect((await fs.lstat(storePath)).isDirectory()).toBe(true);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);

    await fs.rm(storePath, { recursive: true });
    execFileSync('mkfifo', [storePath]);
    const fifoResult = await runDryRunWithinTwoSeconds(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
    });
    expect(fifoResult.code).toBe(1);
    expect(fifoResult.stderr.split('\n')[0]).toBe('conductor run --dry-run could not copy the state stores');
    expect(fifoResult.stderr).not.toContain(dir);
    expect((await fs.lstat(storePath)).isFIFO()).toBe(true);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('refuses an oversized store file without buffering it', async () => {
    const storePath = path.join(dir, 'attempts.json');
    await fs.writeFile(storePath, '');
    await fs.truncate(storePath, STORE_FILE_MAX_BYTES + 1);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRunWithinTwoSeconds(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
    });

    expect(result.code).toBe(1);
    expect(result.stderr.split('\n')[0]).toBe('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect((await fs.lstat(storePath)).isFile()).toBe(true);
    expect((await fs.stat(storePath)).size).toBe(STORE_FILE_MAX_BYTES + 1);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('still skips a missing store file', async () => {
    await fs.writeFile(path.join(dir, 'work-orders.json'), '[]\n', 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let scratchEntries: string[] = [];
    let copiedBytes: string | undefined;

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const [scratch] = dryRunScratchDirs();
      if (scratch !== undefined) {
        const scratchPath = path.join(tmpdir(), scratch);
        scratchEntries = readdirSync(scratchPath);
        copiedBytes = readFileSync(path.join(scratchPath, 'work-orders.json'), 'utf8');
      }
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(scratchEntries).toContain('work-orders.json');
    expect(scratchEntries).not.toContain('attempts.json');
    expect(copiedBytes).toBe('[]\n');
  });
});
