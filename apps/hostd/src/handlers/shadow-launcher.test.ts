import childProcess from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeLaneDispatchResult } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import { createLaneDispatchHandler, type LaneDispatchLaunchRequest, type LaneRunnerLauncher } from './lane-dispatch.js';
import { SHADOW_LAUNCH_REFUSAL_REASON, createShadowLaneLauncher } from './shadow-launcher.js';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const spies = {
    spawn: vi.fn(original.spawn),
    spawnSync: vi.fn(original.spawnSync),
    exec: vi.fn(original.exec),
    execFile: vi.fn(original.execFile),
    fork: vi.fn(original.fork),
  };
  return { ...original, ...spies, default: { ...original, ...spies } };
});

let dir: string;
let root: string;
let worktree: string;
let config: ConfigLoadResult;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'shadow-launcher-'));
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

const launchRequest = (over: Partial<LaneDispatchLaunchRequest> = {}): LaneDispatchLaunchRequest => ({
  repository: 'org/repo',
  worktree,
  requestedWorktree: worktree,
  briefRef: '.lane/brief.md',
  attemptId: 'attempt-1',
  jobId: 'job-1',
  leaseId: 'lease-1',
  epoch: 2,
  seat: { model: 'provider/model-1' },
  timeoutSeconds: 600,
  baseCommit: 'a'.repeat(40),
  ...over,
});

const UNAVAILABLE = { outcome: 'refused', sessionId: null, reason: 'shadow-brief-unavailable' };
const SHADOW_REFUSED = { outcome: 'refused', sessionId: null, reason: SHADOW_LAUNCH_REFUSAL_REASON };

/** A handler wired to the shadow launcher, with the launcher's `launch` observed. */
function wired() {
  const shadow = createShadowLaneLauncher();
  const launch = vi.fn(shadow.launch.bind(shadow));
  const launcher: LaneRunnerLauncher = { launch };
  const handler = createLaneDispatchHandler({
    config,
    registeredRepositories: new Set(['org/repo']),
    highestEpochByJob: new Map<string, number>(),
    launcher,
  });
  return { handler, launch };
}

describe('shadow lane launcher', () => {
  it('has a fixed non-empty refusal reason', () => {
    expect(SHADOW_LAUNCH_REFUSAL_REASON).toBe('shadow-mode-not-launched');
  });

  it('no child process is spawned', async () => {
    const calls = (): number =>
      [childProcess.spawn, childProcess.spawnSync, childProcess.exec, childProcess.execFile, childProcess.fork]
        .map((spy) => vi.mocked(spy).mock.calls.length)
        .reduce((sum, count) => sum + count, 0);
    const before = calls();
    const { handler } = wired();
    expect(await handler.handle(args())).toEqual({ ok: true, result: SHADOW_REFUSED });
    expect(await createShadowLaneLauncher().launch(launchRequest())).toEqual(SHADOW_REFUSED);
    expect(await createShadowLaneLauncher().launch(launchRequest({ briefRef: 'nope.md' }))).toEqual(UNAVAILABLE);
    expect(calls()).toBe(before);
  });

  it('writes nothing to the worktree', async () => {
    const listing = async (): Promise<string[]> =>
      (await readdir(worktree, { recursive: true })).sort().map((entry) => String(entry));
    const before = await listing();
    const mtime = (await stat(path.join(worktree, '.lane', 'brief.md'))).mtimeMs;
    await createShadowLaneLauncher().launch(launchRequest());
    expect(await listing()).toEqual(before);
    expect((await stat(path.join(worktree, '.lane', 'brief.md'))).mtimeMs).toBe(mtime);
  });

  it('worktree escape is refused', async () => {
    const { handler, launch } = wired();
    expect(await handler.handle(args({ worktree: dir }))).toEqual({ ok: false, code: 'path-refused' });
    expect(await handler.handle(args({ worktree: path.join(root, 'missing') }))).toEqual({ ok: false, code: 'path-refused' });
    expect(await handler.handle(args({ briefRef: '.lane/escape.md' }))).toEqual({ ok: false, code: 'path-refused' });
    expect(launch).not.toHaveBeenCalled();
    const shadow = createShadowLaneLauncher();
    expect(await shadow.launch(launchRequest({ briefRef: '.lane/escape.md' }))).toEqual(UNAVAILABLE);
    expect(await shadow.launch(launchRequest({ briefRef: '../../outside.md' }))).toEqual(UNAVAILABLE);
  });

  it('missing brief is refused', async () => {
    const { handler, launch } = wired();
    expect(await handler.handle(args({ briefRef: '.lane/missing.md' }))).toEqual({ ok: false, code: 'path-refused' });
    expect(launch).not.toHaveBeenCalled();
    expect(await createShadowLaneLauncher().launch(launchRequest({ briefRef: '.lane/missing.md' }))).toEqual(UNAVAILABLE);
  });

  it('replayed epoch is refused', async () => {
    const { handler, launch } = wired();
    expect(await handler.handle(args({ epoch: 5 }))).toEqual({ ok: true, result: SHADOW_REFUSED });
    expect(await handler.handle(args({ epoch: 5 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect(await handler.handle(args({ epoch: 4 }))).toEqual({ ok: false, code: 'stale-epoch' });
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('result decodes via decodeLaneDispatchResult', async () => {
    const { handler } = wired();
    const outcome = await handler.handle(args());
    if (!outcome.ok) throw new Error('expected a result');
    expect(decodeLaneDispatchResult(outcome.result)).toEqual({ ok: true, value: SHADOW_REFUSED });
  });

  it('null, undefined, malformed request, and throwing getter are refused without launching', async () => {
    const shadow = createShadowLaneLauncher();
    const throwing = {
      get worktree(): string {
        throw new Error('boom');
      },
      briefRef: '.lane/brief.md',
    };
    for (const bad of [null, undefined, 'x', 7, [], {}, { worktree: 1, briefRef: 2 }, { worktree, briefRef: null }, throwing]) {
      const result = await shadow.launch(bad as unknown as LaneDispatchLaunchRequest);
      expect(result, String(bad)).toEqual(UNAVAILABLE);
    }
    const { handler, launch } = wired();
    for (const bad of [null, undefined, 'x', [], args({ epoch: 0 }), args({ argv: ['sh'] }), throwing]) {
      const outcome = await handler.handle(bad).catch(() => ({ ok: false, code: 'invalid-args' }));
      expect(outcome).toEqual({ ok: false, code: 'invalid-args' });
    }
    expect(launch).not.toHaveBeenCalled();
  });
});
