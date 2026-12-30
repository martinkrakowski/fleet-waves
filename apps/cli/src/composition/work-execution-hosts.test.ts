import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hardenedGitArgv,
  AgyRunnerAdapter,
  AgyWorktreeRunnerAdapter,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type CommandExecutorPort,
  type CommandRunResult,
  type ExecutorForHost,
  type ForgeActionRequest,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import type { RecordedHeadRoute } from '../composition.js';
import { fetchCommitArgs } from './lane-push-source.js';
import {
  assertSafeBranchName,
  assertUsableRelayPath,
  composeExecutionHosts,
  createVerifyCurrentHeadSha,
  fetchAndPushBranchFromRelay,
  readRelayBranchHead,
  relayTargetFromHandoff,
  type ComposeExecutionHostsInput,
  type RelayPushTarget,
  type RelayTargetResolver,
} from './work-execution-hosts.js';

const hostMock = vi.hoisted(() => ({
  resolve: undefined as ((recorded: unknown) => unknown) | undefined,
}));

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class FakeExecutorForHost {
    executorForRecordedHost(recorded: unknown): unknown {
      if (hostMock.resolve === undefined) {
        throw new Error('no host resolver installed');
      }
      return hostMock.resolve(recorded);
    }
  }
  return { ...actual, ExecutorForHost: FakeExecutorForHost };
});

const HEAD_A = '1'.repeat(40);
const HEAD_B = '2'.repeat(40);
const BRANCH = 'fleet/run-7';
const BARE = '/srv/relay/proj.git';
const SSH_ALIAS = 'lane-ssh';
const CONTAINER_WORKTREE = '/container/clone/wt';
const CLONE = '/srv/projects/clone';

const AGY_RUNNER: AttemptRunnerRecord = {
  kind: 'agy',
  remotePort: null,
  host: 'agy-ssh',
  hostName: 'agy-lanes',
  agent: null,
  model: 'gemini',
  variant: null,
};

const LANE_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4096,
  host: SSH_ALIAS,
  hostName: 'lane-host',
  agent: 'build',
  model: 'm',
  variant: null,
};

function makeAttempt(id: string, runner: AttemptRunnerRecord | null, withHandoff: boolean): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    state: 'collected',
    outcome: 'done',
    baseCommit: '0'.repeat(40),
    worktreePath: CONTAINER_WORKTREE,
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: { headCommit: HEAD_A, commitsSinceBase: [HEAD_A], collectedArtifactPaths: [], notes: 'present' },
    ...(runner === null ? {} : { runner }),
    ...(withHandoff
      ? {
          handoff: {
            laneHost: LANE_HOST,
            laneWorktreePath: '/srv/lanes/wt',
            bareClonePath: BARE,
            expectedParentHead: '0'.repeat(40),
            preGuardVerifiedAtIso: null,
            postGuardVerifiedAtIso: null,
            fetchedHeadCommit: null,
          },
        }
      : {}),
    createdAtIso: '2026-12-01T10:00:00Z',
    updatedAtIso: '2026-12-01T10:30:00Z',
  };
}

const WORK_ORDER = {
  id: 'wo-1', projectId: 'proj-1', taskId: 't-1', laneId: 'lane-1', repository: 'repo', baseCommit: '0'.repeat(40),
  ownedPaths: ['src'], policyRevision: 'pol-1', prerequisiteWorkOrderIds: [], state: 'approved', revision: 0,
  createdAtIso: '2026-12-01T10:00:00Z', updatedAtIso: '2026-12-01T10:00:00Z',
} as WorkOrderRecord;

function runResult(overrides: Partial<CommandRunResult> = {}): CommandRunResult {
  return { exitCode: 0, signal: null, stdout: `${HEAD_A}\n`, stderr: '', ...overrides };
}

function makeExecutor(
  result: CommandRunResult | (() => Promise<CommandRunResult>) = runResult(),
): CommandExecutorPort & { run: ReturnType<typeof vi.fn> } {
  const run = vi.fn(async () => (typeof result === 'function' ? await result() : result));
  return { run } as unknown as CommandExecutorPort & { run: ReturnType<typeof vi.fn> };
}

/** Answers the questions a push asks on the worktree's host: the folder is a worktree of the clone. */
function cloneExecutor(): ReturnType<typeof makeExecutor> {
  const run = vi.fn(async (argv: readonly string[]) =>
    runResult({ stdout: argv.includes('--git-common-dir') ? `\n${CLONE}/.git\n` : '' }));
  return { run } as unknown as ReturnType<typeof makeExecutor>;
}

/** The commit is fetched by its id from the clone, never from the lane folder. */
function fetchFromClone(alias: string): string[] {
  return fetchCommitArgs(`${alias}:${CLONE}`, HEAD_A, BRANCH);
}

function request(kind: ForgeActionRequest['kind'], overrides: Partial<ForgeActionRequest> = {}, attemptId = 'att-1'): ForgeActionRequest {
  return {
    actionId: 'act-1',
    attemptId,
    workOrderId: 'wo-1',
    kind,
    expectedHeadSha: HEAD_A,
    branchName: BRANCH,
    ...overrides,
  };
}

function relayOf(barePath: string = BARE): RelayPushTarget {
  return { barePath, relayHost: LANE_HOST };
}

function expectedRevParseArgv(branch: string = BRANCH, barePath: string = BARE): string[] {
  return hardenedGitArgv(barePath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
}

interface DirectHarness {
  readonly verify: (branchName: string, req: ForgeActionRequest) => Promise<string>;
  readonly relayExecutor: ReturnType<typeof makeExecutor>;
  readonly executorForRecordedHost: ReturnType<typeof vi.fn>;
  readonly runGitCommand: ReturnType<typeof vi.fn>;
  readonly readGitHead: ReturnType<typeof vi.fn>;
  readonly readGitHeadOverSsh: ReturnType<typeof vi.fn>;
  readonly readGitHeadLocally: ReturnType<typeof vi.fn>;
}

function directHarness(options: {
  readonly attempt: AttemptRecord | null;
  readonly route?: RecordedHeadRoute;
  readonly resolveRelayTarget?: RelayTargetResolver;
  readonly relayExecutor?: ReturnType<typeof makeExecutor>;
  readonly resolution?: (recorded: unknown) => unknown;
  readonly worktreeSshHost?: string;
  readonly clonePath?: string;
}): DirectHarness {
  const relayExecutor = options.relayExecutor ?? makeExecutor();
  const executorForRecordedHost = vi.fn(
    options.resolution ??
      (() => ({ ok: true, executor: relayExecutor, hostSpec: {} })),
  );
  const runGitCommand = vi.fn(async () => '');
  const readGitHead = vi.fn(async () => HEAD_A);
  const readGitHeadOverSsh = vi.fn(async () => HEAD_A);
  const readGitHeadLocally = vi.fn(async () => HEAD_A);
  const verify = createVerifyCurrentHeadSha({
    attemptRepository: {
      findAttemptById: async () => options.attempt,
      listAllAttempts: async () => [],
    },
    executorForHost: { executorForRecordedHost } as unknown as ExecutorForHost,
    headRouteForExecutor: () => options.route ?? { route: 'ssh', alias: SSH_ALIAS },
    worktreeSshHost: options.worktreeSshHost,
    readGitHead,
    readGitHeadOverSsh,
    readGitHeadLocally,
    runGitCommand,
    ...(options.resolveRelayTarget === undefined ? {} : { resolveRelayTarget: options.resolveRelayTarget }),
    ...(options.clonePath === undefined ? {} : { resolveLaneClone: async () => options.clonePath ?? null }),
  });
  return {
    verify,
    relayExecutor,
    executorForRecordedHost,
    runGitCommand,
    readGitHead,
    readGitHeadOverSsh,
    readGitHeadLocally,
  };
}

function expectNoContainerTouch(harness: DirectHarness): void {
  expect(harness.readGitHead).not.toHaveBeenCalled();
  expect(harness.readGitHeadOverSsh).not.toHaveBeenCalled();
  expect(harness.readGitHeadLocally).not.toHaveBeenCalled();
  expect(harness.runGitCommand).not.toHaveBeenCalled();
}

interface ComposedHarness {
  readonly forgeAction: ReturnType<typeof composeExecutionHosts>['forgeAction'];
  readonly attemptRepository: ReturnType<typeof composeExecutionHosts>['attemptRepository'];
  readonly workOrderRepository: ReturnType<typeof composeExecutionHosts>['workOrderRepository'];
  readonly relayExecutor: ReturnType<typeof makeExecutor>;
  readonly runGitCommand: ReturnType<typeof vi.fn>;
  readonly runGh: ReturnType<typeof vi.fn>;
  readonly readPullRequest: ReturnType<typeof vi.fn>;
  readonly readGitHead: ReturnType<typeof vi.fn>;
  readonly readGitHeadOverSsh: ReturnType<typeof vi.fn>;
  readonly readGitHeadLocally: ReturnType<typeof vi.fn>;
}

function composedHarness(options: {
  readonly route?: RecordedHeadRoute;
  readonly relayExecutor?: ReturnType<typeof makeExecutor>;
  readonly resolveRelayTarget?: RelayTargetResolver;
  readonly pullRequestReads?: readonly unknown[];
  readonly options?: ComposeExecutionHostsInput['options'];
}): ComposedHarness {
  const relayExecutor = options.relayExecutor ?? makeExecutor();
  hostMock.resolve = () => ({ ok: true, executor: relayExecutor, hostSpec: {} });
  const runGitCommand = vi.fn(async () => '');
  const runGh = vi.fn(async (args: readonly string[]) => ({
    exitCode: 0,
    stdout: args[1] === 'create' ? 'https://github.com/fleet/fleet-v2/pull/12\n' : '',
    stderr: '',
  }));
  const reads = [...(options.pullRequestReads ?? [])];
  const readPullRequest = vi.fn(async () => reads.shift() ?? { outcome: 'not-found' });
  const readGitHead = vi.fn(async () => HEAD_A);
  const readGitHeadOverSsh = vi.fn(async () => HEAD_A);
  const readGitHeadLocally = vi.fn(async () => HEAD_A);
  const input: ComposeExecutionHostsInput = {
    ...(options.options === undefined ? {} : { options: options.options }),
    roleExecutors: { worktree: {} as never, orchestrator: {} as never, verifier: {} as never },
    reviewLocatorRef: { locator: undefined },
    runnerProfile: undefined as never,
    executorForHostName: () => ({ ok: false, reason: 'none' }),
    runGhSubprocess: (args) => runGh(args),
    ghBinaryCandidates: ['/usr/bin/gh'],
    forgeRead: { readPullRequest, isConfigured: () => true } as never,
    forgeGithubSection: { mode: 'github', owner: 'fleet', repo: 'fleet-v2' },
    forgeActionOverrides: () => ({}),
    readGitHeadOverSsh,
    readGitHeadLocally,
    readGitHead,
    headRouteForExecutor: () => options.route ?? { route: 'ssh', alias: SSH_ALIAS },
    runGitCommand,
    profileRead: {
      readProjectProfile: async () => ({ clones: { 'agy-lanes': { path: CLONE, worktreeRoot: '/container' } } }) as never,
    },
    ...(options.resolveRelayTarget === undefined ? {} : { resolveRelayTarget: options.resolveRelayTarget }),
  };
  const composed = composeExecutionHosts(input);
  return {
    forgeAction: composed.forgeAction,
    attemptRepository: composed.attemptRepository,
    workOrderRepository: composed.workOrderRepository,
    relayExecutor,
    runGitCommand,
    runGh,
    readPullRequest,
    readGitHead,
    readGitHeadOverSsh,
    readGitHeadLocally,
  };
}

function pullRequest(headSha: string): unknown {
  return {
    outcome: 'found',
    pullRequest: {
      number: 12,
      state: 'open',
      mergeState: 'clean',
      headSha,
      headRef: BRANCH,
      baseRef: 'main',
      isCrossRepository: false,
      headRepositoryOwner: 'fleet',
      mergedAtIso: null,
      closedAtIso: null,
      mergeCommitSha: null,
    },
  };
}

const originalPushOrigin = process.env.FLEET_FORGE_PUSH_ORIGIN;

beforeEach(() => {
  delete process.env.FLEET_FORGE_PUSH_ORIGIN;
});

afterEach(() => {
  hostMock.resolve = undefined;
  if (originalPushOrigin === undefined) {
    delete process.env.FLEET_FORGE_PUSH_ORIGIN;
  } else {
    process.env.FLEET_FORGE_PUSH_ORIGIN = originalPushOrigin;
  }
});

describe('agy relay head verification and push', () => {
  it('agy attempt verifies refs/heads/<branch> on ssh relay, fetches from bare relay, and pushes to origin for push-and-open-pr', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);
    const direct = directHarness({ attempt, resolveRelayTarget: relayTargetFromHandoff });

    await expect(direct.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_A);

    expect(direct.executorForRecordedHost).toHaveBeenCalledTimes(1);
    expect(direct.executorForRecordedHost).toHaveBeenCalledWith(LANE_HOST);
    expect(direct.relayExecutor.run).toHaveBeenCalledTimes(1);
    expect(direct.relayExecutor.run).toHaveBeenCalledWith(expectedRevParseArgv(), { timeoutMs: 60_000 });
    const options = direct.relayExecutor.run.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(options)).toEqual(['timeoutMs']);
    expect(options).not.toHaveProperty('env');
    expect(options).not.toHaveProperty('cwd');
    expect(direct.readGitHead).not.toHaveBeenCalled();
    expect(direct.readGitHeadOverSsh).not.toHaveBeenCalled();
    expect(direct.readGitHeadLocally).not.toHaveBeenCalled();
    expect(direct.runGitCommand.mock.calls).toEqual([
      [['fetch', '--force', '--', `${SSH_ALIAS}:${BARE}`, `${HEAD_A}:refs/heads/${BRANCH}`]],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);

    const composed = composedHarness({});
    await composed.attemptRepository.saveAttempt(attempt);
    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));

    expect(result).toEqual({ outcome: 'executed', pullRequestNumber: 12, headSha: HEAD_A });
    expect(composed.relayExecutor.run).toHaveBeenCalledWith(expectedRevParseArgv(), { timeoutMs: 60_000 });
    expect(composed.readGitHead).not.toHaveBeenCalled();
    expect(composed.readGitHeadOverSsh).not.toHaveBeenCalled();
    expect(composed.readGitHeadLocally).not.toHaveBeenCalled();
    expect(composed.runGitCommand.mock.calls).toEqual([
      [['fetch', '--force', '--', `${SSH_ALIAS}:${BARE}`, `${HEAD_A}:refs/heads/${BRANCH}`]],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);
    expect(composed.runGh).toHaveBeenCalledTimes(1);
    const ghArgs = composed.runGh.mock.calls[0]![0] as readonly string[];
    expect(ghArgs.slice(0, 2)).toEqual(['pr', 'create']);
    expect(ghArgs[ghArgs.indexOf('--head') + 1]).toBe(BRANCH);
    const order = [
      composed.relayExecutor.run.mock.invocationCallOrder[0]!,
      composed.runGitCommand.mock.invocationCallOrder[0]!,
      composed.runGitCommand.mock.invocationCallOrder[1]!,
      composed.runGh.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('agy push-to-pr fetches from bare relay and pushes without force, and non-pushing actions skip fetch and push', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);
    const composed = composedHarness({
      pullRequestReads: [pullRequest(HEAD_B), pullRequest(HEAD_A)],
    });
    await composed.attemptRepository.saveAttempt(attempt);

    const pushed = await composed.forgeAction.performForgeAction(request('push-to-pr'));

    expect(pushed).toEqual({ outcome: 'executed', pullRequestNumber: 12, headSha: HEAD_A });
    expect(composed.relayExecutor.run).toHaveBeenCalledWith(expectedRevParseArgv(), { timeoutMs: 60_000 });
    expect(composed.runGitCommand.mock.calls).toEqual([
      [['fetch', '--force', '--', `${SSH_ALIAS}:${BARE}`, `${HEAD_A}:refs/heads/${BRANCH}`]],
      [['push', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);
    const pushCall = composed.runGitCommand.mock.calls[1]![0] as readonly string[];
    expect(pushCall).not.toContain('-f');
    expect(pushCall).not.toContain('--force');
    expect(composed.runGh).not.toHaveBeenCalled();

    const statusOnly = composedHarness({});
    await statusOnly.attemptRepository.saveAttempt(attempt);
    const posted = await statusOnly.forgeAction.performForgeAction(
      request('post-status', {
        status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
      }),
    );
    expect(posted.outcome).toBe('executed');
    expect(statusOnly.relayExecutor.run).toHaveBeenCalledTimes(1);
    expect(statusOnly.relayExecutor.run).toHaveBeenCalledWith(expectedRevParseArgv(), { timeoutMs: 60_000 });
    expect(statusOnly.runGitCommand).not.toHaveBeenCalled();

    const merging = composedHarness({});
    await merging.attemptRepository.saveAttempt(attempt);
    const merged = await merging.forgeAction.performForgeAction(request('merge-pr', { pullRequestNumber: 12 }));
    expect(merged).toEqual({ outcome: 'executed', headSha: HEAD_A });
    expect(merging.relayExecutor.run).toHaveBeenCalledTimes(1);
    expect(merging.relayExecutor.run).toHaveBeenCalledWith(expectedRevParseArgv(), { timeoutMs: 60_000 });
    expect(merging.runGitCommand).not.toHaveBeenCalled();
    expect(merging.readGitHead).not.toHaveBeenCalled();
    expect(merging.readGitHeadOverSsh).not.toHaveBeenCalled();
    expect(merging.readGitHeadLocally).not.toHaveBeenCalled();
  });

  it('agy attempt works with a local bare relay without requiring FLEET_FORGE_PUSH_ORIGIN', async () => {
    expect(process.env.FLEET_FORGE_PUSH_ORIGIN).toBeUndefined();
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);
    const direct = directHarness({
      attempt,
      route: { route: 'local' },
      resolveRelayTarget: relayTargetFromHandoff,
    });

    await expect(direct.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_A);
    expect(direct.runGitCommand.mock.calls).toEqual([
      [['fetch', '--force', '--', BARE, `${HEAD_A}:refs/heads/${BRANCH}`]],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);

    const composed = composedHarness({ route: { route: 'local' } });
    await composed.attemptRepository.saveAttempt(attempt);
    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));
    expect(result).toEqual({ outcome: 'executed', pullRequestNumber: 12, headSha: HEAD_A });
    expect(composed.runGitCommand.mock.calls).toEqual([
      [['fetch', '--force', '--', BARE, `${HEAD_A}:refs/heads/${BRANCH}`]],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);
  });

  it('agy attempt with moved relay head returns the relay sha without fetching or pushing, and ForgeActionAdapter refuses moved head', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);
    const moved = makeExecutor(runResult({ stdout: `${HEAD_B}\n` }));
    const direct = directHarness({ attempt, relayExecutor: moved, resolveRelayTarget: relayTargetFromHandoff });

    await expect(direct.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_B);
    await expect(direct.verify(BRANCH, request('push-to-pr'))).resolves.toBe(HEAD_B);
    expect(direct.runGitCommand).not.toHaveBeenCalled();

    const composed = composedHarness({ relayExecutor: makeExecutor(runResult({ stdout: `${HEAD_B}\n` })) });
    await composed.attemptRepository.saveAttempt(attempt);
    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));
    expect(result).toEqual({
      outcome: 'refused',
      refusalKind: 'other',
      reason: `Moved head: branch ${BRANCH} is at ${HEAD_B}, expected ${HEAD_A}`,
    });
    expect(composed.runGitCommand).not.toHaveBeenCalled();
    expect(composed.runGh).not.toHaveBeenCalled();
  });

  it('agy attempt without a resolved relay target or with a changed or legacy relay host throws without touching the container clone', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);

    const missingResolver = directHarness({ attempt });
    await expect(missingResolver.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      'Cannot verify or push agy attempt att-1: no bare relay target is recorded',
    );
    expectNoContainerTouch(missingResolver);
    expect(missingResolver.executorForRecordedHost).not.toHaveBeenCalled();

    for (const resolved of [null, undefined, 'relay', 7] as const) {
      const harness = directHarness({
        attempt,
        resolveRelayTarget: (() => resolved) as unknown as RelayTargetResolver,
      });
      await expect(harness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
        'Cannot verify or push agy attempt att-1: no bare relay target is recorded',
      );
      expectNoContainerTouch(harness);
      expect(harness.executorForRecordedHost).not.toHaveBeenCalled();
      expect(harness.relayExecutor.run).not.toHaveBeenCalled();
    }

    const throwing = directHarness({
      attempt,
      resolveRelayTarget: async () => {
        throw new Error('resolver exploded');
      },
    });
    await expect(throwing.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow('resolver exploded');
    expectNoContainerTouch(throwing);
    expect(throwing.executorForRecordedHost).not.toHaveBeenCalled();

    const noHandoff = directHarness({
      attempt: makeAttempt('att-1', AGY_RUNNER, false),
      resolveRelayTarget: relayTargetFromHandoff,
    });
    await expect(noHandoff.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      'no bare relay target is recorded',
    );
    expectNoContainerTouch(noHandoff);
    expect(noHandoff.executorForRecordedHost).not.toHaveBeenCalled();

    for (const hostName of [null, '', '   '] as const) {
      const legacyHost = directHarness({
        attempt,
        resolveRelayTarget: () => ({ barePath: BARE, relayHost: { ...LANE_HOST, hostName } }),
      });
      await expect(legacyHost.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
        'Refusing relay operation for att-1: relay host has no recorded hostName',
      );
      expectNoContainerTouch(legacyHost);
      expect(legacyHost.executorForRecordedHost).not.toHaveBeenCalled();
      expect(legacyHost.relayExecutor.run).not.toHaveBeenCalled();
    }

    const noHostName = directHarness({
      attempt,
      resolveRelayTarget: () => ({ barePath: BARE, relayHost: { ...LANE_HOST, hostName: undefined } }),
    });
    await expect(noHostName.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow('no recorded hostName');
    expectNoContainerTouch(noHostName);

    const changed = directHarness({
      attempt,
      resolveRelayTarget: relayTargetFromHandoff,
      resolution: () => ({ ok: false, reason: 'the recorded host lane-host changed' }),
    });
    await expect(changed.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      'the recorded host lane-host changed',
    );
    expectNoContainerTouch(changed);
    expect(changed.relayExecutor.run).not.toHaveBeenCalled();

    const legacyExecutor = directHarness({
      attempt,
      resolveRelayTarget: relayTargetFromHandoff,
      resolution: () => ({ ok: true, executor: makeExecutor() }),
    });
    await expect(legacyExecutor.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      'Refusing relay operation for att-1: relay host must be a confirmed installation host',
    );
    expectNoContainerTouch(legacyExecutor);

    const unknownAttempt = directHarness({ attempt: null, resolveRelayTarget: relayTargetFromHandoff });
    await expect(unknownAttempt.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      'No attempt is recorded for att-1',
    );

    const composed = composedHarness({});
    await composed.attemptRepository.saveAttempt(makeAttempt('att-1', AGY_RUNNER, false));
    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));
    expect(result.outcome).toBe('ambiguous');
    expect(composed.runGh).not.toHaveBeenCalled();
    expect(composed.runGitCommand).not.toHaveBeenCalled();
    expect(composed.readGitHead).not.toHaveBeenCalled();
    expect(composed.readGitHeadOverSsh).not.toHaveBeenCalled();
    expect(composed.readGitHeadLocally).not.toHaveBeenCalled();
  });

  it('unsafe branch name, HEAD, unusable bare path, unsafe ssh host, and failed or non-40-hex relay rev-parse throw before any git fetch or push', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, true);
    const unsafeBranches = [
      'HEAD',
      '',
      '-rf',
      '/lead',
      'a..b',
      'a//b',
      'a/',
      'a.',
      'a.lock',
      'a b',
      'a\nb',
      'a\0b',
      'x'.repeat(201),
      '.',
      '.hidden',
      'topic/.hidden',
      'topic/name.lock',
      'topic/name.',
      'topic./name',
    ];
    for (const branch of unsafeBranches) {
      expect(() => assertSafeBranchName(branch)).toThrow('Refusing forge head check: unsafe branch name');
      const resolveRelayTarget = vi.fn(() => relayOf());
      const harness = directHarness({ attempt, resolveRelayTarget });
      await expect(harness.verify(branch, request('push-and-open-pr', { branchName: branch }))).rejects.toThrow(
        'Refusing forge head check: unsafe branch name',
      );
      expect(resolveRelayTarget).not.toHaveBeenCalled();
      expect(harness.executorForRecordedHost).not.toHaveBeenCalled();
      expect(harness.relayExecutor.run).not.toHaveBeenCalled();
      expectNoContainerTouch(harness);
    }
    for (const branch of [BRANCH, 'a', 'topic/name', 'a.b/c-d_e', 'x'.repeat(200)]) {
      expect(() => assertSafeBranchName(branch)).not.toThrow();
    }
    expect(() => assertSafeBranchName(42)).toThrow('unsafe branch name');
    expect(() => assertSafeBranchName(undefined)).toThrow('unsafe branch name');
    try {
      assertSafeBranchName('a b');
    } catch (error) {
      expect(String(error)).not.toContain('a b');
    }

    const unsafePaths = [
      '',
      'relative/path',
      '/',
      '/trailing/',
      '/a/../b',
      '/a/./b',
      '/a/-bad',
      '/a b',
      '/a\0b',
      `/${'a'.repeat(512)}`,
      '/a//b',
      '/-lead',
    ];
    for (const barePath of unsafePaths) {
      expect(() => assertUsableRelayPath(barePath)).toThrow('Refusing forge head check: unusable relay path');
      const harness = directHarness({
        attempt,
        resolveRelayTarget: () => ({ barePath, relayHost: LANE_HOST }),
      });
      await expect(harness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
        'Refusing forge head check: unusable relay path',
      );
      expect(harness.executorForRecordedHost).not.toHaveBeenCalled();
      expect(harness.relayExecutor.run).not.toHaveBeenCalled();
      expectNoContainerTouch(harness);
      const executor = makeExecutor();
      await expect(readRelayBranchHead(executor, barePath, BRANCH)).rejects.toThrow('unusable relay path');
      expect(executor.run).not.toHaveBeenCalled();
    }
    expect(() => assertUsableRelayPath(BARE)).not.toThrow();
    expect(() => assertUsableRelayPath(undefined)).toThrow('unusable relay path');
    expect(() => assertUsableRelayPath('/a'.repeat(1))).not.toThrow();

    const executorForUnsafeBranch = makeExecutor();
    await expect(readRelayBranchHead(executorForUnsafeBranch, BARE, 'HEAD')).rejects.toThrow('unsafe branch name');
    expect(executorForUnsafeBranch.run).not.toHaveBeenCalled();

    const sshHostHarness = directHarness({
      attempt,
      route: { route: 'ssh', alias: '-oProxyCommand=evil' },
      resolveRelayTarget: relayTargetFromHandoff,
    });
    await expect(sshHostHarness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(
      "Refusing to fetch from unsafe SSH host: '-oProxyCommand=evil'",
    );
    expect(sshHostHarness.runGitCommand).not.toHaveBeenCalled();
    const directRunGit = vi.fn(async () => '');
    await expect(
      fetchAndPushBranchFromRelay({
        relayRoute: { route: 'ssh', alias: '-oProxyCommand=evil' },
        barePath: BARE,
        branchName: BRANCH,
        headSha: HEAD_A,
        pushArgs: ['push', 'origin', 'x'],
        runGitCommand: directRunGit,
      }),
    ).rejects.toThrow('unsafe SSH host');
    expect(directRunGit).not.toHaveBeenCalled();

    for (const [label, badInput] of [
      ['branch', { branchName: 'a b' }],
      ['path', { barePath: '/a/../b' }],
      ['head', { headSha: 'G'.repeat(40) }],
      ['uppercase head', { headSha: 'A'.repeat(40) }],
      ['short head', { headSha: 'abc' }],
    ] as const) {
      const runGit = vi.fn(async () => '');
      const goodInput = {
        relayRoute: { route: 'local' } as RecordedHeadRoute,
        barePath: BARE,
        branchName: BRANCH,
        headSha: HEAD_A,
        pushArgs: ['push', 'origin', 'x'],
        runGitCommand: runGit,
      };
      await expect(fetchAndPushBranchFromRelay({ ...goodInput, ...badInput })).rejects.toThrow(Error);
      expect(runGit, label).not.toHaveBeenCalled();
    }

    const failures: readonly (() => ReturnType<typeof makeExecutor>)[] = [
      () => makeExecutor(runResult({ exitCode: 1, stdout: '' })),
      () => makeExecutor(runResult({ exitCode: null })),
      () => makeExecutor(runResult({ exitCode: null, errorCode: 'timeout' })),
      () => makeExecutor(runResult({ signal: 'SIGTERM' })),
      () => makeExecutor(runResult({ stdout: 'not-a-sha\n' })),
      () => makeExecutor(runResult({ stdout: '' })),
      () => makeExecutor(runResult({ stdout: `${'A'.repeat(40)}\n` })),
      () => makeExecutor(runResult({ stdout: `${'1'.repeat(64)}\n` })),
      () =>
        makeExecutor(async () => {
          throw new Error('executor exploded');
        }),
    ];
    for (const build of failures) {
      const relayExecutor = build();
      const harness = directHarness({ attempt, relayExecutor, resolveRelayTarget: relayTargetFromHandoff });
      await expect(harness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow(Error);
      expect(relayExecutor.run).toHaveBeenCalledTimes(1);
      expectNoContainerTouch(harness);

      const composed = composedHarness({ relayExecutor: build() });
      await composed.attemptRepository.saveAttempt(attempt);
      const result = await composed.forgeAction.performForgeAction(
        request('post-status', {
          status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
        }),
      );
      expect(result.outcome).toBe('ambiguous');
      expect(composed.runGh).not.toHaveBeenCalled();
      expect(composed.runGitCommand).not.toHaveBeenCalled();
    }

    const leaking = makeExecutor(runResult({ exitCode: 128, stdout: '', stderr: 'secret-stderr-text' }));
    const leakError = await readRelayBranchHead(leaking, BARE, BRANCH).then(
      () => null,
      (error: unknown) => error,
    );
    expect(leakError).toBeInstanceOf(Error);
    expect((leakError as Error).message).not.toContain('secret-stderr-text');

    const unsafeNested = composedHarness({});
    await unsafeNested.attemptRepository.saveAttempt(attempt);
    const nested = await unsafeNested.forgeAction.performForgeAction(
      request('post-status', {
        branchName: 'topic/.hidden',
        status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
      }),
    );
    expect(nested.outcome).toBe('ambiguous');
    expect(unsafeNested.relayExecutor.run).not.toHaveBeenCalled();
    expect(unsafeNested.runGh).not.toHaveBeenCalled();
    expect(unsafeNested.runGitCommand).not.toHaveBeenCalled();
  });

  it('an agy attempt whose worktree another host holds verifies HEAD there and pushes it', async () => {
    const attempt = makeAttempt('att-1', AGY_RUNNER, false);
    const composed = composedHarness({ relayExecutor: cloneExecutor() });
    await composed.workOrderRepository.saveWorkOrder(WORK_ORDER);
    hostMock.resolve = () => ({
      ok: true,
      executor: composed.relayExecutor,
      hostSpec: {},
      worktreeHostName: 'lane-host',
    });
    await composed.attemptRepository.saveAttempt(attempt);

    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));

    expect(result).toEqual({ outcome: 'executed', pullRequestNumber: 12, headSha: HEAD_A });
    expect(composed.readGitHeadOverSsh).toHaveBeenCalledWith(CONTAINER_WORKTREE, SSH_ALIAS);
    expect(composed.runGitCommand.mock.calls).toEqual([
      [fetchFromClone(SSH_ALIAS)],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);
  });

  it('an agy attempt whose worktree another host holds is not pushed after its HEAD moved', async () => {
    const composed = composedHarness({});
    hostMock.resolve = () => ({
      ok: true,
      executor: composed.relayExecutor,
      hostSpec: {},
      worktreeHostName: 'lane-host',
    });
    composed.readGitHeadOverSsh.mockResolvedValue(HEAD_B);
    await composed.attemptRepository.saveAttempt(makeAttempt('att-1', AGY_RUNNER, false));

    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));

    expect(result).toEqual({
      outcome: 'refused',
      refusalKind: 'other',
      reason: `Moved head: branch ${BRANCH} is at ${HEAD_B}, expected ${HEAD_A}`,
    });
    expect(composed.runGitCommand).not.toHaveBeenCalled();
  });

  it('an agy attempt whose named worktree host does not resolve is refused and never read from a relay', async () => {
    const composed = composedHarness({
      options: {
        installation: {
          schemaVersion: 2,
          hosts: { 'agy-lanes': { roles: ['lane-runner'], runner: { kind: 'agy', worktreeHost: 'lane-host' } } },
        },
      } as unknown as ComposeExecutionHostsInput['options'],
      resolveRelayTarget: relayTargetFromHandoff,
    });
    const reason = 'recorded host lane-host changed or was removed';
    hostMock.resolve = (recorded) =>
      (recorded as AttemptRunnerRecord).hostName === LANE_HOST.hostName
        ? { ok: true, executor: composed.relayExecutor, hostSpec: {} }
        : { ok: false, reason };
    await composed.attemptRepository.saveAttempt(makeAttempt('att-1', AGY_RUNNER, true));

    const result = await composed.forgeAction.performForgeAction(request('push-and-open-pr'));

    expect(result.outcome).toBe('ambiguous');
    expect(composed.relayExecutor.run).not.toHaveBeenCalled();
    expect(composed.runGitCommand).not.toHaveBeenCalled();
    expect(composed.runGh).not.toHaveBeenCalled();
  });

  it('opencode and legacy attempts check HEAD in the worktree and push from the clone', async () => {
    const opencodeAttempt = makeAttempt('att-1', LANE_HOST, false);
    const resolveRelayTarget = vi.fn(() => relayOf());
    const opencode = directHarness({
      attempt: opencodeAttempt, resolveRelayTarget, relayExecutor: cloneExecutor(), clonePath: CLONE,
    });
    await expect(opencode.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_A);
    expect(resolveRelayTarget).not.toHaveBeenCalled();
    expect(opencode.executorForRecordedHost).toHaveBeenCalledWith(LANE_HOST);
    expect(opencode.readGitHeadOverSsh).toHaveBeenCalledWith(CONTAINER_WORKTREE, SSH_ALIAS);
    expect(opencode.runGitCommand.mock.calls).toEqual([
      [fetchFromClone(SSH_ALIAS)],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);

    const opencodeToPr = directHarness({
      attempt: opencodeAttempt, relayExecutor: cloneExecutor(), clonePath: CLONE,
    });
    await expect(opencodeToPr.verify(BRANCH, request('push-to-pr'))).resolves.toBe(HEAD_A);
    expect(opencodeToPr.runGitCommand.mock.calls[1]).toEqual([['push', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]]);

    const opencodeStatus = directHarness({ attempt: opencodeAttempt });
    await expect(opencodeStatus.verify(BRANCH, request('post-status'))).resolves.toBe(HEAD_A);
    expect(opencodeStatus.runGitCommand).not.toHaveBeenCalled();

    const opencodeLocal = directHarness({ attempt: opencodeAttempt, route: { route: 'local' } });
    await expect(opencodeLocal.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_A);
    expect(opencodeLocal.readGitHeadLocally).toHaveBeenCalledWith(CONTAINER_WORKTREE);
    expect(opencodeLocal.runGitCommand).not.toHaveBeenCalled();

    const legacyAttempt = makeAttempt('att-1', null, false);
    const legacy = directHarness({
      attempt: legacyAttempt,
      worktreeSshHost: 'legacy-host',
      resolveRelayTarget,
      clonePath: CLONE,
      resolution: () => ({ ok: true, executor: cloneExecutor() }),
    });
    await expect(legacy.verify(BRANCH, request('push-and-open-pr'))).resolves.toBe(HEAD_A);
    expect(resolveRelayTarget).not.toHaveBeenCalled();
    expect(legacy.executorForRecordedHost).toHaveBeenCalledWith(null);
    expect(legacy.readGitHead).toHaveBeenCalledWith(CONTAINER_WORKTREE, 'legacy-host');
    expect(legacy.runGitCommand.mock.calls).toEqual([
      [fetchFromClone('legacy-host')],
      [['push', '-f', 'origin', `${HEAD_A}:refs/heads/${BRANCH}`]],
    ]);
  });
});

describe('push from the clone', () => {
  it('pushes nothing when no clone is recorded for the attempt', async () => {
    const harness = directHarness({ attempt: makeAttempt('att-1', LANE_HOST, false), relayExecutor: cloneExecutor() });
    await expect(harness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow('no clone is recorded');
    expect(harness.runGitCommand).not.toHaveBeenCalled();
  });

  it('pushes nothing over an unsafe ssh host and asks that host nothing', async () => {
    const harness = directHarness({
      attempt: makeAttempt('att-1', LANE_HOST, false), relayExecutor: cloneExecutor(), clonePath: CLONE,
      route: { route: 'ssh', alias: '-oProxyCommand=x' },
    });
    await expect(harness.verify(BRANCH, request('push-and-open-pr'))).rejects.toThrow('unsafe SSH host');
    expect(harness.relayExecutor.run).not.toHaveBeenCalled();
    expect(harness.runGitCommand).not.toHaveBeenCalled();
  });
});

describe('relay target from handoff', () => {
  it('reads the relay from the recorded handoff and nothing else', () => {
    expect(relayTargetFromHandoff(makeAttempt('att-1', AGY_RUNNER, true))).toEqual({
      barePath: BARE,
      relayHost: LANE_HOST,
    });
    expect(relayTargetFromHandoff(makeAttempt('att-1', AGY_RUNNER, false))).toBeNull();
    expect(relayTargetFromHandoff({ ...makeAttempt('att-1', AGY_RUNNER, false), handoff: null })).toBeNull();
  });
});

describe('agy runners of a host that names a worktree host', () => {
  function compose(worktreeHost: string | undefined, resolves = true) {
    hostMock.resolve = () =>
      resolves ? { ok: true, executor: makeExecutor(), hostSpec: {} } : { ok: false, reason: 'gone' };
    const hosts = {
      'agy-lanes': {
        transport: 'ssh',
        sshAlias: 'agy-ssh',
        worktreeRoot: '/srv/agy/worktrees',
        roles: ['lane-runner'],
        runner: {
          kind: 'agy',
          guard: { sshAlias: 'guard-ssh', command: '/opt/guard --check-hashes' },
          ...(worktreeHost === undefined ? {} : { worktreeHost }),
        },
      },
    };
    const composed = composeExecutionHosts({
      options: { installation: { hosts } } as never,
      installationModel: { hosts } as never,
      agyHost: { name: 'agy-lanes', mode: 'edit-only', sshAlias: 'agy-ssh' },
      roleExecutors: { worktree: {} as never, orchestrator: {} as never, verifier: {} as never },
      reviewLocatorRef: { locator: undefined },
      runnerProfile: undefined as never,
      executorForHostName: () => ({ ok: true, executor: makeExecutor() }),
      runGhSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      ghBinaryCandidates: [],
      forgeRead: {} as never,
      forgeActionOverrides: () => ({}),
      readGitHeadOverSsh: async () => HEAD_A,
      readGitHeadLocally: async () => HEAD_A,
      readGitHead: async () => HEAD_A,
      headRouteForExecutor: () => ({ route: 'ssh', alias: SSH_ALIAS }),
      runGitCommand: async () => '',
    });
    const recorded = composed.runnerForAttempt.runnerForAttempt({
      runner: { ...AGY_RUNNER, model: null },
    });
    return { dispatch: composed.agyRunner, recorded };
  }

  const guardOf = (runner: unknown): unknown =>
    (runner as { options: { guard?: unknown } }).options.guard;

  it('wraps both the dispatch runner and the recorded-attempt runner, with the guard', () => {
    const { dispatch, recorded } = compose('lane-host');
    expect(dispatch).toBeInstanceOf(AgyWorktreeRunnerAdapter);
    expect(recorded.ok && recorded.runner).toBeInstanceOf(AgyWorktreeRunnerAdapter);
    const inner = (recorded as unknown as { runner: { options: { inner: unknown } } }).runner.options.inner;
    expect(guardOf(inner)).toBeDefined();
  });

  it('leaves a host without a worktree host as it was', () => {
    const { dispatch, recorded } = compose(undefined);
    expect(dispatch).toBeInstanceOf(AgyRunnerAdapter);
    expect(recorded.ok && recorded.runner).toBeInstanceOf(AgyRunnerAdapter);
    expect(recorded.ok && guardOf(recorded.runner)).toBeUndefined();
  });

  it('gives a homed host no runner when its worktree host does not resolve', () => {
    const { dispatch, recorded } = compose('lane-host', false);
    expect(dispatch).toBeUndefined();
    expect(recorded.ok).toBe(false);
  });
});
