import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { KillallDrillRecordAdapter } from './KillallDrillRecordAdapter.adapter.js';

const TIME = '2026-11-01T10:00:00.000Z';

function passingRecord() {
  return {
    schemaVersion: 1 as const,
    passed: true,
    drilledAtIso: TIME,
    stopPathVersion: 'v1',
    scenariosPassed: ['partial-failure', 'late-start', 'two-clean-sweeps'] as const,
    failedScenario: null,
    reasonCode: null,
  };
}

async function createTempStateDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function removeTempDir(dir: string | undefined): Promise<void> {
  if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

describe('KillallDrillRecordAdapter', () => {
  let tempDir: string;
  let adapter: KillallDrillRecordAdapter;

  beforeEach(async () => {
    tempDir = await createTempStateDir('fleet-killall-drill-test-');
    adapter = new KillallDrillRecordAdapter({ stateDir: tempDir });
  });

  afterEach(async () => {
    await removeTempDir(tempDir);
  });

  it('a fresh state directory reads missing with no record', async () => {
    expect(await adapter.read()).toEqual({ status: 'missing' });
  });

  it('writes a passing record and reads it back present with every field', async () => {
    expect(await adapter.write(passingRecord())).toEqual({ outcome: 'written' });
    expect(await adapter.read()).toEqual({ status: 'present', record: passingRecord() });
  });

  it('writes exactly one record into killall-drill.json; a fresh adapter reads it back', async () => {
    await adapter.write(passingRecord());
    const raw = JSON.parse(await fs.readFile(path.join(tempDir, 'killall-drill.json'), 'utf8'));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toEqual(passingRecord());

    const reader = new KillallDrillRecordAdapter({ stateDir: tempDir });
    expect(await reader.read()).toEqual({ status: 'present', record: passingRecord() });
  });

  it('refuses an invalid record with invalid-record and stores nothing', async () => {
    expect(await adapter.write({ not: 'a drill record' } as never)).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.read()).toEqual({ status: 'missing' });
  });

  it('returns unreadable for a malformed drill record file without defaulting to drilled', async () => {
    await fs.writeFile(path.join(tempDir, 'killall-drill.json'), '{ not json', 'utf8');
    expect(await adapter.read()).toEqual({ status: 'unreadable' });
  });

  it('returns unreadable for a well-formed JSON file that is not a drill record', async () => {
    await fs.writeFile(path.join(tempDir, 'killall-drill.json'), '[{"schemaVersion": 9}]', 'utf8');
    expect(await adapter.read()).toEqual({ status: 'unreadable' });
  });

  it('refuses file names that collide with another store or are unsafe at construction', () => {
    for (const colliding of [
      'cutover.json',
      'cutover-journal.json',
      'relaunch-plans.json',
      'lane-plans.json',
      'merge-queue.json',
      'killall-halt.json',
      'killall-train-pause.json',
      'start-incomplete.json',
      'seat-tickets.json',
      'killall-drill',
    ]) {
      expect(
        () => new KillallDrillRecordAdapter({ stateDir: tempDir, fileName: colliding }),
      ).toThrow(/collides with another store/);
    }
    expect(() => new KillallDrillRecordAdapter({ stateDir: tempDir, fileName: 'killall-drill-alt.json' })).not.toThrow();
    expect(() => new KillallDrillRecordAdapter({ stateDir: tempDir, fileName: '../x' })).toThrow(
      /unsafe state file name/,
    );
  });

  it('returns unreadable, and never throws, when the drill record file cannot be read at all', async () => {
    // A directory where the record file belongs is a filesystem error (EISDIR)
    // that is neither of the helper's two unreadable-file errors; the read must
    // still return `unreadable` per the port contract.
    await fs.mkdir(path.join(tempDir, 'killall-drill.json'));
    await expect(adapter.read()).resolves.toEqual({ status: 'unreadable' });
  });

  it('stores in memory when no state directory is given and never touches the filesystem', async () => {
    const memory = new KillallDrillRecordAdapter();
    expect(await memory.read()).toEqual({ status: 'missing' });
    expect(await memory.write(passingRecord())).toEqual({ outcome: 'written' });
    expect(await memory.read()).toEqual({ status: 'present', record: passingRecord() });
  });
});
