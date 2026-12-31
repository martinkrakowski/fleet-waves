// E3b-1: GET /v1/changes streams JSON lines over a loopback server with a
// temp state dir, authenticating through the shared security middleware.
import './nitro-globals.js';

import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp, createRouter, toNodeListener } from 'h3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  LANE_PLAN_RECORD_VERSION,
  MERGE_RECORD_SCHEMA_VERSION,
} from '@fleet/work-execution';
import securityMiddleware from '../../middleware/security';
import changesGet from '../../routes/v1/changes.get';
import { workComposition } from '../work/composition';
import { configureFleetApiRuntime, getChangeFeed } from '../runtime';
import { setActiveApiToken } from '../token';
import {
  CHANGE_STREAM_MAX_OPEN,
  openChangeStreamCount,
  setChangeStreamMaxOpenForTests,
} from '../changes/change-stream';
import type { ChangeFeed } from '../changes/change-feed';
import { StateWriteWatcher } from '../changes/state-write-watcher';

const TOKEN = 'a'.repeat(32);

const createdDirs = new Set<string>();

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'fleet-changes-route-'));
  createdDirs.add(directory);
  return directory;
}

let apiBaseUrl = '';
let apiServer: Server;

beforeAll(async () => {
  const app = createApp();
  app.use(securityMiddleware);
  const router = createRouter();
  router.get('/v1/changes', changesGet);
  app.use(router.handler);
  apiServer = createServer(toNodeListener(app));
  await new Promise<void>((resolve) =>
    apiServer.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = apiServer.address();
  const port =
    typeof address === 'object' && address !== null ? address.port : 0;
  apiBaseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  apiServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    apiServer.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

afterEach(async () => {
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  await Promise.all(
    [...createdDirs].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  createdDirs.clear();
});

const decoder = new TextDecoder();

async function readLines(
  reader: ReadableStreamDefaultReader<Uint8Array>, want: number, buffer = '', got: string[] = [],
): Promise<string[]> {
  if (got.length >= want) return got;
  const { value, done } = await reader.read();
  if (done) return got;
  const parts = (buffer + decoder.decode(value, { stream: true })).split('\n');
  const rest = parts.pop() ?? '';
  return readLines(reader, want, rest, [...got, ...parts.filter((p) => p.length > 0)]);
}

describe('GET /v1/changes', () => {
  it('answers 501 NOT_IMPLEMENTED when unconfigured', async () => {
    const response = await fetch(`${apiBaseUrl}/v1/changes`);
    expect(response.status).toBe(501);
    const body = (await response.json()) as {
      operationId: unknown;
      code: string;
      result: unknown;
    };
    expect(typeof body.operationId).toBe('string');
    expect(body.code).toBe('NOT_IMPLEMENTED');
    expect(body.result).toBeNull();
  });

  it('refuses a missing bearer token with 401', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const response = await fetch(`${apiBaseUrl}/v1/changes`);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(TOKEN);
  });

  it('refuses a wrong bearer token with 401', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const response = await fetch(`${apiBaseUrl}/v1/changes`, {
      headers: { authorization: `Bearer ${'b'.repeat(32)}` },
    });
    expect(response.status).toBe(401);
  });

  it('starts with a resync for a foreign cursor', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const controller = new AbortController();
    try {
      const response = await fetch(`${apiBaseUrl}/v1/changes?after=s_other:0`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')?.startsWith('application/x-ndjson')).toBe(true);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const reader = response.body!.getReader();
      const first = await readLines(reader, 1).catch(() => undefined);
      const line = JSON.parse(first![0]!) as Record<string, unknown>;
      expect(line.kind).toBe('resync');
      expect(line.stream).toBe(getChangeFeed()!.streamId);
    } finally {
      controller.abort();
    }
  });

  it('delivers a new signal after a current cursor', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const feed = getChangeFeed()!;
    const head = feed.headSeq;
    const controller = new AbortController();
    try {
      const response = await fetch(
        `${apiBaseUrl}/v1/changes?after=${feed.streamId}:${head}`,
        {
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: controller.signal,
        },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      feed.emit({ kind: 'attempt', id: 'att-1', stateFile: null, before: null, written: null });
      const got = await readLines(reader, 1).catch(() => undefined);
      const line = JSON.parse(got![0]!) as Record<string, unknown>;
      expect(line.kind).toBe('attempt');
      expect(line.id).toBe('att-1');
      expect(line.seq).toBe(head + 1);
    } finally {
      controller.abort();
    }
  });

  it('a closed connection stops its stream', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const before = openChangeStreamCount();
    const controller = new AbortController();
    try {
      const response = await fetch(`${apiBaseUrl}/v1/changes`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      const first = await readLines(reader, 1).catch(() => undefined);
      expect(JSON.parse(first![0]!) as Record<string, unknown>).toMatchObject({
        kind: 'resync',
      });
      expect(openChangeStreamCount()).toBe(before + 1);
      controller.abort();
      await vi.waitFor(() => expect(openChangeStreamCount()).toBe(before));
    } finally {
      controller.abort();
    }
  });

  it('reconfiguring the runtime ends an open stream', async () => {
    const stateDir = await makeTempDir();
    const otherDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    const controller = new AbortController();
    let done = false;
    try {
      const response = await fetch(`${apiBaseUrl}/v1/changes`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      void readLines(reader, 100)
        .then(() => {
          done = true;
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(openChangeStreamCount()).toBeGreaterThan(0));
      configureFleetApiRuntime({ stateDir: otherDir });
      await vi.waitFor(() => expect(done).toBe(true));
    } finally {
      controller.abort();
    }
  });

  it('refuses a third stream over the cap with 503', async () => {
    const stateDir = await makeTempDir();
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
    setChangeStreamMaxOpenForTests(2);
    const before = openChangeStreamCount();
    const streamOne = new AbortController();
    const streamTwo = new AbortController();
    const overCap = new AbortController();
    const retried = new AbortController();
    try {
      const [one, two] = await Promise.all([
        fetch(`${apiBaseUrl}/v1/changes`, {
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: streamOne.signal,
        }),
        fetch(`${apiBaseUrl}/v1/changes`, {
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: streamTwo.signal,
        }),
      ]);
      expect(one.status).toBe(200);
      expect(two.status).toBe(200);
      await vi.waitFor(() => expect(openChangeStreamCount()).toBe(before + 2));
      const refused = await fetch(`${apiBaseUrl}/v1/changes`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: overCap.signal,
      });
      expect(refused.status).toBe(503);
      const bodyText = await refused.text();
      const body = JSON.parse(bodyText) as {
        operationId: unknown;
        code: string;
        result: unknown;
      };
      expect(typeof body.operationId).toBe('string');
      expect(body.code).toBe('TOO_MANY_STREAMS');
      expect(body.result).toBeNull();
      expect(bodyText).not.toContain(stateDir);
      expect(bodyText).not.toContain(TOKEN);
      expect(bodyText).not.toContain('/v1/changes');
      expect(openChangeStreamCount()).toBe(before + 2);
      streamOne.abort();
      await vi.waitFor(() => expect(openChangeStreamCount()).toBe(before + 1));
      const again = await fetch(`${apiBaseUrl}/v1/changes`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: retried.signal,
      });
      expect(again.status).toBe(200);
      await vi.waitFor(() => expect(openChangeStreamCount()).toBe(before + 2));
    } finally {
      streamOne.abort();
      streamTwo.abort();
      overCap.abort();
      retried.abort();
      setChangeStreamMaxOpenForTests(CHANGE_STREAM_MAX_OPEN);
    }
  });

  // The watcher drives itself on a 2s interval, and each tick reads the real
  // files. The clock is fake, the file reads are not: every tick is started by
  // the clock and then awaited, so the host's speed decides nothing.
  const TICK_MS = 2000;
  // A foreign write is suspect on the first tick after it and reported on the
  // second; the third shows that nothing else follows.
  const TICKS_AFTER_WRITE = 3;

  type RunTicks = (count: number) => Promise<void>;

  function kindsSince(feed: ChangeFeed, cursor: string): string[] {
    const read = feed.read(cursor);
    if (read.kind !== 'entries') return [];
    return read.entries.map((entry) => entry.kind);
  }

  async function withFakeWatcherClock(
    run: (stateDir: string, feed: ChangeFeed, runTicks: RunTicks) => Promise<void>,
  ) {
    vi.useFakeTimers();
    const tick = vi.spyOn(StateWriteWatcher.prototype, 'tick');
    const start = vi.spyOn(StateWriteWatcher.prototype, 'start');
    // Exactly one tick starts per interval, and its file reads end before the next one.
    const runTicks: RunTicks = async (count) => {
      for (let done = 0; done < count; done += 1) {
        const before = tick.mock.results.length;
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(tick.mock.results).toHaveLength(before + 1);
        await tick.mock.results[before]!.value;
      }
    };
    try {
      const stateDir = await makeTempDir();
      setActiveApiToken(TOKEN);
      configureFleetApiRuntime({ stateDir });
      // The interval begins once the files are read for the start-up baseline, and those reads take real time.
      expect(start).toHaveBeenCalledTimes(1);
      await (start.mock.contexts[0] as unknown as { baselinePromise: Promise<void> | null }).baselinePromise;
      await run(stateDir, getChangeFeed()!, runTicks);
    } finally {
      configureFleetApiRuntime(null);
      setActiveApiToken(null);
      tick.mockRestore();
      start.mockRestore();
      vi.useRealTimers();
    }
  }

  it('a foreign write to the plan store becomes a resync', async () => {
    await withFakeWatcherClock(async (stateDir, feed, runTicks) => {
      const cursor = `${feed.streamId}:${feed.headSeq}`;
      await runTicks(1);
      await writeFile(join(stateDir, 'lane-plans.json'), '{}\n');
      await runTicks(TICKS_AFTER_WRITE);
      const kinds = kindsSince(feed, cursor);
      expect(kinds).toContain('resync');
      expect(kinds).not.toContain('plan');
    });
  });

  it('a foreign write to the merge record store becomes a resync', async () => {
    await withFakeWatcherClock(async (stateDir, feed, runTicks) => {
      const cursor = `${feed.streamId}:${feed.headSeq}`;
      await runTicks(1);
      await writeFile(join(stateDir, 'merge-records.json'), '{}\n');
      await runTicks(TICKS_AFTER_WRITE);
      const kinds = kindsSince(feed, cursor);
      expect(kinds).toContain('resync');
      expect(kinds).not.toContain('merge');
    });
  });

  for (const file of ['pull-request-links.json', 'lane-declarations.json', 'brief-reads.json', 'forge-observations.json']) {
    it(`a foreign write to ${file} becomes a resync`, async () => {
      await withFakeWatcherClock(async (stateDir, feed, runTicks) => {
        const cursor = `${feed.streamId}:${feed.headSeq}`;
        await runTicks(1);
        await writeFile(join(stateDir, file), '{}\n');
        await runTicks(TICKS_AFTER_WRITE);
        expect(kindsSince(feed, cursor)).toEqual(['resync']);
      });
    });
  }

  it('a foreign write before the first tick becomes a resync', async () => {
    await withFakeWatcherClock(async (stateDir, feed, runTicks) => {
      const cursor = `${feed.streamId}:${feed.headSeq}`;
      await writeFile(join(stateDir, 'lane-plans.json'), '{}\n');
      await runTicks(TICKS_AFTER_WRITE);
      expect(kindsSince(feed, cursor)).toEqual(['resync']);
    });
  });

  it('a plan saved by this process gives a plan entry and no resync', async () => {
    await withFakeWatcherClock(async (_stateDir, feed, runTicks) => {
      const cursor = `${feed.streamId}:${feed.headSeq}`;
      // Baseline before saving so the save itself is observed as a change the
      // watcher must recognize as local, not as the first baseline stamp.
      await runTicks(1);
      await workComposition().lanePlanRepo.saveLanePlan({
        version: LANE_PLAN_RECORD_VERSION,
        projectId: 'proj-changes',
        planId: 'plan-a',
        revision: 1,
        digest: 'a'.repeat(64),
        doc: '{}',
        lanes: [],
        decisions: [],
        exclusiveOrder: [],
        importedAtIso: new Date().toISOString(),
      });
      await runTicks(TICKS_AFTER_WRITE);
      const kinds = kindsSince(feed, cursor);
      expect(kinds).toContain('plan');
      expect(kinds).not.toContain('resync');
    });
  });

  it('a merge record saved by this process gives a merge entry and no resync', async () => {
    await withFakeWatcherClock(async (_stateDir, feed, runTicks) => {
      const cursor = `${feed.streamId}:${feed.headSeq}`;
      await runTicks(1);
      await workComposition().mergeRecordRepo.saveMergeRecord({
        schemaVersion: MERGE_RECORD_SCHEMA_VERSION,
        repository: 'example/repo',
        number: 7,
        headSha: 'b'.repeat(40),
        mergedAtIso: new Date().toISOString(),
        firstSeenAtIso: new Date().toISOString(),
        source: 'forge-observation',
        merger: 'unknown',
      });
      await runTicks(TICKS_AFTER_WRITE);
      const kinds = kindsSince(feed, cursor);
      expect(kinds).toContain('merge');
      expect(kinds).not.toContain('resync');
    });
  });
});
