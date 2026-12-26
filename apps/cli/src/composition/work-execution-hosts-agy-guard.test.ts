// The agy stop, inspect and abort guards as `composeExecutionHosts` wires them,
// over the real attempt repository. Only the lane host's executor is a fake.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AttemptRecord,
  AttemptRunnerRecord,
  CommandExecutorPort,
  ExecutionRunnerPort,
} from '@fleet/work-execution';

import { composeExecutionHosts } from './work-execution-hosts.js';

const HOME = '/srv/home/worktrees/run-1';
const AGY_ROOT = '/srv/agy/worktrees';
const HELD = { outcome: 'refused', reason: 'Worktree is held by another agy attempt' };
const RUNNER: AttemptRunnerRecord = {
  kind: 'agy', remotePort: null, host: null, hostName: 'agy-lanes', agent: null, model: null, variant: null,
};

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'fleet-agy-guard-'));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

function attempt(id: string, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id, workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
    state: 'running', outcome: null, baseCommit: '0'.repeat(40), worktreePath: HOME,
    briefDigest: 'digest-1', briefPackagePath: null, sessionId: null, completionReceipt: null,
    artifacts: null, runner: RUNNER,
    createdAtIso: '2026-12-01T10:00:00Z', updatedAtIso: '2026-12-01T10:30:00Z',
    ...overrides,
  } as AttemptRecord;
}

/** Composes an agy host on which every worktree has a running lane. */
function compose(worktreeHost: string | undefined) {
  const commands: (readonly string[])[] = [];
  const executor: CommandExecutorPort = {
    async run(argv: readonly string[]) {
      commands.push(argv);
      return { exitCode: argv.includes('--status') ? 3 : 0, signal: null, stdout: '', stderr: '' };
    },
  };
  const hosts = {
    'lane-host': { transport: 'local', roles: ['lane-runner'], runner: { port: 4096 } },
    'agy-lanes': {
      transport: 'local',
      roles: ['lane-runner'],
      worktreeRoot: AGY_ROOT,
      runner: { kind: 'agy', ...(worktreeHost === undefined ? {} : { worktreeHost }) },
    },
  };
  const composed = composeExecutionHosts({
    stateDir,
    options: { installation: { hosts } } as never,
    installationModel: { hosts } as never,
    agyHost: { name: 'agy-lanes', mode: 'edit-only' },
    roleExecutors: { worktree: executor, orchestrator: executor, verifier: executor },
    reviewLocatorRef: { locator: undefined },
    runnerProfile: undefined,
    executorForHostName: () => ({ ok: true, executor }) as never,
    runGhSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    ghBinaryCandidates: [],
    forgeRead: {} as never,
    forgeActionOverrides: () => ({}),
    readGitHeadOverSsh: async () => '',
    readGitHeadLocally: async () => '',
    readGitHead: async () => '',
    headRouteForExecutor: () => ({ route: 'local' }),
    runGitCommand: async () => '',
  });
  const recorded = composed.runnerForAttempt.runnerForAttempt({ runner: RUNNER });
  if (composed.agyRunner === undefined || !recorded.ok) throw new Error('no agy runner composed');
  const runners: readonly ExecutionRunnerPort[] = [composed.agyRunner, recorded.runner];
  const agyRuns = (flag: string) => commands.filter((argv) => argv.includes(flag));
  return { repository: composed.attemptRepository, runners, agyRuns };
}

const ref = { attemptId: 'att-old', worktreePath: HOME, runner: RUNNER };
const session = { ...ref, sessionId: 'agy-att-old' };
const stop = { ...session, gracePeriodSeconds: 1 };
const abort = { ...ref, gracePeriodSeconds: 1 };

describe.each([
  ['an agy host holding its own worktree', undefined],
  ['an agy host whose worktree another host holds', 'lane-host'],
])('composed agy guards for %s', (_name, worktreeHost) => {
  it.each([
    ['running', {}],
    ['ended without an authoritative receipt', { state: 'ended' as const }],
  ])('leaves the worktree to another attempt recorded on it as %s', async (_label, holder) => {
    const { repository, runners, agyRuns } = compose(worktreeHost);
    await repository.saveAttempt(attempt('att-old', { state: 'cancelled' }));
    await repository.saveAttempt(attempt('att-new', holder));

    for (const runner of runners) {
      await expect(runner.abortWorktreeRun?.(abort)).resolves.toEqual(HELD);
      await expect(runner.stopSession(stop)).resolves.toMatchObject({ outcome: 'terminated' });
      await expect(runner.inspectSession(session)).resolves.toMatchObject({ workerCommand: 'ended' });
    }
    expect(agyRuns('--abort')).toEqual([]);
    expect(agyRuns('--status')).toEqual([]);
  });

  it('aborts an orphan lane and reports it as running when every attempt on the worktree is finished', async () => {
    const { repository, runners, agyRuns } = compose(worktreeHost);
    await repository.saveAttempt(attempt('att-old', { state: 'cancelled' }));
    await repository.saveAttempt(attempt('att-collected', { state: 'collected' }));
    await repository.saveAttempt(
      attempt('att-ended', {
        state: 'ended',
        completionReceipt: {
          attemptId: 'att-ended', sessionId: 's', endedAtIso: '2026-12-01T10:20:00Z',
          authoritative: true, exitStatus: 0, stoppedByRequest: false,
        },
      }),
    );
    await repository.saveAttempt(attempt('att-elsewhere', { worktreePath: '/srv/home/worktrees/run-2' }));

    for (const runner of runners) {
      await expect(runner.inspectWorktreeRun?.(ref)).resolves.toMatchObject({ state: 'running' });
      await expect(runner.abortWorktreeRun?.(abort)).resolves.toMatchObject({ outcome: 'aborted' });
    }
    const aborted = agyRuns('--abort').map((argv) => argv[argv.length - 1]!);
    expect(aborted).toHaveLength(2);
    expect(aborted.every((path) => (worktreeHost === undefined ? path === HOME : path.startsWith(AGY_ROOT)))).toBe(true);

    // One unfinished attempt on the same path is enough to take the orphan allowance away.
    await repository.saveAttempt(attempt('att-new'));
    for (const runner of runners) {
      await expect(runner.abortWorktreeRun?.(abort)).resolves.toEqual(HELD);
    }
    expect(agyRuns('--abort')).toHaveLength(2);
  });

  it('keeps reporting a lane as running while another attempt holds the worktree', async () => {
    const { repository, runners } = compose(worktreeHost);
    await repository.saveAttempt(attempt('att-new'));

    for (const runner of runners) {
      await expect(runner.inspectWorktreeRun?.(ref)).resolves.toMatchObject({ state: 'running' });
      await expect(runner.abortWorktreeRun?.(abort)).resolves.toEqual(HELD);
    }
  });

  it('does not report a running attempt as terminated beside one ended without an authoritative receipt', async () => {
    const { repository, runners, agyRuns } = compose(worktreeHost);
    await repository.saveAttempt(attempt('att-old', { state: 'ended' }));
    await repository.saveAttempt(attempt('att-new'));
    const live = { ...ref, attemptId: 'att-new', sessionId: 'agy-att-new' };

    for (const runner of runners) {
      await expect(runner.stopSession({ ...live, gracePeriodSeconds: 1 })).resolves.toMatchObject({
        outcome: 'unknown',
      });
      await expect(runner.inspectSession(live)).resolves.toMatchObject({ runnerReachable: 'unknown' });
    }
    expect(agyRuns('--abort')).toEqual([]);
  });
});
