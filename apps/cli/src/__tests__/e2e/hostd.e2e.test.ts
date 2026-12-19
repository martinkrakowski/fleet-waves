/**
 * Lane HSD11: the host agent end to end over the forced-command alias
 * `fleet-e2e-hostd`. The alias runs only the built agent (apps/hostd), so the
 * session, the verbs, the detached gate jobs and the ssh fallback are all
 * proven against a real sshd. Runs only with FLEET_E2E_SSH=1; when the agent
 * is not built the suite fails at beforeAll (never a silent pass).
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DetachedGateJobs,
  HostdExecutor,
  PassPhaseRecorder,
  SshExecutor,
  WorkspaceAdapter,
  gateJobKeyHash,
  worktreeInspectionsEqual,
} from '@fleet/work-execution';

import { startE2eFixture } from './fixture.js';
import type { E2eFixture } from './fixture.js';
import {
  HOSTD_ALIAS,
  countingSpawner,
  findHostdAgentPids,
  hostdAvailable,
  hostdPaths,
  killHostdAgent,
  makeDirtyWorktree,
  writePtraceFile,
} from './hostd.js';

type PollResult = Awaited<ReturnType<DetachedGateJobs['poll']>>;

interface VerbCounts {
  readonly verbCalls: number;
  readonly verbFallbacks: number;
  readonly shadowMismatches: number;
}

interface TimedPhases {
  readonly phases: readonly {
    readonly verbCalls?: number;
    readonly verbFallbacks?: number;
    readonly shadowMismatches?: number;
  }[];
}

const PATH_ALLOW_LIST = /^[A-Za-z0-9/._:-]*$/;
const BIN_ALLOW_LIST = /^[A-Za-z0-9/._-]+$/;
const JOB_ARGV = ['sh', '-c', 'exit 0'];
const JOB_MAX_OUTPUT_BYTES = 4096;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function verbCountsOf(timing: TimedPhases | null): VerbCounts {
  if (timing === null) throw new Error('the pass timing was not recorded');
  return timing.phases.reduce<VerbCounts>(
    (sum, phase) => ({
      verbCalls: sum.verbCalls + (phase.verbCalls ?? 0),
      verbFallbacks: sum.verbFallbacks + (phase.verbFallbacks ?? 0),
      shadowMismatches: sum.shadowMismatches + (phase.shadowMismatches ?? 0),
    }),
    { verbCalls: 0, verbFallbacks: 0, shadowMismatches: 0 },
  );
}

function runOf(result: PollResult): Extract<PollResult, { run: unknown }>['run'] {
  if (result.state !== 'done' && result.state !== 'unreachable') throw new Error('the gate job poll answered ' + result.state);
  return result.run;
}

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')('host agent over the forced-command alias', () => {
  let fixture: E2eFixture | undefined;
  let originalPath: string | undefined;
  const closers: { close(): Promise<void> }[] = [];
  let jobKey = '';
  let jobRef = '';

  const track = <T extends { close(): Promise<void> }>(executor: T): T => {
    closers.push(executor);
    return executor;
  };
  const fx = (): E2eFixture => {
    if (fixture === undefined) throw new Error('the e2e fixture was not started');
    return fixture;
  };
  const inspectionRequest = (worktree: { readonly path: string; readonly head: string }) => ({
    worktreePath: worktree.path,
    baseCommit: worktree.head,
    expectedArtifactPaths: ['present.txt', 'absent.txt'],
  });

  beforeAll(async () => {
    const started = await startE2eFixture();
    fixture = started;
    try {
      if (!BIN_ALLOW_LIST.test(started.bin)) {
        throw new Error(`the fixture bin path is outside the allow-list: ${started.bin}`);
      }
      if (!hostdAvailable(started)) {
        throw new Error('the host agent is not built: run yarn build first (apps/hostd/dist/bin.js)');
      }
      originalPath = process.env.PATH ?? '';
      if (!PATH_ALLOW_LIST.test(originalPath)) {
        throw new Error('PATH holds characters outside the allow-list');
      }
      process.env.PATH = `${started.bin}:${originalPath}`;
      writePtraceFile(started);
    } catch (error) {
      await started.stop();
      throw error;
    }
  }, 60000);

  afterAll(async () => {
    await Promise.allSettled(closers.map((executor) => executor.close()));
    if (originalPath !== undefined) process.env.PATH = originalPath;
    await fixture?.stop();
  }, 60000);

  it('over the forced-command alias the session receives a hello and host.probe answers', async () => {
    const f = fx();
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'on' }));
    const answer = await executor.verb('host.probe', {});
    if (!answer.ok) throw new Error('host.probe did not answer over the forced-command alias');
    expect(answer.result).toMatchObject({ agentVersion: '0.1.0', protocolVersion: 1 });
    expect(answer.result['worktreeRoots']).toEqual([hostdPaths(f).worktreeRoot]);
  });

  it('over the forced-command alias a plain remote command never runs: the agent starts instead', async () => {
    const f = fx();
    const marker = path.join(f.dir, 'plain-marker');
    await new Promise<void>((resolve) => {
      const child = execFile(
        'ssh',
        [HOSTD_ALIAS, '--', 'sh', '-c', `echo plain-ran > ${marker}`],
        { env: process.env, timeout: 20000 },
        () => resolve(),
      );
      child.stdin?.end();
    });
    expect(existsSync(marker)).toBe(false);
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'on' }));
    const answer = await executor.verb('host.probe', {});
    expect(answer.ok).toBe(true);
  });

  it('worktree.inspect in mode on agrees with the ssh inspection of the same fixture worktree', async () => {
    const f = fx();
    const worktree = makeDirtyWorktree(f, 'dirty-on');
    const request = inspectionRequest(worktree);
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'on' }));
    const viaVerb = new WorkspaceAdapter({ executor });
    const viaSsh = new WorkspaceAdapter({ executor: new SshExecutor({ host: f.alias }) });
    const expected = await viaSsh.inspectWorktree(request);
    const measured = await new PassPhaseRecorder().measure(() => viaVerb.inspectWorktree(request));
    const inspection = measured.result;
    expect(worktreeInspectionsEqual(inspection, expected)).toBe(true);
    expect(inspection.uncommittedPaths).toContain('tracked.txt');
    expect(inspection.untrackedPaths).toContain('untracked.txt');
    expect(inspection.residueFromEarlierAttempts).toContain('.lane/notes.md');
    expect(inspection.missingExpectedArtifacts).toEqual(['absent.txt']);
    const counts = verbCountsOf(measured.timing);
    expect(counts.verbCalls).toBeGreaterThanOrEqual(1);
    expect(counts.verbFallbacks).toBe(0);
  });

  it('a detached job started over ssh is read FINISHED over the verb with a valid MAC', async () => {
    const f = fx();
    jobKey = randomBytes(32).toString('hex');
    jobRef = `${gateJobKeyHash(jobKey)}-c1`;
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'on' }));
    const jobs = new DetachedGateJobs(executor, { ptraceScopeFile: hostdPaths(f).ptraceFile });
    const common = { jobRef, key: jobKey, timeoutMs: 30000, argv: JOB_ARGV, maxOutputBytes: JOB_MAX_OUTPUT_BYTES };
    const started = await jobs.poll({ ...common, mode: 'start' });
    expect(started.state).not.toBe('unreachable');

    const recorded = await new PassPhaseRecorder().measure(async () => {
      let last: PollResult = started;
      const until = Date.now() + 20000;
      do {
        await sleep(250);
        last = await jobs.poll({ ...common, mode: 'read' });
      } while (last.state === 'running' && Date.now() < until);
      return last;
    });
    const final = recorded.result;
    expect(final.state).toBe('done');
    expect(runOf(final).error).toBeUndefined();
    expect(runOf(final).exitCode).toBe(0);
    const counts = verbCountsOf(recorded.timing);
    expect(counts.verbCalls).toBeGreaterThanOrEqual(1);
    expect(counts.verbFallbacks).toBe(0);

    const unknown = await jobs.poll({ ...common, jobRef: `${gateJobKeyHash(jobKey)}-c9`, mode: 'read' });
    expect(unknown.state).toBe('done');
    expect(runOf(unknown).error).toContain('record is gone');
    expect(runOf(unknown).exitCode).not.toBe(0);
  });

  it('killing the agent mid-pass falls back to ssh and the pass completes', async () => {
    const f = fx();
    const worktree = makeDirtyWorktree(f, 'dirty-kill');
    const request = inspectionRequest(worktree);
    const spawner = countingSpawner(1);
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'on', spawner }));
    const expected = await new WorkspaceAdapter({ executor: new SshExecutor({ host: f.alias }) }).inspectWorktree(request);
    const adapter = new WorkspaceAdapter({ executor });
    const recorded = await new PassPhaseRecorder().measure(async () => {
      await executor.verb('host.probe', {});
      const killed = await killHostdAgent(f);
      expect(killed).toBeGreaterThanOrEqual(1);
      const until = Date.now() + 5000;
      while ((await findHostdAgentPids(f)).length > 0 && Date.now() < until) {
        await sleep(100);
      }
      expect(await findHostdAgentPids(f)).toEqual([]);
      return adapter.inspectWorktree(request);
    });
    expect(worktreeInspectionsEqual(recorded.result, expected)).toBe(true);
    expect(verbCountsOf(recorded.timing).verbFallbacks).toBeGreaterThanOrEqual(1);
    expect(spawner.calls).toBe(2);
  });

  it('mode shadow on an agreeing fixture records zero mismatches', async () => {
    const f = fx();
    if (jobRef === '') throw new Error('the detached job of the previous test was not started');
    const worktree = makeDirtyWorktree(f, 'dirty-shadow');
    const request = inspectionRequest(worktree);
    const executor = track(new HostdExecutor({ host: f.alias, sessionHost: HOSTD_ALIAS, mode: 'shadow' }));
    const ptraceScopeFile = hostdPaths(f).ptraceFile;
    const readRequest = {
      jobRef,
      key: jobKey,
      mode: 'read' as const,
      timeoutMs: 30000,
      argv: JOB_ARGV,
      maxOutputBytes: JOB_MAX_OUTPUT_BYTES,
    };
    const expectedInspection = await new WorkspaceAdapter({
      executor: new SshExecutor({ host: f.alias }),
    }).inspectWorktree(request);
    const expectedPoll = await new DetachedGateJobs(new SshExecutor({ host: f.alias }), { ptraceScopeFile }).poll(readRequest);
    const recorded = await new PassPhaseRecorder().measure(async () => {
      const inspection = await new WorkspaceAdapter({ executor }).inspectWorktree(request);
      const polled = await new DetachedGateJobs(executor, { ptraceScopeFile }).poll(readRequest);
      return { inspection, polled };
    });
    expect(worktreeInspectionsEqual(recorded.result.inspection, expectedInspection)).toBe(true);
    expect(recorded.result.polled).toEqual(expectedPoll);
    const counts = verbCountsOf(recorded.timing);
    expect(counts.shadowMismatches).toBe(0);
    expect(counts.verbCalls).toBeGreaterThanOrEqual(1);
  });
});
