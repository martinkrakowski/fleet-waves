/**
 * The accept's base update: a slow failure whose tests fail on the base as well moves the unit onto `main`. The
 * stores are the in-memory ones; the replay runs in a real worktree through the real workspace adapter where a test
 * says so, and the fake one refuses a moved head as the real one does.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { BASE_REFRESH_REASON_CODE } from '../../../../domain/base-refresh.js';
import { CI_OWED_DETAIL } from '../../../../domain/park-causes.js';
import {
  laneRunAttemptPlacement, laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry,
} from '../../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { WorkspaceAdapter } from '../../../../infrastructure/adapters/WorkspaceAdapter.adapter.js';
import type { AttemptArtifactPort } from '../../../ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../../ports/out/CommandExecutorPort.out-port.js';
import type { ReadMainConflictRequest, RefreshFromMainRequest, RefreshFromMainResult, WorkspacePort } from '../../../ports/out/WorkspacePort.out-port.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies, FailingTestsOnBaseRequest } from '../../AdvanceLaneRunUseCase.use-case.js';
import { CollectAttemptArtifactsUseCase } from '../../CollectAttemptArtifactsUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase } from '../../CommitEditOnlyAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import { judgeAgainstBase, waitIsOver } from '../base-judgement.js';
import { laneDiffBaseOf } from '../slow-gate-base-update.js';

// Real git commands on a busy host take longer than the default limit.
vi.setConfig({ testTimeout: 60_000 });

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-30T10:00:00.000Z';
/** The time the accept key is opened: the wait for the host is counted from there. */
const OPENED = '2026-12-30T10:01:00.000Z';
/** A millisecond before the limit of the wait. */
const LAST_WAIT = '2026-12-30T10:30:59.999Z';
/** The limit of the wait itself. */
const WAIT_OVER = '2026-12-30T10:31:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'c'.repeat(40);
const NEW_BASE = 'd'.repeat(40);
// A commit id may start with a digit, which a journal detail may not.
const NEW_HEAD = '1'.repeat(40);
const UNOWNED = 'packages/other/src/daemon.test.ts';
const PROSE = '# brief\n';
const SEAT = { id: 'seat-1', model: 'model-1', tool: 'opencode' };
const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-1', projectId: 'project-1', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit: BASE,
  ownedPaths: ['packages/mine/src'], policyRevision: 'policy-1', prerequisiteWorkOrderIds: [], state: 'ready-to-merge',
  revision: 1, createdAtIso: NOW, updatedAtIso: NOW,
};

const manifestOf = (baseCommit: string): string => JSON.stringify({
  workOrderId: 'wo-1', projectId: 'project-1', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit,
  policyRevision: 'policy-1', modelAssignment: { model: 'model-1', variant: null }, independentReviewer: 'reviewer-1',
  ownedPaths: ['packages/mine/src'], allowedPathPrefixes: ['packages'], permissions: [], acceptanceChecks: ['test'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'test'] }] },
  stepLimit: 40, timeLimitSeconds: 900, resourceBounds: {}, expectedArtifacts: [], ownerDecisionReferences: [],
});
const digestOf = (baseCommit: string) => simpleDeterministicHexDigest(PROSE + '\n' + manifestOf(baseCommit));
/** A frozen manifest whose slow suite is one CI covers directly, without `corepack`. */
const ciManifestOf = (baseCommit: string) => manifestOf(baseCommit).replace(
  '"argv":["corepack","yarn","test"]', '"argv":["yarn","test"]',
);
const ciDigestOf = (baseCommit: string) => simpleDeterministicHexDigest(PROSE + '\n' + ciManifestOf(baseCommit));

const GIT_ENV = {
  ...process.env, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_NAME: 'Example',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const executor: CommandExecutorPort = {
  run: (argv) => new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env: GIT_ENV }, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      resolve({ exitCode: typeof code === 'number' ? code : null, signal: null, stdout, stderr });
    });
  }),
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim();

function commitFile(cwd: string, name: string, content: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A worktree with the unit's commit, of a clone whose `main` has moved since; `conflict` changes the same file there. */
function gitRig(conflict = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'slow-base-')));
  roots.push(root);
  const [origin, clone, worktree] = [join(root, 'origin'), join(root, 'clone'), join(root, 'lane')];
  git(root, 'init', '-q', '-b', 'main', origin);
  const base = commitFile(origin, 'keep.ts', 'keep');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'worktree', 'add', '-q', '-b', 'fleet/run-1', worktree, base);
  const head = commitFile(worktree, 'mine.ts', 'mine');
  const main = commitFile(origin, conflict ? 'mine.ts' : 'theirs.ts', 'main side');
  return { worktree, base, head, main, headNow: () => git(worktree, 'rev-parse', 'HEAD') };
}

interface Options {
  /** 1 makes the latest attempt a fix attempt of round 1. */
  readonly round?: 0 | 1;
  readonly off?: readonly (keyof AdvanceLaneRunDependencies)[];
  readonly rig?: ReturnType<typeof gitRig>;
  readonly attempt?: Partial<AttemptRecord>;
  /** The files each failed check of the first slow run names; null for a check that names none. */
  readonly failing?: readonly (readonly string[] | null)[];
  readonly truncated?: true;
  /** What the run on the base answers, one per question; then, and by default, the same test fails on both sides. */
  readonly answers?: unknown[];
  /** What the replay answers, one per call; then it replays. */
  readonly moves?: RefreshFromMainResult[];
  readonly mainTip?: string;
  readonly changedPaths?: readonly string[];
  /** The first slow run passes instead of failing, and no pass is made before the harness returns. */
  readonly firstSlow?: 'passed';
  /** When given, wire `listConflictUpdate` and answer its reads with these rows, then `lists-only`. */
  readonly conflictAnswers?: unknown[];
}

/** A run in `accepting` whose first slow run failed and whose next pass is the granted repeat. */
async function rejectedRun(options: Options = {}) {
  const { round = 0, rig, answers = [], moves = [], firstSlow, conflictAnswers } = options;
  const base = rig?.base ?? BASE;
  const head = rig?.head ?? HEAD;
  const attemptOf = (index: number, overrides: Partial<AttemptRecord> = {}): AttemptRecord => ({
    id: `attempt-${index}`, workOrderId: 'wo-1', kind: index === 1 ? 'initial' : 'fix', fixNumber: index - 1,
    priorAttemptId: index === 1 ? null : `attempt-${index - 1}`, worktreePath: rig?.worktree ?? '/work/lane-1', baseCommit: base,
    state: 'collected', outcome: 'done', stopReason: 'none', briefDigest: digestOf(base), briefPackagePath: '.lane/brief-package',
    sessionId: 'session-1',
    completionReceipt: { attemptId: `attempt-${index}`, sessionId: 'session-1', endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false },
    artifacts: { headCommit: index === round + 1 ? head : 'b'.repeat(40), commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null },
    seatPlan: { version: 1, 'first-pass': [SEAT], fix: [SEAT], review: [] },
    seatSelection: { role: index === 1 ? 'first-pass' : 'fix', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    ownerDecisionReferences: ['decision-1'], createdAtIso: NOW, updatedAtIso: NOW, ...overrides,
  });
  const attempts = round === 0 ? [attemptOf(1, options.attempt)] : [attemptOf(1), attemptOf(2, options.attempt)];
  const latest = attempts.at(-1)!;
  const created = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: round === 0 ? null : 0, review: null }, round, attemptIds: attempts.map(({ id }) => id),
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  });
  if (!created.success) {
    throw new Error('the fixture must be a valid run');
  }
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  let minted = 0;
  const newUlid = () => '01JB00000000000000000000' + String(minted++).padStart(2, '0');
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-12-30T10:05:00.000Z', nowIso: NOW });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  const asked: FailingTestsOnBaseRequest[] = [];
  const conflictReads: ReadMainConflictRequest[] = [];
  const replays: RefreshFromMainRequest[] = [];
  const gates: { readonly attemptId: string; readonly phase?: string; readonly gateRun?: number }[] = [];
  const assessed: string[] = [];
  const briefs: { readonly baseCommit: string; readonly runnerTool?: string }[] = [];
  const diffBases: string[] = [];
  const workspace = new WorkspaceAdapter({ executor });
  let branch = head;
  const replay = async (request: RefreshFromMainRequest): Promise<RefreshFromMainResult> => {
    const scripted = moves.shift();
    if (scripted !== undefined) {
      return scripted;
    }
    if (request.headCommit !== branch) {
      return { outcome: 'refused', reason: 'head-moved' };
    }
    branch = NEW_HEAD;
    return { outcome: 'refreshed', newBaseCommit: NEW_BASE, newHeadCommit: NEW_HEAD };
  };
  const refreshFromMain = async (request: RefreshFromMainRequest): Promise<RefreshFromMainResult> => {
    replays.push(request);
    return rig === undefined ? replay(request) : workspace.refreshFromMain(request);
  };
  const artifactPort = {
    readBriefFile: async () => PROSE,
    readBriefManifest: async (_worktree: string, path: string) => manifestOf(path.includes('moved') ? briefs.at(-1)!.baseCommit : base),
    verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    readChangedPaths: async (_worktree: string, from: string) => {
      diffBases.push(from);
      return options.changedPaths ?? ['packages/mine/src/mine.ts'];
    },
    collectCompletedAttemptArtifacts: async () => ({
      outcome: 'collected',
      artifacts: { headCommit: rig!.headNow(), commitsSinceBase: [rig!.headNow()], collectedArtifactPaths: [], notes: 'missing' },
    }),
  } as unknown as AttemptArtifactPort;
  const wired: AdvanceLaneRunDependencies = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, artifactPort, isProxy: types.isProxy, gatePhases: true,
    reconcileAttempt: { reconcileAttempt: async () => { throw new Error('not expected'); } },
    admission: { admit: async () => { throw new Error('not expected'); } },
    dispatchAttempt: { dispatchAttempt: async () => { throw new Error('no session may start'); } } as never,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    profileRead: { readProjectProfile: async () => ({ repository: 'repo-1', clones: { 'lane-host': { path: '/clones/repo-1' } } }) } as never,
    acceptanceAssessment: {
      assessHeadReceipts: async ({ candidateHeadSha }: { readonly candidateHeadSha: string }) => {
        assessed.push(candidateHeadSha);
        return { outcome: 'passed', receiptsId: 'receipts-1', assessedHeadSha: candidateHeadSha };
      },
    } as never,
    evaluateAttemptGate: {
      evaluateAttemptGate: async (request) => {
        gates.push(request);
        if (request.phase !== 'slow') {
          return { verdict: 'pending', reason: 'running' };
        }
        if (firstSlow === 'passed') {
          return { verdict: 'passed', results: [], commandIndexes: [] };
        }
        return gates.length === 1 ? { verdict: 'failed', reason: 'failed' } : { verdict: 'passed', results: [], commandIndexes: [] };
      },
    },
    prepareBrief: {
      prepareBriefPackage: async (request: { readonly attemptId: string; readonly baseCommit: string }) => {
        briefs.push(request);
        return { outcome: 'prepared', prepared: { briefDigest: digestOf(request.baseCommit), prosePath: '.lane/moved-brief.md' } };
      },
    } as never,
    commitEditOnlyAttempt: new CommitEditOnlyAttemptUseCase({
      attemptRepo, journal: executionJournal, workspace, artifactPort, laneDiffCheckFor: () => null, editOnlyModeOf: () => 'not-edit-only',
    }),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({ attemptRepo, journal: executionJournal, artifactPort }),
    acceptanceBaseUpdate: {
      resolveBaseTip: async () => ({ outcome: 'resolved', tip: options.mainTip ?? rig?.main ?? NEW_BASE }),
      refreshFromMain,
    },
    ...(conflictAnswers === undefined ? {} : {
      listConflictUpdate: {
        readMainConflict: async (request: ReadMainConflictRequest) => {
          conflictReads.push(request);
          const answer = conflictAnswers.length > 0 ? conflictAnswers.shift() : { outcome: 'lists-only' };
          if (answer instanceof Error) {
            throw answer;
          }
          return answer as never;
        },
        refreshFromMain,
      },
    }),
    failingTestsOnBase: {
      failingTestsOnBase: async (request) => {
        asked.push(request);
        const answer = answers.length > 0 ? answers.shift() : sameOnBoth(request.failingFiles);
        if (answer instanceof Error) {
          throw answer;
        }
        return answer as never;
      },
    },
    worktreeInspect: {
      inspectWorktree: async () => ({ checkedOutCommit: rig === undefined ? branch : rig.headNow() }) as never,
    },
  };
  const deps = { ...wired };
  for (const name of options.off ?? []) {
    delete (deps as Record<string, unknown>)[name];
  }

  const row = (id: string, detail: string, status: string) => executionJournal.appendJournalEntry({
    id: `${latest.id}:accept:${head}/${id}`, attemptId: latest.id, workOrderId: 'wo-1', action: 'accept', baseCommit: base,
    recordedAtIso: NOW, sessionId: null, status, detail,
  } as never);
  for (const [index, files] of (options.failing ?? [[UNOWNED]]).entries()) {
    await row(`g10:${index + 1}`, JSON.stringify({
      predicate: 'command 1: yarn test', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1',
      ...(files === null ? {} : { failingFiles: files }), ...(options.truncated === true ? { truncated: true } : {}),
    }), 'refused');
  }
  for (const [index, attempt] of attempts.entries()) {
    const key = `${RUN_ID}/r${index}/prepare/0/a${index + 1}`;
    await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key, attempt.id, NOW));
    await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', 'prepared', NOW));
  }
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, 'accepting', NOW));

  const acceptKey = `${RUN_ID}/r${round}/accept/0@${head.slice(0, 12)}`;
  let fence = 1;
  const advance = (nowIso = OPENED) => new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID, lease: { holderId: 'driver', fence }, halted: false, nowIso,
  });
  /** A lease lasts ten minutes at most, so a pass at a later time takes a new one first. */
  const advanceAt = async (nowIso: string) => {
    await runRepo.acquireLease(RUN_ID, {
      holderId: 'driver', observedFence: fence, leaseUntilIso: new Date(Date.parse(nowIso) + 300_000).toISOString(), nowIso,
    });
    fence += 1;
    return advance(nowIso);
  };
  const entries = () => runJournal.listForRun(RUN_ID);
  if (firstSlow !== 'passed') {
    expect(await advance()).toMatchObject({ key: acceptKey, reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
  }
  return {
    deps, advance, advanceAt, entries, row, asked, conflictReads, replays, gates, assessed, briefs, diffBases, latest, runJournal, runRepo, attemptRepo, newUlid, acceptKey,
    repeatKey: `${acceptKey}/retry1`,
    run: async () => (await runRepo.get(RUN_ID))!,
    attempts: () => attemptRepo.listAttemptsByWorkOrder('wo-1'),
    state: async () => (await entries()).filter((entry) => entry.kind === 'conduct').at(-1)?.state,
  };
}
type Run = Awaited<ReturnType<typeof rejectedRun>>;

const judged = (...files: unknown[]) => ({ state: 'judged', files });
const sameOnBoth = (files: readonly string[]) => judged(...files.map((file) => ({ file, onBase: ['old > stays'], onHead: ['old > stays'] })));
const UPDATED = { outcome: 'acted', step: 'accept', result: 'completed', reasonCode: BASE_REFRESH_REASON_CODE };
const ACCEPTED = { outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' };
const UNKNOWN = { outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' };
const PARKED = { outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' };
const WAITING = { outcome: 'waiting', reason: 'gate-pending' };

/** The granted repeat ran the slow checks at the old head, exactly as without the update, and nothing was written for one. */
async function expectPlainRepeat(run: Run): Promise<void> {
  expect(await run.advance()).toMatchObject(ACCEPTED);
  expect(run.gates).toMatchObject([{ phase: 'slow' }, { attemptId: run.latest.id, phase: 'slow', gateRun: 1 }]);
  expect(run.assessed).toEqual([run.latest.artifacts!.headCommit]);
  expect(run.briefs).toEqual([]);
  expect((await run.run()).attemptIds.at(-1)).toBe(run.latest.id);
}

/** Let the n-th write of the next passes happen and then stop the pass there; 0 is the intent of the key. */
function stopAfterWrite(run: Run, n: number, port: Pick<WorkspacePort, 'refreshFromMain'> = run.deps.acceptanceBaseUpdate!): void {
  let writes = 0;
  const watch = (target: object, method: string) => {
    const real = (target as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]!.bind(target);
    Object.assign(target, { [method]: async (...args: unknown[]) => {
      const answer = await real(...args);
      if (writes++ === n) {
        throw new Error('stopped');
      }
      return answer;
    } });
  };
  watch(run.runJournal, 'append');
  watch(port, 'refreshFromMain');
  watch(run.deps.prepareBrief!, 'prepareBriefPackage');
  watch(run.attemptRepo, 'saveAttempt');
  watch(run.runRepo, 'save');
}

async function passes(run: Run, count: number): Promise<void> {
  for (let pass = 0; pass < count; pass += 1) {
    await run.advance().catch(() => null);
  }
}

describe('judging the failing tests against the base', () => {
  const [X, Y] = ['a > x', 'a > y'];
  const one = (onBase: unknown, onHead: unknown) => judged({ file: 'one', onBase, onHead });
  const same = (file: string) => ({ file, onBase: [X], onHead: [X] });
  it.each([
    ['passes on the base, fails on the head', one([], [X]), 'related'],
    ['the same tests fail', one([X, Y], [Y, X]), 'unrelated'],
    ['fewer tests fail', one([X, Y], [X]), 'unrelated'],
    ['one more test fails', one([X], [X, Y]), 'related'],
    ['another test fails', one([X], [Y]), 'related'],
    ['fails on the base, passes now', one([X], []), 'chance'],
    ['passes on both', one([], []), 'chance'],
    ['the file is new and fails', one('absent', [X]), 'related'],
    ['no list for the base', one(null, [X]), 'unknown'],
    ['no list for the base, passes now', one(null, []), 'unknown'],
    ['no list for the head', one([X], null), 'unknown'],
    ['no list for the head of a new file', one('absent', null), 'unknown'],
    ['absent on the head', one([X], 'absent'), 'unknown'],
    ['an empty name', one([X, ''], [X]), 'unknown'],
    ['a name that is no text', one([X], [7]), 'unknown'],
    ['a missing file', judged(), 'unknown'],
    ['a file twice', judged(same('one'), same('one')), 'unknown'],
    ['a file that was not asked for', judged(same('one'), same('other')), 'unknown'],
    ['a row that is no record', judged(null), 'unknown'],
    ['the state unknown', { state: 'unknown' }, 'unknown'],
    ['another state', { state: 'done', files: [same('one')] }, 'unknown'],
    ['no list of files', { state: 'judged' }, 'unknown'],
    ['no answer', undefined, 'unknown'],
    ['the state pending', { state: 'pending' }, 'pending'],
  ])('judges every combination of base and head results as the table says: %s', (_case, answer, word) => {
    expect(judgeAgainstBase(['one'], answer)).toBe(word);
  });

  it.each([
    ['unrelated', same('two')],
    ['related', { file: 'two', onBase: [], onHead: [X] }, { file: 'three', onBase: null, onHead: [X] }],
    ['unknown', { file: 'two', onBase: null, onHead: [X] }, { file: 'three', onBase: [X], onHead: [] }],
    ['chance', { file: 'two', onBase: [X], onHead: [] }],
  ] as [string, ...{ file: string }[]][])('judges several files together as %s', (word, ...rows) => {
    const files = [same('one'), ...rows];
    expect(judgeAgainstBase(files.map(({ file }) => file), judged(...files))).toBe(word);
  });
});

describe('the wait for the run on the base', () => {
  it.each([
    ['at once', OPENED, OPENED, false],
    ['just before the limit', OPENED, LAST_WAIT, false],
    ['at the limit', OPENED, WAIT_OVER, true],
    ['a clock that went back', OPENED, '2026-12-30T09:00:00.000Z', false],
    ['no start', null, WAIT_OVER, true],
    ['a start that is no time', 'not a time', WAIT_OVER, true],
    ['a present that is no time', OPENED, 'not a time', true],
  ])('ends the wait at the limit and whenever a time cannot be read: %s', (_case, since, now, over) => {
    expect(waitIsOver(since, now)).toBe(over);
  });
});

describe('the base update of a failed slow gate', () => {
  it.each(['acceptanceBaseUpdate', 'failingTestsOnBase', 'profileRead', 'prepareBrief', 'worktreeInspect'] as const)(
    'changes nothing when the dependency is absent: %s', async (name) => {
      const run = await rejectedRun({ off: [name] });
      const listed = run.attemptRepo.listAttemptsByWorkOrder;
      run.attemptRepo.listAttemptsByWorkOrder = async () => { throw new Error('no extra read'); };
      await expectPlainRepeat(run);
      run.attemptRepo.listAttemptsByWorkOrder = listed;
      expect([run.asked, run.replays]).toEqual([[], []]);
    },
  );

  it.each([0, 1] as const)('updates the base and enters collecting without raising the round: round %i', async (round) => {
    const rig = gitRig();
    const run = await rejectedRun({ rig, round });
    const result = await run.advance();
    const head = rig.headNow();
    expect(result).toMatchObject({ ...UPDATED, key: run.repeatKey, detail: `head-${head}` });
    expect(git(rig.worktree, 'rev-parse', 'HEAD^')).toBe(rig.main);
    expect(run.replays).toMatchObject([{ oldBaseCommit: rig.base, headCommit: rig.head, recordedHost: { hostName: 'lane-host' } }]);
    expect(run.briefs).toMatchObject([{ baseCommit: rig.main, runnerTool: 'opencode' }]);
    const record = await run.run();
    expect(record.round).toBe(round);
    expect(record.attemptIds).toHaveLength(round + 2);
    expect(await run.attemptRepo.findAttemptById(record.attemptIds.at(-1)!)).toMatchObject({
      kind: round === 0 ? 'initial' : 'fix', fixNumber: round === 0 ? 0 : 2, priorAttemptId: run.latest.id, state: 'ended',
      baseCommit: rig.main, briefDigest: digestOf(rig.main), artifacts: { headCommit: head }, ownerDecisionReferences: ['decision-1'],
      completionReceipt: { attemptId: record.attemptIds.at(-1), authoritative: true },
    });
    // Without its own place a later step would read the attempt as one of round 0 and wait for ever.
    expect(laneRunAttemptPlacement(await run.entries(), RUN_ID, record.attemptIds.at(-1)!)).toEqual({ round, seatIndex: 0 });
    expect(await run.state()).toBe('collecting');
  });

  it('starts no model session for the update', async () => {
    const run = await rejectedRun();
    expect(await run.advance()).toMatchObject(UPDATED);
    expect((await run.attempts()).at(-1)).toMatchObject({ sessionId: null, state: 'ended' });
    expect((await run.entries()).filter((entry) => entry.key?.includes('/dispatch/'))).toEqual([]);
  });

  it.each([0, 1] as const)('collects the new attempt after an update: round %i', async (round) => {
    const rig = gitRig();
    const run = await rejectedRun({ rig, round });
    await run.advance();
    expect(await run.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' });
    expect((await run.attempts()).at(-1)).toMatchObject({ state: 'collected', outcome: 'done', artifacts: { headCommit: rig.headNow() } });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  });

  it('accepts nothing at the new head until it is checked and reviewed there', async () => {
    const run = await rejectedRun({ rig: gitRig() });
    const { latest } = run;
    // Everything the old head has earned: its checks and both reviews passed.
    const oldHead = latest.artifacts!.headCommit;
    for (const [step, reasonCode] of [['gate', 'gate-passed'], ['brief-check', 'review-passed'], ['code-review', 'review-passed']] as const) {
      const key = `${RUN_ID}/r0/${step}/0@${oldHead.slice(0, 12)}`;
      await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, key, null, NOW));
      await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, key, 'completed', reasonCode, NOW));
    }
    await run.runJournal.append(laneRunConductEntry(run.newUlid(), RUN_ID, 'accepting', NOW));
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => ({ verdict: 'passed', results: [], commandIndexes: [] }) });
    expect(await run.advance()).toMatchObject(UPDATED);
    const newAttempt = (await run.run()).attemptIds.at(-1)!;
    const newHead12 = (await run.attemptRepo.findAttemptById(newAttempt))!.artifacts!.headCommit.slice(0, 12);
    expect(await run.advance()).toMatchObject({ step: 'collect', reasonCode: 'collected' });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
    expect(await run.advance()).toMatchObject({ step: 'gate', reasonCode: 'gate-passed', key: `${RUN_ID}/r0/gate/0@${newHead12}` });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'brief-check' });
    // The fixture has no reviewer seat: a review is asked for and the old ones are not taken in its place.
    expect(await run.advance()).toMatchObject({ outcome: 'parked', reason: 'review-seat-unavailable' });
    // The assessment would pass any head; it is not asked.
    expect(run.assessed).toEqual([]);
  });

  it('repeats at the same head when main has not moved', async () => {
    const run = await rejectedRun({ mainTip: BASE });
    await expectPlainRepeat(run);
    expect(run.asked).toEqual([]);
  });

  it.each([
    ['an agy seat', { attempt: { seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'agy', variant: null, agent: null } } }],
    ['a receipt without authority', { attempt: { completionReceipt: { attemptId: 'attempt-1', sessionId: 'session-1', endedAtIso: NOW, authoritative: false, exitStatus: 0, stoppedByRequest: false } } }],
    ['a check that names no file beside one that does', { failing: [[UNOWNED], null] }],
  ] as [string, Options][])('repeats at the same head for %s', async (_case, options) => {
    const run = await rejectedRun(options);
    await expectPlainRepeat(run);
    expect(run.asked).toEqual([]);
  });

  it.each([
    ['an owned file', { failing: [['packages/mine/src/a.test.ts']] }],
    ['a changed file', { changedPaths: [UNOWNED] }],
  ] as [string, Options][])('does not update for a failure in an owned or changed file: %s', async (_case, options) => {
    const run = await rejectedRun(options);
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'fixing' });
    expect([run.asked, run.replays]).toEqual([[], []]);
  });

  it('does not update for a cut short, unreadable or empty list of files', async () => {
    const cutShort = await rejectedRun({ truncated: true });
    expect(await cutShort.advance()).toEqual({ outcome: 'entered', state: 'fixing' });
    const unreadable = await rejectedRun();
    await unreadable.row('g10:9', 'no stored result', 'refused');
    expect(await unreadable.advance()).toEqual({ outcome: 'entered', state: 'fixing' });
    const empty = await rejectedRun({ failing: [null] });
    await expectPlainRepeat(empty);
    expect([cutShort, unreadable, empty].flatMap((run) => [...run.asked, ...run.replays])).toEqual([]);
  });

  it.each(['push', 'open-pr'])('does not update once a push or a pull request exists: %s', async (step) => {
    const run = await rejectedRun();
    const key = `${RUN_ID}/r0/${step}/0@${'b'.repeat(12)}`;
    await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, key, null, NOW));
    await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, key, 'not-started', null, NOW));
    await expectPlainRepeat(run);
    expect([run.asked, run.replays]).toEqual([[], []]);
  });

  it('updates at most once per round', async () => {
    const run = await rejectedRun();
    const key = `${RUN_ID}/r0/accept/0@${'b'.repeat(12)}/retry1`;
    await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, key, null, NOW));
    await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, key, 'completed', BASE_REFRESH_REASON_CODE, NOW));
    await expectPlainRepeat(run);
    expect([run.asked, run.replays]).toEqual([[], []]);
  });

  it('counts a test that passes on the base and fails on the head as related whatever its file is', async () => {
    // The unit's source broke a test file that is neither owned nor changed: the file lists alone call it unrelated.
    const run = await rejectedRun({ answers: [judged({ file: UNOWNED, onBase: [], onHead: ['daemon > stays'] })] });
    await expectPlainRepeat(run);
    expect(run.asked).toEqual([{ attemptId: 'attempt-1', baseCommit: BASE, headCommit: HEAD, failingFiles: [UNOWNED] }]);
    expect(run.replays).toEqual([]);
  });

  it.each([
    ['unknown', { state: 'unknown' }], ['a throw', new Error('no answer')], ['another shape', 'judged'], ['no row', judged()],
    ['an accessor', { get state() { return 'judged'; }, files: [] }], ['passes now', judged({ file: UNOWNED, onBase: ['a'], onHead: [] })],
  ])('does not update when the run on the base gives no clear answer: %s', async (_case, answer) => {
    const run = await rejectedRun({ answers: [answer] });
    await expectPlainRepeat(run);
    expect(run.asked).toHaveLength(1);
    expect(run.replays).toEqual([]);
  });

  it('waits while the run on the base is pending and starts no second one', async () => {
    const run = await rejectedRun();
    const started: string[] = [];
    let done = false;
    // As a host does: one run for one question, and the same run again for the same question.
    Object.assign(run.deps.failingTestsOnBase!, { failingTestsOnBase: async (request: FailingTestsOnBaseRequest) => {
      const question = JSON.stringify(request);
      if (!started.includes(question)) {
        started.push(question);
      }
      return done ? sameOnBoth(request.failingFiles) : { state: 'pending' };
    } });
    expect([await run.advance(), await run.advanceAt(LAST_WAIT)]).toEqual([WAITING, WAITING]);
    expect([run.replays, run.briefs]).toEqual([[], []]);
    expect(run.gates).toHaveLength(1);
    expect((await run.entries()).filter((entry) => entry.key === run.repeatKey)).toMatchObject([{ kind: 'intent' }]);
    done = true;
    expect(await run.advance(LAST_WAIT)).toMatchObject(UPDATED);
    expect(started).toHaveLength(1);
  });

  it.each([
    ['pending', { state: 'pending' }], ['unrelated', sameOnBoth([UNOWNED])], ['a throw', new Error('no answer')],
  ])('asks no more once the wait is over, whatever the run on the base would answer then: %s', async (_case, late) => {
    const run = await rejectedRun({ answers: [{ state: 'pending' }, late, late] });
    const { evaluateAttemptGate } = run.deps.evaluateAttemptGate!;
    expect(await run.advance()).toEqual(WAITING);
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => ({ verdict: 'pending', reason: 'running' }) });
    expect(await run.advanceAt(WAIT_OVER)).toEqual(WAITING);
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate });
    // One more pass, while the slow checks ran at the old head.
    expect(await run.advance(WAIT_OVER)).toMatchObject(ACCEPTED);
    expect(run.gates).toMatchObject([{ phase: 'slow' }, { attemptId: run.latest.id, phase: 'slow', gateRun: 1 }]);
    expect(run.asked).toHaveLength(1);
    expect([run.replays, run.briefs]).toEqual([[], []]);
  });

  it.each([
    ['no answer', async () => null],
    ['a throw', async () => { throw new Error('no brief'); }],
    ['another text', async () => 'another text'],
  ])('leaves the branch where it is when the old brief cannot be read: %s', async (_case, readBriefFile) => {
    const run = await rejectedRun();
    Object.assign(run.deps.artifactPort, { readBriefFile });
    await expectPlainRepeat(run);
    // The base was asked and the branch did not move.
    expect(run.asked).toHaveLength(1);
    expect(run.replays).toEqual([]);
  });

  it.each([
    ['related', judged({ file: UNOWNED, onBase: [], onHead: ['a'] })],
    ['unknown', { state: 'unknown' }],
    ['pending', { state: 'pending' }],
  ])('parks after a stop behind the moved branch, whatever the run on the base answers then: %s', async (_case, late) => {
    const run = await rejectedRun({ answers: [sameOnBoth([UNOWNED]), late] });
    stopAfterWrite(run, 1);
    await passes(run, 1);
    // The branch moved and no attempt was saved: the run parks, whatever the base would answer.
    expect(await run.advance()).toMatchObject(PARKED);
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect((await run.run()).parkCount).toBe(1);
    expect(await run.attempts()).toHaveLength(1);
    expect(run.asked).toHaveLength(1);
    expect(run.gates).toHaveLength(1);
  });

  it.each([
    ['a throw', async () => { throw new Error('no head'); }],
    ['no commit', async () => ({ checkedOutCommit: 'no commit' })],
  ])('asks nothing and runs nothing while the head of the worktree cannot be read: %s', async (_case, inspectWorktree) => {
    const run = await rejectedRun();
    Object.assign(run.deps.worktreeInspect!, { inspectWorktree });
    expect(await run.advance()).toEqual(WAITING);
    expect(await run.advanceAt(LAST_WAIT)).toEqual(WAITING);
    expect(run.asked).toEqual([]);
    expect(run.gates).toHaveLength(1);
    // The wait is over: the key closes as unknown, so no slow check runs at the head that cannot be read.
    expect(await run.advance(WAIT_OVER)).toMatchObject(UNKNOWN);
    expect(run.gates).toHaveLength(1);
    expect(run.replays).toEqual([]);
  });

  it('reads the result of the slow run that is going on when the head of the worktree cannot be read', async () => {
    const run = await rejectedRun({ answers: [{ state: 'pending' }] });
    // The wait for the run on the base: it is pending.
    expect(await run.advance()).toEqual(WAITING);
    // The wait is over: the slow checks run at the old head and are still going. The gate wrote the run's intent.
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => {
      await run.row('g11:0', 'gate: 1 predicates', 'intent-recorded');
      return { verdict: 'pending', reason: 'running' };
    } });
    expect(await run.advanceAt(WAIT_OVER)).toEqual(WAITING);
    // The head of the worktree cannot be read any more: the result of the slow run is read anyway.
    Object.assign(run.deps.worktreeInspect!, { inspectWorktree: async () => { throw new Error('no head'); } });
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => ({ verdict: 'passed', results: [], commandIndexes: [] }) });
    expect(await run.advance(WAIT_OVER)).toMatchObject(ACCEPTED);
    // No repeat of the acceptance was spent and the run did not park.
    expect(await run.run()).toMatchObject({ parked: null, parkCount: 0 });
    expect(run.assessed).toEqual([run.latest.artifacts!.headCommit]);
  });

  it('does not move the branch under a repeat of the slow checks that was already started', async () => {
    const run = await rejectedRun();
    const { resolveBaseTip } = run.deps.acceptanceBaseUpdate!;
    const { evaluateAttemptGate } = run.deps.evaluateAttemptGate!;
    Object.assign(run.deps.acceptanceBaseUpdate!, { resolveBaseTip: async () => ({ outcome: 'unknown' }) });
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => {
      await run.row('g11:0', 'gate: 1 predicates', 'intent-recorded');
      return { verdict: 'pending', reason: 'running' };
    } });
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    // The tip can be read again, but the repeat still uses the worktree.
    Object.assign(run.deps.acceptanceBaseUpdate!, { resolveBaseTip });
    Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate });
    await expectPlainRepeat(run);
    expect([run.asked, run.replays]).toEqual([[], []]);
  });

  it('runs the slow checks again at the old head after a conflict', async () => {
    const rig = gitRig(true);
    const run = await rejectedRun({ rig });
    await expectPlainRepeat(run);
    expect(run.replays).toHaveLength(1);
    expect(rig.headNow()).toBe(rig.head);
  });

  it('runs the slow checks again when the update is refused', async () => {
    const run = await rejectedRun({ moves: [{ outcome: 'refused', reason: 'dirty-worktree' }] });
    await expectPlainRepeat(run);
    expect(run.replays).toHaveLength(1);
  });

  it('repeats an unknown update within the existing bound', async () => {
    const unknown = { outcome: 'unknown', reason: 'no answer' } as const;
    const run = await rejectedRun({ moves: [unknown, unknown, unknown] });
    expect(await run.advance()).toMatchObject({ ...UNKNOWN, key: run.repeatKey });
    expect(await run.advance()).toMatchObject({ ...UNKNOWN, key: `${run.acceptKey}/retry2` });
    expect(await run.advance()).toMatchObject(PARKED);
    expect(run.replays).toHaveLength(2);
    expect(run.gates).toHaveLength(1);
  });

  it.each(['head moved', 'brief not frozen'])('parks when the branch moved and no attempt can be saved for it: %s', async (cause) => {
    const run = await rejectedRun(cause === 'head moved' ? { moves: [{ outcome: 'refused', reason: 'head-moved' }] } : {});
    if (cause === 'brief not frozen') {
      Object.assign(run.deps.prepareBrief!, { prepareBriefPackage: async () => ({ outcome: 'rejected', reason: 'no' }) });
    }
    expect(await run.advance()).toMatchObject(PARKED);
    // The closed key keeps a parked run from parking again on every pass.
    expect(await run.advance()).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect((await run.run()).parkCount).toBe(1);
    expect(await run.attempts()).toHaveLength(1);
    expect(run.gates).toHaveLength(1);
  });

  it.each([
    [0, 'the intent'], [3, 'the attempt'], [4, 'the run'], [5, 'the intent of the place'], [6, 'the place'], [7, 'the state'], [8, 'the result'],
  ])('ends with one new attempt and one result after a stop at any later write: %i, %s', async (n) => {
    const run = await rejectedRun();
    // Collection is not part of this: the run stays in `collecting` however often it is passed on.
    delete (run.deps as Record<string, unknown>).collectAttemptArtifacts;
    stopAfterWrite(run, n);
    await passes(run, 4);
    const record = await run.run();
    expect(await run.attempts()).toHaveLength(2);
    expect(record.attemptIds).toHaveLength(2);
    expect(run.replays).toHaveLength(1);
    expect((await run.entries()).filter((entry) => entry.kind === 'result' && entry.key === run.repeatKey))
      .toMatchObject([{ outcome: 'completed', reasonCode: BASE_REFRESH_REASON_CODE }]);
    expect((await run.entries()).filter((entry) => entry.kind === 'conduct' && entry.state === 'collecting')).toHaveLength(1);
    expect(laneRunAttemptPlacement(await run.entries(), RUN_ID, record.attemptIds[1]!)).toEqual({ round: 0, seatIndex: 0 });
    expect(await run.state()).toBe('collecting');
    expect([run.gates.length, run.assessed.length]).toEqual([1, 0]);
  });

  it.each([[1, 'the branch'], [2, 'the brief']])('parks once after a stop at write %i, %s, before an attempt is saved', async (n) => {
    const run = await rejectedRun();
    stopAfterWrite(run, n);
    await passes(run, 5);
    expect(await run.state()).toBe('parked');
    expect((await run.run()).parkCount).toBe(1);
    expect(await run.attempts()).toHaveLength(1);
    expect([run.gates.length, run.assessed.length]).toEqual([1, 0]);
  });

  it('finishes a begun update when a dependency is gone since', async () => {
    const run = await rejectedRun();
    stopAfterWrite(run, 4);
    await passes(run, 1);
    delete (run.deps as Record<string, unknown>).failingTestsOnBase;
    expect(await run.advance()).toMatchObject(UPDATED);
    expect(await run.state()).toBe('collecting');
  });

  it('reads the change of the unit from the new base only after an update', async () => {
    const latest = (await rejectedRun({ attempt: { baseCommit: NEW_BASE } })).latest;
    const result = (key: string, outcome: 'completed' | 'ambiguous') =>
      laneRunResultEntry('01JB0000000000000000000099', RUN_ID, key, outcome, BASE_REFRESH_REASON_CODE, NOW);
    const key = `${RUN_ID}/r0/accept/0@${HEAD.slice(0, 12)}/retry1`;
    expect(laneDiffBaseOf([], latest, BASE)).toBe(BASE);
    expect(laneDiffBaseOf([result(key, 'ambiguous'), result(`${RUN_ID}/resume@cli/p1`, 'completed')], latest, BASE)).toBe(BASE);
    expect(laneDiffBaseOf([result(key, 'completed')], latest, BASE)).toBe(NEW_BASE);
    expect(laneDiffBaseOf([result(key, 'completed')], { ...latest, baseCommit: 'short' }, BASE)).toBeNull();

    // Through the accept: the diff of a slow failure at the new head starts at the new base.
    const run = await rejectedRun();
    await run.advance();
    const moved = (await run.attempts()).at(-1)!;
    await run.attemptRepo.saveAttempt({ ...moved, state: 'collected', outcome: 'done', revision: 1 });
    await run.deps.executionJournal!.appendJournalEntry!({
      id: `${moved.id}:accept:${NEW_HEAD}/g10:1`, attemptId: moved.id, workOrderId: 'wo-1', action: 'accept', baseCommit: NEW_BASE,
      recordedAtIso: NOW, sessionId: null, status: 'refused',
      detail: JSON.stringify({ predicate: 'command 1: yarn test', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1', failingFiles: [UNOWNED] }),
    } as never);
    run.gates.length = 0;
    await run.runJournal.append(laneRunConductEntry(run.newUlid(), RUN_ID, 'accepting', NOW));
    expect(await run.advance()).toMatchObject({ reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    run.diffBases.length = 0;
    // A second update in the round is refused, so this is the plain repeat.
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.diffBases).toEqual([NEW_BASE]);
    expect(run.replays).toHaveLength(1);
  });
});

describe('the base update of an accepted head with a list conflict', () => {
  const OFF = ['acceptanceBaseUpdate', 'failingTestsOnBase'] as const;
  const READS = [
    ['none', { outcome: 'none' }], ['other', { outcome: 'other' }], ['unknown', { outcome: 'unknown' }], ['a throw', new Error('no answer')],
  ] as [string, unknown][];

  /** Answer every look at the worktree with `commit`, or as before without one, and count the looks. */
  function countLooks(run: Run, commit?: string): () => number {
    const real = run.deps.worktreeInspect!.inspectWorktree.bind(run.deps.worktreeInspect);
    let looks = 0;
    run.deps.worktreeInspect = { inspectWorktree: async (request) => {
      looks += 1;
      return commit === undefined ? real(request) : { checkedOutCommit: commit } as never;
    } };
    return () => looks;
  }
  /** The next call of a method throws, before or behind what it does. */
  function throwOnce(target: object, method: string, when: 'before' | 'behind', applies: (arg: never) => boolean = () => true): void {
    const real = (target as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]!.bind(target);
    let thrown = false;
    Object.assign(target, { [method]: async (...args: unknown[]) => {
      if (thrown || !applies(args[0] as never)) {
        return real(...args);
      }
      thrown = true;
      if (when === 'behind') {
        await real(...args);
      }
      throw new Error('stopped');
    } });
  }
  const acceptedResults = async (run: Run) => (await run.entries()).filter((entry) => entry.kind === 'result' && entry.reasonCode === 'accepted');

  it.each([0, 1] as const)('replays an accepted unit onto main when only a generated list conflicts: round %i', async (round) => {
    const rig = gitRig();
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], rig, round, off: OFF });
    expect(await run.advance()).toMatchObject({ ...UPDATED, key: run.acceptKey });
    expect(run.conflictReads).toMatchObject([{
      clonePath: '/clones/repo-1', headCommit: rig.head, expectedRepository: 'repo-1',
    }]);
    expect(run.replays).toMatchObject([{ oldBaseCommit: rig.base, headCommit: rig.head }]);
    expect(git(rig.worktree, 'rev-parse', 'HEAD^')).toBe(rig.main);
    expect((await run.run()).round).toBe(round);
    expect(await run.state()).toBe('collecting');
    expect((await run.entries()).filter((entry) => entry.kind === 'result' && entry.reasonCode === 'accepted')).toEqual([]);
  });

  it('replays a head whose suites CI still has to run before its pull request opens', async () => {
    const run = await rejectedRun({
      firstSlow: 'passed', conflictAnswers: [], off: OFF, attempt: { briefDigest: ciDigestOf(BASE) },
    });
    Object.assign(run.deps.artifactPort, {
      readBriefManifest: async (_worktree: string, path: string) =>
        ciManifestOf(path.includes('moved') ? run.briefs.at(-1)!.baseCommit : BASE),
    });
    const gateKey = `${RUN_ID}/r0/gate/0@${run.latest.artifacts!.headCommit.slice(0, 12)}`;
    await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, gateKey, 'suites-in-ci', NOW));
    await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, gateKey, 'completed', 'gate-passed', NOW));
    await run.runJournal.append(laneRunConductEntry(run.newUlid(), RUN_ID, 'accepting', NOW));
    expect(await run.advance()).toMatchObject({ ...UPDATED, key: run.acceptKey });
    expect(run.gates).toEqual([]);

    const control = await rejectedRun({
      firstSlow: 'passed', conflictAnswers: [{ outcome: 'none' }], off: OFF, attempt: { briefDigest: ciDigestOf(BASE) },
    });
    Object.assign(control.deps.artifactPort, {
      readBriefManifest: async (_worktree: string, path: string) =>
        ciManifestOf(path.includes('moved') ? control.briefs.at(-1)!.baseCommit : BASE),
    });
    const controlGateKey = `${RUN_ID}/r0/gate/0@${control.latest.artifacts!.headCommit.slice(0, 12)}`;
    await control.runJournal.append(laneRunIntentEntry(control.newUlid(), RUN_ID, controlGateKey, 'suites-in-ci', NOW));
    await control.runJournal.append(laneRunResultEntry(control.newUlid(), RUN_ID, controlGateKey, 'completed', 'gate-passed', NOW));
    await control.runJournal.append(laneRunConductEntry(control.newUlid(), RUN_ID, 'accepting', NOW));
    expect(await control.advance()).toMatchObject({
      outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'acceptance-rejected', detail: CI_OWED_DETAIL,
    });
  });

  it.each(READS)('accepts as before when the read gives no list conflict: %s', async (_case, answer) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [answer], off: OFF });
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toHaveLength(1);
    expect(run.replays).toEqual([]);
  });

  it.each([
    ['conflict', [{ outcome: 'conflict' }]],
    ['refused and dirty-worktree', [{ outcome: 'refused', reason: 'dirty-worktree' }]],
  ] as [string, RefreshFromMainResult[]][])('accepts as before when the replay does not apply: %s', async (_case, moves) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], moves, off: OFF });
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toHaveLength(1);
    expect(run.replays).toHaveLength(1);
  });

  it.each(['push', 'open-pr'])('reads nothing once a push or a pull request exists: %s', async (step) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    const key = `${RUN_ID}/r0/${step}/0@${'b'.repeat(12)}`;
    await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, key, null, NOW));
    await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, key, 'not-started', null, NOW));
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toEqual([]);
    expect(run.replays).toEqual([]);

    // Without that intent the same head would be read and replayed.
    const control = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    expect(await control.advance()).toMatchObject(UPDATED);
    expect(control.conflictReads).toHaveLength(1);
    expect(control.replays).toHaveLength(1);
  });

  it('replays at most once per round for a list conflict', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    const key = `${RUN_ID}/r0/accept/0@${'b'.repeat(12)}`;
    await run.runJournal.append(laneRunIntentEntry(run.newUlid(), RUN_ID, key, null, NOW));
    await run.runJournal.append(laneRunResultEntry(run.newUlid(), RUN_ID, key, 'completed', BASE_REFRESH_REASON_CODE, NOW));
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toEqual([]);
    expect(run.replays).toEqual([]);

    // An update of another round does not spend this round's one replay.
    const next = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF, round: 1 });
    await next.runJournal.append(laneRunIntentEntry(next.newUlid(), RUN_ID, key, null, NOW));
    await next.runJournal.append(laneRunResultEntry(next.newUlid(), RUN_ID, key, 'completed', BASE_REFRESH_REASON_CODE, NOW));
    expect(await next.advance()).toMatchObject({ ...UPDATED, key: next.acceptKey });
    expect(next.conflictReads).toHaveLength(1);
    expect(next.replays).toHaveLength(1);
  });

  it.each([
    [0, 'the intent'], [3, 'the attempt'], [4, 'the run'], [5, 'the intent of the place'], [6, 'the place'], [7, 'the state'], [8, 'the result'],
  ])('ends with one new attempt after a stop behind a write: %i, %s', async (n) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    delete (run.deps as Record<string, unknown>).collectAttemptArtifacts;
    stopAfterWrite(run, n, run.deps.listConflictUpdate!);
    await passes(run, 4);
    const record = await run.run();
    expect(await run.attempts()).toHaveLength(2);
    expect(record.attemptIds).toHaveLength(2);
    expect(run.replays).toHaveLength(1);
    expect((await run.entries()).filter((entry) => entry.kind === 'result' && entry.key === run.acceptKey))
      .toMatchObject([{ outcome: 'completed', reasonCode: BASE_REFRESH_REASON_CODE }]);
    expect(await run.state()).toBe('collecting');
  });

  it('parks once when the branch moved and no attempt says so: list conflict', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    stopAfterWrite(run, 1, run.deps.listConflictUpdate!);
    await passes(run, 5);
    expect(await run.state()).toBe('parked');
    expect((await run.run()).parkCount).toBe(1);
    expect(await run.attempts()).toHaveLength(1);
    expect((await run.entries()).filter((entry) => entry.kind === 'result' && entry.key?.startsWith(`${RUN_ID}/r0/accept/`)))
      .toMatchObject([
        { outcome: 'ambiguous', reasonCode: 'acceptance-unknown' },
        { outcome: 'ambiguous', reasonCode: 'acceptance-unknown' },
      ]);
  });

  it.each([['lists-only', { outcome: 'lists-only' }] as [string, unknown], ...READS].flatMap(([name, answer]) => [
    [name, 'the key is open', answer], [name, 'the key is closed', answer],
  ] as [string, string, unknown][]))('parks when a replay moved the branch and saved no attempt, whatever the next read would give: %s, %s', async (_case, key, answer) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [{ outcome: 'lists-only' }, answer], off: OFF });
    const looks = countLooks(run);
    if (key === 'the key is open') {
      throwOnce(run.attemptRepo, 'saveAttempt', 'before');
      await expect(run.advance()).rejects.toThrow('stopped');
    } else {
      throwOnce(run.deps.listConflictUpdate!, 'refreshFromMain', 'behind');
      expect(await run.advance()).toMatchObject(UNKNOWN);
    }
    expect(looks()).toBe(0);
    expect(await run.advance()).toMatchObject(PARKED);
    expect(looks()).toBe(1);
    expect(run.conflictReads).toHaveLength(1);
    expect(run.replays).toHaveLength(1);
    expect(await run.attempts()).toHaveLength(1);
    expect((await run.run()).parkCount).toBe(1);
    expect(await acceptedResults(run)).toEqual([]);
  });

  it.each(READS)('accepts without a look at the worktree when no replay was begun: %s', async (_case, answer) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [answer], off: OFF });
    const looks = countLooks(run, NEW_HEAD);
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(looks()).toBe(0);
    expect(run.conflictReads).toHaveLength(1);
  });

  it.each(['before', 'behind'] as const)('moves nothing when the pass stops %s the intent of the replay, and replays on the next one', async (when) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    const looks = countLooks(run);
    throwOnce(run.deps.executionJournal, 'appendJournalEntry', when);
    expect(await run.advance()).toMatchObject(UNKNOWN);
    expect(run.replays).toEqual([]);
    expect(await run.advance()).toMatchObject(UPDATED);
    expect(run.replays).toHaveLength(1);
    // Only the intent that was written asks for the look.
    expect(looks()).toBe(when === 'behind' ? 1 : 0);
  });

  it.each([
    ['conflict', { outcome: 'conflict' }, 0],
    ['dirty-worktree', { outcome: 'refused', reason: 'dirty-worktree' }, 0],
    ['the same head', { outcome: 'refreshed', newBaseCommit: BASE, newHeadCommit: HEAD }, 0],
    ['git-refused', { outcome: 'refused', reason: 'git-refused' }, 1],
  ] as [string, RefreshFromMainResult, number][])('looks at the worktree again only when a replay did not say that the branch stayed: %s', async (_case, move, expected) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [{ outcome: 'lists-only' }, { outcome: 'none' }], moves: [move], off: OFF });
    const looks = countLooks(run);
    throwOnce(run.runJournal, 'append', 'before', (entry: { readonly kind: string }) => entry.kind === 'result');
    await expect(run.advance()).rejects.toThrow('stopped');
    expect(run.replays).toHaveLength(1);
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(looks()).toBe(expected);
  });

  it('closes the accept as unknown when a replay was begun and the head cannot be read', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    throwOnce(run.attemptRepo, 'saveAttempt', 'before');
    await expect(run.advance()).rejects.toThrow('stopped');
    run.deps.worktreeInspect = { inspectWorktree: async () => { throw new Error('no head'); } };
    expect(await run.advance()).toMatchObject(UNKNOWN);
    expect(run.conflictReads).toHaveLength(1);
    expect(run.replays).toHaveLength(1);
  });

  it.each([
    ['an unreadable profile', (run: Run) => {
      run.deps.profileRead = { readProjectProfile: async () => { throw new Error('no profile'); } };
    }],
    ['a missing clone', (run: Run) => {
      run.deps.profileRead = { readProjectProfile: async () => ({ repository: 'repo-1', clones: {} }) } as never;
    }],
    ['a throwing work-order read', (run: Run) => {
      const real = run.deps.workOrderRepo!.findWorkOrderById;
      // Only the step asks once the assessment has passed.
      run.deps.workOrderRepo = { findWorkOrderById: async (id) => {
        if (run.assessed.length > 0) {
          throw new Error('no work order');
        }
        return real(id);
      } };
    }],
  ] as [string, (run: Run) => void][])('accepts as before when the clone of the host is not known: %s', async (_case, breakTheClone) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    breakTheClone(run);
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toEqual([]);
    expect(run.replays).toEqual([]);

    // With the clone the same run is read and replayed.
    const control = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    expect(await control.advance()).toMatchObject(UPDATED);
    expect(control.conflictReads).toHaveLength(1);
  });

  it.each([
    ['a folder of its own', { laneFolder: { form: 'own', baseCommit: BASE, receivedHead: HEAD } }],
    ['an agy seat', { seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'agy', variant: null, agent: null } }],
  ] as [string, Partial<AttemptRecord>][])('reads and moves nothing for an attempt that cannot be replayed: %s', async (_case, attempt) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF, attempt });
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(run.conflictReads).toEqual([]);
    expect(run.replays).toEqual([]);

    // The same run in a worktree and of another tool is read and replayed.
    const control = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    expect(await control.advance()).toMatchObject(UPDATED);
    expect(control.conflictReads).toHaveLength(1);
  });

  const LATER_ANSWERS = [
    ['the assessment rejects', (run: Run) => {
      Object.assign(run.deps.acceptanceAssessment!, { assessHeadReceipts: async () => ({ outcome: 'rejected', reason: 'no' }) });
    }],
    ['the assessment is unknown', (run: Run) => {
      Object.assign(run.deps.acceptanceAssessment!, { assessHeadReceipts: async () => ({ outcome: 'unknown', reason: 'no' }) });
    }],
    ['the slow checks fail', (run: Run) => {
      Object.assign(run.deps.evaluateAttemptGate!, { evaluateAttemptGate: async () => ({ verdict: 'failed', reason: 'failed' }) });
    }],
  ] as [string, (run: Run) => void][];

  it.each(LATER_ANSWERS)('parks a begun replay without an attempt before anything else is asked: %s', async (_case, answerLater) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    throwOnce(run.attemptRepo, 'saveAttempt', 'before');
    await expect(run.advance()).rejects.toThrow('stopped');
    answerLater(run);
    expect(await run.advance()).toMatchObject(PARKED);
    await passes(run, 3);
    expect(await run.state()).toBe('parked');
    expect((await run.run()).parkCount).toBe(1);
    expect((await run.entries()).filter((entry) => entry.reasonCode === 'acceptance-rejected')).toEqual([]);
  });

  it.each(LATER_ANSWERS)('finishes a begun replay with a saved attempt before anything else is asked: %s', async (_case, answerLater) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    throwOnce(run.attemptRepo, 'saveAttempt', 'behind');
    await expect(run.advance()).rejects.toThrow('stopped');
    answerLater(run);
    expect(await run.advance()).toMatchObject({ ...UPDATED, key: run.acceptKey });
    expect(run.replays).toHaveLength(1);
    expect(await run.attempts()).toHaveLength(2);
  });

  it('rejects as before when a begun replay left the branch at its head', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    const looks = countLooks(run);
    throwOnce(run.deps.executionJournal, 'appendJournalEntry', 'behind');
    expect(await run.advance()).toMatchObject(UNKNOWN);
    LATER_ANSWERS[0]![1](run);
    expect(await run.advance()).toMatchObject({ ...ACCEPTED, reasonCode: 'acceptance-rejected' });
    expect(looks()).toBe(1);
  });

  it.each([
    ['executionJournal', 'alone', OFF], ['attemptRepo', 'alone', OFF],
    ['executionJournal', 'beside the update of a failed slow check', []], ['attemptRepo', 'beside the update of a failed slow check', []],
  ] as const)('parks after one repeat when a begun replay cannot be looked up: %s, %s', async (store, _case, off) => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off });
    throwOnce(run.attemptRepo, 'saveAttempt', 'before');
    await expect(run.advance()).rejects.toThrow('stopped');
    const method = store === 'executionJournal' ? 'listJournalEntriesForAttempt' : 'listAttemptsByWorkOrder';
    Object.assign(run.deps[store], { [method]: async () => { throw new Error('unreadable'); } });
    expect(await run.advance()).toMatchObject({ ...UNKNOWN, key: run.acceptKey });
    expect(await run.advance()).toMatchObject({ ...UNKNOWN, key: run.repeatKey });
    expect(await run.advance()).toMatchObject(PARKED);
    expect(run.replays).toHaveLength(1);
    expect(await acceptedResults(run)).toEqual([]);
  });

  it('goes on after a resume once the store answers and the branch is back at its head', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [{ outcome: 'lists-only' }, { outcome: 'none' }], off: OFF });
    throwOnce(run.attemptRepo, 'saveAttempt', 'before');
    await expect(run.advance()).rejects.toThrow('stopped');
    const journal = run.deps.executionJournal;
    const real = journal.listJournalEntriesForAttempt.bind(journal);
    Object.assign(journal, { listJournalEntriesForAttempt: async () => { throw new Error('unreadable'); } });
    await passes(run, 3);
    expect(await run.state()).toBe('parked');

    Object.assign(journal, { listJournalEntriesForAttempt: real });
    const looks = countLooks(run, HEAD);
    const record = await run.run();
    expect(await run.runRepo.save(
      { ...record, parked: null, revision: record.revision + 1 }, { holderId: 'driver', fence: 1, nowIso: OPENED },
    )).toMatchObject({ outcome: 'saved' });
    await run.runJournal.append(laneRunConductEntry(run.newUlid(), RUN_ID, 'accepting', NOW));
    expect(await run.advance()).toMatchObject(ACCEPTED);
    expect(looks()).toBe(1);
    expect(run.conflictReads).toHaveLength(2);
  });

  it('does not move a head that the assessment rejects', async () => {
    const run = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    Object.assign(run.deps.acceptanceAssessment!, {
      assessHeadReceipts: async () => ({ outcome: 'rejected', reason: 'no' }),
    });
    expect(await run.advance()).toMatchObject({ ...ACCEPTED, reasonCode: 'acceptance-rejected' });
    expect(run.conflictReads).toEqual([]);
    expect(run.replays).toEqual([]);

    // The same wiring does replay once the assessment passes.
    const control = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    expect(await control.advance()).toMatchObject(UPDATED);
    expect(control.conflictReads).toHaveLength(1);
  });

  it('asks nothing without the dependency', async () => {
    const begun = async (run: Run) => {
      await run.deps.executionJournal.appendJournalEntry!({
        id: `${run.latest.id}:list-replay:${HEAD}:1`, attemptId: run.latest.id, workOrderId: 'wo-1', action: 'accept',
        baseCommit: BASE, recordedAtIso: NOW, status: 'intent-recorded', sessionId: null, detail: null,
      });
      return countLooks(run);
    };
    const without = await rejectedRun({ firstSlow: 'passed', off: OFF });
    const noLooks = await begun(without);
    expect(await without.advance()).toMatchObject(ACCEPTED);
    expect(noLooks()).toBe(0);

    const withDep = await rejectedRun({ firstSlow: 'passed', conflictAnswers: [], off: OFF });
    const looks = await begun(withDep);
    expect(await withDep.advance()).toMatchObject(UPDATED);
    expect(looks()).toBe(1);
  });
});
