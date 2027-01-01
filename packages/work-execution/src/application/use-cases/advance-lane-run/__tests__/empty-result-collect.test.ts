/**
 * An attempt whose commits change nothing is no result. Real git repositories with the real commit, workspace and
 * collection code; the stores are in-memory.
 */
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord, AttemptUsageRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../../domain/value-objects/LaneRunState.vo.js';
import type { StopReasonValue } from '../../../../domain/value-objects/StopReason.vo.js';
import { AttemptArtifactAdapter } from '../../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { WorkspaceAdapter } from '../../../../infrastructure/adapters/WorkspaceAdapter.adapter.js';
import type { AttemptArtifactPort } from '../../../ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../../ports/out/CommandExecutorPort.out-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { CollectAttemptArtifactsUseCase } from '../../CollectAttemptArtifactsUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase } from '../../CommitEditOnlyAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T12:00:00.000Z';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({
  stepLimit: 100, timeLimitSeconds: 60, expectedArtifacts: [], allowedPathPrefixes: ['lane.txt'], ownedPaths: ['lane.txt'],
});
const RUNNER = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: 'model-1', variant: null };
const SEATS = [1, 2].map((n) => ({ id: `seat-${n}`, model: `model-${n}`, tool: 'opencode' }));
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
  run: (argv) => new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env: GIT_ENV }, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      resolve({ exitCode: typeof code === 'number' ? code : null, signal: null, stdout, stderr });
    });
  }),
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(dir: string, content: string): string {
  writeFileSync(join(dir, 'lane.txt'), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'work');
  return git(dir, 'rev-parse', 'HEAD');
}

function emptyCommit(dir: string): string {
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'nothing to do');
  return git(dir, 'rev-parse', 'HEAD');
}

/** The usage of a session whose newest answer failed on a provider's rate limit. */
function rateLimitedUsage(sessionId: string | null): AttemptUsageRecord {
  return {
    source: 'opencode-api', readAtIso: NOW, sessionId, steps: 1, wallSeconds: 89.1, runnerMinutes: 2, tokensInput: 3559,
    tokensOutput: 39, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: 0, model: 'model-1', agent: 'lane',
    reason: null, terminalErrorClass: 'rate-limit', terminalStatusCode: 429, finishReason: 'error',
  };
}

interface LaneOptions {
  /** The commits earlier attempts were collected at, made in the worktree in this order. */
  readonly earlier?: readonly ((dir: string) => string)[];
  /** `first-pass`: every attempt is a first-pass one on its own seat; `fix`: the last one is a fix round. */
  readonly last?: 'first-pass' | 'fix';
  readonly stopReason?: StopReasonValue;
  /** The last seat's start was refused, and the refusal named the first seat as the next one. */
  readonly startRefused?: boolean;
  /** The last attempt's session ended on a provider rate limit. */
  readonly rateLimited?: boolean;
  /** The run's journalled states; the last one is `collecting`, or `seat-failed` after a refused start. */
  readonly states?: readonly LaneRunStateValue[];
}

/** A run whose latest attempt has ended in a real worktree and is not collected yet. */
async function setup({ earlier = [], last = 'first-pass', stopReason = 'none', startRefused = false, states = [], rateLimited = false }: LaneOptions = {}) {
  const worktree = mkdtempSync(join(tmpdir(), 'empty-result-'));
  roots.push(worktree);
  git(worktree, 'init', '--quiet', '--initial-branch=main');
  const base = commit(worktree, 'base\n');
  const heads = earlier.map((make) => make(worktree));

  const latestIndex = heads.length;
  const ids = [...heads, null].map((_, index) => `attempt-${index + 1}`);
  const openState = startRefused ? 'cancelled' as const : 'ended' as const;
  const attemptOf = (index: number): AttemptRecord => {
    const head = heads[index] ?? null;
    const isFix = last === 'fix' && index === latestIndex;
    const seatIndex = isFix ? 0 : index;
    const empty = head !== null && last === 'first-pass';
    return {
      id: ids[index]!, workOrderId: 'wo-1', kind: isFix ? 'fix' : 'initial', fixNumber: isFix ? 1 : 0,
      priorAttemptId: index === 0 ? null : ids[index - 1]!, worktreePath: worktree, baseCommit: base,
      state: head === null ? openState : 'collected', outcome: head === null ? null : empty ? 'no-commit' : 'done',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST), briefPackagePath: '.lane/brief-package',
      sessionId: `session-${index + 1}`,
      completionReceipt: { attemptId: ids[index]!, sessionId: `session-${index + 1}`, endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false },
      artifacts: head === null ? null : { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'missing' },
      runner: RUNNER, seatPlan: { version: 1, 'first-pass': SEATS, fix: SEATS, review: [] },
      seatSelection: { role: isFix ? 'fix' : 'first-pass', seatIndex, seatId: SEATS[seatIndex]!.id, model: SEATS[seatIndex]!.model, tool: 'opencode', variant: null, agent: null },
      stopReason: head === null ? stopReason : empty ? 'no-commit' : 'none', createdAtIso: NOW, updatedAtIso: NOW,
    };
  };
  const round = last === 'fix' ? 1 : 0;
  const run = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: round === 1 ? 0 : null, review: null }, round, attemptIds: ids,
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  });
  if (!run.success) {
    throw new Error('fixture must be a valid run');
  }

  // A failed read of the changed paths only: the collection's own reads still answer.
  const failing = { diff: false };
  const real = new AttemptArtifactAdapter({
    executor: {
      run: (argv, options) => failing.diff && argv.includes('diff')
        ? Promise.resolve({ exitCode: 255, signal: null, stdout: '', stderr: 'connection closed' })
        : executor.run(argv, options),
    },
  });
  const artifactPort = {
    readBriefManifest: async () => MANIFEST,
    readBriefFile: async () => PROSE,
    verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    collectCompletedAttemptArtifacts: real.collectCompletedAttemptArtifacts.bind(real),
    readChangedPaths: real.readChangedPaths.bind(real),
  } as unknown as AttemptArtifactPort;

  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const workspace = new WorkspaceAdapter({ executor });
  let minted = 0;
  const newUlid = () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0');
  await runRepo.create(run.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-12-16T12:09:00.000Z', nowIso: NOW });
  for (const [index, id] of ids.entries()) {
    await attemptRepo.saveAttempt(attemptOf(index));
    const isFix = last === 'fix' && index === latestIndex;
    const key = `${RUN_ID}/r${isFix ? 1 : 0}/dispatch/${isFix ? 0 : index}/a${index + 1}`;
    await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, id, NOW));
    await runJournal.append(startRefused && index === latestIndex
      ? laneRunResultEntry(newUlid(), RUN_ID, key, 'refused', 'runner-refused', NOW, 'next-seat-provider-error-0')
      : laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', 'dispatch-started', NOW));
  }
  for (const state of [...states, startRefused ? 'seat-failed' as const : 'collecting' as const]) {
    await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
  }
  const deps: AdvanceLaneRunDependencies = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, artifactPort,
    isProxy: types.isProxy, sameModelFamily: () => false, worktreeInspect: workspace,
    reconcileAttempt: { reconcileAttempt: async () => { throw new Error('not expected'); } },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    commitEditOnlyAttempt: new CommitEditOnlyAttemptUseCase({
      attemptRepo, journal: executionJournal, workspace, artifactPort,
      laneDiffCheckFor: () => (rateLimited ? { checkLaneDiff: async () => ({ outcome: 'clean' }) } : null), editOnlyModeOf: () => 'not-edit-only',
    }),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({
      attemptRepo, journal: executionJournal, artifactPort,
      ...(rateLimited ? { usage: { readUsage: async ({ attempt }) => ({ outcome: 'read', usage: rateLimitedUsage(attempt.sessionId) }) } } : {}),
    }),
    // Only the key of a fix prepare is looked at, and it is written before these are asked.
    ...(!rateLimited ? {} : { prepareFixAttempt: {}, reviewRequest: {}, prepareBrief: {} } as unknown as Partial<AdvanceLaneRunDependencies>),
  };
  return {
    worktree, failing,
    advance: () => new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW,
    }),
    attempt: () => attemptRepo.findAttemptById(ids[latestIndex]!),
  };
}

const COLLECTED = { outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' };

describe('collecting a first pass whose commits change nothing', () => {
  it('records an empty commit as no-commit and goes to the next seat, never to the gate', async () => {
    const lane = await setup();
    const head = emptyCommit(lane.worktree);

    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({
      state: 'collected', outcome: 'no-commit', stopReason: 'no-commit',
      artifacts: { headCommit: head, commitsSinceBase: [head] },
    });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await lane.advance()).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared', key: `${RUN_ID}/r0/prepare/1/a2`,
    });
  }, 30_000);

  it('records a change and its revert as no-commit', async () => {
    const lane = await setup();
    commit(lane.worktree, 'changed\n');
    commit(lane.worktree, 'base\n');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'no-commit', stopReason: 'no-commit' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
  }, 30_000);

  it('parks as an exhausted seat plan when the last seat adds an empty commit too', async () => {
    const lane = await setup({ earlier: [emptyCommit] });
    emptyCommit(lane.worktree);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'no-commit' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await lane.advance()).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
  }, 30_000);

  it('does not return to a seat with an empty result when a later seat could not start', async () => {
    const lane = await setup({ earlier: [emptyCommit], startRefused: true });
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', key: `${RUN_ID}/r0/prepare/1/a3` });
  }, 30_000);

  it('keeps a stop reason recorded before the collection and still goes to the next seat', async () => {
    const lane = await setup({ stopReason: 'length' });
    emptyCommit(lane.worktree);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'no-commit', stopReason: 'length' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
  }, 30_000);

  const results: readonly (readonly [string, (lane: Awaited<ReturnType<typeof setup>>) => void])[] = [
    ['a commit changes a file', (lane) => { commit(lane.worktree, 'changed\n'); }],
    ['a commit changes only a file mode', (lane) => {
      chmodSync(join(lane.worktree, 'lane.txt'), 0o755);
      git(lane.worktree, 'commit', '--quiet', '-a', '-m', 'mode');
    }],
    ['the changed paths of an empty commit cannot be read', (lane) => {
      emptyCommit(lane.worktree);
      lane.failing.diff = true;
    }],
  ];
  it.each(results)('goes to the gate when %s', async (_name, make) => {
    const lane = await setup();
    make(lane);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'done', stopReason: 'none' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);
});

describe('collecting a fix round that adds an empty commit to real work', () => {
  const work = (dir: string) => commit(dir, 'work\n');

  it('parks as a fix without progress, like a fix round with no commit', async () => {
    const lane = await setup({ earlier: [work], last: 'fix', states: ['code-review', 'fixing'] });
    emptyCommit(lane.worktree);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'done' });
    expect(await lane.advance()).toMatchObject({ outcome: 'parked', reason: 'fix-no-progress' });
  }, 30_000);

  it('gets the one more gate of a clean round that a failed gate drove', async () => {
    const lane = await setup({ earlier: [work], last: 'fix', states: ['gating', 'fixing'] });
    emptyCommit(lane.worktree);
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);

  it('goes to the gate when the round changes a file', async () => {
    const lane = await setup({ earlier: [work], last: 'fix', states: ['code-review', 'fixing'] });
    commit(lane.worktree, 'fixed\n');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);

  it('goes to the gate when the comparison with the earlier head cannot be read', async () => {
    const lane = await setup({ earlier: [work], last: 'fix', states: ['code-review', 'fixing'] });
    emptyCommit(lane.worktree);
    lane.failing.diff = true;
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);
});

describe('collecting a fix round that ended on a provider rate limit', () => {
  const work = (dir: string) => commit(dir, 'work\n');
  const fixRound = (states: readonly LaneRunStateValue[]) => setup({ earlier: [work], last: 'fix', states, rateLimited: true });

  it.each([['review', 'code-review'], ['gate', 'gating']] as const)(
    'gives the same round to the next seat when a failed %s drove it, without a new gate or review',
    async (_name, source) => {
      const lane = await fixRound([source, 'fixing']);
      expect(await lane.advance()).toMatchObject(COLLECTED);
      expect(await lane.attempt()).toMatchObject({ outcome: 'no-commit', stopReason: 'rate-limited' });
      expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
      expect(await lane.advance()).toMatchObject({ step: 'prepare', key: `${RUN_ID}/r1/prepare/1/a3` });
    },
    30_000,
  );

  it('goes to the gate when the round added a commit before the limit', async () => {
    const lane = await fixRound(['code-review', 'fixing']);
    commit(lane.worktree, 'fixed\n');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'done', stopReason: 'none' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);

  it('commits the edits the round left uncommitted and goes to the gate with them', async () => {
    const lane = await fixRound(['code-review', 'fixing']);
    const before = git(lane.worktree, 'rev-parse', 'HEAD');
    writeFileSync(join(lane.worktree, 'lane.txt'), 'half fixed\n');
    expect(await lane.advance()).toMatchObject(COLLECTED);
    expect(await lane.attempt()).toMatchObject({ outcome: 'done', stopReason: 'none' });
    expect(git(lane.worktree, 'rev-parse', 'HEAD~1')).toBe(before);
    expect(git(lane.worktree, 'show', 'HEAD:lane.txt')).toBe('half fixed');
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  }, 30_000);
});
