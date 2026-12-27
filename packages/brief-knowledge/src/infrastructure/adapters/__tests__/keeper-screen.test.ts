// Screening of every keeper text value before publication.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublishKeeperToShelfRequest } from '../../../application/ports/out/KeeperPublicationPort.out-port.js';
import type { KnowledgeEntryRecord } from '../../../domain/knowledge-records.js';
import { KeeperPublicationAdapter } from '../KeeperPublicationAdapter.adapter.js';
import type { KeeperPublicationCallback } from '../KeeperPublicationAdapter.adapter.js';

const REFUSAL = {
  outcome: 'failed',
  reason: 'keeper text matches a secret pattern; not published',
  retryable: false,
} as const;

const TOO_LARGE = {
  outcome: 'failed',
  reason: 'keeper entry is larger than 10 MB in its stored form; not published',
  retryable: false,
} as const;

const TOO_DEEP = {
  outcome: 'failed',
  reason: 'keeper entry is nested deeper than 64 levels; not published',
  retryable: false,
} as const;

const tempDirs: string[] = [];

async function makeTempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'keeper-screen-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Pieces are joined at run time so no source line carries a complete shape. */
function fineGrainedToken(): string {
  return ['github', '_pat_', 'AaBbCc', '012345', 'DdEeFf', '012345'].join('');
}

function basicAuthUrl(): string {
  return ['http', '://', 'alice', ':', 'madeUpPass99', '@', 'example.invalid', '/repo'].join('');
}

function foldedPrivateKey(): string {
  return ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join('\n');
}

function makeEntry(overrides: Partial<KnowledgeEntryRecord> = {}): KnowledgeEntryRecord {
  return {
    id: 'entry-1',
    version: '1.0.0',
    projectId: 'proj-1',
    sourceAttemptId: 'attempt-1',
    sourceCommitSha: '0123456789abcdef0123456789abcdef01234567',
    claimText: 'Always run the typecheck before committing',
    pathPrefixes: ['packages/brief-knowledge/', 'packages/shared/'],
    sharedAcrossProjects: false,
    disposition: 'accepted',
    verification: 'supported',
    checkerId: 'checker-1',
    dispositionReason: 'verified by procedure',
    supersededById: null,
    checks: [],
    reuses: [],
    revision: 1,
    createdAtIso: '2026-10-15T00:00:00.000Z',
    updatedAtIso: '2026-10-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeReuses(count: number): KnowledgeEntryRecord['reuses'] {
  return Array.from({ length: count }, (_, index) => ({
    id: `reuse-${index}`,
    entryId: 'entry-1',
    version: '1.0.0',
    attemptId: `attempt-${index}`,
    outcome: 'helped',
    evidenceRef: `channel log line ${index}`,
    recordedAtIso: '2026-10-15T00:00:00.000Z',
  }));
}

/** An entry with an unknown field whose innermost value is at this level, the entry itself being level 0. */
function entryNestedTo(level: number): KnowledgeEntryRecord {
  let extra: unknown = 'leaf';
  for (let depth = 1; depth < level; depth += 1) {
    extra = { child: extra };
  }
  return { ...makeEntry(), extra } as KnowledgeEntryRecord;
}

function storedBytes(entry: KnowledgeEntryRecord): number {
  return Buffer.byteLength(JSON.stringify([entry], null, 2), 'utf8');
}

/** An entry of exactly this many stored bytes, mostly text that takes more bytes stored than it has characters. */
function entryOfStoredBytes(bytes: number, unit: string): KnowledgeEntryRecord {
  const unitBytes = storedBytes(makeEntry({ claimText: unit })) - storedBytes(makeEntry({ claimText: '' }));
  const room = bytes - storedBytes(makeEntry({ claimText: '' }));
  const claimText = unit.repeat(Math.floor(room / unitBytes)) + 'a'.repeat(room % unitBytes);
  return makeEntry({ claimText });
}

async function makeHarness() {
  const stateDir = await makeTempStateDir();
  const publish = vi.fn<KeeperPublicationCallback>(async () => ({
    outcome: 'published',
    externalRef: 'shelf#entry-1',
  }));
  const adapter = new KeeperPublicationAdapter({ publish, stateDir, fallbackToShelfFile: true });
  return {
    stateDir,
    publish,
    adapter,
    async expectRefused(
      entry: KnowledgeEntryRecord,
      refusal: typeof REFUSAL | typeof TOO_LARGE | typeof TOO_DEEP = REFUSAL,
    ): Promise<void> {
      expect(await adapter.publishKeeperToShelf({ entry })).toEqual(refusal);
      expect(publish).not.toHaveBeenCalled();
      await expect(readFile(join(stateDir, 'keepers-shelf.json'))).rejects.toThrow();
    },
  };
}

describe('KeeperPublicationAdapter text screening', () => {
  it('refuses a shape only the longer list knows and writes nothing', async () => {
    const h = await makeHarness();

    await h.expectRefused(makeEntry({ claimText: `claim mentions ${fineGrainedToken()} in review` }));
    await h.expectRefused(makeEntry({ claimText: `claim mentions ${basicAuthUrl()} in review` }));
  });

  it('refuses a shape in a path prefix or checker id', async () => {
    const h = await makeHarness();

    await h.expectRefused(makeEntry({ pathPrefixes: ['packages/', basicAuthUrl()] }));
    await h.expectRefused(makeEntry({ checkerId: fineGrainedToken() }));
  });

  it('refuses a whitespace-folded shape in a string value', async () => {
    const h = await makeHarness();

    await h.expectRefused(makeEntry({ dispositionReason: `note: ${foldedPrivateKey()}` }));
  });

  it('screens string values under unknown keys and in array-like objects', async () => {
    const h = await makeHarness();

    await h.expectRefused({ ...makeEntry(), extraNote: fineGrainedToken() } as KnowledgeEntryRecord);
    await h.expectRefused({
      ...makeEntry(),
      checks: { 0: { evidenceRef: basicAuthUrl() }, length: 1 },
    } as unknown as KnowledgeEntryRecord);
  });

  it('refuses a shape in an object key at any depth', async () => {
    const h = await makeHarness();
    const extras: unknown[] = [
      { [fineGrainedToken()]: true },
      [{ inner: [{ [basicAuthUrl()]: null }] }],
      { [foldedPrivateKey()]: 'plain' },
    ];

    for (const extra of extras) {
      await h.expectRefused({ ...makeEntry(), extra } as KnowledgeEntryRecord);
    }
    await h.expectRefused({ ...makeEntry(), [fineGrainedToken()]: 1 } as KnowledgeEntryRecord);
  });

  it('publishes an entry nested 64 levels deep and refuses one level more with its own reason', async () => {
    const over = await makeHarness();
    await over.expectRefused(entryNestedTo(65), TOO_DEEP);
    await over.expectRefused(entryNestedTo(50_000), TOO_DEEP);

    const under = await makeHarness();
    expect((await under.adapter.publishKeeperToShelf({ entry: entryNestedTo(64) })).outcome).toBe('published');
  });

  it.each([
    ['line breaks', '\n'],
    ['two-byte letters', '\u00e9'],
    ['control characters', '\u0001'],
  ])('publishes an entry of 10 MB stored and refuses one byte more with its own reason: %s', async (_label, unit) => {
    const atBound = entryOfStoredBytes(10_000_000, unit);
    const overBound = { ...atBound, claimText: `${atBound.claimText}a` };
    expect([storedBytes(atBound), storedBytes(overBound)]).toEqual([10_000_000, 10_000_001]);

    const over = await makeHarness();
    await over.expectRefused(overBound, TOO_LARGE);
    const under = await makeHarness();
    expect((await under.adapter.publishKeeperToShelf({ entry: atBound })).outcome).toBe('published');
    // The size is what is tested; it took 3.9 s on a slow runner.
  }, 20_000);

  it('counts keys and refuses an entry whose text would be longer than one string can be', async () => {
    const h = await makeHarness();

    await h.expectRefused({ ...makeEntry(), ['k'.repeat(10_000_000)]: 1 } as KnowledgeEntryRecord, TOO_LARGE);
    // One shared chunk, so the entry is that long without taking that much memory.
    const chunks = new Array<string>(16).fill('a'.repeat(2 ** 26));
    await h.expectRefused({ ...makeEntry(), extra: chunks } as KnowledgeEntryRecord, TOO_LARGE);
  });

  it('refuses a history of thousands of reuse records for a shape in its last one', async () => {
    const reuses = makeReuses(2_000);
    const refused = await makeHarness();
    await refused.expectRefused(
      makeEntry({ reuses: [...reuses.slice(0, -1), { ...reuses.at(-1)!, evidenceRef: fineGrainedToken() }] }),
    );
  }, 20_000);

  it('publishes a history of thousands of reuse records through the callback and to the shelf', async () => {
    const plain = await makeHarness();
    const entry = makeEntry({ reuses: makeReuses(2_000) });
    const shelfOnly = new KeeperPublicationAdapter({ stateDir: plain.stateDir });
    expect((await plain.adapter.publishKeeperToShelf({ entry })).outcome).toBe('published');
    expect(plain.publish.mock.calls[0]?.[0].entry === entry).toBe(true);
    expect((await shelfOnly.publishKeeperToShelf({ entry })).outcome).toBe('published');
    // Compared as text: a deep comparison of this many records takes seconds on a busy machine.
    const shelf = await readFile(join(plain.stateDir, 'keepers-shelf.json'), 'utf8');
    expect(shelf === `${JSON.stringify([entry], null, 2)}\n`).toBe(true);
    // The length of the history is what is tested; with the refused one above it took 5.5 s on a slow runner.
  }, 20_000);

  it('publishes an ordinary entry', async () => {
    const h = await makeHarness();
    const entry = makeEntry({
      checks: [
        {
          id: 'check-1',
          entryId: 'entry-1',
          checkerId: 'checker-1',
          procedureName: 'inspect-source-path',
          verification: 'supported',
          evidenceRef: 'evidence log line 3',
          checkedAtIso: '2026-10-15T00:00:00.000Z',
        },
      ],
      reuses: [
        {
          id: 'reuse-1',
          entryId: 'entry-1',
          version: '1.0.0',
          attemptId: 'attempt-1',
          outcome: 'helped',
          evidenceRef: 'channel log line 7',
          recordedAtIso: '2026-10-15T00:00:00.000Z',
        },
      ],
    });

    expect(await h.adapter.publishKeeperToShelf({ entry })).toEqual({
      outcome: 'published',
      externalRef: 'shelf#entry-1',
    });
    expect(h.publish).toHaveBeenCalledTimes(1);
    expect(h.publish).toHaveBeenCalledWith({ entry });
    await expect(readFile(join(h.stateDir, 'keepers-shelf.json'))).rejects.toThrow();
  });

  it('publishes an entry with null checker id and disposition reason', async () => {
    const h = await makeHarness();
    const entry = makeEntry({ checkerId: null, dispositionReason: null });

    expect(await h.adapter.publishKeeperToShelf({ entry })).toEqual({
      outcome: 'published',
      externalRef: 'shelf#entry-1',
    });
    expect(h.publish).toHaveBeenCalledTimes(1);
    expect(h.publish).toHaveBeenCalledWith({ entry });
  });

  it('rejects a request without an entry and an entry with an empty id', async () => {
    const h = await makeHarness();

    await expect(h.adapter.publishKeeperToShelf({} as PublishKeeperToShelfRequest)).rejects.toThrow(
      /requires a request with an entry/,
    );
    await expect(h.adapter.publishKeeperToShelf({ entry: makeEntry({ id: ' ' }) })).rejects.toThrow(
      /non-empty id/,
    );
    expect(h.publish).not.toHaveBeenCalled();
  });
});
