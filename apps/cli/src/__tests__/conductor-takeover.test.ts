import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
  LocalExecutor,
  WorktreeRecreateAdapter,
  type AttemptRecord,
  type LaneRunRecord,
  type LaneRunStateValue,
  type ProjectProfileView,
  type ReadPullRequestResult,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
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
  ...FIRST_ATTEMPT,
  id: 'attempt-2',
  worktreePath: '/runs/second',
  briefPackagePath: '/briefs/second.md',
  artifacts: { ...FIRST_ATTEMPT.artifacts, headCommit: SECOND_HEAD, commitsSinceBase: [SECOND_HEAD, THIRD_COMMIT] },
} as unknown as AttemptRecord;

const FINDING = {
  findingId: 'finding-1',
  severity: 'blocker',
  summary: 'The second attempt still fails its boundary check.',
  filePath: 'src/one.ts',
  line: 12,
} as const;

const RUN_RECORD = {
  version: 1,
  runId: RUN,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'e'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  prNumber: null,
  parkCount: 1,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-1',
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
  displayName: 'Project',
  designatedDispatcherHost: 'lane-host',
  policyRevision: 'policy-1',
  maxConcurrentLanes: 1,
  runnerCapabilities: {},
  updatedAtIso: NOW,
  status: 'active',
  repository: ORDER.repository,
  clones: {
    'lane-host': { path: '/clone/project', worktreeRoot: '/worktrees/project' },
  },
  gateProcedures: [],
  revision: 1,
} as unknown as ProjectProfileView;

const JOURNAL_ENTRY = {
  version: 1,
  entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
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
  state: 'parked',
};

/** Every store file the command reads, holding records it can plan from. */
const STORES: Readonly<Record<string, readonly unknown[]>> = {
  'lane-runs.json': [RUN_RECORD],
  'run-journal.json': [JOURNAL_ENTRY],
  'work-orders.json': [ORDER],
  'attempts.json': [FIRST_ATTEMPT, SECOND_ATTEMPT],
  'project-profiles.json': [PROFILE],
};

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

type StoreFailure = 'run' | 'journal' | 'order' | 'attempt' | 'profile';

interface SetupOptions {
  readonly journalState?: LaneRunStateValue;
  readonly parked?: boolean;
  readonly attemptIds?: readonly string[];
  readonly attempts?: ReadonlyMap<string, AttemptRecord | null>;
  readonly profile?: ProjectProfileView;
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
    return run;
  });
  const listForRun = vi.fn(async () => {
    refuseIf('journal');
    return [{ ...JOURNAL_ENTRY, state: options.journalState ?? 'parked' }];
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
  const listProjectProfiles = vi.fn(async () => {
    refuseIf('profile');
    return { outcome: 'listed', profiles: options.profile === undefined ? [PROFILE] : [options.profile] };
  });
  const readPullRequest = vi.fn(async (_request: unknown): Promise<ReadPullRequestResult> => {
    return options.pullRequest ?? OPEN_PULL_REQUEST;
  });
  const readLease = vi.fn(async (): Promise<unknown> => null);
  const createWorktreeOnNewBranch = vi.fn(async (_request: unknown): Promise<{ outcome: string; reason?: string }> => {
    return { outcome: 'created' };
  });
  const runtime = {
    execution: {
      readSeatWorkOrder: findWorkOrderById,
      readSeatAttempt: findAttemptById,
      workOrderRepository: { saveWorkOrder: async () => { writes.push('save-work-order'); } },
      attemptRepository: { saveAttempt: async () => { writes.push('save-attempt'); } },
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
      driverLease: {
        acquire: async () => { writes.push('driver-lease'); },
        read: readLease,
      },
      takeoverWorkspace: { createWorktreeOnNewBranch },
    },
    coordination: { listProjectProfilesReadOnly: { listProjectProfiles } },
  } as unknown as FleetCliRuntime;
  return { runtime, writes, readPullRequest, getRun, listForRun, listProjectProfiles, readLease, createWorktreeOnNewBranch };
}

type AttemptChange = { readonly [Key in keyof AttemptRecord]?: unknown };

/** The first attempt unchanged, then the second one under each change, numbered on from it. */
function attemptsWith(...changes: readonly AttemptChange[]): Pick<SetupOptions, 'attemptIds' | 'attempts'> {
  const later = changes.map((change, index) => ({ ...SECOND_ATTEMPT, id: `attempt-${index + 2}`, ...change }) as unknown as AttemptRecord);
  const attempts = new Map([FIRST_ATTEMPT, ...later].map((attempt) => [attempt.id, attempt]));
  return { attemptIds: [...attempts.keys()], attempts };
}

/** Neither attempt has collected artifacts. */
const NO_COMMIT = {
  attempts: new Map([FIRST_ATTEMPT, SECOND_ATTEMPT].map((attempt) => [attempt.id, { ...attempt, artifacts: null }])),
};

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

/** Starts the real built command on `<root>/state`, with its temporary files kept under `root` too. */
function runBuiltCommand(root: string, ...extra: readonly string[]) {
  const argv = [CLI_ENTRY, '--state-dir', join(root, 'state'), 'conductor', 'takeover', '--run', RUN, ...extra];
  const env = { PATH: process.env['PATH'] ?? '', HOME: root, TMPDIR: root };
  return spawnSync(process.execPath, argv, { cwd: root, encoding: 'utf8', env, timeout: 60_000 });
}

/** Name, inode, size, mode and times of everything under `root`, the folder itself included. */
async function listing(root: string): Promise<string[]> {
  const names = ['.', ...await readdir(root, { recursive: true })].sort();
  return Promise.all(names.map(async (name) => {
    const stat = await lstat(join(root, name), { bigint: true });
    return [name, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(' ');
  }));
}

/** Runs `use` on a throwaway folder whose `state` folder holds the given store files. */
async function withStores(files: Readonly<Record<string, string>>, use: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'fleet-takeover-command-'));
  try {
    await mkdir(join(root, 'state'));
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(root, 'state', name), text, { mode: 0o640 });
    }
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A usable new file, so that only the shape of the arguments can refuse it. */
const NEW_FILE = join(tmpdir(), 'fleet-takeover-new.md');

const STORE_TEXTS = Object.fromEntries(Object.entries(STORES).map(([name, records]) => [name, JSON.stringify(records)]));

/** The one line that keeps the handover out of a pull request; the steps and the handover both carry it. */
const LOCAL_NOTE =
  'The handover stays local; write a description of your own that names what the change does and what proves it.';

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

  it('suggests a description the person writes and says that the handover stays local', async () => {
    const { document } = await takeover(setup().runtime);
    const steps: string[] = document.nextSteps;
    const create = steps.findIndex((step) => step.startsWith('gh pr create '));
    expect(steps[create]).toBe(
      `gh pr create --base 'main' --head 'takeover/feature-x-00000001' --title 'Work order: ${WORK_ORDER_ID}' --body-file '<your-description.md>'  # the body starts with: Work order: ${WORK_ORDER_ID}`,
    );
    expect(steps[create - 1]).toBe(LOCAL_NOTE);
    expect(steps.filter((step) => step === LOCAL_NOTE)).toHaveLength(1);
    expect(steps.join('\n')).not.toContain('handover-file');
    expect(document.handover.startsWith(
      `Work order: ${WORK_ORDER_ID}\n\n# Manual takeover handover\n\n${LOCAL_NOTE}\n\nBrief: `,
    )).toBe(true);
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
    const answers = [
      [await takeover(setup(NO_COMMIT).runtime), 'no-commit'],
      [await takeover(setup(attemptsWith({ runner: null })).runtime), 'host-unknown'],
      [await takeover(setup(attemptsWith({ runner: { ...SECOND_ATTEMPT.runner, hostName: '   ' } })).runtime), 'host-unknown'],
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
    const noCommit = await takeover(setup({ ...NO_COMMIT, failure: 'profile' }).runtime);
    const noHost = await takeover(setup({ ...attemptsWith({ runner: null }), failure: 'profile' }).runtime);
    expect(notParked.document).toEqual({ outcome: 'refused', reason: 'not-parked' });
    expect(noCommit.document).toEqual({ outcome: 'refused', reason: 'no-commit' });
    expect(noHost.document).toEqual({ outcome: 'refused', reason: 'host-unknown' });
  });

  it('uses the newest attempt with artifacts rather than the last attempt id', async () => {
    const answer = await takeover(setup(attemptsWith({}, { artifacts: null })).runtime);
    expect(answer.document.lastCommit).toBe(SECOND_HEAD);
    expect(answer.document.attempts.map((attempt: { attemptId: string }) => attempt.attemptId)).toEqual([
      'attempt-1',
      'attempt-2',
      'attempt-3',
    ]);
  });

  it('points the run worktree path at the latest attempt even when it has no artifacts', async () => {
    const answer = await takeover(setup(attemptsWith({}, { worktreePath: '/runs/third', artifacts: null })).runtime);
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
    for (const failure of ['run', 'journal', 'order', 'attempt', 'profile'] as const) {
      const current = setup({ failure });
      const answer = await takeover(current.runtime);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(current.getRun).toHaveBeenCalledWith(RUN);
      expect(current.listProjectProfiles).toHaveBeenCalledTimes(failure === 'run' || failure === 'order' ? 0 : 1);
    }
  });

  it.each([
    '/runs/two\nlines', '/runs/two  spaces', '/runs/zero\u200bwidth', '/runs/end ',
    '/runs/./one', '/runs/../one', '/runs//one', '/runs/one/', 'runs/one',
  ])('prints no plan for a stored path that is altered on one line or not absolute and normal: %j', async (path) => {
    for (const field of ['briefPackagePath', 'worktreePath'] as const) {
      const answer = await takeover(setup(attemptsWith({ [field]: path })).runtime);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    }
    for (const field of ['path', 'worktreeRoot'] as const) {
      const clones = { 'lane-host': { ...PROFILE.clones['lane-host'], [field]: path } };
      const answer = await takeover(setup({ profile: { ...PROFILE, clones } as ProjectProfileView }).runtime);
      expect(answer.code).toBe(1);
      // The profile reader itself refuses a relative clone path.
      expect(answer.document.reason).toBe(path.startsWith('/') ? 'clone-unknown' : 'store-unreadable');
    }
  });

  it('answers unknown when any attempt of the run belongs to another work order', async () => {
    const other = { workOrderId: 'wo-other' };
    for (const attempts of [attemptsWith(other), attemptsWith(other, {}), attemptsWith({}, { ...other, artifacts: null })]) {
      const answer = await takeover(setup(attempts).runtime);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'attempt-mismatch' });
    }
  });

  it('writes nothing and calls no writing port', async () => {
    const { runtime, writes, readPullRequest } = setup();
    const answer = await takeover(runtime);
    expect(answer.document).toMatchObject({ outcome: 'planned', lastCommit: SECOND_HEAD });
    expect(readPullRequest).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it('the real built command plans from intact stores and leaves the folder unchanged', async () => {
    await withStores(STORE_TEXTS, async (root) => {
      const before = await listing(root);
      const result = runBuiltCommand(root);
      expect(JSON.parse(result.stdout)).toMatchObject({
        outcome: 'planned',
        lastCommit: SECOND_HEAD,
        clone: '/clone/project',
        pullRequest: { outcome: 'unknown' },
      });
      expect(result.status).toBe(0);
      expect(await listing(root)).toEqual(before);
    });
  }, 60_000);

  const runWith = (change: object): string => JSON.stringify([{ ...RUN_RECORD, ...change }]);
  it.each([
    ...[...Object.keys(STORES), 'run-journal.json.tail'].map((file) => [`damaged ${file}`, file, '{damaged\n']),
    ['run with an unknown key', 'lane-runs.json', runWith({ laneNote: 'x' })],
    ['run with an array-like list', 'lane-runs.json', runWith({ attemptIds: { 0: 'attempt-1', length: 1 } })],
    ['run with a wrong type', 'lane-runs.json', runWith({ workOrderId: 42 })],
  ])('the real built command answers unknown and leaves the folder unchanged: %s', async (_title, file, text) => {
    await withStores({ ...STORE_TEXTS, [file]: text }, async (root) => {
      const before = await listing(root);
      const result = runBuiltCommand(root);
      expect(JSON.parse(result.stdout)).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(result.status).toBe(1);
      expect(await listing(root)).toEqual(before);
    });
  }, 60_000);

  it('the real built command does not follow a linked profile store', async () => {
    const { 'project-profiles.json': profiles = '', ...others } = STORE_TEXTS;
    await withStores({ ...others, 'elsewhere.json': profiles }, async (root) => {
      await symlink('elsewhere.json', join(root, 'state', 'project-profiles.json'));
      const before = await listing(root);
      expect(JSON.parse(runBuiltCommand(root).stdout)).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(await listing(root)).toEqual(before);
    });
  }, 60_000);

  it('the real built command answers not-found for an unknown run', async () => {
    expect(existsSync(CLI_ENTRY)).toBe(true);
    await withStores({}, async (root) => {
      const before = await listing(root);
      const result = runBuiltCommand(root);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ outcome: 'refused', reason: 'not-found' });
      expect(result.stderr).toBe('');
      const refused = runBuiltCommand(root, '--yes');
      expect(refused.status).toBe(2);
      expect(refused.stdout).toBe('');
      expect(await listing(root)).toEqual(before);
    });
  }, 60_000);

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
      ['--run', RUN, '--handover', NEW_FILE],
      ['--run', RUN, '--yes', '--handover'],
      ['--run', RUN, '--yes', '--handover', null],
      ['--run', RUN, '--yes', '--handover', 42],
      ['--run', RUN, '--yes', '--yes', '--handover', NEW_FILE],
      ['--run', RUN, '--yes', '--handover', NEW_FILE, '--handover', NEW_FILE],
      ['--run', RUN, '--yes', '--handover', NEW_FILE, '--force'],
      ['--run', RUN, '--yes', '--handover', NEW_FILE, 'extra'],
      ['--yes', '--handover', NEW_FILE],
      ['--run', RUN, '--__proto__'],
      ['--constructor'],
    ];
    for (const argv of cases) {
      const answer = await takeover(setup().runtime, argv as readonly string[]);
      expect(answer.code).toBe(2);
      expect(answer.stdout).toBe('');
      expect(answer.stderr).toContain('conductor takeover takes --run <runId>, alone or with both --yes and --handover <abs file>');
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
    const answer = await takeover(setup(attemptsWith({
      briefPackagePath: `/${'x'.repeat(9000)}`,
      artifacts: { ...SECOND_ATTEMPT.artifacts, headCommit: commits.at(-1), commitsSinceBase: commits },
    })).runtime);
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

type Current = ReturnType<typeof setup>;

/** Runs `use` with a throwaway state folder and the path of a handover file that does not exist yet. */
async function withFolder(use: (stateDir: string, handover: string) => Promise<void>): Promise<void> {
  await withStores({}, (root) => use(join(root, 'state'), join(root, 'handover.md')));
}

/** `conductor takeover --run <run> --yes --handover <file>` over a fake runtime. */
function prepare(current: Current, stateDir: string, handover: string) {
  return takeover(current.runtime, ['--run', RUN, '--yes', '--handover', handover], { stateDir, now: () => NOW });
}

function git(cwd: string, ...argv: readonly string[]): string {
  const result = spawnSync('git', ['-C', cwd, ...argv], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${argv.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

interface RealFixture {
  readonly root: string;
  readonly stateDir: string;
  readonly clone: string;
  readonly runWorktree: string;
  readonly head: string;
  readonly runtime: FleetCliRuntime;
}

/** Real store files, a real clone with the run's own branch and worktree, and the real workspace adapter. */
async function withRealClone(use: (fixture: RealFixture) => Promise<void>): Promise<void> {
  await withStores({}, async (root) => {
    const clone = join(root, 'clone');
    const worktreeRoot = join(root, 'worktrees');
    const runWorktree = join(worktreeRoot, 'run');
    const stateDir = join(root, 'state');
    await mkdir(clone);
    await mkdir(worktreeRoot);
    git(clone, 'init', '--initial-branch=main');
    git(clone, 'config', 'user.name', 'Fleet Test');
    git(clone, 'config', 'user.email', 'fleet-test@example.invalid');
    await writeFile(join(clone, 'one.txt'), 'base\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-m', 'base');
    git(clone, 'worktree', 'add', '-b', 'fleet/recorded-branch', runWorktree);
    await writeFile(join(runWorktree, 'one.txt'), 'lane work\n');
    git(runWorktree, 'commit', '-am', 'lane work');
    const head = git(runWorktree, 'rev-parse', 'HEAD');
    await writeFile(join(runWorktree, 'later.txt'), 'not collected\n');
    const attempt = {
      ...SECOND_ATTEMPT,
      worktreePath: runWorktree,
      artifacts: { ...SECOND_ATTEMPT.artifacts, headCommit: head, commitsSinceBase: [head] },
    };
    const stores = {
      ...STORES,
      'attempts.json': [FIRST_ATTEMPT, attempt],
      'project-profiles.json': [{ ...PROFILE, clones: { 'lane-host': { path: clone, worktreeRoot } } }],
    };
    for (const [name, records] of Object.entries(stores)) {
      await writeFile(join(stateDir, name), JSON.stringify(records));
    }
    const composed = createFleetCliRuntime({ stateDir });
    const takeoverWorkspace = new WorktreeRecreateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }),
    });
    const runtime = { ...composed, conductor: { ...composed.conductor, takeoverWorkspace } };
    await use({ root, stateDir, clone, runWorktree, head, runtime });
  });
}

const prepareReal = (fixture: RealFixture, handover: string) =>
  takeover(fixture.runtime, ['--run', RUN, '--handover', handover, '--yes'], { stateDir: fixture.stateDir });

describe('conductor takeover --yes', () => {
  it('creates the worktree at the last commit and writes the handover in a real clone', async () => {
    await withRealClone(async (fixture) => {
      const handover = join(fixture.root, 'handover.md');
      const answer = await prepareReal(fixture, handover);
      const worktreePath = join(fixture.root, 'worktrees', 'takeover-feature-x-00000001');
      expect(answer.document).toMatchObject({
        outcome: 'prepared',
        handoverPath: handover,
        handoverWritten: true,
        worktreePath,
        lastCommit: fixture.head,
      });
      expect(answer.code).toBe(0);
      expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.head);
      expect(git(worktreePath, 'symbolic-ref', 'HEAD')).toBe('refs/heads/takeover/feature-x-00000001');
      expect(await readFile(join(worktreePath, 'one.txt'), 'utf8')).toBe('lane work\n');
      const text = await readFile(handover, 'utf8');
      expect(text).toBe(answer.document.handover);
      expect(text.startsWith(`Work order: ${WORK_ORDER_ID}\n`)).toBe(true);
      expect((await lstat(handover)).mode & 0o777).toBe(0o600);
      const steps = answer.document.nextSteps.join('\n');
      expect(steps).toContain(`cd '${worktreePath}' && yarn install --immutable`);
      expect(steps).toContain("--body-file '<your-description.md>'");
      expect(steps).not.toContain(handover);
      expect(text).toContain(LOCAL_NOTE);
      expect(steps).not.toContain('worktree add');
    });
  }, 60_000);

  it('leaves the run and its journal as they were', async () => {
    await withRealClone(async (fixture) => {
      const { stateDir, runWorktree, clone, root } = fixture;
      const facts = async () => ({
        // The lock of the guard comes and goes, so only the times of the folder itself may move.
        stores: (await listing(stateDir)).filter((line) => !line.startsWith('. ')),
        status: git(runWorktree, 'status', '--short'),
        head: git(runWorktree, 'rev-parse', 'HEAD'),
        branch: git(clone, 'rev-parse', 'refs/heads/fleet/recorded-branch'),
      });
      const before = await facts();
      expect(before.status).toBe('?? later.txt');
      const answer = await prepareReal(fixture, join(root, 'handover.md'));
      expect(answer.document.outcome).toBe('prepared');
      expect(await facts()).toEqual(before);
    });
  }, 60_000);

  it('changes nothing without --yes', async () => {
    await withRealClone(async (fixture) => {
      const before = [await listing(join(fixture.root, 'worktrees')), await listing(fixture.stateDir), git(fixture.clone, 'branch', '--list')];
      const answer = await takeover(fixture.runtime, ['--run', RUN], { stateDir: fixture.stateDir });
      expect(answer.document.outcome).toBe('planned');
      expect(answer.document.nextSteps.join('\n')).toContain(`worktree add -b '${answer.document.branchName}'`);
      expect(existsSync(answer.document.worktreePath)).toBe(false);
      expect([await listing(join(fixture.root, 'worktrees')), await listing(fixture.stateDir), git(fixture.clone, 'branch', '--list')])
        .toEqual(before);
    });
  }, 60_000);

  it('refuses under a live driver lease and creates nothing', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      const lease = { version: 1, holderId: 'driver', fence: 1, leaseUntilIso: '2026-12-27T12:05:00.000Z' };
      current.readLease.mockResolvedValue(lease);
      const refused = await prepare(current, stateDir, handover);
      expect(refused.code).toBe(1);
      expect(refused.document).toEqual({ outcome: 'refused', reason: 'driver-lease-live' });
      expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
      expect(existsSync(handover)).toBe(false);
      // The same lease once lapsed lets the command through, so the refusal came from the lease.
      current.readLease.mockResolvedValue({ ...lease, leaseUntilIso: '2026-12-27T11:55:00.000Z' });
      expect((await prepare(current, stateDir, handover)).document.outcome).toBe('prepared');
    });
  });

  it('holds the lock of the driver lease while it reads again and creates the worktree', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      const locked = () => existsSync(join(stateDir, 'conductor-driver-lease.json.lock'));
      const seen: string[] = [];
      const read = current.getRun.getMockImplementation();
      current.getRun.mockImplementation(async () => {
        seen.push(`read ${locked()}`);
        return read!();
      });
      current.createWorktreeOnNewBranch.mockImplementation(async () => {
        seen.push(`create ${locked()}`);
        return { outcome: 'created' };
      });
      expect((await prepare(current, stateDir, handover)).code).toBe(0);
      expect(seen).toEqual(['read false', 'read true', 'create true']);
      expect(locked()).toBe(false);
      expect(current.readPullRequest).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses when the run changed between the plan and the guard', async () => {
    const running = [{ ...JOURNAL_ENTRY, state: 'running' as LaneRunStateValue }];
    const resumeAsked = [
      { ...JOURNAL_ENTRY, state: 'parked' as LaneRunStateValue },
      { ...JOURNAL_ENTRY, entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', kind: 'resume', state: null as unknown as LaneRunStateValue },
    ];
    for (const later of [running, resumeAsked]) {
      await withFolder(async (stateDir, handover) => {
        const current = setup();
        const first = await current.listForRun();
        current.listForRun.mockResolvedValueOnce(first).mockResolvedValueOnce(later);
        const answer = await prepare(current, stateDir, handover);
        expect(answer.code).toBe(1);
        expect(answer.document).toEqual({ outcome: 'refused', reason: 'run-changed' });
        expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
        expect(existsSync(handover)).toBe(false);
      });
    }
  });

  it('answers unknown and creates nothing when the second read fails', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      const first = await current.listForRun();
      current.listForRun.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('unreadable'));
      const answer = await prepare(current, stateDir, handover);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
      expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
    });
  });

  it('creates nothing for a run that the dry run refuses', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup({ journalState: 'running' });
      const answer = await prepare(current, stateDir, handover);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'refused', reason: 'not-parked' });
      expect(current.readLease).not.toHaveBeenCalled();
      expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
    });
  });

  it('never prints the path of the handover file in a next step, written or not', async () => {
    await withFolder(async (stateDir, handover) => {
      const written = await prepare(setup(), stateDir, handover);
      expect(written.document).toMatchObject({ outcome: 'prepared', handoverPath: handover, handoverWritten: true });
      expect(written.document.nextSteps.join('\n')).toContain('gh pr create ');
      expect(written.document.nextSteps.join('\n')).not.toContain(handover);

      const late = `${handover}.late`;
      const current = setup();
      current.createWorktreeOnNewBranch.mockImplementation(async () => {
        await writeFile(late, 'mine');
        return { outcome: 'created' };
      });
      const unwritten = await prepare(current, stateDir, late);
      expect(unwritten.document).toMatchObject({ outcome: 'prepared', handoverPath: late, handoverWritten: false });
      expect(unwritten.document.nextSteps.join('\n')).toContain('gh pr create ');
      expect(unwritten.document.nextSteps.join('\n')).not.toContain(late);
    });
  });

  it('never overwrites a handover file', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      await writeFile(handover, 'mine');
      const existing = await prepare(current, stateDir, handover);
      expect(existing.code).toBe(2);
      expect(existing.stdout).toBe('');
      expect(existing.stderr).toContain('the absolute path of a file that does not exist, in an existing folder');
      expect(current.getRun).not.toHaveBeenCalled();
      expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
      expect(await readFile(handover, 'utf8')).toBe('mine');
      // A file that appears after the check is kept too.
      const later = `${handover}.later`;
      current.createWorktreeOnNewBranch.mockImplementation(async () => {
        await writeFile(later, 'also mine');
        return { outcome: 'created' };
      });
      const raced = await prepare(current, stateDir, later);
      expect(raced.code).toBe(1);
      expect(raced.document).toMatchObject({ outcome: 'prepared', handoverWritten: false });
      expect(await readFile(later, 'utf8')).toBe('also mine');
    });
  });

  it('takes no handover path that is relative, not plain, a link, or without an existing folder', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      const link = `${handover}.link`;
      await symlink(`${handover}.nowhere`, link);
      await writeFile(`${handover}.file`, '');
      const paths = ['handover.md', `${stateDir}/../other.md`, `${handover}/`, `${handover}\nx`, link, `${stateDir}/none/x.md`, `${handover}.file/x.md`, '/', ''];
      for (const path of paths) {
        const answer = await prepare(current, stateDir, path);
        expect([path, answer.code, answer.stdout]).toEqual([path, 2, '']);
      }
      expect(current.createWorktreeOnNewBranch).not.toHaveBeenCalled();
    });
  });

  it('keeps the text in the output when the handover cannot be written', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      const folder = join(stateDir, 'notes');
      await mkdir(folder);
      current.createWorktreeOnNewBranch.mockImplementation(async () => {
        await rm(folder, { recursive: true });
        return { outcome: 'created' };
      });
      const answer = await prepare(current, stateDir, join(folder, 'handover.md'));
      expect(answer.code).toBe(1);
      expect(answer.document).toMatchObject({ outcome: 'prepared', handoverWritten: false });
      expect(answer.document.handover).toContain(FINDING.summary);
      expect(answer.document.nextSteps[0]).toContain('The handover file was not written in full');
      expect(existsSync(handover)).toBe(false);
    });
  });

  it('passes the planned values and the recorded host of the collected attempt to the workspace', async () => {
    await withFolder(async (stateDir, handover) => {
      const current = setup(attemptsWith({}, { artifacts: null, runner: { ...SECOND_ATTEMPT.runner, hostName: 'other-host' } }));
      expect((await prepare(current, stateDir, handover)).code).toBe(0);
      expect(current.createWorktreeOnNewBranch.mock.calls).toEqual([[{
        clonePath: '/clone/project',
        worktreeRoot: '/worktrees/project',
        worktreePath: '/worktrees/project/takeover-feature-x-00000001',
        branchName: 'takeover/feature-x-00000001',
        startCommit: SECOND_HEAD,
        recordedHost: SECOND_ATTEMPT.runner,
      }]]);
      expect(current.writes).toEqual([]);
    });
  });

  it.each([
    'invalid-request', 'protected-branch', 'clone-config-untrusted', 'outside-worktree-root',
    'commit-missing', 'not-a-commit', 'git-refused',
  ])('prints a refusal of the workspace under its own name and writes no handover: %s', async (reason) => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      current.createWorktreeOnNewBranch.mockResolvedValue({ outcome: 'refused', reason });
      const answer = await prepare(current, stateDir, handover);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({ outcome: 'refused', reason });
      expect(existsSync(handover)).toBe(false);
    });
  });

  it.each([
    ['refused', 'head-mismatch', 'unknown', 'head-mismatch'],
    ['refused', 'branch-mismatch', 'unknown', 'branch-mismatch'],
    ['refused', 'a-new-reason', 'unknown', 'create-refusal-unrecognised'],
    ['unknown', 'worktree-add-unanswered', 'unknown', 'worktree-add-unanswered'],
    ['thrown', '', 'unknown', 'create-failed'],
  ])('tells the operator to look at the path first when something may exist: %s %s', async (given, givenReason, outcome, reason) => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      current.createWorktreeOnNewBranch.mockImplementation(async () => {
        if (given === 'thrown') throw new Error('lost');
        return { outcome: given, reason: givenReason };
      });
      const answer = await prepare(current, stateDir, handover);
      expect(answer.code).toBe(1);
      expect(answer.document).toEqual({
        outcome,
        reason,
        host: 'lane-host',
        branchName: 'takeover/feature-x-00000001',
        worktreePath: '/worktrees/project/takeover-feature-x-00000001',
        nextSteps: [
          'Look at /worktrees/project/takeover-feature-x-00000001 on lane-host first: the worktree or its branch may have been made.',
          "git -C '/clone/project' worktree list",
          "git -C '/clone/project' branch --list 'takeover/feature-x-00000001'",
        ],
      });
      expect(existsSync(handover)).toBe(false);
    });
  });

  it.each(['path-exists', 'branch-exists'] as const)('includes the handover and the next steps when the path or the branch already exists: %s', async (reason) => {
    await withFolder(async (stateDir, handover) => {
      const current = setup();
      current.createWorktreeOnNewBranch.mockResolvedValue({ outcome: 'refused', reason });
      const answer = await prepare(current, stateDir, handover);
      expect(answer.code).toBe(1);
      expect(Object.keys(answer.document).sort()).toEqual([
        'branchName', 'handover', 'host', 'nextSteps', 'outcome', 'reason', 'worktreePath',
      ]);
      expect(answer.document).toEqual({
        outcome: 'refused',
        reason,
        host: 'lane-host',
        branchName: 'takeover/feature-x-00000001',
        worktreePath: '/worktrees/project/takeover-feature-x-00000001',
        nextSteps: [
          'Look at /worktrees/project/takeover-feature-x-00000001 on lane-host first: the worktree or its branch may have been made.',
          "git -C '/clone/project' worktree list",
          "git -C '/clone/project' branch --list 'takeover/feature-x-00000001'",
        ],
        handover: expect.any(String),
      });
      expect(answer.document.handover.startsWith('Work order: wo-takeover\n')).toBe(true);
      expect(answer.document.handover).toContain('The second attempt still fails its boundary check.');
      expect(answer.document.handover).toContain(LOCAL_NOTE);
      expect(answer.document.nextSteps.join('\n')).not.toContain('yarn install');
      expect(answer.document.nextSteps.join('\n')).not.toContain('The new worktree is on');
      expect(existsSync(handover)).toBe(false);
    });
  });
});
