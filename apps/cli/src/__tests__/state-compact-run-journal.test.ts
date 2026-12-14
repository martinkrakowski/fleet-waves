/** `fleet-v2 state compact-run-journal` (CB4): folds the run journal's pending tail into its snapshot. */

import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LaneRunJournalAdapter } from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function io(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

function entry(n: number): Record<string, unknown> {
  return {
    version: 1,
    entryId: `0${String(n).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: 'run-01JB0000000000000000000001',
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

describe('state compact-run-journal', () => {
  it('folds a pending tail and then reports nothing pending', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-compact-run-journal-'));
    dirs.push(dir);
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
    await adapter.append(entry(1) as never);
    await adapter.append(entry(2) as never);
    await expect(fs.stat(path.join(dir, 'run-journal.json.tail'))).resolves.toBeTruthy();
    const first = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-run-journal'], first.io)).toBe(0);
    expect(first.out.join('')).toContain('folded 2 pending entries');
    await expect(fs.stat(path.join(dir, 'run-journal.json.tail'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8'))).toHaveLength(2);
    const second = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-run-journal'], second.io)).toBe(0);
    expect(second.out.join('')).toContain('no pending tail');
  });

  it('rejects arguments and a missing state directory', async () => {
    const bad = io();
    expect(await runCli(['--state-dir', '/nonexistent-cb4', 'state', 'compact-run-journal', 'x'], bad.io)).toBe(2);
    vi.stubEnv('FLEET_STATE_DIR', '');
    const none = io();
    expect(await runCli(['state', 'compact-run-journal'], none.io)).toBe(2);
  });
});
