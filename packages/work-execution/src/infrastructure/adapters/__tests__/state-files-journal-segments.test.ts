/**
 * The `journal.json` state descriptor, segmented-journal aware: `check` reports a segmented journal
 * from its manifest and segments and refuses every corrupt, truncated, mismatched or conflicting
 * layout as `unreadable` or `unknown-version` (never `ok`, never `missing`, never quarantined), and
 * `restore` and `compact` refuse a segmented journal without touching it.
 */

import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrateJournalToSegments } from '../journal-segments/migrate-journal.js';
import type { StateFileDescriptor, StateFileInspection } from '../file-store.js';
import { WORK_EXECUTION_STATE_FILES } from '../state-files.js';

const NOW_ISO = '2026-12-09T10:20:30.400Z';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'state-files-journal-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function journalDescriptor(): StateFileDescriptor {
  const found = WORK_EXECUTION_STATE_FILES.find((descriptor) => descriptor.basename === 'journal.json');
  if (found === undefined) {
    throw new Error('journal.json descriptor is missing');
  }
  return found;
}

function entry(id: string, attemptId = 'attempt-1'): Record<string, unknown> {
  return {
    id,
    attemptId,
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'abc123',
    recordedAtIso: '2026-10-25T00:00:00.000Z',
    status: 'intent-recorded',
    sessionId: null,
    detail: null,
  };
}

const journalDir = (): string => join(dir, 'journal');

async function writeLegacy(entries: readonly unknown[]): Promise<void> {
  await fs.writeFile(join(dir, 'journal.json'), `${JSON.stringify(entries)}\n`, 'utf8');
}

/** A segmented journal of three sealed entries, with `activeLines` appended raw to the active segment. */
async function segmentedJournal(activeLines: readonly string[] = []): Promise<void> {
  await writeLegacy([entry('e1'), entry('e2'), entry('e3')]);
  const migrated = await migrateJournalToSegments(dir, { nowIso: NOW_ISO });
  if (migrated.status !== 'migrated') {
    throw new Error('fixture migration did not migrate');
  }
  if (activeLines.length > 0) {
    await fs.appendFile(join(journalDir(), 'active-1.jsonl'), activeLines.map((line) => `${line}\n`).join(''), 'utf8');
  }
}

async function snapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const item of await fs.readdir(current, { withFileTypes: true })) {
      const path = join(current, item.name);
      if (item.isDirectory()) {
        await walk(path, `${prefix}${item.name}/`);
      } else {
        files.set(`${prefix}${item.name}`, (await fs.readFile(path)).toString('base64'));
      }
    }
  };
  await walk(root, '');
  return files;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function quarantineExists(): Promise<boolean> {
  try {
    await fs.lstat(join(dir, 'quarantine'));
    return true;
  } catch {
    return false;
  }
}

/** Check the descriptor, and assert the store was never reported as `ok` or `missing`, nor quarantined. */
async function checkUnreadable(): Promise<StateFileInspection> {
  const before = await snapshot(dir);
  const check = await journalDescriptor().check(dir);
  expect(check.result.status).not.toBe('ok');
  expect(check.result.status).not.toBe('missing');
  expect(await quarantineExists()).toBe(false);
  expect(await snapshot(dir)).toEqual(before);
  return check.result as StateFileInspection;
}

describe('journal.json descriptor on a legacy journal', () => {
  it('reports a legacy journal.json as ok with its record count and schemaVersion', async () => {
    await writeLegacy([entry('e1'), entry('e2')]);
    const check = await journalDescriptor().check(dir);
    expect(check.result).toEqual({ status: 'ok', recordCount: 2, schemaVersions: [1] });
  });

  it('restore still replaces a missing legacy journal.json from its candidate bytes', async () => {
    const candidate = Buffer.from(`${JSON.stringify([entry('e1')])}\n`, 'utf8');
    const outcome = await journalDescriptor().restore({ stateDir: dir, candidate, expectedCurrentSha256: null });
    expect(outcome).toEqual({ status: 'restored', recordCount: 1, previousCopyPath: null });
    expect(await fs.readFile(join(dir, 'journal.json'), 'utf8')).toBe(candidate.toString('utf8'));
  });

  it('compact still removes records from a legacy journal.json', async () => {
    await writeLegacy([entry('e1'), entry('e2')]);
    const bytes = await fs.readFile(join(dir, 'journal.json'));
    const compact = journalDescriptor().compact;
    if (compact === undefined) {
      throw new Error('journal.json has no compact operation');
    }
    const outcome = await compact({ stateDir: dir, keepIds: ['e1'], expectedCurrentSha256: sha256(bytes) });
    expect(outcome).toMatchObject({ status: 'compacted', beforeCount: 2, afterCount: 1 });
    const remaining = JSON.parse(await fs.readFile(join(dir, 'journal.json'), 'utf8')) as { id: string }[];
    expect(remaining.map((record) => record.id)).toEqual(['e1']);
  });

  it('reports a journal/ directory beside a legacy journal.json as unreadable, never ok', async () => {
    await writeLegacy([entry('e1')]);
    await fs.mkdir(journalDir());
    const result = await checkUnreadable();
    expect(result).toEqual({
      status: 'unreadable',
      detail: 'journal/ sits beside a legacy journal.json',
      recordIndex: null,
    });
  });
});

describe('journal.json descriptor on a segmented journal', { timeout: 30_000 }, () => {
  it('reports the combined sealed and active record count and observed schemaVersions, without modifying any file', async () => {
    await segmentedJournal([JSON.stringify(entry('e4', 'attempt-2'))]);
    const before = await snapshot(dir);
    const check = await journalDescriptor().check(dir);
    expect(check.result).toEqual({ status: 'ok', recordCount: 4, schemaVersions: [1] });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('reports a segmented journal with no active records as ok with the sealed count', async () => {
    await segmentedJournal();
    const check = await journalDescriptor().check(dir);
    expect(check.result).toEqual({ status: 'ok', recordCount: 3, schemaVersions: [1] });
  });

  it('reports an unsupported schemaVersion in an active record as unknown-version, never quarantined', async () => {
    await segmentedJournal([JSON.stringify({ ...entry('e4'), schemaVersion: 2 })]);
    const result = await checkUnreadable();
    expect(result).toMatchObject({ status: 'unknown-version', recordIndex: 3 });
  });

  it('reports an unsupported schemaVersion in a sealed record as unknown-version, never quarantined', async () => {
    const sealedPath = join(journalDir(), 'sealed-1.jsonl');
    await segmentedJournal();
    const lines = (await fs.readFile(sealedPath, 'utf8')).trimEnd().split('\n');
    const first = JSON.parse(lines[0] as string) as Record<string, unknown>;
    const edited = [JSON.stringify({ ...first, schemaVersion: 2 }), ...lines.slice(1)];
    await fs.writeFile(sealedPath, `${edited.join('\n')}\n`, 'utf8');
    await rewriteSealedRef({ entryCount: 3, byteLength: Buffer.byteLength(`${edited.join('\n')}\n`) });
    const result = await checkUnreadable();
    expect(result).toMatchObject({ status: 'unknown-version', recordIndex: 0 });
  });

  it('reports a truncated active line with no trailing newline as unreadable at the first missing record', async () => {
    await segmentedJournal();
    await fs.appendFile(join(journalDir(), 'active-1.jsonl'), '{"id":"e4","attemptId":"attempt-2"', 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'segment is truncated', recordIndex: 3 });
  });

  it('reports a sealed segment cut mid-line as unreadable at the first missing record', async () => {
    await segmentedJournal();
    const sealedPath = join(journalDir(), 'sealed-1.jsonl');
    const bytes = await fs.readFile(sealedPath);
    await fs.writeFile(sealedPath, bytes.subarray(0, bytes.length - 5));
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'segment is truncated', recordIndex: 2 });
  });

  it('reports a sealed segment cut at a line boundary as unreadable, since its size no longer matches the manifest', async () => {
    await segmentedJournal();
    const sealedPath = join(journalDir(), 'sealed-1.jsonl');
    const lines = (await fs.readFile(sealedPath, 'utf8')).trimEnd().split('\n');
    await fs.writeFile(sealedPath, `${lines.slice(0, 2).join('\n')}\n`, 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'sealed segment does not match MANIFEST.json', recordIndex: null });
  });

  it('reports a malformed JSON line in a sealed segment as unreadable, with no record index', async () => {
    await segmentedJournal();
    const sealedPath = join(journalDir(), 'sealed-1.jsonl');
    await fs.appendFile(sealedPath, 'not json\n', 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({
      status: 'unreadable',
      detail: 'segment could not be read (malformed-json)',
      recordIndex: null,
    });
  });

  it('reports a malformed JSON line in the active segment as unreadable, with no record index', async () => {
    await segmentedJournal(['{"id":']);
    const result = await checkUnreadable();
    expect(result).toEqual({
      status: 'unreadable',
      detail: 'segment could not be read (malformed-json)',
      recordIndex: null,
    });
  });

  it('reports a corrupt MANIFEST.json as unreadable and never falls back to legacy', async () => {
    await segmentedJournal();
    await fs.writeFile(join(journalDir(), 'MANIFEST.json'), '{"schemaVersion":1,', 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'journal mode refused: manifest-invalid', recordIndex: null });
  });

  it.each([
    ['a number', '42'],
    ['an array', '[{"schemaVersion":1}]'],
  ])('reports a MANIFEST.json whose root is %s as unreadable, never ok', async (_label, bytes) => {
    await segmentedJournal();
    await fs.writeFile(join(journalDir(), 'MANIFEST.json'), bytes, 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'journal mode refused: manifest-invalid', recordIndex: null });
  });

  it('reports a MANIFEST.json whose generation is a string where a number is declared as unreadable, never ok', async () => {
    await segmentedJournal();
    const manifestPath = join(journalDir(), 'MANIFEST.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, generation: '1' }), 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'journal mode refused: manifest-invalid', recordIndex: null });
  });

  it('reports a truncated UTF-8 sequence at the end of the active segment as unreadable, never ok', async () => {
    await segmentedJournal();
    await fs.appendFile(join(journalDir(), 'active-1.jsonl'), Buffer.from([0xe2, 0x82]));
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'segment is truncated', recordIndex: 3 });
  });

  it('checks a large segmented journal in one pass and counts every record across sealed and active segments', async () => {
    const activeCount = 2000;
    await segmentedJournal(Array.from({ length: activeCount }, (_, index) => JSON.stringify(entry(`a${index}`, 'attempt-2'))));
    const check = await journalDescriptor().check(dir);
    expect(check.result).toEqual({ status: 'ok', recordCount: 3 + activeCount, schemaVersions: [1] });
  });

  it.each([
    ['a number', '42'],
    ['a string', '"record"'],
    ['an array', '[1, 2]'],
    ['null', 'null'],
  ])('reports an active record that is %s as unreadable at its index', async (_label, line) => {
    await segmentedJournal([line]);
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'record 3 failed validation', recordIndex: 3 });
  });

  it('reports a record whose id is a number where a string is declared as unreadable at its index', async () => {
    await segmentedJournal([JSON.stringify({ ...entry('e4'), id: 5 })]);
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'record 3 failed validation', recordIndex: 3 });
  });

  it.each([
    ['a top-level __proto__ key', `{"__proto__":{"polluted":true},${JSON.stringify(entry('e4')).slice(1)}`],
    [
      'a nested constructor key',
      JSON.stringify({ ...entry('e4'), detail: { constructor: { prototype: { polluted: true } } } }),
    ],
  ])('refuses %s in an active record as unreadable and never pollutes Object.prototype', async (_label, line) => {
    await segmentedJournal([line]);
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'record has a prototype-polluting key', recordIndex: 3 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('reports a sealed segment that MANIFEST.json references but that is absent as unreadable, never missing', async () => {
    await segmentedJournal();
    await fs.rm(join(journalDir(), 'sealed-1.jsonl'));
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'segment is missing', recordIndex: null });
  });

  it('reports a sentinel journal.json without a manifest as unreadable, never ok', async () => {
    await fs.writeFile(join(dir, 'journal.json'), `${JSON.stringify([{ schemaVersion: 99 }])}\n`, 'utf8');
    const result = await checkUnreadable();
    expect(result).toEqual({ status: 'unreadable', detail: 'journal mode refused: sentinel-without-manifest', recordIndex: null });
  });
});

describe('journal.json descriptor restore and compact on a segmented journal', () => {
  const REFUSED_RESTORE = 'journal is segmented; use state migrate-journal --rollback instead of state restore';
  const REFUSED_COMPACT = 'journal is segmented; compaction of segmented journals is not supported';

  it('restore refuses a segmented journal and leaves journal.json and journal/ untouched', async () => {
    await segmentedJournal();
    const before = await snapshot(dir);
    const outcome = await journalDescriptor().restore({
      stateDir: dir,
      candidate: Buffer.from(`${JSON.stringify([entry('x1')])}\n`, 'utf8'),
      expectedCurrentSha256: null,
    });
    expect(outcome).toEqual({ status: 'refused', reason: REFUSED_RESTORE });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('compact refuses a segmented journal and leaves journal.json and journal/ untouched', async () => {
    await segmentedJournal();
    const before = await snapshot(dir);
    const compact = journalDescriptor().compact;
    if (compact === undefined) {
      throw new Error('journal.json has no compact operation');
    }
    const outcome = await compact({
      stateDir: dir,
      keepIds: ['e1'],
      expectedCurrentSha256: sha256(await fs.readFile(join(dir, 'journal.json'))),
    });
    expect(outcome).toEqual({ status: 'refused', reason: REFUSED_COMPACT });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('restore and compact refuse a journal/ beside a legacy journal.json', async () => {
    await writeLegacy([entry('e1')]);
    await fs.mkdir(journalDir());
    const before = await snapshot(dir);
    const restore = await journalDescriptor().restore({
      stateDir: dir,
      candidate: Buffer.from(`${JSON.stringify([entry('x1')])}\n`, 'utf8'),
      expectedCurrentSha256: null,
    });
    const compact = journalDescriptor().compact;
    if (compact === undefined) {
      throw new Error('journal.json has no compact operation');
    }
    const compacted = await compact({
      stateDir: dir,
      keepIds: [],
      expectedCurrentSha256: sha256(await fs.readFile(join(dir, 'journal.json'))),
    });
    expect(restore).toEqual({ status: 'refused', reason: REFUSED_RESTORE });
    expect(compacted).toEqual({ status: 'refused', reason: REFUSED_COMPACT });
    expect(await snapshot(dir)).toEqual(before);
  });
});

/** Rewrite the manifest's sealed reference to the given entry count and byte length. */
async function rewriteSealedRef(ref: { readonly entryCount: number; readonly byteLength: number }): Promise<void> {
  const manifestPath = join(journalDir(), 'MANIFEST.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
    sealed: { entryCount: number; byteLength: number }[];
  };
  const sealed = manifest.sealed[0];
  if (sealed === undefined) {
    throw new Error('fixture manifest has no sealed reference');
  }
  sealed.entryCount = ref.entryCount;
  sealed.byteLength = ref.byteLength;
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, 'utf8');
}
