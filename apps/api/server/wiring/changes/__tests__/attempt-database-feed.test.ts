import { chmodSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttemptRepositoryAdapter,
  ensureWorkExecutionSchema,
  formatStoreMarker,
  openStateDatabase,
  type AttemptRecord,
} from '@fleet/work-execution';
import type { ChangeFeed } from '../change-feed.js';
import { StateWriteWatcher } from '../state-write-watcher.js';
import { configureFleetApiRuntime, getChangeFeed } from '../../runtime.js';

const GENERATION = '0123456789abcdef0123456789abcdef';

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function attempt(id: string, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: `/tmp/${id}`,
    baseCommit: 'commit-1',
    state: 'dispatching',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
    revision: 0,
    ...over,
  } as AttemptRecord;
}

async function temporaryDirectory(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-db-feed-'));
  dirs.push(dir);
  return dir;
}

async function switchedDirectory(): Promise<string> {
  const dir = await temporaryDirectory();
  const databasePath = path.join(dir, 'work-execution.db');
  await fs.writeFile(databasePath, '', { mode: 0o600 });
  chmodSync(databasePath, 0o600);
  const handle = openStateDatabase({ filePath: databasePath, create: false });
  try {
    ensureWorkExecutionSchema(handle);
    handle.write((statements) => {
      statements.run('DELETE FROM store_state');
      statements.run(
        'INSERT INTO store_state (store, mode, generation, changed_at) VALUES (?, ?, ?, ?)',
        'attempts',
        'database',
        GENERATION,
        '2026-01-01T00:00:00.000Z',
      );
    });
  } finally {
    handle.close();
  }
  await fs.writeFile(path.join(dir, 'attempts.json'), formatStoreMarker('attempts', GENERATION));
  return dir;
}

async function withRuntimeWatcher<T>(
  stateDir: string,
  run: (feed: ChangeFeed, watcher: StateWriteWatcher) => Promise<T>,
): Promise<T> {
  const originalStart = StateWriteWatcher.prototype.start;
  const captured: { watcher?: StateWriteWatcher } = {};
  StateWriteWatcher.prototype.start = function (this: StateWriteWatcher): void {
    captured.watcher = this;
  };
  try {
    configureFleetApiRuntime({ stateDir });
    const feed = getChangeFeed();
    if (feed === null || captured.watcher === undefined) {
      throw new Error('expected configured change feed and watcher');
    }
    return await run(feed, captured.watcher);
  } finally {
    StateWriteWatcher.prototype.start = originalStart;
    configureFleetApiRuntime(null);
  }
}

describe('the attempt database change feed', () => {
  it('reports a resync for a save made by another process in the database', async () => {
    const dir = await switchedDirectory();
    await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(attempt('att-a'));

    await withRuntimeWatcher(dir, async (feed, watcher) => {
      await watcher.tick();
      await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(
        attempt('att-a', { revision: 1, state: 'running' }),
      );
      await watcher.tick();
      await watcher.tick();
      const snapshot = feed.read(`${feed.streamId}:0`);
      expect(snapshot.kind).toBe('entries');
      if (snapshot.kind === 'entries') {
        expect(snapshot.entries.map((entry) => entry.kind)).toEqual(['resync']);
      }
    });
  });

  it('reports no resync for a save made through the same feed', async () => {
    const dir = await switchedDirectory();

    await withRuntimeWatcher(dir, async (feed, watcher) => {
      await watcher.tick();
      await new AttemptRepositoryAdapter({ stateDir: dir, changeSignal: feed }).saveAttempt(
        attempt('att-b'),
      );
      await watcher.tick();
      await watcher.tick();
      const snapshot = feed.read(`${feed.streamId}:0`);
      expect(snapshot.kind).toBe('entries');
      if (snapshot.kind === 'entries') {
        expect(snapshot.entries.map((entry) => entry.kind)).toEqual(['attempt']);
      }
    });
  });

  it('keeps watching the file when there is no marker', async () => {
    const dir = await temporaryDirectory();

    await withRuntimeWatcher(dir, async (feed, watcher) => {
      await watcher.tick();
      await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(attempt('att-file'));
      await watcher.tick();
      await watcher.tick();
      const snapshot = feed.read(`${feed.streamId}:0`);
      expect(snapshot.kind).toBe('entries');
      if (snapshot.kind === 'entries') {
        expect(snapshot.entries.map((entry) => entry.kind)).toEqual(['resync']);
      }
    });
  });

  it('keeps ticking when the database cannot be read', async () => {
    const dir = await temporaryDirectory();
    await fs.writeFile(path.join(dir, 'attempts.json'), formatStoreMarker('attempts', GENERATION));

    await withRuntimeWatcher(dir, async (feed, watcher) => {
      await watcher.tick();
      await fs.writeFile(path.join(dir, 'work-orders.json'), '[]', 'utf8');
      await watcher.tick();
      await watcher.tick();
      const snapshot = feed.read(`${feed.streamId}:0`);
      expect(snapshot.kind).toBe('entries');
      if (snapshot.kind === 'entries') {
        expect(snapshot.entries.map((entry) => entry.kind)).toEqual(['resync']);
      }
    });
  });
});
