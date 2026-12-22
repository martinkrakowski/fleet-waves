import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import {
  MAX_TRACKED_JOBS,
  createLaneDispatchHandler,
  type LaneDispatchLaunchRequest,
  type LaneRunnerLauncher,
} from './lane-dispatch.js';

let dir: string;
let root: string;
let worktree: string;
let config: ConfigLoadResult;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'lane-dispatch-'));
  root = path.join(dir, 'wt');
  worktree = path.join(root, 'a');
  await mkdir(path.join(worktree, '.lane'), { recursive: true });
  await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
  await writeFile(path.join(dir, 'outside.md'), 'outside');
  await symlink(path.join(dir, 'outside.md'), path.join(worktree, '.lane', 'escape.md'));
  config = {
    ok: true,
    config: { worktreeRoots: [root], auditLogPath: path.join(dir, 'audit.jsonl'), gateStateDir: path.join(dir, 'gate') },
  };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const args = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: 'org/repo',
  worktree,
  briefRef: '.lane/brief.md',
  attemptId: 'attempt-1',
  jobId: 'job-1',
  leaseId: 'lease-1',
  epoch: 2,
  seat: { model: 'provider/model-1', agent: 'lane' },
  timeoutSeconds: 600,
  baseCommit: 'a'.repeat(40),
  ...over,
});
const STARTED = { outcome: 'started', sessionId: 'ses_1', reason: null };
const UNKNOWN = {
  ok: true,
  result: { outcome: 'unknown', sessionId: null, reason: 'launcher failed or returned an invalid result' },
};

function setup(launch: LaneRunnerLauncher['launch'] = async () => STARTED as never) {
  const launcher = { launch: vi.fn(launch) };
  const highestEpochByJob = new Map<string, number>();
  const handler = createLaneDispatchHandler({
    config,
    registeredRepositories: new Set(['org/repo']),
    highestEpochByJob,
    launcher,
  });
  return { handler, launcher, highestEpochByJob };
}

describe('lane.dispatch handler', () => {
  it('launches with decoded values and the confined real path, then answers the launcher result', async () => {
    const { handler, launcher, highestEpochByJob } = setup();
    const outcome = await handler.handle({ ...args(), jobId: 'job-1' });
    expect(outcome).toEqual({ ok: true, result: STARTED });
    const request = launcher.launch.mock.calls[0]?.[0] as LaneDispatchLaunchRequest;
    expect(request).toEqual({
      repository: 'org/repo',
      worktree: realpathSync(worktree),
      requestedWorktree: worktree,
      briefRef: '.lane/brief.md',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      leaseId: 'lease-1',
      epoch: 2,
      seat: { model: 'provider/model-1', agent: 'lane' },
      timeoutSeconds: 600,
      baseCommit: 'a'.repeat(40),
    });
    expect(Object.keys(request)).not.toContain('argv');
    expect(highestEpochByJob.get('job-1')).toBe(2);
  });

  it('passes on a worktree requested through a symbolic link with both its real path and the requested spelling', async () => {
    const { handler, launcher } = setup();
    const linked = path.join(root, 'linked');
    await symlink(worktree, linked);
    try {
      expect((await handler.handle(args({ worktree: linked }))).ok).toBe(true);
    } finally {
      await rm(linked);
    }
    expect(launcher.launch.mock.calls[0]?.[0]).toMatchObject({ worktree: realpathSync(worktree), requestedWorktree: linked });
  });

  it('refuses when hostd config is not loaded', async () => {
    const launcher = { launch: vi.fn(async () => STARTED as never) };
    const handler = createLaneDispatchHandler({
      config: { ok: false, reason: 'missing' },
      registeredRepositories: new Set(['org/repo']),
      launcher,
    });
    expect(await handler.handle(args())).toEqual({ ok: false, code: 'not-registered' });
    expect(launcher.launch).not.toHaveBeenCalled();
  });

  it('refuses malformed args without calling launcher', async () => {
    const { handler, launcher } = setup();
    for (const bad of [null, undefined, 'x', [], args({ epoch: 0 }), args({ argv: ['sh'] }), args({ seat: { model: 'm', env: {} } })]) {
      expect(await handler.handle(bad)).toEqual({ ok: false, code: 'invalid-args' });
    }
    expect(launcher.launch).not.toHaveBeenCalled();
  });

  it('refuses unregistered repository', async () => {
    const { handler, launcher } = setup();
    expect(await handler.handle(args({ repository: 'org/other' }))).toEqual({ ok: false, code: 'not-registered' });
    expect(launcher.launch).not.toHaveBeenCalled();
  });

  it('refuses worktree outside configured roots', async () => {
    const { handler, launcher } = setup();
    expect(await handler.handle(args({ worktree: dir }))).toEqual({ ok: false, code: 'path-refused' });
    expect(await handler.handle(args({ worktree: path.join(root, 'missing') }))).toEqual({ ok: false, code: 'path-refused' });
    expect(launcher.launch).not.toHaveBeenCalled();
  });

  it('refuses missing or escaping briefRef symlink', async () => {
    const { handler, launcher, highestEpochByJob } = setup();
    expect(await handler.handle(args({ briefRef: '.lane/escape.md' }))).toEqual({ ok: false, code: 'path-refused' });
    expect(await handler.handle(args({ briefRef: '.lane/missing.md' }))).toEqual({ ok: false, code: 'path-refused' });
    expect(launcher.launch).not.toHaveBeenCalled();
    expect(highestEpochByJob.size).toBe(0);
  });

  it('refuses stale and replayed epoch', async () => {
    const { handler, launcher } = setup();
    expect((await handler.handle(args({ epoch: 5 }))).ok).toBe(true);
    expect(await handler.handle(args({ epoch: 5 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect(await handler.handle(args({ epoch: 4 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect((await handler.handle(args({ epoch: 6 }))).ok).toBe(true);
    expect((await handler.handle(args({ epoch: 1, jobId: 'job-2' }))).ok).toBe(true);
    expect(launcher.launch).toHaveBeenCalledTimes(3);
  });

  it('refuses a concurrent duplicate at the same epoch while the first launch is pending', async () => {
    let release: (() => void) | undefined;
    const { handler, launcher } = setup(
      () =>
        new Promise((resolve) => {
          release = () => resolve(STARTED as never);
        }),
    );
    const first = handler.handle(args({ epoch: 7 }));
    await vi.waitFor(() => expect(launcher.launch).toHaveBeenCalledTimes(1));
    expect(await handler.handle(args({ epoch: 7 }))).toEqual({ ok: false, code: 'stale-epoch' });
    release?.();
    expect((await first).ok).toBe(true);
    expect(launcher.launch).toHaveBeenCalledTimes(1);
  });

  it('refuses when launcher port is absent', async () => {
    const handler = createLaneDispatchHandler({ config, registeredRepositories: new Set(['org/repo']) });
    expect(await handler.handle(args())).toEqual({ ok: false, code: 'not-registered' });
  });

  it('maps throwing launcher and malformed launcher result to unknown', async () => {
    for (const launch of [
      async () => {
        throw new Error('boom');
      },
      () => {
        throw new Error('sync boom');
      },
      async () => null,
      async () => ({ outcome: 'started', sessionId: null, reason: null }),
      async () => ({ outcome: 'started', sessionId: 'x', reason: null, extra: 1 }),
      async () => 'started',
    ]) {
      const { handler } = setup(launch as never);
      expect(await handler.handle(args())).toEqual(UNKNOWN);
    }
  });

  it('refuses a replayed epoch even when no highestEpochByJob option is given', async () => {
    const launcher = { launch: vi.fn(async () => STARTED as never) };
    const handler = createLaneDispatchHandler({ config, registeredRepositories: new Set(['org/repo']), launcher });
    expect((await handler.handle(args({ epoch: 3 }))).ok).toBe(true);
    expect(await handler.handle(args({ epoch: 3 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect(await handler.handle(args({ epoch: 2 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect(launcher.launch).toHaveBeenCalledTimes(1);
  });

  it('bounds the tracked jobs: forgets the oldest idle job, never one with a launch in flight', async () => {
    const releases: (() => void)[] = [];
    const launcher = {
      launch: vi.fn(
        () =>
          new Promise((resolve) => {
            releases.push(() => resolve(STARTED));
          }),
      ),
    };
    const highestEpochByJob = new Map<string, number>();
    const handler = createLaneDispatchHandler({
      config,
      registeredRepositories: new Set(['org/repo']),
      highestEpochByJob,
      launcher: launcher as never,
    });
    const pending = Array.from({ length: MAX_TRACKED_JOBS }, (_, i) => handler.handle(args({ jobId: `job-${i}` })));
    await vi.waitFor(() => expect(launcher.launch).toHaveBeenCalledTimes(MAX_TRACKED_JOBS));
    // Every tracked job is live: a new job is refused, nothing is evicted.
    expect(await handler.handle(args({ jobId: 'job-new' }))).toEqual({ ok: false, code: 'busy' });
    expect(highestEpochByJob.size).toBe(MAX_TRACKED_JOBS);
    // One finishes: the new job evicts that idle one only.
    releases[0]?.();
    await pending[0];
    const next = handler.handle(args({ jobId: 'job-new' }));
    await vi.waitFor(() => expect(launcher.launch).toHaveBeenCalledTimes(MAX_TRACKED_JOBS + 1));
    expect(highestEpochByJob.has('job-0')).toBe(false);
    expect(highestEpochByJob.has('job-1')).toBe(true);
    expect(highestEpochByJob.has('job-new')).toBe(true);
    expect(highestEpochByJob.size).toBe(MAX_TRACKED_JOBS);
    for (const release of releases) release();
    await Promise.all([...pending, next]);
  }, 60_000);

  it('keeps in-flight launches with a shared epoch map, so a full map never lets one handler evict another handler\'s live job', async () => {
    const releases: (() => void)[] = [];
    const launcher = {
      launch: vi.fn(
        () =>
          new Promise((resolve) => {
            releases.push(() => resolve(STARTED));
          }),
      ),
    };
    const shared = new Map<string, number>();
    const make = () =>
      createLaneDispatchHandler({
        config,
        registeredRepositories: new Set(['org/repo']),
        highestEpochByJob: shared,
        launcher: launcher as never,
      });
    const a = make();
    const b = make();
    const pendingB = b.handle(args({ jobId: 'job-b' }));
    await vi.waitFor(() => expect(launcher.launch).toHaveBeenCalledTimes(1));
    const rest = Array.from({ length: MAX_TRACKED_JOBS - 1 }, (_, i) => a.handle(args({ jobId: `job-a-${i}` })));
    await vi.waitFor(() => expect(launcher.launch).toHaveBeenCalledTimes(MAX_TRACKED_JOBS));
    expect(shared.size).toBe(MAX_TRACKED_JOBS);
    // The map is full of live jobs: handler A must not evict B's job-b.
    expect(await a.handle(args({ jobId: 'job-new' }))).toEqual({ ok: false, code: 'busy' });
    expect(shared.has('job-b')).toBe(true);
    expect(await b.handle(args({ jobId: 'job-b' }))).toEqual({ ok: false, code: 'stale-epoch' });
    for (const release of releases) release();
    await Promise.all([pendingB, ...rest]);
  }, 60_000);

  it('validates its options', () => {
    const base = { config, registeredRepositories: new Set(['org/repo']) };
    expect(() => createLaneDispatchHandler({ ...base, registeredRepositories: ['org/repo'] as never })).toThrow(TypeError);
    expect(() => createLaneDispatchHandler({ ...base, launcher: {} as never })).toThrow(TypeError);
    expect(() => createLaneDispatchHandler({ ...base, highestEpochByJob: {} as never })).toThrow(TypeError);
  });
});
