/**
 * STATUSCOST1b: the `FLEET_RUN_JOURNAL_READ_CACHE` switch does not change what
 * `conductor run --dry-run --once` prints. This pass does not read the run journal (the file below is
 * present but untouched), so this proves the switch is inert for the dry-run output; the cache's
 * own behaviour is covered by the adapter's read-cache tests. Excluded from the comparison, by name:
 * the `stateReads` counts and every duration or clock field.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetRunJournalReadCache } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import type { ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';
import { runCli } from '../index.js';

const NOW = '2026-10-27T10:00:00.000Z';

function entry(n: number): Record<string, unknown> {
  return {
    version: 1,
    entryId: `0${String(n).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: `run-01JB${String(n % 3).padStart(22, '0')}`,
    recordedAtIso: '2026-10-27T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'running',
    schemaVersion: 1,
  };
}

/** Drop the fields that legitimately differ between two runs: clocks, durations and read counts. */
function normalise(text: string): string {
  return text
    .replace(/"(stateReads|totalMs|durationMs|elapsedMs|startedAtIso|finishedAtIso|nowIso)":\s*(\[[^\]]*\]|"[^"]*"|[0-9.]+)/g, '"$1":0')
    .replace(/\b\d+(\.\d+)?ms\b/g, '0ms');
}

describe('conductor run --dry-run with the run-journal read cache switch', { timeout: 60_000 }, () => {
  const savedTmpdir = process.env.TMPDIR;
  let privateTmp = '';
  let dir = '';
  beforeEach(() => {
    resetRunJournalReadCache();
    privateTmp = mkdtempSync(path.join(tmpdir(), 'fleet-v2-dry-run-cache-'));
    process.env.TMPDIR = privateTmp;
    dir = mkdtempSync(path.join(privateTmp, 'state-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['FLEET_RUN_JOURNAL_READ_CACHE'];
    resetRunJournalReadCache();
    if (savedTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = savedTmpdir;
    }
    rmSync(privateTmp, { recursive: true, force: true });
  });

  async function dryRun(): Promise<{ code: number; stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
    const runtime = createFleetCliRuntime({
      stateDir: dir,
      runSubprocess: () => {
        throw new Error('the conductor must never dispatch a subprocess');
      },
    });
    const options: Omit<ConductorCliOptions, 'now'> = { stateDir: dir, sleep: async () => undefined };
    const code = await runCli(
      ['conductor', 'run', '--dry-run', '--once'],
      io,
      runtime,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { now: () => NOW, ...options },
    );
    return { code, stdout: out.join(''), stderr: err.join('') };
  }

  it('prints equal output whether the read-cache switch is on or off (the pass does not read the journal)', async () => {
    await fs.writeFile(
      path.join(dir, 'run-journal.json'),
      `${JSON.stringify(Array.from({ length: 12 }, (_unused, n) => entry(n + 1)), null, 2)}\n`,
      'utf8',
    );
    const on = await dryRun();
    resetRunJournalReadCache();
    process.env['FLEET_RUN_JOURNAL_READ_CACHE'] = '0';
    const off = await dryRun();
    expect([on.code, off.code]).toEqual([0, 0]);
    expect(normalise(on.stdout)).toEqual(normalise(off.stdout));
    expect(on.stderr).toEqual(off.stderr);
  });
});
