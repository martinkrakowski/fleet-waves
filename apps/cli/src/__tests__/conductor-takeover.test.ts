import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import type {
  AttemptRecord,
  LaneRunRecord,
  LaneRunStateValue,
  ProjectProfileView,
  ReadPullRequestResult,
  WorkOrderRecord,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { TAKEOVER_HANDOVER_MAX_CHARS, TAKEOVER_MAX_COMMITS_PER_ATTEMPT } from '../conductor-takeover.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-27T12:00:00.000Z';
const RUN = 'run-00000000000000000000000001';
const WORK_ORDER_ID = 'wo-takeover';
const FIRST_HEAD = 'a'.repeat(40);
const SECOND_HEAD = 'b'.repeat(40);
const THIRD_COMMIT = 'c'.repeat(40);
const CLI_ENTRY = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));

const ORDER = {
  id: WORK_ORDER_ID,
  projectId: 'project-1',
  taskId: 'task-1',
  laneId: 'lane-Feature-X',
  repository: 'https://github.com/example/project.git',
  baseCommit: 'd'.repeat(40),
  ownedPaths: ['src/one.ts'],
  policyRevision: 'policy-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as WorkOrderRecord;

const FIRST_ATTEMPT = {
  id: 'attempt-1',
  workOrderId: WORK_ORDER_ID,
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/runs/first',
  baseCommit: 'd'.repeat(40),
  state: 'ended',
  outcome: null,
  briefDigest: null,
  briefPackagePath: '/briefs/first.md',
  sessionId: null,
  completionReceipt: null,
  runner: {
    kind: 'opencode',
    remotePort: 1234,
    host: 'lane-alias',
    hostName: 'lane-host',
    agent: 'lane',
    model: 'example/model',
    variant: 'default',
  },
  artifacts: {
    headCommit: FIRST_HEAD,
    commitsSinceBase: [FIRST_HEAD],
    collectedArtifactPaths: [],
    notes: 'present',
  },
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as AttemptRecord;

const SECOND_ATTEMPT = {
  id: 'attempt-2',
  workOrderId: WORK_ORDER_ID,
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/runs/second',
  baseCommit: 'd'.repeat(40),
  state: 'ended',
  outcome: null,
  briefDigest: null,
  briefPackagePath: '/briefs/second.md',
  sessionId: null,
  completionReceipt: null,
  runner: {
    kind: 'opencode',
    remotePort: 1234,
    host: 'lane-alias',
    hostName: 'lane-host',
    agent: 'lane',
    model: 'example/model',
    variant: 'default',
  },
  artifacts: {
    headCommit: SECOND_HEAD,
    commitsSinceBase: [SECOND_HEAD, THIRD_COMMIT],
    collectedArtifactPaths: [],
    notes: 'present',
  },
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as AttemptRecord;

const FINDING = {
  findingId: 'finding-1',
  severity: 'blocker',
  summary: 'The second attempt still fails its boundary check.',
  filePath: 'src/one.ts',
  line: 12,
} as const;

const RUN_RECORD = {
  runId: RUN,
  workOrderId: WORK_ORDER_ID,
  attemptIds: ['attempt-1', 'attempt-2'],
  branchName: 'fleet/recorded-branch',
  parked: {
    reason: 'gate-unrelated',
    qualifier: null,
    parkedFrom: 'gating',
    questionId: null,
    findings: [FINDING],
  },
} as unknown as LaneRunRecord;

const PROFILE = {
  projectId: 'project-1',
  status: 'active',
  repository: ORDER.repository,
  clones: {
    'lane-host': { path: '/clone/project', worktreeRoot: '/worktrees/project' },
  },
  gateProcedures: [],
  revision: 1,
} as unknown as ProjectProfileView;

const OPEN_PULL_REQUEST = {
  outcome: 'found',
  pullRequest: {
    number: 7,
    state: 'open',
    mergeState: 'clean',
    headSha: SECOND_HEAD,
    headRef: `fleet/${RUN}`,
    baseRef: 'main',
    isCrossRepository: false,
    headRepositoryOwner: 'example',
    mergedAtIso: null,
    closedAtIso: null,
    mergeCommitSha: null,
  },
} as const satisfies ReadPullRequestResult;

type StoreFailure =
  | 'run'
  | 'journal'
  | 'order'
  | 'attempt'
  | 'profile'
  | 'unknown-record-key'
  | 'array-like-record-field'
  | 'wrong-record-type';

interface SetupOptions {
  readonly journalState?: LaneRunStateValue;
  readonly parked?: boolean;
  readonly attemptIds?: readonly string[];
  readonly attempts?: ReadonlyMap<string, AttemptRecord | null>;
  readonly profile?: ProjectProfileView | null;
  readonly pullRequest?: ReadPullRequestResult;
  readonly order?: WorkOrderRecord;
  readonly malformedAttempt?:
    | 'array-like-commits'
    | 'wrong-head-type'
    | 'reserved-key'
    | 'revision-head'
    | 'revision-in-commit-list'
    | 'extra-top-level-key';
  readonly malformedOrder?: 'wrong-lane-type' | 'missing-lane';
  readonly failure?: StoreFailure;
}

function setup(options: SetupOptions = {}) {
  const writes: string[] = [];
  const refuseIf = (failure: StoreFailure): void => {
    if (options.failure === failure) {
      throw new Error('the store refused the record');
    }
  };
  const attempts = options.attempts ?? new Map<string, AttemptRecord | null>([
    ['attempt-1', FIRST_ATTEMPT],
    ['attempt-2', SECOND_ATTEMPT],
  ]);
  const run = options.parked === false
    ? { ...RUN_RECORD, parked: null }
    : { ...RUN_RECORD, attemptIds: options.attemptIds ?? RUN_RECORD.attemptIds };
  const getRun = vi.fn(async () => {
    refuseIf('run');
    refuseIf('unknown-record-key');
    refuseIf('array-like-record-field');
    refuseIf('wrong-record-type');
    return run;
  });
  const listForRun = vi.fn(async () => {
    refuseIf('journal');
    return [{
      version: 1,
      entryId: 'entry-1',
      kind: 'conduct',
      key: null,
      runId: RUN,
      recordedAtIso: NOW,
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: options.journalState ?? 'parked',
    }];
  });
  const findWorkOrderById = vi.fn(async () => {
    refuseIf('order');
    if (options.malformedOrder === 'wrong-lane-type') {
      return { ...ORDER, laneId: 42 } as unknown as WorkOrderRecord;
    }
    if (options.malformedOrder === 'missing-lane') {
      const withoutLane = { ...ORDER } as unknown as Record<string, unknown>;
      delete withoutLane['laneId'];
      return withoutLane as unknown as WorkOrderRecord;
    }
    return options.order ?? ORDER;
  });
  const findAttemptById = vi.fn(async (attemptId: string) => {
    refuseIf('attempt');
    if (options.malformedAttempt === 'array-like-commits') {
      return {
        ...SECOND_ATTEMPT,
        artifacts: {
          ...SECOND_ATTEMPT.artifacts,
          commitsSinceBase: { 0: SECOND_HEAD, length: 1 },
        },
      } as unknown as AttemptRecord;
    }
    if (options.malformedAttempt === 'wrong-head-type') {
      return {
        ...SECOND_ATTEMPT,
        artifacts: { ...SECOND_ATTEMPT.artifacts, headCommit: 42 },
      } as unknown as AttemptRecord;
    }
    if (options.malformedAttempt === 'reserved-key') {
      const reserved = { ...SECOND_ATTEMPT };
      Object.defineProperty(reserved, '__proto__', { value: 'reserved', enumerable: true });
      return reserved as AttemptRecord;
    }
    if (options.malformedAttempt === 'revision-head') {
      return {
        ...SECOND_ATTEMPT,
        artifacts: { ...SECOND_ATTEMPT.artifacts, headCommit: 'HEAD~' },
      } as unknown as AttemptRecord;
    }
    if (options.malformedAttempt === 'revision-in-commit-list') {
      return {
        ...SECOND_ATTEMPT,
        artifacts: { ...SECOND_ATTEMPT.artifacts, commitsSinceBase: [SECOND_HEAD, 'HEAD~'] },
      } as unknown as AttemptRecord;
    }
    if (options.malformedAttempt === 'extra-top-level-key') {
      return { ...SECOND_ATTEMPT, laneNote: 'not a field of the record' } as unknown as AttemptRecord;
    }
    return attempts.get(attemptId) ?? null;
  });
  const readProjectProfile = vi.fn(async () => {
    refuseIf('profile');
    return options.profile === undefined ? PROFILE : options.profile;
  });
  const readPullRequest = vi.fn(async (_request: unknown): Promise<ReadPullRequestResult> => {
    return options.pullRequest ?? OPEN_PULL_REQUEST;
  });
  const runtime = {
    execution: {
      workOrderRepository: {
        findWorkOrderById,
        saveWorkOrder: async () => { writes.push('save-work-order'); },
      },
      attemptRepository: {
        findAttemptById,
        saveAttempt: async () => { writes.push('save-attempt'); },
      },
      forgeRead: { readPullRequest },
    },
    conductor: {
      laneRunRepository: {
        get: getRun,
        save: async () => { writes.push('save-run'); },
        create: async () => { writes.push('create-run'); },
        acquireLease: async () => { writes.push('lease-run'); },
      },
      laneRunJournal: {
        listForRun,
        append: async () => { writes.push('append-journal'); },
      },
      profileRead: { readProjectProfile },
      driverLease: {
        acquire: async () => { writes.push('driver-lease'); },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, writes, readPullRequest, getRun, listForRun, readProjectProfile };
}

async function takeover(
  runtime: FleetCliRuntime,
  argv: readonly string[] = ['--run', RUN],
  options: ConductorCliOptions = { stateDir: '/state' },
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => void stdout.push(text),
    stderr: (text) => void stderr.push(text),
  };
  const code = await conductorCommand(['takeover', ...argv], io, runtime, options);
  const output = stdout.join('');
  return {
    code,
    document: output === '' ? null : JSON.parse(output),
    stdout: output,
    stderr: stderr.join(''),
  };
}

describe('conductor takeover', () => {
  it('prints the plan of a parked run with its newest commit, findings and commits per attempt', async () => {
    const { runtime, readPullRequest } = setup();
    const answer = await takeover(runtime);
    expect(answer.code).toBe(0);
    expect(answer.document).toMatchObject({
      outcome: 'planned',
      runId: RUN,
      workOrderId: WORK_ORDER_ID,
      host: 'lane-host',
      clone: '/clone/project',
      lastCommit: SECOND_HEAD,
      briefPath: '/briefs/second.md',
      runWorktreePath: '/runs/second',
      findings: [{
        findingId: 'finding-1',
        severity: 'blocker',
        summary: FINDING.summary,
        filePath: 'src/one.ts',
        line: 12,
      }],
      attempts: [
        { attemptId: 'attempt-1', headCommit: FIRST_HEAD, commits: [FIRST_HEAD], omittedCommits: 0 },
        { attemptId: 'attempt-2', headCommit: SECOND_HEAD, commits: [SECOND_HEAD, THIRD_COMMIT], omittedCommits: 0 },
      ],
      pullRequest: { outcome: 'open', number: 7, headSha: SECOND_HEAD },
    });
    expect(answer.document.handover).toContain('/briefs/second.md');
    expect(answer.document.handover).toContain('1. [blocker] The second attempt still fails its boundary check. (src/one.ts:12)');
    expect(answer.document.handover).toContain(`- ${SECOND_HEAD}`);
    expect(Object.keys(answer.document.findings[0]).sort()).toEqual([
      'filePath',
      'findingId',
      'line',
      'severity',
      'summary',
    ]);
    expect(readPullRequest).toHaveBeenCalledWith({
      ref: { kind: 'branch', branchName: 'fleet/recorded-branch' },
      repository: { owner: 'example', repo: 'project' },
    });
  });

  it('names a branch that carries the lane name and the body line the later close needs', async () => {
    const { runtime } = setup();
    const answer = await takeover(runtime);
    expect(answer.document.branchName).toBe('takeover/feature-x-00000001');
    expect(answer.document.worktreePath).toBe('/worktrees/project/takeover-feature-x-00000001');
    expect(answer.document.handover.startsWith(`Work order: ${WORK_ORDER_ID}\n`)).toBe(true);
    expect(answer.document.nextSteps.join('\n')).toContain(`Work order: ${WORK_ORDER_ID}`);
    expect(answer.document.nextSteps.join('\n')).toContain('conductor close-work-order --bind-external');
  });

  it('refuses a run that is not parked', async () => {
    const journalSetup = setup({ journalState: 'running' });
    const recordSetup = setup({ parked: false });
    const journalNotParked = await takeover(journalSetup.runtime);
    const recordNotParked = await takeover(recordSetup.runtime);
    for (const answer of [journalNotParked, recordNotParked]) {
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'refused', reason: 'not-parked' });
      expect(answer.document.lastCommit).toBeUndefined();
    }
    expect(journalSetup.listForRun).toHaveBeenCalledWith(RUN);
    expect(recordSetup.listForRun).toHaveBeenCalledWith(RUN);
  });

  it('refuses by name when the commit, the host or the clone is unknown', async () => {
    const noCommit = new Map<string, AttemptRecord | null>([
      ['attempt-1', { ...FIRST_ATTEMPT, artifacts: null } as unknown as AttemptRecord],
      ['attempt-2', { ...SECOND_ATTEMPT, artifacts: null } as unknown as AttemptRecord],
    ]);
    const noHost = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', { ...SECOND_ATTEMPT, runner: null } as unknown as AttemptRecord],
    ]);
    const blankHost = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', {
        ...SECOND_ATTEMPT,
        runner: { ...SECOND_ATTEMPT.runner, hostName: '   ' },
      } as unknown as AttemptRecord],
    ]);
    const answers = [
      [await takeover(setup({ attempts: noCommit }).runtime), 'no-commit'],
      [await takeover(setup({ attempts: noHost }).runtime), 'host-unknown'],
      [await takeover(setup({ attempts: blankHost }).runtime), 'host-unknown'],
      [await takeover(setup({ profile: { ...PROFILE, clones: {} } as unknown as ProjectProfileView }).runtime), 'clone-unknown'],
    ] as const;
    for (const [answer, reason] of answers) {
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'refused', reason });
    }
  });

  it('answers unknown when a referenced attempt is absent', async () => {
    const attempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', null],
    ]);
    const answer = await takeover(setup({ attempts }).runtime);
    expect(answer.code).toBe(1);
    expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
  });

  it('answers unknown when a stored record has a malformed shape', async () => {
    const malformed: SetupOptions[] = [
      { malformedAttempt: 'array-like-commits' },
      { malformedAttempt: 'wrong-head-type' },
      { malformedAttempt: 'reserved-key' },
      { malformedAttempt: 'revision-head' },
      { malformedAttempt: 'revision-in-commit-list' },
      { malformedAttempt: 'extra-top-level-key' },
      { malformedOrder: 'wrong-lane-type' },
      { malformedOrder: 'missing-lane' },
    ];
    for (const options of malformed) {
      const answer = await takeover(setup(options).runtime);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    }
  });

  it('prints no worktree command when the stored head names a revision instead of a commit', async () => {
    const answer = await takeover(setup({ malformedAttempt: 'revision-head' }).runtime);
    expect(answer.code).toBe(1);
    expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(answer.stdout).not.toContain('worktree');
    expect(answer.stdout).not.toContain('HEAD~');
  });

  it('refuses a stored attempt that carries a key outside the record', async () => {
    const answer = await takeover(setup({ malformedAttempt: 'extra-top-level-key' }).runtime);
    expect(answer.code).toBe(1);
    expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
  });

  it('keeps every printed commit a full git object id', async () => {
    const answer = await takeover(setup().runtime);
    expect(answer.code).toBe(0);
    const commits: string[] = [
      answer.document.lastCommit,
      answer.document.pullRequest.headSha,
      ...answer.document.attempts.flatMap((attempt: { headCommit: string | null; commits: readonly string[] }) => [
        attempt.headCommit,
        ...attempt.commits,
      ]),
    ].filter((commit): commit is string => commit !== null);
    expect(commits).toHaveLength(7);
    for (const commit of commits) {
      expect(commit).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
      expect(commit.length).toBeLessThanOrEqual(64);
    }
  });

  it('keeps a named refusal ahead of a later unreadable store', async () => {
    const notParked = await takeover(setup({ journalState: 'running', failure: 'profile' }).runtime);
    const noCommitAttempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', { ...FIRST_ATTEMPT, artifacts: null } as unknown as AttemptRecord],
      ['attempt-2', { ...SECOND_ATTEMPT, artifacts: null } as unknown as AttemptRecord],
    ]);
    const noCommit = await takeover(setup({ attempts: noCommitAttempts, failure: 'profile' }).runtime);
    const noHostAttempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', { ...SECOND_ATTEMPT, runner: null } as unknown as AttemptRecord],
    ]);
    const noHost = await takeover(setup({ attempts: noHostAttempts, failure: 'profile' }).runtime);
    expect(notParked.document).toEqual({ outcome: 'refused', reason: 'not-parked' });
    expect(noCommit.document).toEqual({ outcome: 'refused', reason: 'no-commit' });
    expect(noHost.document).toEqual({ outcome: 'refused', reason: 'host-unknown' });
  });

  it('uses the newest attempt with artifacts rather than the last attempt id', async () => {
    const third = { ...SECOND_ATTEMPT, id: 'attempt-3', artifacts: null } as unknown as AttemptRecord;
    const attempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', SECOND_ATTEMPT],
      ['attempt-3', third],
    ]);
    const answer = await takeover(setup({ attemptIds: ['attempt-1', 'attempt-2', 'attempt-3'], attempts }).runtime);
    expect(answer.document.lastCommit).toBe(SECOND_HEAD);
    expect(answer.document.attempts.map((attempt: { attemptId: string }) => attempt.attemptId)).toEqual([
      'attempt-1',
      'attempt-2',
      'attempt-3',
    ]);
  });

  it('points the run worktree path at the latest attempt even when it has no artifacts', async () => {
    const third = {
      ...SECOND_ATTEMPT,
      id: 'attempt-3',
      worktreePath: '/runs/third',
      artifacts: null,
    } as unknown as AttemptRecord;
    const attempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', SECOND_ATTEMPT],
      ['attempt-3', third],
    ]);
    const answer = await takeover(setup({
      attemptIds: ['attempt-1', 'attempt-2', 'attempt-3'],
      attempts,
    }).runtime);
    expect(answer.code).toBe(0);
    expect(answer.document.lastCommit).toBe(SECOND_HEAD);
    expect(answer.document.runWorktreePath).toBe('/runs/third');
    expect(answer.document.nextSteps.join('\n')).toContain("git -C '/runs/third' status --short");
  });

  it('prints record values on one line and quotes them in displayed commands', async () => {
    const order = { ...ORDER, id: "wo\nbad's" } as unknown as WorkOrderRecord;
    const answer = await takeover(setup({ order }).runtime);
    expect(answer.document.workOrderId).toBe("wo bad's");
    expect(answer.document.handover.startsWith("Work order: wo bad's\n")).toBe(true);
    expect(answer.document.nextSteps.join('\n')).toContain("--work-order-id 'wo bad'\\''s'");
  });

  it('refuses an unsafe takeover branch by name', async () => {
    const unsafeOrder = { ...ORDER, laneId: 'lane-../unsafe' } as unknown as WorkOrderRecord;
    const answer = await takeover(setup({ order: unsafeOrder }).runtime);
    expect(answer.code).toBe(1);
    expect(answer.document).toEqual({ outcome: 'refused', reason: 'branch-unsafe' });
  });

  it('answers unknown when a store cannot be read', async () => {
    const failures: StoreFailure[] = [
      'run',
      'journal',
      'order',
      'attempt',
      'profile',
      'unknown-record-key',
      'array-like-record-field',
      'wrong-record-type',
    ];
    for (const failure of failures) {
      const current = setup({ failure });
      const answer = await takeover(current.runtime);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(answer.document.plan).toBeUndefined();
      expect(current.getRun).toHaveBeenCalledWith(RUN);
      if (failure === 'profile') {
        expect(current.readProjectProfile).toHaveBeenCalledWith('project-1');
      }
    }
  });

  it('writes nothing and calls no writing port', async () => {
    const { runtime, writes, readPullRequest } = setup();
    const answer = await takeover(runtime);
    expect(answer.code).toBe(0);
    expect(answer.document).toMatchObject({
      outcome: 'planned',
      lastCommit: SECOND_HEAD,
      branchName: 'takeover/feature-x-00000001',
    });
    expect(readPullRequest).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it('the real built command answers not-found for an unknown run', async () => {
    expect(existsSync(CLI_ENTRY)).toBe(true);
    const stateDir = await mkdtemp(join(tmpdir(), 'fleet-takeover-command-'));
    try {
      const before = await readdir(stateDir);
      const result = spawnSync(
        process.execPath,
        [CLI_ENTRY, '--state-dir', stateDir, 'conductor', 'takeover', '--run', RUN],
        {
          encoding: 'utf8',
          env: { PATH: process.env['PATH'] ?? '' },
          timeout: 60_000,
        },
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(String(result.stdout))).toEqual({ outcome: 'refused', reason: 'not-found' });
      expect(String(result.stderr)).toBe('');
      const refused = spawnSync(
        process.execPath,
        [CLI_ENTRY, '--state-dir', stateDir, 'conductor', 'takeover', '--run', RUN, '--yes'],
        {
          encoding: 'utf8',
          env: { PATH: process.env['PATH'] ?? '' },
          timeout: 60_000,
        },
      );
      expect(refused.status).toBe(2);
      expect(String(refused.stdout)).toBe('');
      expect(await readdir(stateDir)).toEqual(before);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('rejects missing, malformed, unknown and reserved arguments as usage errors', async () => {
    const cases: readonly (readonly unknown[])[] = [
      [],
      ['--run'],
      ['--run', 'not-a-run'],
      ['--run', 42],
      ['--run', null],
      ['--run', RUN, '--run', RUN],
      [`--run=${RUN}`],
      ['--run', RUN, '--yes'],
      ['--run', RUN, '--__proto__'],
      ['--constructor'],
    ];
    for (const argv of cases) {
      const answer = await takeover(setup().runtime, argv as readonly string[]);
      expect(answer.code).toBe(2);
      expect(answer.stdout).toBe('');
      expect(answer.stderr).toContain('conductor takeover takes exactly --run <runId>');
    }
  });

  it('needs a durable state directory', async () => {
    const current = setup();
    const answer = await takeover(current.runtime, ['--run', RUN], {});
    expect(answer.code).toBe(2);
    expect(answer.stdout).toBe('');
    expect(answer.stderr).toContain('needs a durable state directory');
    expect(current.getRun).not.toHaveBeenCalled();
  });

  it('shows at most twenty commits per attempt, says how many were left out and bounds the handover', async () => {
    const commits = Array.from({ length: 25 }, (_, index) => index.toString(16).padStart(40, 'a'));
    const longAttempt = {
      ...SECOND_ATTEMPT,
      briefPackagePath: 'x'.repeat(9000),
      artifacts: {
        headCommit: commits.at(-1),
        commitsSinceBase: commits,
        collectedArtifactPaths: [],
        notes: 'present',
      },
    } as unknown as AttemptRecord;
    const attempts = new Map<string, AttemptRecord | null>([
      ['attempt-1', FIRST_ATTEMPT],
      ['attempt-2', longAttempt],
    ]);
    const answer = await takeover(setup({ attempts }).runtime);
    expect(answer.document.outcome).toBe('planned');
    expect(answer.document.attempts[1].commits).toHaveLength(TAKEOVER_MAX_COMMITS_PER_ATTEMPT);
    expect(answer.document.attempts[1].commits[0]).toBe(commits[0]);
    expect(answer.document.attempts[1].omittedCommits).toBe(5);
    expect(Array.from(answer.document.handover).length).toBeLessThanOrEqual(TAKEOVER_HANDOVER_MAX_CHARS);
    expect(answer.document.handover.endsWith('Handover truncated at the 8000-character limit.')).toBe(true);
    const controlCharacters = [...answer.document.handover]
      .map((character) => character.codePointAt(0) ?? 0)
      .filter((code) => {
        const formatCharacter = [0x200b, 0x200c, 0x200d, 0x2060].includes(code);
        return code !== 10 && (code < 32 || code === 127 || (code >= 128 && code <= 159) || formatCharacter);
      });
    expect(controlCharacters).toEqual([]);
  });

  it('reports a readable closed pull request as none', async () => {
    const closed = {
      ...OPEN_PULL_REQUEST.pullRequest,
      state: 'closed',
    } as const;
    const answer = await takeover(setup({
      pullRequest: { outcome: 'found', pullRequest: closed },
    }).runtime);
    expect(answer.code).toBe(0);
    expect(answer.document.pullRequest).toEqual({ outcome: 'none' });
  });

  it('keeps an unreadable pull request as unknown in an otherwise complete plan', async () => {
    const answer = await takeover(setup({
      pullRequest: { outcome: 'unavailable', reason: 'forge-failed' },
    }).runtime);
    expect(answer.code).toBe(0);
    expect(answer.document.pullRequest).toEqual({ outcome: 'unknown' });
    expect(answer.document.lastCommit).toBe(SECOND_HEAD);
  });

  it('answers unknown for a pull request whose head is not a commit id', async () => {
    const answer = await takeover(setup({
      pullRequest: {
        outcome: 'found',
        pullRequest: { ...OPEN_PULL_REQUEST.pullRequest, headSha: 'HEAD~' },
      },
    }).runtime);
    expect(answer.code).toBe(0);
    expect(answer.document.pullRequest).toEqual({ outcome: 'unknown' });
    expect(answer.document.lastCommit).toBe(SECOND_HEAD);
  });
});
