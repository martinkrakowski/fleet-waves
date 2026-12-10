/**
 * `conductor run --dry-run` and the segmented journal: the scratch copy carries `journal/` beside the
 * sentinel `journal.json`, a legacy state directory without `journal/` still dry-runs, and a symlinked
 * or non-regular `journal/` entry refuses with exit 1, a fixed message and no scratch directory left.
 */

import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copyFile as fsCopyFile } from 'node:fs/promises';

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
): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = captureIo();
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
  return { code, stdout: io.outLines.join(''), stderr: io.errLines.join('') };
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

/** Scratch directories of the dry-run currently present under the (private) temp directory. */
function dryRunScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-v2-conductor-dry-run-'));
}

describe('conductor run --dry-run copies the segmented journal', { timeout: 30_000 }, () => {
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
    const scratchBefore = dryRunScratchDirs();
    const copied: string[] = [];
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      copyFile: async (source, destination) => {
        copied.push(destination);
        await fsCopyFile(source, destination);
      },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    for (const name of ['MANIFEST.json', 'sealed-1.jsonl', 'sealed-1.idx.json', 'active-1.jsonl']) {
      expect(copied.some((destination) => destination.endsWith(path.join('journal', name)))).toBe(true);
    }
    expect(copied.some((destination) => path.basename(destination) === 'journal.json')).toBe(true);
    expect(await hashTree(dir)).toEqual(before);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('exits 0 on a legacy state directory without journal/, copying no journal directory', async () => {
    await fs.writeFile(path.join(dir, 'journal.json'), `${JSON.stringify([ENTRY('e1')])}\n`, 'utf8');
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    const copied: string[] = [];
    const result = await runDryRun(runtime, {
      stateDir: dir,
      sleep: async () => undefined,
      copyFile: async (source, destination) => {
        copied.push(destination);
        await fsCopyFile(source, destination);
      },
    });
    expect(result.code).toBe(0);
    expect(copied.some((destination) => path.basename(destination) === 'journal.json')).toBe(true);
    expect(copied.filter((destination) => path.basename(path.dirname(destination)) === 'journal')).toEqual([]);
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
      copyFile: async (source, destination) => {
        if (path.basename(path.dirname(destination)) === 'journal') {
          const next = names[names.indexOf(path.basename(source)) + 1];
          if (next !== undefined) {
            await fs.rm(path.join(journalDir, next));
            await fs.symlink(outside, path.join(journalDir, next));
          }
        }
        await fsCopyFile(source, destination);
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
      copyFile: async (source, destination) => {
        if (!swapped && path.basename(path.dirname(destination)) === 'journal') {
          swapped = true;
          await fs.rm(journalDir, { recursive: true });
          await fs.symlink(outside, journalDir);
        }
        await fsCopyFile(source, destination);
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
      copyFile: async (source, destination) => {
        if (path.basename(path.dirname(destination)) === 'journal') {
          throw Object.assign(new Error('example journal copy failure'), { code: 'EACCES' });
        }
        await fsCopyFile(source, destination);
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('conductor run --dry-run could not copy the state stores');
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });
});
