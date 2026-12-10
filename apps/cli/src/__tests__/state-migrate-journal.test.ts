/**
 * `fleet-v2 state migrate-journal` and its interaction with `state check` and `state compact`: the
 * legacy-to-segmented migration and its rollback through the CLI, usage errors, the refusals that
 * change nothing (a live driver lease, a declined confirmation, the migration's own refusals), and
 * a segmented journal that `state compact` refuses. Refusal output never names a path.
 */

import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter, migrateJournalToSegments } from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';

const NOW_ISO = '2026-12-09T10:20:30.400Z';

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'fleet-state-migrate-journal-'));
  createdDirs.push(directory);
  return directory;
}

function mockIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    stdout,
    stderr,
  };
}

const ENTRY = (id: string, attemptId = 'attempt-1') => ({
  id,
  attemptId,
  workOrderId: 'wo-1',
  action: 'dispatch',
  baseCommit: 'abc123',
  recordedAtIso: '2026-10-25T00:00:00.000Z',
  status: 'intent-recorded',
  sessionId: null,
  detail: null,
});

async function seedLegacyJournal(dir: string, count = 3): Promise<void> {
  const entries = Array.from({ length: count }, (_, index) => ENTRY(`e${index + 1}`));
  await fs.writeFile(path.join(dir, 'journal.json'), `${JSON.stringify(entries)}\n`, 'utf8');
}

/** A segmented journal of three entries; `activeLines` are appended raw to the active segment. */
async function seedSegmentedJournal(dir: string, activeLines: readonly string[] = []): Promise<void> {
  await seedLegacyJournal(dir);
  const migrated = await migrateJournalToSegments(dir, { nowIso: NOW_ISO });
  if (migrated.status !== 'migrated') {
    throw new Error('fixture migration did not migrate');
  }
  if (activeLines.length > 0) {
    await fs.appendFile(path.join(dir, 'journal', 'active-1.jsonl'), activeLines.map((line) => `${line}\n`).join(''), 'utf8');
  }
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

async function run(
  dir: string | null,
  argv: readonly string[],
  confirm?: (question: string) => Promise<boolean>,
): Promise<{ code: number; out: string; err: string }> {
  const { io, stdout, stderr } = mockIo();
  const stateArgs = dir === null ? [] : ['--state-dir', dir];
  const code = await runCli(
    [...stateArgs, 'state', ...argv],
    io,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    confirm === undefined ? {} : { confirm },
  );
  return { code, out: stdout.join(''), err: stderr.join('') };
}

async function seedLiveDriverLease(dir: string): Promise<void> {
  await new ConductorDriverLeaseAdapter({ stateDir: dir }).acquire({
    holderId: 'driver-other',
    observedFence: 0,
    leaseUntilIso: '2099-01-01T00:05:00.000Z',
    nowIso: '2099-01-01T00:00:00.000Z',
  });
}

describe('fleet-v2 state migrate-journal', { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.stubEnv('FLEET_STATE_DIR', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('migrates a legacy journal with --yes, and a following state check reports the migrated entry count', async () => {
    const dir = makeTempDir();
    await seedLegacyJournal(dir, 3);
    const migrated = await run(dir, ['migrate-journal', '--yes']);
    expect(migrated.code).toBe(0);
    expect(migrated.out).toContain('migrated journal to segments: 3 entries');
    expect(migrated.out).toContain('legacy journal kept as journal.json.pre-jsonl-');
    expect(migrated.out).not.toContain(dir);
    expect(migrated.err).toBe('');
    const check = await run(dir, ['check']);
    expect(check.code).toBe(0);
    expect(check.out).toContain('journal.json: ok (3 records');
  });

  it('asks the migration question without --yes and migrates when the operator confirms', async () => {
    const dir = makeTempDir();
    await seedLegacyJournal(dir, 2);
    const questions: string[] = [];
    const result = await run(dir, ['migrate-journal'], async (question) => {
      questions.push(question);
      return true;
    });
    expect(result.code).toBe(0);
    expect(questions).toEqual(['migrate journal.json to the segmented journal layout? [y/N]']);
    expect(result.out).toContain('migrated journal to segments: 2 entries');
  });

  it('rolls a segmented journal back to journal.json with --rollback --yes, keeping appends made after the migration', async () => {
    const dir = makeTempDir();
    await seedSegmentedJournal(dir, [JSON.stringify(ENTRY('e4', 'attempt-2'))]);
    const result = await run(dir, ['migrate-journal', '--rollback', '--yes']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('rolled back journal: 4 entries, 2 attempts');
    expect(result.out).not.toContain(dir);
    const restored = JSON.parse(await fs.readFile(path.join(dir, 'journal.json'), 'utf8')) as { id: string }[];
    expect(restored.map((record) => record.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    await expect(fs.lstat(path.join(dir, 'journal'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['a missing --state-dir', null, ['migrate-journal', '--yes'], 'needs a state directory'],
    ['an unknown flag', 'dir', ['migrate-journal', '--force', '--yes'], 'Unknown state migrate-journal option: --force'],
    ['an extra positional argument', 'dir', ['migrate-journal', 'extra', '--yes'], 'Unexpected state migrate-journal argument'],
  ])('exits 2 for %s', async (_label, stateDirKind, argv, message) => {
    const dir = makeTempDir();
    await seedLegacyJournal(dir);
    const before = await hashTree(dir);
    const result = await run(stateDirKind === null ? null : dir, argv);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(result.out).toBe('');
    expect(await hashTree(dir)).toEqual(before);
  });

  it('refuses with driver-live while the conductor driver lease is live, even with --yes, and changes nothing', async () => {
    const dir = makeTempDir();
    await seedLegacyJournal(dir);
    await seedLiveDriverLease(dir);
    const before = await hashTree(dir);
    const result = await run(dir, ['migrate-journal', '--yes']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('state migrate-journal refused: driver-live');
    expect(result.out).toContain('nothing changed');
    expect(result.err).not.toContain(dir);
    expect(await hashTree(dir)).toEqual(before);
  });

  it('prints nothing changed and exits 1 when the confirmation is declined, changing no state', async () => {
    const dir = makeTempDir();
    await seedLegacyJournal(dir);
    const before = await hashTree(dir);
    const result = await run(dir, ['migrate-journal'], async () => false);
    expect(result.code).toBe(1);
    expect(result.out).toBe('nothing changed\n');
    expect(result.err).toBe('');
    expect(await hashTree(dir)).toEqual(before);
  });

  it.each([
    ['already-segmented', 'migrate', (dir: string) => seedSegmentedJournal(dir)],
    ['not-segmented', 'rollback', (dir: string) => seedLegacyJournal(dir)],
    [
      'partial-journal-dir',
      'migrate',
      async (dir: string) => {
        await seedLegacyJournal(dir);
        await fs.mkdir(path.join(dir, 'journal'));
      },
    ],
  ])('refuses %s with exit 1, naming no path, and changes nothing', async (reason, direction, seed) => {
    const dir = makeTempDir();
    await seed(dir);
    const before = await hashTree(dir);
    const argv = direction === 'rollback' ? ['migrate-journal', '--rollback', '--yes'] : ['migrate-journal', '--yes'];
    const result = await run(dir, argv);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`state migrate-journal refused: ${reason}`);
    expect(result.out).toContain('nothing changed');
    expect(result.err).not.toContain(dir);
    expect(result.out).not.toContain(dir);
    expect(await hashTree(dir)).toEqual(before);
  });

  it('refuses state compact on a segmented journal with exit 1, changing neither journal/ nor journal.json', async () => {
    const dir = makeTempDir();
    await seedSegmentedJournal(dir);
    const before = await hashTree(dir);
    const result = await run(dir, ['compact', '--yes']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('state compact refused: journal is segmented');
    expect(result.out).toContain('nothing changed');
    expect(result.err).not.toContain(dir);
    expect(await hashTree(dir)).toEqual(before);
  });
});
