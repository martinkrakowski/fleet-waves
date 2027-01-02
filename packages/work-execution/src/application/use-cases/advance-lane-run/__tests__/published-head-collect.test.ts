/**
 * A round is collected only on top of the head its run has published. Real git repositories with a remote and the
 * real commit, workspace and collection code; the stores are in-memory and the pull request read is a fake.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { laneStartPrompt } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord, LaneFolderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import type { LaneRunJournalOutcome } from '../../../../domain/lane-run-journal.js';
import {
  laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry, planCollectManifestRetry, type LaneRunResultReasonCode,
} from '../../../../domain/lane-run-step-facts.js';
import { parkCausesOf } from '../../../../domain/park-causes.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { rebuiltCommitMessage, WorkspaceAdapter } from '../../../../infrastructure/adapters/WorkspaceAdapter.adapter.js';
import type { AttemptArtifactPort } from '../../../ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../../ports/out/CommandExecutorPort.out-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { CollectAttemptArtifactsUseCase } from '../../CollectAttemptArtifactsUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase } from '../../CommitEditOnlyAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const BRANCH = 'fleet/' + RUN_ID;
const NOW = '2026-12-16T12:00:00.000Z';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 60, expectedArtifacts: [] });
const RUNNER = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: 'model-1', variant: null };
const SEAT = { id: 'fx-1', model: 'model-1', tool: 'opencode' };
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const executor: CommandExecutorPort = {
  run: (argv, options) => new Promise((resolve) => {
    const child = execFile(argv[0]!, argv.slice(1), { env: GIT_ENV }, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      resolve({ exitCode: typeof code === 'number' ? code : null, signal: null, stdout, stderr });
    });
    if (options?.input !== undefined) {
      child.stdin?.end(options.input);
    }
  }),
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** Write one file and commit everything; `amend` replaces the checked-out commit. */
function commit(dir: string, content: string, ...flags: string[]): string {
  writeFileSync(join(dir, 'lane.txt'), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'work', ...flags);
  return git(dir, 'rev-parse', 'HEAD');
}

type Publication = readonly [step: 'open-pr' | 'push', round: number, head: string, outcome: LaneRunJournalOutcome, code: LaneRunResultReasonCode];

function stepKey(step: 'open-pr' | 'push', round: number, head: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round, step, seatIndex: 0, head12: head.slice(0, 12), retry: null, attemptOrdinal: null,
  });
  if (!built.ok) {
    throw new Error('fixture key');
  }
  return built.key;
}

/** Two published rounds and the ended third one, whose seat has not committed yet. */
async function setup(laneFolder?: LaneFolderRecord) {
  const root = mkdtempSync(join(tmpdir(), 'published-head-'));
  roots.push(root);
  const remote = join(root, 'remote.git');
  const worktree = join(root, 'lane');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote], { env: GIT_ENV });
  git(remote, 'config', 'receive.autogc', 'false');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', worktree], { env: GIT_ENV });
  const base = commit(worktree, 'base\n');
  git(worktree, 'checkout', '--quiet', '-b', BRANCH);
  const first = commit(worktree, 'first\n');
  const second = commit(worktree, 'second\n');
  git(worktree, 'push', '--quiet', remote, BRANCH);

  const attemptOf = (index: number, head: string | null): AttemptRecord => ({
    id: `attempt-${index}`, workOrderId: 'wo-1', kind: index === 1 ? 'initial' : 'fix', fixNumber: index - 1,
    priorAttemptId: index === 1 ? null : `attempt-${index - 1}`, worktreePath: worktree, baseCommit: base,
    state: head === null ? 'ended' : 'collected', outcome: head === null ? null : 'done',
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST), briefPackagePath: '.lane/brief-package',
    sessionId: 'session-1',
    completionReceipt: { attemptId: `attempt-${index}`, sessionId: 'session-1', endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false },
    artifacts: head === null ? null : { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'missing' },
    runner: RUNNER, seatPlan: { version: 1, 'first-pass': [SEAT], fix: [SEAT], review: [] },
    seatSelection: { role: index === 1 ? 'first-pass' : 'fix', seatIndex: 0, seatId: 'fx-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none', createdAtIso: NOW, updatedAtIso: NOW,
    ...(laneFolder === undefined ? {} : { laneFolder }),
  });
  const run = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: 0, review: null }, round: 2, attemptIds: ['attempt-1', 'attempt-2', 'attempt-3'],
    prNumber: 7, branchName: BRANCH, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  });
  if (!run.success) {
    throw new Error('fixture must be a valid run');
  }

  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  let minted = 0;
  const newUlid = () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0');
  await runRepo.create(run.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-12-16T12:09:00.000Z', nowIso: NOW });
  for (const attempt of [attemptOf(1, first), attemptOf(2, second), attemptOf(3, null)]) {
    await attemptRepo.saveAttempt(attempt);
  }
  const artifactPort = {
    readBriefManifest: async () => MANIFEST,
    readBriefFile: async () => PROSE,
    verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    collectCompletedAttemptArtifacts: async () => {
      const headCommit = git(worktree, 'rev-parse', 'HEAD');
      return { outcome: 'collected', artifacts: { headCommit, commitsSinceBase: [headCommit], collectedArtifactPaths: [], notes: 'missing' } };
    },
  } as unknown as AttemptArtifactPort;
  const workspace = new WorkspaceAdapter({ executor });
  const pullRequest = { state: 'open', isCrossRepository: false, headSha: second, headRef: BRANCH };
  const reads: unknown[] = [];
  const deps: { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] } = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, artifactPort,
    isProxy: types.isProxy,
    reconcileAttempt: { reconcileAttempt: async () => { throw new Error('not expected'); } },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    commitEditOnlyAttempt: new CommitEditOnlyAttemptUseCase({
      attemptRepo, journal: executionJournal, workspace, artifactPort,
      laneDiffCheckFor: () => null, editOnlyModeOf: () => 'not-edit-only',
    }),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({ attemptRepo, journal: executionJournal, artifactPort }),
    publishedHead: workspace,
    forgeRead: {
      readPullRequest: async (request: unknown) => {
        reads.push(request);
        return { outcome: 'found', pullRequest };
      },
    } as never,
  };
  const publish = async ([step, round, head, outcome, code]: Publication) => {
    const key = stepKey(step, round, head);
    await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, null, NOW));
    await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, key, outcome, code, NOW));
  };
  await publish(['open-pr', 0, first, 'completed', 'pr-opened']);
  await publish(['push', 1, second, 'reconciled', 'observed-done']);
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, `${RUN_ID}/r2/dispatch/0/a3`, 'attempt-3', NOW));
  await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, `${RUN_ID}/r2/dispatch/0/a3`, 'completed', 'dispatch-started', NOW));
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, 'collecting', NOW));
  const advance = () => new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW,
  });
  return {
    deps, worktree, remote, base, first, second, pullRequest, reads, publish, advance, runJournal, executionJournal,
    headOf: () => git(worktree, 'rev-parse', 'HEAD'),
    collectedHead: async () => (await attemptRepo.findAttemptById('attempt-3'))?.artifacts?.headCommit,
    collectDetail: async () =>
      (await runJournal.listForRun(RUN_ID)).find((entry) => entry.kind === 'result' && entry.key?.includes('/collect/'))?.detail,
  };
}

/** The real adapter, keeping every command that writes a commit or moves a ref. */
function recordingAdapter() {
  const commands: (readonly string[])[] = [];
  const adapter = new WorkspaceAdapter({
    executor: { run: (argv, options) => { commands.push(argv); return executor.run(argv, options); } },
  });
  return {
    adapter,
    writes: () => commands.filter((argv) => argv.includes('commit-tree') || argv.includes('update-ref')),
  };
}

/** The checked-out branch and every ref with its commit. */
function refsOf(dir: string): string {
  return git(dir, 'symbolic-ref', 'HEAD') + '\n' + git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
}

type Lane = Awaited<ReturnType<typeof setup>>;
const COLLECTED = { outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' };
const REFUSED = { outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' };
const UNKNOWN = { outcome: 'acted', step: 'collect', result: 'ambiguous', reasonCode: 'edit-only-unknown' };

describe('collecting a round of a run that has published', () => {
  it('rebuilds an amended commit on the published head, with the same content and a plain push', async () => {
    const lane = await setup();
    const amended = commit(lane.worktree, 'third\n', '--amend');
    expect(git(lane.worktree, 'rev-parse', `${amended}^`)).toBe(lane.first);

    expect(await lane.advance()).toMatchObject(COLLECTED);

    const head = lane.headOf();
    expect(head).not.toBe(amended);
    expect(await lane.collectedHead()).toBe(head);
    expect(git(lane.worktree, 'rev-list', '--parents', '--max-count=1', head)).toBe(`${head} ${lane.second}`);
    expect(git(lane.worktree, 'rev-parse', `${head}^{tree}`)).toBe(git(lane.worktree, 'rev-parse', `${amended}^{tree}`));
    expect(git(lane.worktree, 'log', '-1', '--format=%B', head)).toBe(rebuiltCommitMessage('attempt-3').trim());
    expect(git(lane.worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(git(lane.worktree, 'status', '--porcelain')).toBe('');
    expect(await lane.collectDetail()).toBe('published-head-kept');
    // The collection itself pushed nothing; the later push needs no force.
    expect(git(lane.remote, 'rev-parse', BRANCH)).toBe(lane.second);
    git(lane.worktree, 'push', '--quiet', lane.remote, BRANCH);
    expect(git(lane.remote, 'rev-parse', BRANCH)).toBe(head);
  }, 30_000);

  it('does not rebuild an amended commit of a lane that works in a repository of its own', async () => {
    const lane = await setup({ form: 'own', baseCommit: 'c'.repeat(40), receivedHead: null });
    const amended = commit(lane.worktree, 'third\n', '--amend');
    const recorded = recordingAdapter();
    lane.deps.publishedHead = recorded.adapter;
    expect(await lane.advance()).toMatchObject(REFUSED);
    expect(await lane.collectDetail()).toBe('own-lane-not-rebuilt');
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([amended, undefined]);
    expect(recorded.writes()).toEqual([]);
    expect(await lane.advance()).toMatchObject({ outcome: 'parked', reason: 'step-refused', qualifier: 'collect' });

    const entries = await lane.runJournal.listForRun(RUN_ID);
    expect(parkCausesOf(entries, RUN_ID, 2, types.isProxy).causes[0]).toMatchObject({
      step: 'collect', reasonCode: 'collect-refused', detail: 'own-lane-not-rebuilt',
    });
    expect(planCollectManifestRetry(entries, RUN_ID, 2, types.isProxy)).toMatchObject({ kind: 'mint', retry: 1 });
  }, 30_000);

  it('collects a new commit as it is and asks the forge nothing', async () => {
    const lane = await setup();
    const added = commit(lane.worktree, 'third\n');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([added, added]);
    expect(await lane.collectDetail()).toBeNull();
    expect(lane.reads).toEqual([]);
  }, 30_000);

  it('keeps the rebuilt commit when the collection is repeated after a crash', async () => {
    const lane = await setup();
    commit(lane.worktree, 'third\n', '--amend');
    const collector = lane.deps.collectAttemptArtifacts;
    lane.deps.collectAttemptArtifacts = { collectAttemptArtifacts: async () => { throw new Error('crash'); } } as never;
    await expect(lane.advance()).rejects.toThrow('crash');
    const rebuilt = lane.headOf();
    expect(git(lane.worktree, 'rev-parse', `${rebuilt}^`)).toBe(lane.second);

    const recorded = recordingAdapter();
    const answers: unknown[] = [];
    lane.deps.publishedHead = {
      keepPublishedHead: async (request) => {
        const answer = await recorded.adapter.keepPublishedHead(request);
        answers.push(answer);
        return answer;
      },
    };
    lane.deps.collectAttemptArtifacts = collector;
    const refs = refsOf(lane.worktree);
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', reasonCode: 'collected' });
    expect(answers).toEqual([{ outcome: 'contained' }]);
    expect(recorded.writes()).toEqual([]);
    expect(refsOf(lane.worktree)).toBe(refs);
    expect(await lane.collectedHead()).toBe(rebuilt);
  }, 30_000);

  it('collects an amended commit that was never published', async () => {
    const lane = await setup();
    commit(lane.worktree, 'unpublished\n');
    const amended = commit(lane.worktree, 'third\n', '--amend');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.collectedHead()).toBe(amended);
  }, 30_000);

  const refusals: readonly (readonly [string, (lane: Lane) => void | Promise<void>])[] = [
    ['the history was squashed further down', (lane) => {
      git(lane.worktree, 'reset', '--quiet', '--soft', lane.base);
      commit(lane.worktree, 'third\n');
    }],
    ['another commit follows the amended one', (lane) => { commit(lane.worktree, 'fourth\n'); }],
    ['only the message was amended', (lane) => {
      git(lane.worktree, 'reset', '--quiet', '--hard', lane.second);
      git(lane.worktree, 'commit', '--quiet', '--amend', '-m', 'another message');
    }],
    ['the pull request shows another head', (lane) => { lane.pullRequest.headSha = lane.first; }],
    ['the pull request is closed', (lane) => { lane.pullRequest.state = 'closed'; }],
    ['the pull request comes from another repository', (lane) => { lane.pullRequest.isCrossRepository = true; }],
    ['the pull request and the worktree have another branch than the run', (lane) => {
      lane.pullRequest.headRef = 'other';
      git(lane.worktree, 'checkout', '--quiet', '-b', 'other');
    }],
    ['the forge does not answer', (lane) => {
      lane.deps.forgeRead = { readPullRequest: async () => { throw new Error('down'); } } as never;
    }],
    ['the forge is not wired', (lane) => { delete lane.deps.forgeRead; }],
    ['a later push has no proven result', (lane) => lane.publish(['push', 2, 'e'.repeat(40), 'refused', 'forge-refused'])],
    ['another branch is checked out', (lane) => { git(lane.worktree, 'checkout', '--quiet', '-b', 'other'); }],
    ['no branch is checked out', (lane) => { git(lane.worktree, 'checkout', '--quiet', '--detach'); }],
    ['a merge is in progress', (lane) => { writeFileSync(join(lane.worktree, '.git', 'MERGE_HEAD'), lane.base + '\n'); }],
  ];
  it.each(refusals)('parks with the cause and moves nothing when %s', async (_name, change) => {
    const lane = await setup();
    commit(lane.worktree, 'third\n', '--amend');
    await change(lane);
    const head = lane.headOf();

    expect(await lane.advance()).toMatchObject(REFUSED);
    expect(await lane.collectDetail()).toBe('published-head-replaced');
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([head, undefined]);
    expect(git(lane.remote, 'rev-parse', BRANCH)).toBe(lane.second);
    expect(await lane.advance()).toMatchObject({ outcome: 'parked', reason: 'step-refused' });

    const entries = await lane.runJournal.listForRun(RUN_ID);
    expect(parkCausesOf(entries, RUN_ID, 2, types.isProxy).causes[0]).toMatchObject({
      step: 'collect', reasonCode: 'collect-refused', detail: 'published-head-replaced',
    });
    // Once the branch is put right by hand, a resume collects it again.
    expect(planCollectManifestRetry(entries, RUN_ID, 2, types.isProxy)).toMatchObject({ kind: 'mint', retry: 1 });
  }, 30_000);

  const unknowns: readonly (readonly [string, (lane: Lane) => void | Promise<void>])[] = [
    ['the comparison is not wired', (lane) => { delete lane.deps.publishedHead; }],
    ['no collected attempt holds the published head', (lane) => lane.publish(['push', 2, 'e'.repeat(40), 'completed', 'pushed'])],
    ['git does not answer', (lane) => {
      lane.deps.publishedHead = new WorkspaceAdapter({
        executor: { run: async () => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out' }) },
      });
    }],
    ['only the ancestry question has no answer', (lane) => {
      lane.deps.publishedHead = new WorkspaceAdapter({
        executor: {
          run: async (argv, options) => argv.includes('merge-base')
            ? { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out' }
            : executor.run(argv, options),
        },
      });
    }],
  ];
  it.each(unknowns)('parks as unknown and moves nothing when %s', async (_name, change) => {
    const lane = await setup();
    commit(lane.worktree, 'third\n', '--amend');
    await change(lane);
    const head = lane.headOf();
    expect(await lane.advance()).toMatchObject(UNKNOWN);
    expect(await lane.collectDetail()).toBe('published-head-unreadable');
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([head, undefined]);
    expect(await lane.advance()).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
  }, 30_000);
});

describe('WorkspaceAdapter keepPublishedHead', () => {
  it('runs no command for a malformed request', async () => {
    const commands: unknown[] = [];
    const adapter = new WorkspaceAdapter({
      executor: { run: async (argv) => { commands.push(argv); return { exitCode: 0, signal: null, stdout: '', stderr: '' }; } },
    });
    const valid = { worktreePath: '/lanes/wt-1', publishedHead: 'a'.repeat(40), attemptId: 'attempt-1', rebuildOnBranch: null };
    for (const bad of [{ worktreePath: 'lane' }, { publishedHead: '--all' }, { attemptId: 'a b' }, { rebuildOnBranch: '' }]) {
      expect(await adapter.keepPublishedHead({ ...valid, ...bad })).toEqual({ outcome: 'error', reason: 'invalid request' });
    }
    expect(commands).toEqual([]);
  });

  /** Merge a new commit of main into the checked-out lane branch. */
  function mergeMain(lane: Lane): string {
    git(lane.worktree, 'checkout', '--quiet', 'main');
    writeFileSync(join(lane.worktree, 'main.txt'), 'main\n');
    git(lane.worktree, 'add', '-A');
    git(lane.worktree, 'commit', '--quiet', '-m', 'main moves');
    git(lane.worktree, 'checkout', '--quiet', BRANCH);
    git(lane.worktree, 'merge', '--quiet', '--no-ff', '--no-edit', 'main');
    return git(lane.worktree, 'rev-parse', 'HEAD');
  }

  const merges: readonly (readonly [string, (lane: Lane) => string])[] = [
    ['the published head is a merge and the round is one commit on its lane parent', (lane) => {
      const published = mergeMain(lane);
      git(lane.worktree, 'reset', '--quiet', '--hard', lane.second);
      commit(lane.worktree, 'third\n');
      return published;
    }],
    ['the round is a merge on the parent of the published commit', (lane) => {
      const published = commit(lane.worktree, 'third\n');
      git(lane.worktree, 'reset', '--quiet', '--hard', lane.second);
      mergeMain(lane);
      return published;
    }],
  ];
  it.each(merges)('writes nothing when %s', async (_name, build) => {
    const lane = await setup();
    const publishedHead = build(lane);
    // Both heads have the same first parent; only the number of parents tells them apart.
    expect(git(lane.worktree, 'rev-parse', `${publishedHead}^1`, 'HEAD^1')).toBe(`${lane.second}\n${lane.second}`);
    const refs = refsOf(lane.worktree);
    const { adapter, writes } = recordingAdapter();
    expect(await adapter.keepPublishedHead({
      worktreePath: lane.worktree, publishedHead, attemptId: 'attempt-3', rebuildOnBranch: BRANCH,
    })).toEqual({ outcome: 'replaced' });
    expect(writes()).toEqual([]);
    expect(refsOf(lane.worktree)).toBe(refs);
  }, 30_000);

  it('writes nothing in a clone with a setting that is not trusted', async () => {
    const lane = await setup();
    const amended = commit(lane.worktree, 'third\n', '--amend');
    git(lane.worktree, 'config', 'filter.example.smudge', 'cat');
    expect(await new WorkspaceAdapter({ executor }).keepPublishedHead({
      worktreePath: lane.worktree, publishedHead: lane.second, attemptId: 'attempt-3', rebuildOnBranch: BRANCH,
    })).toMatchObject({ outcome: 'error' });
    expect(lane.headOf()).toBe(amended);
  }, 30_000);

  it('moves nothing when the branch moved during the rebuild', async () => {
    const lane = await setup();
    commit(lane.worktree, 'third\n', '--amend');
    let moved = '';
    const adapter = new WorkspaceAdapter({
      executor: {
        run: async (argv, options) => {
          if (argv.includes('update-ref')) {
            moved = commit(lane.worktree, 'late\n');
          }
          return executor.run(argv, options);
        },
      },
    });
    expect(await adapter.keepPublishedHead({
      worktreePath: lane.worktree, publishedHead: lane.second, attemptId: 'attempt-3', rebuildOnBranch: BRANCH,
    })).toEqual({ outcome: 'replaced' });
    expect(lane.headOf()).toBe(moved);
  }, 30_000);
});

describe('the lines a commit message must not carry', () => {
  const CO_AUTHOR = 'Co-authored-by: Example <example@example.invalid>';

  /** One more commit of the round, with exactly this message. */
  function commitMessage(lane: Lane, content: string, message: string, ...flags: string[]): string {
    commit(lane.worktree, content, ...flags);
    git(lane.worktree, 'commit', '--quiet', '--amend', '--cleanup=verbatim', '-m', message);
    return git(lane.worktree, 'rev-parse', 'HEAD');
  }

  /** The raw commit object, trailing newlines included. */
  function rawCommit(lane: Lane, head: string): string {
    return execFileSync('git', ['-C', lane.worktree, 'cat-file', 'commit', head], { env: GIT_ENV, encoding: 'utf8' });
  }

  async function notes(lane: Lane): Promise<string[]> {
    const entries = await lane.executionJournal.listJournalEntriesForAttempt('attempt-3');
    return entries.flatMap(({ detail }) => (detail?.startsWith('commit messages ') ? [detail] : []));
  }

  it('leave the commits of the round before the head is collected, and nothing else changes', async () => {
    const lane = await setup();
    const one = commitMessage(lane, 'third\n', `One\n\nWhy – it is needed.\n\n${CO_AUTHOR}\nRefs: 12\n`);
    const two = commitMessage(lane, 'fourth\n', 'Two\n');
    const three = commitMessage(lane, 'fifth\n', `Three\n\nBody  \n\n${CO_AUTHOR}\n`);
    writeFileSync(join(lane.worktree, 'late.txt'), 'not committed\n');

    expect(await lane.advance()).toMatchObject(COLLECTED);

    const head = lane.headOf();
    expect(await lane.collectedHead()).toBe(head);
    const commits = git(lane.worktree, 'rev-list', '--reverse', `${lane.second}..${head}`).split('\n');
    expect(commits).toHaveLength(3);
    const expected = [
      rawCommit(lane, one).replace(CO_AUTHOR + '\n', ''),
      rawCommit(lane, two).replace(`parent ${one}`, `parent ${commits[0]}`),
      rawCommit(lane, three).replace(`parent ${two}`, `parent ${commits[1]}`).replace(`\n${CO_AUTHOR}\n`, ''),
    ];
    // Tree, author, committer and dates are in the compared objects.
    expect(commits.map((commitId) => rawCommit(lane, commitId))).toEqual(expected);
    expect(git(lane.worktree, 'rev-parse', `${commits[0]}^`)).toBe(lane.second);
    expect(git(lane.worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(git(lane.worktree, 'status', '--porcelain')).toBe('?? late.txt');
    expect(await notes(lane)).toEqual(['commit messages cleaned, head ' + head.slice(0, 12)]);
  }, 30_000);

  const lines: readonly (readonly [string, boolean])[] = [
    [CO_AUTHOR, true],
    ['CO-AUTHORED-BY: Example <example@example.invalid>', true],
    ['Claude-Session: https://claude.ai/code/session_1', true],
    ['🤖 Generated with [Claude Code](https://claude.com/claude-code)', true],
    ['Generated with Claude', true],
    ['https://claude.ai/code/session_1', true],
    ['Session: https://claude.ai/code/session_1', true],
    ['- Session: https://claude.ai/code/session_1', true],
    ['--Session-Link: <https://claude.ai/code/session_1>', true],
    ['Implemented-By: agy model-1', false],
    ['Fleet-Attempt: attempt-3', false],
    ['Generated with the sync command.', false],
    ['The check refuses a Co-Authored-By: line.', false],
    ['See https://claude.ai/code/docs for the format.', false],
  ];
  it.each(lines)('are decided in one place: %s', async (line, removed) => {
    const lane = await setup();
    const head = commitMessage(lane, 'third\n', `Work\n\n${line}\n\nEnd\n`);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(rawCommit(lane, lane.headOf())).toBe(removed ? rawCommit(lane, head).replace(line + '\n', '') : rawCommit(lane, head));
    expect(lane.headOf() === head).toBe(!removed);
  }, 30_000);

  it('are found beside a line of 200,000 hyphens, which is read in linear time and stays', async () => {
    const lane = await setup();
    const long = '-'.repeat(200_000);
    // Too long for an argument of `git commit`, so the object is written from its text.
    const raw = rawCommit(lane, commit(lane.worktree, 'third\n')) + `\n${long}\n${CO_AUTHOR}\n`;
    const head = execFileSync('git', ['-C', lane.worktree, 'hash-object', '-t', 'commit', '-w', '--stdin'], { env: GIT_ENV, input: raw });
    git(lane.worktree, 'update-ref', 'HEAD', head.toString().trim());
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(rawCommit(lane, lane.headOf()) === raw.replace(CO_AUTHOR + '\n', '')).toBe(true);
  }, 30_000);

  it('stay out of a commit of an earlier round, which is never written again', async () => {
    const lane = await setup();
    git(lane.worktree, 'commit', '--quiet', '--amend', '-m', `Second\n\n${CO_AUTHOR}`);
    const reviewed = lane.headOf();
    const added = commit(lane.worktree, 'third\n');
    const adapter = new WorkspaceAdapter({ executor });
    const clean = () => adapter.cleanCommitMessages({ worktreePath: lane.worktree, sinceCommit: reviewed });
    expect(await clean()).toEqual({ outcome: 'clean' });
    expect(lane.headOf()).toBe(added);
    // Beside a commit of this round that is written again, the earlier one keeps its id and its line.
    const own = commitMessage(lane, 'fourth\n', `Work\n\n${CO_AUTHOR}\n`);
    expect(await clean()).toEqual({ outcome: 'cleaned', headCommit: lane.headOf() });
    expect(lane.headOf()).not.toBe(own);
    expect(git(lane.worktree, 'rev-parse', 'HEAD~2')).toBe(reviewed);
    expect(rawCommit(lane, reviewed)).toContain(CO_AUTHOR);
  }, 30_000);

  it('are gone after a collection that stopped half way and is repeated', async () => {
    const lane = await setup();
    commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    const collector = lane.deps.collectAttemptArtifacts;
    lane.deps.collectAttemptArtifacts = { collectAttemptArtifacts: async () => { throw new Error('crash'); } } as never;
    await expect(lane.advance()).rejects.toThrow('crash');
    const cleaned = lane.headOf();
    lane.deps.collectAttemptArtifacts = collector;
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([cleaned, cleaned]);
    expect(await notes(lane)).toHaveLength(1);
  }, 30_000);

  it('leave an amended published commit to be rebuilt as before', async () => {
    const lane = await setup();
    commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`, '--amend');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.collectDetail()).toBe('published-head-kept');
    expect(git(lane.worktree, 'rev-parse', 'HEAD^')).toBe(lane.second);
    expect(await notes(lane)).toEqual(['commit messages left as they are: not-linear']);
  }, 30_000);

  it('are read in a commit without a parent, which is never written again', async () => {
    const lane = await setup();
    const adapter = new WorkspaceAdapter({ executor });
    git(lane.worktree, 'checkout', '--quiet', '--orphan', 'alone');
    for (const [message, answer] of [
      ['Work\n', { outcome: 'clean' }],
      [`Work\n\n${CO_AUTHOR}\n`, { outcome: 'left', reason: 'not-linear' }],
    ] as const) {
      git(lane.worktree, 'update-ref', '-d', 'HEAD');
      git(lane.worktree, 'commit', '--quiet', '--allow-empty', '--cleanup=verbatim', '-m', message);
      const head = lane.headOf();
      expect(await adapter.cleanCommitMessages({ worktreePath: lane.worktree, sinceCommit: lane.second })).toEqual(answer);
      expect(lane.headOf()).toBe(head);
    }
  }, 30_000);

  const kept: readonly (readonly [string, string, (lane: Lane) => void])[] = [
    ['the round merged another branch', 'not-linear', (lane) => {
      git(lane.worktree, 'checkout', '--quiet', '-b', 'side', lane.second);
      git(lane.worktree, 'commit', '--quiet', '--allow-empty', '-m', 'side');
      git(lane.worktree, 'checkout', '--quiet', BRANCH);
      git(lane.worktree, 'merge', '--quiet', '--no-ff', '--no-edit', 'side');
    }],
    ['a commit was already pushed', 'already-pushed', (lane) => {
      git(lane.worktree, 'update-ref', 'refs/remotes/origin/lane', 'HEAD');
      commit(lane.worktree, 'fourth\n');
    }],
    ['there are more commits than the limit', 'too-many-commits', (lane) => {
      for (let index = 0; index < 20; index += 1) {
        git(lane.worktree, 'commit', '--quiet', '--allow-empty', '-m', 'more');
      }
    }],
    ['the subject itself is such a line', 'message-fixed', (lane) => {
      git(lane.worktree, 'commit', '--quiet', '--amend', '-m', CO_AUTHOR, '-m', 'Body');
    }],
    ['the message has an encoding of its own', 'message-fixed', (lane) => {
      git(lane.worktree, '-c', 'i18n.commitEncoding=ISO-8859-1', 'commit', '--quiet', '--amend', '--no-edit');
    }],
    ['the message is not valid UTF-8', 'message-fixed', (lane) => {
      const raw = Buffer.concat([Buffer.from(rawCommit(lane, 'HEAD')), Buffer.from([0xff, 0x0a])]);
      const head = execFileSync('git', ['-C', lane.worktree, 'hash-object', '-t', 'commit', '-w', '--stdin'], { env: GIT_ENV, input: raw });
      git(lane.worktree, 'update-ref', 'HEAD', head.toString().trim());
    }],
    ['a cherry-pick is in progress', 'worktree-busy', (lane) => {
      writeFileSync(join(lane.worktree, '.git', 'CHERRY_PICK_HEAD'), lane.base + '\n');
    }],
    ['no branch is checked out', 'worktree-busy', (lane) => { git(lane.worktree, 'checkout', '--quiet', '--detach'); }],
  ];
  it.each(kept)('stay, and the round is collected with a note, when %s', async (_name, reason, change) => {
    const lane = await setup();
    commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    change(lane);
    const head = lane.headOf();
    const refs = git(lane.worktree, 'for-each-ref', '--format=%(refname) %(objectname)');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect([lane.headOf(), await lane.collectedHead()]).toEqual([head, head]);
    expect(git(lane.worktree, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(refs);
    expect(await notes(lane)).toEqual(['commit messages left as they are: ' + reason]);
  }, 30_000);

  /** The real commands, with one answer replaced or one thing done before a command runs. */
  function adapterWith(step: string, act: (argv: readonly string[]) => Promise<string | null>): WorkspaceAdapter {
    return new WorkspaceAdapter({
      executor: {
        run: async (argv, options) => {
          const answer = argv.includes(step) ? await act(argv) : null;
          return answer === null ? executor.run(argv, options) : { exitCode: 0, signal: null, stdout: answer, stderr: '' };
        },
      },
    });
  }

  const doubts: readonly (readonly [string, string, (lane: Lane) => (argv: readonly string[]) => Promise<string | null>, object])[] = [
    ['the clone has a setting that is not trusted', 'rev-list', (lane) => {
      git(lane.worktree, 'config', 'filter.example.smudge', 'cat');
      return async () => null;
    }, { outcome: 'error' }],
    ['git does not list the commits', 'rev-list', () => async () => { throw new Error('down'); }, { outcome: 'error' }],
    ['git answers with the text of another commit', 'cat-file', (lane) => async (argv) =>
      rawCommit(lane, argv.at(-1)!) + 'more\n', { outcome: 'left', reason: 'message-fixed' }],
    ['the first of two commits is not stored', 'hash-object', (lane) => {
      commit(lane.worktree, 'fourth\n');
      let calls = 0;
      return async () => ((calls += 1) === 1 ? 'e'.repeat(40) : null);
    }, { outcome: 'error' }],
    ['the new head has another tree', 'rev-parse', () => async (argv) =>
      argv.filter((arg) => arg.endsWith('^{tree}')).length === 2 ? 'a\nb\n' : null, { outcome: 'error' }],
    ['the lane commits before the branch is moved', 'update-ref', (lane) => async () => {
      commit(lane.worktree, 'late\n');
      return null;
    }, { outcome: 'left', reason: 'head-moved' }],
  ];
  it.each(doubts)('move no branch to an unproved head: %s', async (_name, step, act, answer) => {
    const lane = await setup();
    const head = commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    expect(await adapterWith(step, act(lane)).cleanCommitMessages({ worktreePath: lane.worktree, sinceCommit: lane.second }))
      .toEqual(answer);
    expect(git(lane.worktree, 'rev-list', 'HEAD').split('\n')).toContain(head);
  }, 30_000);

  it('stay, and the round is collected with a note, when git gives no answer', async () => {
    const lane = await setup();
    const head = commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    // No method: no note of its own. An answer without a result: one note.
    for (const [cleanCommitMessages, noted] of [
      [undefined, []],
      [async () => ({ outcome: 'error' as const }), ['commit messages left as they are: no answer']],
    ] as const) {
      const workspace = new WorkspaceAdapter({ executor });
      Object.defineProperty(workspace, 'cleanCommitMessages', { value: cleanCommitMessages });
      const step = new CommitEditOnlyAttemptUseCase({
        attemptRepo: lane.deps.attemptRepo, journal: lane.executionJournal, workspace, artifactPort: lane.deps.artifactPort!,
        laneDiffCheckFor: () => null, editOnlyModeOf: () => 'not-edit-only',
      });
      expect(await step.commitEditOnlyAttempt({ attemptId: 'attempt-3', nowIso: NOW })).toEqual({ outcome: 'not-applicable' });
      expect(await notes(lane)).toEqual(noted);
    }
    expect(lane.headOf()).toBe(head);
  }, 30_000);

  it('stay with one note when the step throws or finds the same reason again', async () => {
    const lane = await setup();
    const head = commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    const workspace = new WorkspaceAdapter({ executor });
    const step = new CommitEditOnlyAttemptUseCase({
      attemptRepo: lane.deps.attemptRepo, journal: lane.executionJournal, workspace, artifactPort: lane.deps.artifactPort!,
      laneDiffCheckFor: () => null, editOnlyModeOf: () => 'not-edit-only',
    });
    const collectTwice = async () => {
      for (let pass = 0; pass < 2; pass += 1) {
        expect(await step.commitEditOnlyAttempt({ attemptId: 'attempt-3', nowIso: NOW })).toEqual({ outcome: 'not-applicable' });
      }
      return notes(lane);
    };
    const real = workspace.cleanCommitMessages.bind(workspace);
    workspace.cleanCommitMessages = async () => { throw new Error('down'); };
    expect(await collectTwice()).toEqual(['commit messages left as they are: no answer']);
    workspace.cleanCommitMessages = real;
    git(lane.worktree, 'update-ref', 'refs/remotes/origin/lane', 'HEAD');
    expect(await collectTwice()).toEqual([
      'commit messages left as they are: no answer', 'commit messages left as they are: already-pushed',
    ]);
    expect(lane.headOf()).toBe(head);
  }, 30_000);

  it('stay in a lane that works in a repository of its own', async () => {
    const lane = await setup({ form: 'own', baseCommit: 'c'.repeat(40), receivedHead: null });
    const head = commitMessage(lane, 'third\n', `Work\n\n${CO_AUTHOR}\n`);
    await lane.advance();
    expect([lane.headOf(), await notes(lane)]).toEqual([head, []]);
  }, 30_000);

  it('are named in the prompt that starts a lane', () => {
    const rule = laneStartPrompt('.lane/brief.md').split('\n').find((line) => line.includes('commit message'));
    for (const name of ['Co-Authored-By', 'Claude-Session', 'Generated with', 'session link']) {
      expect(rule).toContain(name);
    }
  });
});
