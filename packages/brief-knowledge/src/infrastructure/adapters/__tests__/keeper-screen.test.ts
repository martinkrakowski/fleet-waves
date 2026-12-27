// Screening of every keeper text value before publication.
import { constants } from 'node:buffer';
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
  reason: 'keeper entry is too large or too deeply nested to check; not published',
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
      refusal: typeof REFUSAL | typeof TOO_LARGE = REFUSAL,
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

  it('folds a whitespace run anywhere in a long text to one space', async () => {
    const h = await makeHarness();
    // The run covers every position from just under to just over one mebi-character.
    const keyLine = ['ssh', '-rsa', '\n'.repeat(200), 'AAAA', 'B3NzaC1yc2E'.repeat(3)].join('');

    await h.expectRefused(makeEntry({ claimText: `${'x'.repeat(2 ** 20 - 110)}${keyLine}` }));
  });

  it('screens string values under unknown keys and in array-like objects', async () => {
    const h = await makeHarness();

    await h.expectRefused({ ...makeEntry(), extraNote: fineGrainedToken() } as KnowledgeEntryRecord);
    await h.expectRefused({
      ...makeEntry(),
      checks: { 0: { evidenceRef: basicAuthUrl() }, length: 1 },
    } as unknown as KnowledgeEntryRecord);
  });

  it('refuses a deeply nested entry with its own reason', async () => {
    const h = await makeHarness();
    let nested: unknown = { note: 'leaf' };
    for (let depth = 0; depth < 50_000; depth += 1) {
      nested = { child: nested };
    }

    await h.expectRefused({ ...makeEntry(), extra: nested } as KnowledgeEntryRecord, TOO_LARGE);
  });

  it('refuses an entry longer than one stored string can be with its own reason', async () => {
    const h = await makeHarness();
    // One shared chunk, so the entry is over the bound without taking that much memory.
    const chunk = 'a'.repeat(2 ** 26);
    const chunks = new Array<string>(Math.ceil(constants.MAX_STRING_LENGTH / chunk.length)).fill(chunk);

    await h.expectRefused(
      { ...makeEntry(), extra: chunks } as unknown as KnowledgeEntryRecord,
      TOO_LARGE,
    );
  });

  it('publishes an entry with several thousand reuse records to the callback and to the shelf', async () => {
    const h = await makeHarness();
    const entry = makeEntry({ reuses: makeReuses(12_000) });

    expect(await h.adapter.publishKeeperToShelf({ entry })).toEqual({
      outcome: 'published',
      externalRef: 'shelf#entry-1',
    });
    expect(h.publish).toHaveBeenCalledWith({ entry });

    const shelfOnly = new KeeperPublicationAdapter({ stateDir: h.stateDir });
    expect(await shelfOnly.publishKeeperToShelf({ entry })).toEqual({
      outcome: 'published',
      externalRef: 'keepers-shelf.json#entry-1',
    });
    expect(JSON.parse(await readFile(join(h.stateDir, 'keepers-shelf.json'), 'utf8'))).toEqual([entry]);
  });

  it('refuses a shape in the last of several thousand reuse records', async () => {
    const h = await makeHarness();
    const reuses = makeReuses(12_000).map((reuse, index) =>
      index === 11_999 ? { ...reuse, evidenceRef: fineGrainedToken() } : reuse,
    );

    await h.expectRefused(makeEntry({ reuses }));
  });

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
