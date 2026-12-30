import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import {
  checkCloneConfigTrusted,
  normaliseRepositoryUrl,
  pinnedLocalGitArgv,
} from '../GitClonePinning.helper.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { ConductorHaltAdapter } from '../ConductorHaltAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';
import { CancelPreparedAttemptUseCase } from '../../../application/use-cases/CancelPreparedAttemptUseCase.use-case.js';
import { StartLaneRunUseCase } from '../../../application/use-cases/StartLaneRunUseCase.use-case.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  PrepareLaneWorktreeRequest,
  ResolveBaseTipRequest,
  WorkspacePort,
} from '../../../application/ports/out/WorkspacePort.out-port.js';

const BASE = 'a'.repeat(40);
const TIP = 'b'.repeat(40);
const CLONE = '/tmp/fleet-example-clone';
const WORKTREE = '/tmp/fleet-example-worktrees/0123abcdef0123abcdef0123abcdef01';
const EXPECTED = 'https://forge.example/atlas/repo';

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4097,
  host: null,
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const request: PrepareLaneWorktreeRequest = {
  clonePath: CLONE,
  worktreePath: WORKTREE,
  branch: 'fleet/run-01JB0000000000000000000000',
  baseCommit: BASE,
  recordedHost: RECORDED_HOST,
  expectedRepository: EXPECTED,
};

const tipRequest: ResolveBaseTipRequest = {
  clonePath: CLONE,
  baseBranch: 'main',
  recordedHost: RECORDED_HOST,
  expectedRepository: EXPECTED,
};

const ok = (stdout = ''): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (exitCode: number): CommandRunResult => ({ exitCode, signal: null, stdout: '', stderr: '' });
const urls = (...values: string[]): CommandRunResult => ok(values.map((value) => value + '\0').join(''));

const URL_ARGV = pinnedLocalGitArgv(CLONE, [
  'config', '-z', '--local', '--includes', '--get-all', 'remote.origin.url',
]);
const isUrlRead = (argv: readonly string[]): boolean => argv.join('\0') === URL_ARGV.join('\0');

const REFUSED = { outcome: 'refused', reason: 'clone-config-untrusted', keys: ['remote.origin.url'] };

/** An adapter whose executor answers the URL read through `urlAnswer`, and the address in use through `inUse` or the same. */
function harness(urlAnswer: () => CommandRunResult, inUse?: (push: boolean) => CommandRunResult | undefined) {
  const calls: { argv: string[]; options: CommandRunOptions | undefined }[] = [];
  const executor: CommandExecutorPort = {
    async run(argv, options) {
      calls.push({ argv: [...argv], options });
      if (isUrlRead(argv)) return urlAnswer();
      if (argv.includes('get-url')) return inUse?.(argv.includes('--push')) ?? ok(urlAnswer().stdout.replace(/\0$/, '\n'));
      if (argv.includes('ls-remote')) return ok(`${TIP}\trefs/heads/main\n`);
      if (argv[0] === 'test' || argv.includes('rev-parse')) return failed(1);
      return ok();
    },
  };
  const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
  return { adapter, executor, calls };
}

/** Both start-path calls give `expected`, and nothing runs past the URL read. */
async function expectBothStop(
  urlAnswer: () => CommandRunResult,
  expected: object,
  expectedRepository: string = EXPECTED,
): Promise<void> {
  const { adapter, calls } = harness(urlAnswer);
  expect(await adapter.prepareLaneWorktree!({ ...request, expectedRepository })).toEqual(expected);
  expect(await adapter.resolveBaseTip!({ ...tipRequest, expectedRepository })).toEqual(expected);
  expect(calls).toHaveLength(4);
  expect([calls[1]!.argv, calls[3]!.argv]).toEqual([URL_ARGV, URL_ARGV]);
}

describe('normaliseRepositoryUrl', () => {
  it('gives one canonical form for https, ssh and host:path spellings', () => {
    const same = [
      'https://forge.example/atlas/repo',
      'https://Forge.Example/atlas/repo.git',
      'https://forge.example/atlas/repo/',
      'https://forge.example:443/atlas/repo.git/',
      'https://user@forge.example/atlas/repo',
      'ssh://git@FORGE.example/atlas/repo.git',
      'ssh://git@forge.example:22/atlas/repo',
      'git@forge.example:atlas/repo.git',
      'forge.example:atlas/repo/',
    ];
    for (const url of same) {
      expect(normaliseRepositoryUrl(url), url).toBe('forge.example/atlas/repo');
    }
  });

  it('keeps a non-default port and the path case', () => {
    expect(normaliseRepositoryUrl('ssh://git@forge.example:2222/atlas/repo')).toBe('forge.example:2222/atlas/repo');
    expect(normaliseRepositoryUrl('https://forge.example/Atlas/repo')).toBe('forge.example/Atlas/repo');
  });

  it('gives file addresses and absolute paths their own canonical form', () => {
    for (const url of ['/srv/git/repo', '/srv/git/repo.git/', 'file:///srv/git/repo.git', 'file:///srv/git/repo/']) {
      expect(normaliseRepositoryUrl(url), url).toBe('file:/srv/git/repo');
    }
  });

  it('rejects other schemes, relative paths and malformed addresses', () => {
    const rejected = [
      'http://forge.example/atlas/repo',
      'git://forge.example/atlas/repo',
      'ext::command',
      'helper::https://forge.example/atlas/repo',
      'atlas/repo',
      './atlas/repo',
      '../repo',
      'file://relative/repo',
      'file://',
      '/',
      '',
      'https://forge.example',
      'https://forge.example/',
      'https:///atlas/repo',
      'https://forge.example/atlas/repo?x=1',
      'https://forge.example/atlas/repo#x',
      'https://forge.example/atlas repo',
      'https://forge.example/atlas/repo\0',
      'ssh://-option/atlas/repo',
      'git@forge.example:',
    ];
    for (const url of rejected) {
      expect(normaliseRepositoryUrl(url), JSON.stringify(url)).toBeNull();
    }
  });
});

describe('start path origin URL check', () => {
  it('proceeds when origin names the expected repository in another spelling', async () => {
    const { adapter, calls } = harness(() => urls('git@Forge.Example:atlas/repo.git'));
    expect(await adapter.prepareLaneWorktree!(request)).toEqual({ outcome: 'prepared' });
    expect(await adapter.resolveBaseTip!(tipRequest)).toEqual({ outcome: 'resolved', tip: TIP });
    expect(calls.find((call) => isUrlRead(call.argv))!.options?.maxBufferBytes).toBe(1_048_576);
  });

  it('matches a bare path with its file URL, and neither with a remote address', async () => {
    const local = { ...tipRequest, expectedRepository: '/srv/git/repo' };
    expect(await harness(() => urls('file:///srv/git/repo.git')).adapter.resolveBaseTip!(local))
      .toEqual({ outcome: 'resolved', tip: TIP });
    await expectBothStop(() => urls('git@forge.example:srv/git/repo'), REFUSED, '/srv/git/repo');
    await expectBothStop(() => urls('/forge.example/atlas/repo'), REFUSED);
  });

  it.each([
    ['another repository', ok('https://other.example/atlas/repo.git\n'), REFUSED],
    ['no address', ok('\n'), REFUSED],
    ['a failed read', failed(128), { outcome: 'unknown' }],
  ])('stops when git answers %s as the address in use', async (_, answer, expected) => {
    const { adapter, calls } = harness(() => urls('https://forge.example/atlas/repo.git'), () => answer);
    expect(await adapter.prepareLaneWorktree!(request)).toEqual(expected);
    expect(await adapter.resolveBaseTip!(tipRequest)).toEqual(expected);
    expect(calls).toHaveLength(6);
  });

  it('stops when only the push address is another repository', async () => {
    const { adapter } = harness(
      () => urls('https://forge.example/atlas/repo.git'),
      (push) => (push ? ok('https://other.example/atlas/repo.git\n') : undefined),
    );
    expect(await adapter.prepareLaneWorktree!(request)).toEqual(REFUSED);
    expect(await adapter.resolveBaseTip!(tipRequest)).toEqual(REFUSED);
  });

  it.each([
    ['a rewrite to another repository', 'url.https://other.example/.insteadOf', 'https://forge.example/', REFUSED],
    ['a rewrite of pushes to another repository', 'url.https://other.example/.pushInsteadOf', 'https://forge.example/', REFUSED],
    ['a push address of another repository', 'remote.origin.pushurl', 'https://other.example/atlas/repo.git', REFUSED],
    ['a second address', 'remote.origin.url', 'https://other.example/atlas/repo.git', REFUSED],
    ['a rewrite to the ssh form of the same repository', 'url.git@forge.example:.insteadOf', 'https://forge.example/', { outcome: 'trusted' }],
  ])('judges %s in the user configuration with real git', async (_, key, value, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), 'origin-in-use-'));
    try {
      const env = { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: path.join(root, 'user'), GIT_CONFIG_NOSYSTEM: '1' };
      const git = (...args: string[]): string => execFileSync('git', args, { env, encoding: 'utf8' });
      git('init', '-q', root);
      git('-C', root, 'remote', 'add', 'origin', 'https://forge.example/atlas/repo.git');
      git('config', '--global', key, value);
      const executor: CommandExecutorPort = {
        run: async (argv) => ok(execFileSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8' })),
      };
      expect(await checkCloneConfigTrusted(executor, root, 10_000, 'https://forge.example/atlas/repo')).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not read the URL when no repository is expected', async () => {
    const { adapter, calls } = harness(() => failed(1));
    const bare: ResolveBaseTipRequest = { clonePath: CLONE, baseBranch: 'main', recordedHost: RECORDED_HOST };
    expect(await adapter.resolveBaseTip!(bare)).toEqual({ outcome: 'resolved', tip: TIP });
    expect(calls.some((call) => isUrlRead(call.argv))).toBe(false);
  });

  it('refuses prepareLaneWorktree and resolveBaseTip when remote.origin.url differs from expectedRepository without echoing the URL', async () => {
    for (const other of [
      'https://forge.example/atlas/other',
      'https://other.example/atlas/repo',
      'ssh://forge.example:2222/atlas/repo',
    ]) {
      // Exact equality: the answer has no field that could carry the URL.
      await expectBothStop(() => urls(other), REFUSED);
    }
  });

  it('refuses disallowed schemes in remote.origin.url or expectedRepository', async () => {
    for (const url of [
      'http://forge.example/atlas/repo',
      'git://forge.example/atlas/repo',
      'ext::forge.example/atlas/repo',
      'atlas/repo',
    ]) {
      await expectBothStop(() => urls(url), REFUSED);
      await expectBothStop(() => urls(EXPECTED), REFUSED, url);
    }
  });

  it('refuses every start when expectedRepository does not normalise', async () => {
    // Identical on both sides, so only the normalising can refuse it.
    await expectBothStop(() => urls('atlas/repo'), REFUSED, 'atlas/repo');
  });

  it('refuses when remote.origin.url is absent, empty, or multi-valued', async () => {
    await expectBothStop(() => failed(1), REFUSED);
    await expectBothStop(() => ok(), REFUSED);
    await expectBothStop(() => urls(''), REFUSED);
    await expectBothStop(() => urls(EXPECTED, EXPECTED), REFUSED);
    await expectBothStop(() => urls(EXPECTED, ''), REFUSED);
  });

  it('refuses on max-buffer during remote.origin.url read', async () => {
    await expectBothStop(
      () => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'overrun', errorCode: 'max-buffer' }),
      REFUSED,
    );
  });

  it('returns unknown when remote.origin.url config read fails, times out, or throws', async () => {
    const answers: (() => CommandRunResult)[] = [
      () => failed(128),
      () => ({ exitCode: null, signal: null, stdout: '', stderr: '' }),
      () => ({ ...urls(EXPECTED), error: 'spawn failed' }),
      () => ({ ...failed(1), error: 'spawn failed' }),
      () => {
        throw new Error('timed out');
      },
    ];
    for (const answer of answers) {
      await expectBothStop(answer, { outcome: 'unknown' });
      expect(await checkCloneConfigTrusted(harness(answer).executor, CLONE, 1000, EXPECTED))
        .toEqual({ outcome: 'unknown' });
    }
  });
});

describe('StartLaneRunUseCase expected repository', () => {
  const NOW = '2026-10-27T10:00:00.000Z';
  const PROFILE_REPOSITORY = 'https://forge.example/atlas/profile-repo';

  /** A start that ends at the brief step, over in-memory stores. */
  async function start(workspace: Pick<WorkspacePort, 'prepareLaneWorktree' | 'resolveBaseTip'>) {
    const attemptRepo = new AttemptRepositoryAdapter();
    const executionJournal = new ExecutionJournalAdapter();
    const useCase = new StartLaneRunUseCase({
      workOrderRepo: {
        findWorkOrderById: async () => ({
          id: 'wo-example-1',
          projectId: 'project-example-1',
          taskId: 'task-example-1',
          laneId: 'lane-example-1',
          repository: 'repo-example-1',
          baseCommit: BASE,
          ownedPaths: ['packages/example/src'],
          policyRevision: 'policy-example-1',
          prerequisiteWorkOrderIds: [],
          state: 'approved' as const,
          revision: 1,
          createdAtIso: NOW,
          updatedAtIso: NOW,
        }),
      },
      profileRead: {
        readProjectProfile: async () => ({
          projectId: 'project-example-1',
          status: 'active' as const,
          repository: PROFILE_REPOSITORY,
          clones: { 'lane-example': { path: CLONE, worktreeRoot: '/tmp/fleet-example-worktrees' } },
          gateProcedures: [],
          revision: 1,
        }),
      },
      halt: new ConductorHaltAdapter(),
      capacity: {
        hostServesProject: () => ({ serves: true }),
        reserveFirst: async () => ({
          outcome: 'reserved' as const,
          hostName: 'lane-example',
          hostKind: 'opencode' as const,
          worktreePath: WORKTREE,
          transport: 'local' as const,
          sshAlias: null,
          port: 41001,
        }),
      },
      executionJournal,
      workspace,
      prepareBrief: {
        prepareBriefPackage: async () => ({ outcome: 'rejected' as const, reason: 'example rejection' }),
        previewBriefPackage: async () => {
          throw new Error('not used in this test');
        },
      },
      attemptRepo,
      runRepo: new LaneRunRepositoryAdapter(),
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      cancelPreparedAttempt: new CancelPreparedAttemptUseCase({ attemptRepo, journal: executionJournal }),
      computeDigest: () => 'd'.repeat(64),
      isProxy: types.isProxy,
    });
    return await useCase.startLaneRun({
      runId: 'run-01JB0000000000000000000000',
      attemptId: 'attempt-example-1',
      tier: 2,
      runPolicyRevision: 'policy-example-1',
      nowIso: NOW,
      brief: {
        workOrderId: 'wo-example-1',
        projectId: 'project-example-1',
        taskId: 'task-example-1',
        laneId: 'lane-example-1',
        repository: 'repo-example-1',
        baseCommit: BASE,
        policyRevision: 'policy-example-1',
        modelAssignment: {
          model: 'model-example-1',
          variant: 'default',
          fallbackModel: 'model-example-2',
          seatTool: 'opencode',
        },
        seatPlan: {
          version: 1,
          'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
          fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
          review: [],
        },
        independentReviewer: 'reviewer-model-example-1',
        ownedPaths: ['packages/example/src'],
        permissions: [],
        acceptanceChecks: [],
        allowedPathPrefixes: ['packages/example/src'],
        acceptanceSpec: {
          commitRequired: true,
          diffCheck: true,
          commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
        },
        stepLimit: 40,
        timeLimitSeconds: 2700,
        resourceBounds: {},
        expectedArtifacts: [],
        ownerDecisionReferences: [],
        contextDecisions: [],
        prNotes: { hardToUndo: 'none', assumptions: 'none', challengeThis: 'none' },
      },
    });
  }

  it('forwards the profile repository to resolveBaseTip and prepareLaneWorktree', async () => {
    const forwarded: (string | undefined)[] = [];
    await start({
      resolveBaseTip: async (tip) => {
        forwarded.push(tip.expectedRepository);
        return { outcome: 'resolved', tip: TIP };
      },
      prepareLaneWorktree: async (prepare) => {
        forwarded.push(prepare.expectedRepository);
        return { outcome: 'prepared' };
      },
    });
    expect(forwarded).toEqual([PROFILE_REPOSITORY, PROFILE_REPOSITORY]);
  });

  it('reports a differing origin as an incomplete worktree step naming the key and no URL', async () => {
    const { adapter } = harness(() => urls('https://forge.example/atlas/elsewhere'));
    const result = await start(adapter);
    expect(result).toMatchObject({
      outcome: 'incomplete',
      step: 'worktree',
      reason: 'worktree-clone-config-untrusted: remote.origin.url',
    });
    expect(JSON.stringify(result)).not.toContain('forge.example');
  });
});
