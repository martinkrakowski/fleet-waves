/** The release swap's store hold (CB4, CB4b): both pending folds happen, inside both held locks. */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EvidenceAssessmentRepositoryAdapter } from '@fleet/evidence-and-acceptance';
import {
  AttemptRepositoryAdapter,
  inspectAttemptStoreMarker,
  LaneRunJournalAdapter,
  openStateDatabase,
  startAttemptShadow,
  switchAttemptStoreToDatabase,
  withFileLock,
} from '@fleet/work-execution';

import { foldStoresAroundSwap } from '../release.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function journalEntry(n: number): never {
  return {
    version: 1,
    entryId: `0${String(n).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: 'run-01JB0000000000000000000001',
    recordedAtIso: '2026-12-13T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'running',
    schemaVersion: 1,
  } as never;
}

function assessment(id: string, revision: number): never {
  return {
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: `head-${id}`,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision,
    updatedAtIso: '2026-12-13T10:00:00.000Z',
  } as never;
}

async function seeded(): Promise<{ dir: string; tail: string; delta: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-release-fold-'));
  dirs.push(dir);
  await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false }).saveAssessment(assessment('a-0', 1));
  const assessments = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true });
  await assessments.saveAssessment(assessment('a-1', 1));
  await assessments.saveAssessment(assessment('a-0', 2));
  const journal = new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
  await journal.append(journalEntry(1));
  await journal.append(journalEntry(2));
  const tail = path.join(dir, 'run-journal.json.tail');
  const delta = path.join(dir, 'assessments.json.delta');
  await expect(fs.stat(tail)).resolves.toBeTruthy();
  await expect(fs.stat(delta)).resolves.toBeTruthy();
  return { dir, tail, delta };
}

const gone = { code: 'ENOENT' };
const CAPABLE = 'a'.repeat(40);
const INCAPABLE = 'b'.repeat(40);
const HOLDER = `release-swap-${INCAPABLE}`;
const NOW = '2026-02-01T00:00:00.000Z';
const VALID_CAPABILITIES = '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}';

const attemptRecord = (id: string): never =>
  ({
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    worktreePath: '/w',
    baseCommit: 'abc',
    revision: 0,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  }) as never;

function holdContext(targetSha: string = INCAPABLE, leaseHolderId: string = HOLDER) {
  return { targetSha, leaseHolderId };
}

function releaseRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'fleet-release-root-'));
  dirs.push(root);
  return root;
}

function targetDir(root: string, sha: string): string {
  const build = path.join(root, sha);
  mkdirSync(path.join(build, 'apps', 'cli'), { recursive: true });
  return build;
}

function writeCapabilities(root: string, sha: string, text: string | Buffer): void {
  writeFileSync(path.join(targetDir(root, sha), 'apps', 'cli', 'state-capabilities.json'), text);
}

function writeLease(stateDir: string, holderId: string): void {
  const file = path.join(stateDir, 'conductor-driver-lease.json');
  writeFileSync(file, JSON.stringify([{ version: 1, holderId, fence: 1, leaseUntilIso: '2099-01-01T00:00:00.000Z' }]));
  chmodSync(file, 0o600);
}

async function switchedStateDir(holderId: string = HOLDER): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-release-switched-'));
  dirs.push(dir);
  const adapter = new AttemptRepositoryAdapter({ stateDir: dir });
  await adapter.saveAttempt(attemptRecord('a-1'));
  await adapter.saveAttempt(attemptRecord('a-2'));
  expect(await startAttemptShadow(dir)).toEqual({ ok: true, records: 2 });
  expect(await switchAttemptStoreToDatabase(dir, { nowIso: NOW })).toMatchObject({ ok: true });
  writeLease(dir, holderId);
  return dir;
}

function storeRowMode(stateDir: string): unknown {
  const handle = openStateDatabase({ filePath: path.join(stateDir, 'work-execution.db'), create: false });
  try {
    return handle.read((statements) =>
      statements.get("SELECT mode FROM store_state WHERE store = 'attempts'"),
    );
  } finally {
    handle.close();
  }
}

const attemptsText = (stateDir: string): string => readFileSync(path.join(stateDir, 'attempts.json'), 'utf8');
const backups = (stateDir: string): string[] => {
  try {
    return readdirSync(path.join(stateDir, 'backups'));
  } catch (error: unknown) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
};

describe('foldStoresAroundSwap', () => {
  it('folds both stores and runs the work with both locks held', async () => {
    const { dir, tail, delta } = await seeded();
    const root = releaseRoot();
    const seen: Record<string, unknown> = {};
    const result = await foldStoresAroundSwap(dir, root)(async () => {
      seen['tailGone'] = await fs.stat(tail).then(() => false, () => true);
      seen['deltaGone'] = await fs.stat(delta).then(() => false, () => true);
      // Inside the work no other writer can take either lock: this is what keeps a swap from being straddled.
      seen['journalLockHeld'] = await withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 150 }).then(
        () => false,
        () => true,
      );
      seen['assessmentsLockHeld'] = await withFileLock(path.join(dir, 'assessments.json.lock'), () => 'got', { timeoutMs: 150 }).then(
        () => false,
        () => true,
      );
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(seen).toEqual({ tailGone: true, deltaGone: true, journalLockHeld: true, assessmentsLockHeld: true });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8'))).toHaveLength(2);
    const snapshot = JSON.parse(await fs.readFile(path.join(dir, 'assessments.json'), 'utf8')) as { id: string; revision: number }[];
    expect(snapshot.map((r) => [r.id, r.revision])).toEqual([['a-0', 2], ['a-1', 1]]);
    // Both locks are released afterwards.
    await expect(withFileLock(path.join(dir, 'assessments.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
    await expect(withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
  });

  it('refuses without running the work when the assessments fold fails, and the run journal is still folded', async () => {
    const { dir, tail, delta } = await seeded();
    const lines = (await fs.readFile(delta, 'utf8')).split('\n');
    lines.splice(1, 0, 'not json');
    await fs.writeFile(delta, lines.join('\n'));
    let ran = false;
    const result = await foldStoresAroundSwap(dir, releaseRoot())(async () => {
      ran = true;
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
    await expect(fs.stat(tail)).rejects.toMatchObject(gone);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8'))).toHaveLength(2);
    expect(await fs.readFile(delta, 'utf8')).toBe(lines.join('\n'));
    await expect(withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
  });

  it('an error from the work itself propagates and is not reported as a failed fold', async () => {
    const { dir } = await seeded();
    await expect(
      foldStoresAroundSwap(dir, releaseRoot())(async () => {
        throw new Error('repoint failed');
      }, holdContext()),
    ).rejects.toThrow('repoint failed');
  });
});

describe('foldStoresAroundSwap with a moved attempt store', () => {
  it('leaves a state directory without a marker as it was', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-release-plain-'));
    dirs.push(dir);
    const original = '[{"schemaVersion":1,"id":"a-1"}]\n';
    await fs.writeFile(path.join(dir, 'attempts.json'), original);
    const root = releaseRoot();
    let ran = false;
    const result = await foldStoresAroundSwap(dir, root)(async () => {
      ran = true;
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(ran).toBe(true);
    expect(attemptsText(dir)).toBe(original);
    expect(backups(dir)).toEqual([]);
    expect(await inspectAttemptStoreMarker(dir)).toEqual({ kind: 'none' });
  });

  it('keeps the database for a target that lists the store and its schema', async () => {
    const stateDir = await switchedStateDir();
    const root = releaseRoot();
    writeCapabilities(root, CAPABLE, VALID_CAPABILITIES);
    const markerBefore = attemptsText(stateDir);
    let seenDuringWork: unknown;
    const result = await foldStoresAroundSwap(stateDir, root)(async () => {
      seenDuringWork = await inspectAttemptStoreMarker(stateDir);
      return 'swapped';
    }, holdContext(CAPABLE));
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(seenDuringWork).toMatchObject({ kind: 'marker' });
    expect(attemptsText(stateDir)).toBe(markerBefore);
    expect(storeRowMode(stateDir)).toEqual({ mode: 'database' });
    expect(backups(stateDir)).toHaveLength(1);
  });

  it('switches back before the repoint for a target without a readable capability file', async () => {
    const invalidCapabilities: readonly (readonly [string, string | Buffer | null])[] = [
      ['missing file', null],
      ['malformed json', 'not json'],
      ['empty file', ''],
      ['wrong version', '{"version":2,"databaseStores":["attempts"],"schema":{"work-execution.db":1}}'],
      ['missing field', '{"version":1,"databaseStores":["attempts"]}'],
      ['null field', '{"version":1,"databaseStores":["attempts"],"schema":null}'],
      ['wrong type', '{"version":1,"databaseStores":"attempts","schema":{"work-execution.db":1}}'],
      ['unknown key', '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"extra":1}'],
      ['unknown schema key', '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1,"x":1}}'],
      ['reserved key', '{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1},"__proto__":1}'],
      ['array-like object', '{"0":{"version":1,"databaseStores":["attempts"],"schema":{"work-execution.db":1}},"length":1}'],
      ['list instead of object', '[]'],
      ['duplicate key', VALID_CAPABILITIES.replace('"version":1', '"version":1,"version":1')],
      ['over the byte limit', Buffer.concat([Buffer.from(VALID_CAPABILITIES), Buffer.alloc(4097, 32)])],
    ];
    for (const [label, content] of invalidCapabilities) {
      const stateDir = await switchedStateDir();
      const root = releaseRoot();
      if (content !== null) writeCapabilities(root, INCAPABLE, content);
      let seenDuringWork: unknown;
      const result = await foldStoresAroundSwap(stateDir, root)(async () => {
        seenDuringWork = await inspectAttemptStoreMarker(stateDir);
        return 'swapped';
      }, holdContext());
      expect(result, label).toEqual({ ok: true, value: 'swapped' });
      expect(seenDuringWork, label).toEqual({ kind: 'none' });
      expect(storeRowMode(stateDir), label).toEqual({ mode: 'shadow' });
      expect((JSON.parse(attemptsText(stateDir)) as { id: string }[]).map((entry) => entry.id).sort(), label).toEqual([
        'a-1',
        'a-2',
      ]);
      expect(backups(stateDir), label).toHaveLength(1);
    }

    // A link at the capability file's path is likewise not a readable capability file.
    const stateDir = await switchedStateDir();
    const root = releaseRoot();
    const target = targetDir(root, INCAPABLE);
    symlinkSync('nowhere', path.join(target, 'apps', 'cli', 'state-capabilities.json'));
    const result = await foldStoresAroundSwap(stateDir, root)(async () => 'swapped', holdContext());
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(storeRowMode(stateDir)).toEqual({ mode: 'shadow' });
  });

  it('refuses and keeps the current build when the backup fails', async () => {
    const stateDir = await switchedStateDir();
    rmSync(path.join(stateDir, 'work-execution.db'));
    const root = releaseRoot();
    writeCapabilities(root, INCAPABLE, VALID_CAPABILITIES);
    const markerBefore = attemptsText(stateDir);
    let ran = false;
    const result = await foldStoresAroundSwap(stateDir, root)(async () => {
      ran = true;
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
    expect(attemptsText(stateDir)).toBe(markerBefore);
    expect(backups(stateDir)).toEqual([]);
  });

  it('refuses and keeps the current build when the switch back fails', async () => {
    const stateDir = await switchedStateDir('another-holder');
    const root = releaseRoot();
    const markerBefore = attemptsText(stateDir);
    let ran = false;
    const result = await foldStoresAroundSwap(stateDir, root)(async () => {
      ran = true;
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
    expect(attemptsText(stateDir)).toBe(markerBefore);
    expect(storeRowMode(stateDir)).toEqual({ mode: 'database' });
    expect(backups(stateDir)).toHaveLength(1);
  });

  it('refuses when the marker cannot be read', async () => {
    const stateDir = await switchedStateDir();
    const damaged = '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts"}]';
    await fs.writeFile(path.join(stateDir, 'attempts.json'), damaged);
    const root = releaseRoot();
    let ran = false;
    const result = await foldStoresAroundSwap(stateDir, root)(async () => {
      ran = true;
      return 'swapped';
    }, holdContext());
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
    expect(attemptsText(stateDir)).toBe(damaged);
    expect(storeRowMode(stateDir)).toEqual({ mode: 'database' });
    expect(backups(stateDir)).toEqual([]);
  });

  it('switches back for a target id that is not a commit id', async () => {
    const stateDir = await switchedStateDir();
    const root = releaseRoot();
    // The folder says it can read the store, so only the shape of the id decides.
    const targetSha = CAPABLE.toUpperCase();
    writeCapabilities(root, targetSha, VALID_CAPABILITIES);
    let seenDuringWork: unknown;
    const result = await foldStoresAroundSwap(stateDir, root)(async () => {
      seenDuringWork = await inspectAttemptStoreMarker(stateDir);
      return 'swapped';
    }, holdContext(targetSha));
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(seenDuringWork).toEqual({ kind: 'none' });
    expect(storeRowMode(stateDir)).toEqual({ mode: 'shadow' });
    expect((JSON.parse(attemptsText(stateDir)) as { id: string }[]).map((entry) => entry.id).sort()).toEqual([
      'a-1',
      'a-2',
    ]);
    expect(backups(stateDir)).toHaveLength(1);
  });
});
