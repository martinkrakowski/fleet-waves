import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReleaseStoreAdapter, type ReleaseStoreFs } from '../ReleaseStoreAdapter.adapter.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const FIRST = '1'.repeat(32);
const OWN = '2'.repeat(32);
const NEXT = '3'.repeat(32);
const WRITES = ['writeFile', 'mkdir', 'symlink', 'rename', 'rm'] as const;

describe('the release marker and the lease', () => {
  let tempDir: string;
  let root: string;
  let adapter: ReleaseStoreAdapter;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-release-marker-test-'));
    root = path.join(tempDir, 'releases');
    adapter = new ReleaseStoreAdapter();
    for (const sha of [A, B, C]) {
      const prepared = await adapter.prepare({ root, sha });
      if (prepared.outcome !== 'prepared') {
        throw new Error('prepare refused');
      }
      const entry = path.join(prepared.buildDir, 'apps', 'cli', 'dist');
      await fs.mkdir(entry, { recursive: true });
      await fs.writeFile(path.join(entry, 'bin.js'), '// cli\n');
      const builtAtIso = '2026-11-01T09:00:00.000Z';
      await adapter.markVerified({ root, sha, buildId: prepared.buildId, builtAtIso });
    }
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const markerPath = (): string => path.join(root, '.release-ops', 'current-op.json');
  const marker = () => adapter.readLastCurrentOp({ root });

  /** Passes the first question and runs `act` at the last one. */
  function atLastCheck(act: () => Promise<boolean>): () => Promise<boolean> {
    let calls = 0;
    return async () => {
      calls += 1;
      return calls === 1 ? true : act();
    };
  }

  async function blockRename(): Promise<void> {
    await fs.rm(path.join(root, 'current'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'current', 'kept'), { recursive: true });
  }

  it('without the lease the marker and current are left untouched', async () => {
    await adapter.repoint({ root, sha: A, opId: FIRST });
    const operations: string[] = [];
    const recording: Partial<ReleaseStoreFs> = Object.fromEntries(
      WRITES.map((name) => [
        name,
        (...args: unknown[]) => {
          operations.push(name);
          return (fs[name] as (...rest: unknown[]) => Promise<unknown>)(...args);
        },
      ]),
    );
    const watched = new ReleaseStoreAdapter(recording);
    const refusals = [
      async () => false,
      async () => {
        throw new Error('lease unreadable');
      },
    ];
    for (const fence of refusals) {
      expect(await watched.repoint({ root, sha: B, opId: OWN, fence })).toEqual({ outcome: 'fenced' });
    }
    expect(operations.filter((name) => name === 'writeFile' || name === 'rename')).toEqual([]);
    expect((await fs.readdir(root)).filter((name) => name.startsWith('.current.'))).toEqual([]);
    expect(await marker()).toEqual({ outcome: 'read', sha: A, opId: FIRST });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(A);
  });

  it('a marker written by the next holder stays', async () => {
    const nextHolder = async (): Promise<void> => {
      await adapter.repoint({ root, sha: C, opId: NEXT });
    };
    const refused = atLastCheck(async () => {
      await nextHolder();
      return false;
    });
    // No previous marker: the removal path.
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: refused })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: C, opId: NEXT });
    // A previous marker: the restore path.
    await adapter.repoint({ root, sha: A, opId: FIRST });
    const refusedAgain = atLastCheck(async () => {
      await nextHolder();
      return false;
    });
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: refusedAgain })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: C, opId: NEXT });
    // A failed rename: the next holder's marker stays there too.
    await adapter.repoint({ root, sha: A, opId: FIRST });
    const blocked = atLastCheck(async () => {
      await nextHolder();
      await blockRename();
      return true;
    });
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: blocked })).toEqual({ outcome: 'unreadable' });
    expect(await marker()).toEqual({ outcome: 'read', sha: C, opId: NEXT });
  });

  it('a marker without an operation id is compared by its whole text', async () => {
    await adapter.repoint({ root, sha: A, opId: FIRST });
    const refused = atLastCheck(async () => {
      await adapter.repoint({ root, sha: C });
      return false;
    });
    expect(await adapter.repoint({ root, sha: B, fence: refused })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: C, opId: null });
  });

  it('a refused last check still puts back the own marker', async () => {
    const refused = () => atLastCheck(async () => false);
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: refused() })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'none' });
    await adapter.repoint({ root, sha: A, opId: FIRST });
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: refused() })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: A, opId: FIRST });
    expect(await adapter.repoint({ root, sha: B, fence: refused() })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: A, opId: FIRST });
  });

  it('a lease lost during the preparation leaves the marker untouched', async () => {
    await adapter.repoint({ root, sha: A, opId: FIRST });
    let held = true;
    const operations: string[] = [];
    const losing = new ReleaseStoreAdapter({
      mkdir: (async (...args: Parameters<typeof fs.mkdir>) => {
        held = false;
        return fs.mkdir(...args);
      }) as typeof fs.mkdir,
      writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
        operations.push('writeFile');
        return fs.writeFile(...args);
      },
    });
    expect(await losing.repoint({ root, sha: B, opId: OWN, fence: async () => held })).toEqual({ outcome: 'fenced' });
    expect(operations).toEqual([]);
    expect(await marker()).toEqual({ outcome: 'read', sha: A, opId: FIRST });
    expect((await fs.readdir(root)).filter((name) => name.startsWith('.current.'))).toEqual([]);
  });

  it('a marker stays once the same operation has moved current to that build', async () => {
    await adapter.repoint({ root, sha: A, opId: FIRST });
    const overtaken = atLastCheck(async () => {
      await adapter.repoint({ root, sha: B, opId: OWN });
      return false;
    });
    expect(await adapter.repoint({ root, sha: B, opId: OWN, fence: overtaken })).toEqual({ outcome: 'fenced' });
    expect(await marker()).toEqual({ outcome: 'read', sha: B, opId: OWN });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(B);
  });

  it('a marker that cannot be read at that point stays and the result is restore-failed', async () => {
    await adapter.repoint({ root, sha: A, opId: FIRST });
    let failing = false;
    const blind = new ReleaseStoreAdapter({
      readFile: (async (file: string, encoding: 'utf8') => {
        if (failing && file === markerPath()) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return fs.readFile(file, encoding);
      }) as unknown as typeof fs.readFile,
    });
    const unreadable = atLastCheck(async () => {
      await adapter.repoint({ root, sha: C, opId: NEXT });
      failing = true;
      return false;
    });
    expect(await blind.repoint({ root, sha: B, opId: OWN, fence: unreadable })).toEqual({
      outcome: 'restore-failed',
    });
    expect(await marker()).toEqual({ outcome: 'read', sha: C, opId: NEXT });
  });
});
