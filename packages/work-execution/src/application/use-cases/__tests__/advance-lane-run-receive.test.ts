/**
 * The receive step: the collected head of a lane that works in a repository of its own reaches the project's clone before
 * anything reads it there. Every store is in-memory; no runner, no subprocess, no network.
 */
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { AttemptRecord, LaneFolderRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LANE_RECEIVE_CONTENT_REFUSALS, LANE_RECEIVE_REFUSALS } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRepositoryPort, ReceiveLaneCommitRequest } from '../../ports/out/LaneRepositoryPort.out-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const BASE = 'b'.repeat(40);
const LANE_BASE = 'c'.repeat(40);
const HEAD = 'a'.repeat(40);
const OTHER = 'd'.repeat(40);
const PATH = '/srv/lanes/lane-1';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 60, expectedArtifacts: [] });
const RUNNER = { kind: 'opencode' as const, remotePort: 4166, host: 'alias', hostName: 'lane-host', agent: null, model: 'm', variant: null };
const SEAT = { id: 'fp-1', model: 'm', tool: 'opencode' };
const OWN: LaneFolderRecord = { form: 'own', baseCommit: LANE_BASE, receivedHead: null };
const KEY = `${RUN}/r0/receive/0/a1@${HEAD.slice(0, 12)}`;
const TARGET: ReceiveLaneCommitRequest = {
  clonePath: '/srv/clone', worktreeRoot: '/srv/lanes', worktreePath: PATH, branchName: `fleet/${RUN}`,
  baseCommit: LANE_BASE, repositoryAddress: 'https://example.invalid/project.git', recordedHost: RUNNER, commit: HEAD,
};

type Deps = { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };
type Answer = Awaited<ReturnType<LaneRepositoryPort['receiveLaneCommit']>>;
const RECEIVED: Answer = { outcome: 'received' };
const acted = (result: string, reasonCode: string, key = KEY) => ({ outcome: 'acted', step: 'receive', key, result, reasonCode });

function attemptOf(overrides: Partial<AttemptRecord>): AttemptRecord {
  return {
    id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: PATH, baseCommit: BASE,
    state: 'collected', outcome: 'done', briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
    briefPackagePath: '.lane/brief-package', sessionId: 'session-1',
    completionReceipt: { attemptId: 'attempt-1', sessionId: 'session-1', endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false },
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'missing' },
    runner: RUNNER, seatPlan: { version: 1, 'first-pass': [SEAT], fix: [SEAT], review: [] },
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'm', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none', createdAtIso: NOW, updatedAtIso: NOW, ...overrides,
  };
}

/** A run in `collecting` with the given attempts; the lane stands at `laneHead`, and `answers` are the clone's, in order. */
async function setup(attempts: readonly AttemptRecord[], answers: Answer[] = [RECEIVED], laneHead = HEAD) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  let minted = 0;
  const newUlid = () => '01JB0000000000000000000' + String((minted += 1)).padStart(3, '0');
  const run = LaneRun.create({
    version: 1, runId: RUN, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: attempts.length === 1 ? null : 0, review: null }, round: attempts.length - 1,
    attemptIds: attempts.map(({ id }) => id), prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'p-1',
  });
  if (!run.success) {
    throw new Error('fixture must be a valid run');
  }
  await runRepo.create(run.value.toRecord());
  await runRepo.acquireLease(RUN, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-10-27T10:09:00.000Z', nowIso: NOW });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  if (attempts.length > 1) {
    await runJournal.append(laneRunIntentEntry(newUlid(), RUN, `${RUN}/r1/dispatch/0/a2`, 'attempt-2', NOW));
    await runJournal.append(laneRunResultEntry(newUlid(), RUN, `${RUN}/r1/dispatch/0/a2`, 'completed', 'dispatch-started', NOW));
  }
  await runJournal.append(laneRunConductEntry(newUlid(), RUN, 'collecting', NOW));
  const seeded = (await runJournal.listForRun(RUN)).length;

  /** What reached a port, in order. */
  const log: string[] = [];
  const requests: ReceiveLaneCommitRequest[] = [];
  const lane: { head: string; changedLines: number; changedPaths: string[] | null } = { head: laneHead, changedLines: 1, changedPaths: ['src/a.ts'] };
  const deps: Deps = {
    runRepo, runJournal, attemptRepo, newUlid, isProxy: types.isProxy, executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      readChangedPaths: async (_folder, from, to) => { log.push(`changed-paths ${from.slice(0, 4)}..${to.slice(0, 4)}`); return lane.changedPaths; },
    },
    reconcileAttempt: { reconcileAttempt: async () => { throw new Error('not expected'); } },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'project-1' }) as WorkOrderRecord },
    profileRead: {
      readProjectProfile: async (projectId) => ({
        projectId, status: 'active', repository: TARGET.repositoryAddress, gateProcedures: [], revision: 1,
        clones: { 'lane-host': { path: TARGET.clonePath, worktreeRoot: TARGET.worktreeRoot } },
      }),
    },
    worktreeInspect: {
      inspectWorktree: async (request) => {
        log.push(`inspect ${request.worktreePath}`);
        return {
          worktreePath: PATH, checkedOutCommit: lane.head, matchesBaseCommit: false, uncommittedPaths: [], untrackedPaths: [],
          residueFromEarlierAttempts: [], missingExpectedArtifacts: [],
        };
      },
    },
    laneRepository: {
      readLaneFolder: async () => { throw new Error('not expected'); },
      receiveLaneCommit: async (request) => {
        log.push('receive');
        requests.push(request);
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        return answer;
      },
    },
    attemptDiffFacts: {
      readAttemptDiffFacts: async ({ headCommit }) => {
        log.push(`measure ${headCommit.slice(0, 4)}`);
        return { outcome: 'read', changedLines: lane.changedLines, files: ['src/a.ts'], patchBytes: 1, generatedPatchBytes: 0 };
      },
    },
  };
  return {
    deps, log, requests, lane, runRepo,
    advance: (extra: Partial<AdvanceLaneRunRequest> = {}) =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({ runId: RUN, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW, ...extra }),
    attempt: async () => attemptRepo.findAttemptById(attempts.at(-1)!.id),
    folder: async () => (await attemptRepo.findAttemptById(attempts.at(-1)!.id))?.laneFolder,
    parked: async () => (await runRepo.get(RUN))?.parked,
    /** The entries this test's passes wrote, without ids and times. */
    written: async () => (await runJournal.listForRun(RUN)).slice(seeded).map((entry) =>
      [entry.kind, entry.key ?? entry.state, entry.outcome, entry.reasonCode, entry.detail].filter((part) => part !== null).join(' ')),
    resume: async () => {
      const resume = new ResumeLaneRunUseCase({ runRepo, runJournal, newUlid, attemptRepo });
      const revision = (await runRepo.get(RUN))?.revision;
      await resume.requestResume({ runId: RUN, via: 'cli', expectedRevision: revision, entryId: newUlid(), nowIso: NOW });
      expect(await resume.applyPendingResume({ runId: RUN, lease: { holderId: 'driver', fence: 1 }, nowIso: NOW })).toMatchObject({ outcome: 'resumed' });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
const ownLane = (answers?: Answer[], laneHead?: string): Promise<Fixture> => setup([attemptOf({ laneFolder: OWN })], answers, laneHead);

describe('receiving the collected head of a lane repository', () => {
  it('receives exactly the collected head, records it, and only then measures it and goes to the gate', async () => {
    const run = await ownLane();
    expect(await run.advance()).toEqual(acted('completed', 'lane-received'));
    expect(run.requests).toEqual([TARGET]);
    expect(run.log).toEqual([`inspect ${PATH}`, 'receive', 'changed-paths bbbb..aaaa', 'measure aaaa']);
    expect(await run.folder()).toEqual({ ...OWN, receivedHead: HEAD });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
    expect(run.requests).toHaveLength(1);
    expect(await run.written()).toEqual([`intent ${KEY}`, `result ${KEY} completed lane-received`, 'conduct gating']);
  });

  it.each([
    ['has the form worktree', { laneFolder: { form: 'worktree' } }],
    ['has no lane folder field', {}],
  ] as const)('touches no port and writes no entry for an attempt that %s', async (_name, fields) => {
    const run = await setup([attemptOf(fields)]);
    const touched: PropertyKey[] = [];
    run.deps.laneRepository = new Proxy(run.deps.laneRepository!, {
      get: (target, key) => { touched.push(key); return Reflect.get(target, key) as unknown; },
    });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
    expect(touched).toEqual([]);
    expect(run.log).toEqual([]);
    expect(await run.written()).toEqual(['conduct gating']);
  });

  it('collects without measuring the head, which the clone does not have yet', async () => {
    const run = await setup([attemptOf({ state: 'ended', artifacts: null, laneFolder: OWN })]);
    const { attemptRepo } = run.deps;
    const artifacts = attemptOf({}).artifacts!;
    run.deps.commitEditOnlyAttempt = {
      commitEditOnlyAttempt: async () => ({ outcome: 'committed', headCommit: HEAD, alreadyCommitted: false }),
    };
    run.deps.collectAttemptArtifacts = {
      collectAttemptArtifacts: async () => {
        await attemptRepo.saveAttempt({ ...(await attemptRepo.findAttemptById('attempt-1'))!, state: 'collected', artifacts, revision: 1 });
        return { outcome: 'collected', artifacts };
      },
    };
    expect(await run.advance()).toMatchObject({ step: 'collect', reasonCode: 'collected' });
    expect(run.log).toEqual([]);
    expect(await run.advance()).toEqual(acted('completed', 'lane-received'));
    expect(run.log).toEqual([`inspect ${PATH}`, 'receive', 'changed-paths bbbb..aaaa', 'measure aaaa']);
  });

  it('receives nothing for a round without a new commit', async () => {
    const received: LaneFolderRecord = { form: 'own', baseCommit: LANE_BASE, receivedHead: HEAD };
    const fix = { id: 'attempt-2', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-1', laneFolder: received } as const;
    const unchanged = await setup([attemptOf({ laneFolder: received }), attemptOf(fix)]);
    expect(await unchanged.advance()).toMatchObject({ outcome: 'parked', reason: 'fix-no-progress' });

    const nothing = await setup([attemptOf({
      laneFolder: OWN, artifacts: { headCommit: BASE, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'missing' },
    })]);
    expect(await nothing.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
    for (const run of [unchanged, nothing]) {
      expect(run.requests).toEqual([]);
      expect((await run.written()).filter((entry) => entry.includes('/receive/'))).toEqual([]);
    }
  });

  it('receives the new head of a fix round before it asks what the round changed', async () => {
    const folder: LaneFolderRecord = { form: 'own', baseCommit: LANE_BASE, receivedHead: OTHER };
    const first = attemptOf({
      laneFolder: folder, artifacts: { headCommit: OTHER, commitsSinceBase: [OTHER], collectedArtifactPaths: [], notes: 'missing' },
    });
    const run = await setup([first, attemptOf({ id: 'attempt-2', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-1', laneFolder: folder })]);
    expect(await run.advance()).toEqual(acted('completed', 'lane-received', `${RUN}/r1/receive/0/a2@${HEAD.slice(0, 12)}`));
    expect(run.log).toEqual([`inspect ${PATH}`, 'receive', 'measure aaaa']);
    expect(await run.folder()).toEqual({ ...folder, receivedHead: HEAD });
  });

  it('refuses a lane that stands at another commit than the collected one, and tries again after a resume', async () => {
    const run = await ownLane([RECEIVED], OTHER);
    expect(await run.advance()).toEqual(acted('refused', 'receive-refused'));
    expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'receive-refused', qualifier: 'lane-head-moved' });
    expect(run.requests).toEqual([]);
    expect(await run.folder()).toEqual(OWN);
    expect(await run.parked()).toMatchObject({ reason: 'receive-refused', qualifier: 'lane-head-moved', parkedFrom: 'collecting', class: 'blocker' });

    run.lane.head = HEAD;
    await run.resume();
    expect(await run.advance()).toEqual(acted('completed', 'lane-received', `${KEY}/retry1`));
    expect(run.requests).toEqual([TARGET]);
  });

  it('parks with the name of the refusal, as a blocker only when it is about what the lane made', async () => {
    for (const refusal of LANE_RECEIVE_REFUSALS) {
      const run = await ownLane([{ outcome: 'refused', reason: refusal as never }]);
      await run.advance();
      expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'receive-refused', qualifier: refusal });
      const expected = (LANE_RECEIVE_CONTENT_REFUSALS as readonly string[]).includes(refusal) ? 'blocker' : 'other';
      expect((await run.parked())?.class, refusal).toBe(expected);
    }
    const unlisted = await ownLane([{ outcome: 'refused', reason: 'lane-still-there' }]);
    await unlisted.advance();
    expect(await unlisted.advance()).toMatchObject({ outcome: 'parked', qualifier: 'other' });
  });

  it('tries an unknown answer three times, then parks; a resume gives it three more', async () => {
    const run = await ownLane([{ outcome: 'unknown', reason: 'host-unresolved' }]);
    const keys = [KEY, `${KEY}/retry1`, `${KEY}/retry2`];
    for (const key of keys) {
      expect(await run.advance()).toEqual(acted('completed', 'receive-unknown', key));
    }
    expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'receive' });
    expect(run.requests).toHaveLength(3);
    expect((await run.written()).filter((entry) => entry.startsWith('result'))).toEqual(
      keys.map((key) => `result ${key} completed receive-unknown host-unresolved`),
    );
    await run.resume();
    for (const retry of [3, 4, 5]) {
      expect(await run.advance()).toMatchObject({ key: `${KEY}/retry${retry}` });
    }
    expect(await run.advance()).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
  });

  it('receives the head when the clone answers after more outage parks than one key digit counts', async () => {
    const outage: Answer = { outcome: 'unknown', reason: 'host-unresolved' };
    const run = await ownLane([...Array.from({ length: 12 }, () => outage), RECEIVED]);
    for (let parks = 1; parks <= 4; parks += 1) {
      for (let tries = 0; tries < 3; tries += 1) {
        expect(await run.advance()).toMatchObject({ outcome: 'acted', reasonCode: 'receive-unknown' });
      }
      expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'receive' });
      expect(run.requests).toHaveLength(parks * 3);
      await run.resume();
    }
    expect(await run.advance()).toEqual(acted('completed', 'lane-received', `${KEY}/retry12`));
    expect(await run.folder()).toEqual({ ...OWN, receivedHead: HEAD });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  });

  it('asks a hundred times at most for one head, then parks after every resume', async () => {
    const run = await ownLane([{ outcome: 'unknown', reason: 'host-unresolved' }]);
    for (let parks = 0; parks < 35; parks += 1) {
      while ((await run.advance()).outcome === 'acted');
      await run.resume();
    }
    expect(await run.advance()).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'receive' });
    expect(run.requests).toHaveLength(100);
  });

  it.each<[string, Answer, number]>([
    ['a refusal', { outcome: 'refused', reason: 'too-large' }, 1],
    ['three unknown answers', { outcome: 'unknown', reason: 'host-unresolved' }, 3],
  ])('tries again at the first resume after %s when the park was saved and not journalled', async (_name, answer, tries) => {
    const run = await ownLane([...Array.from({ length: tries }, () => answer), RECEIVED]);
    for (let index = 0; index < tries; index += 1) {
      await run.advance();
    }
    const journal = run.deps.runJournal;
    run.deps.runJournal = new Proxy(journal, {
      get: (target, key) => key === 'append'
        ? async () => { throw new Error('crash'); }
        : (Reflect.get(target, key) as () => unknown).bind(target),
    });
    await expect(run.advance()).rejects.toThrow('crash');
    run.deps.runJournal = journal;
    expect(await run.parked()).toMatchObject({ parkedFrom: 'collecting' });
    // No resume is taken before the next pass has written the missing entry.
    await expect(run.resume()).rejects.toThrow();
    expect(await run.advance()).toEqual({ outcome: 'repaired', state: 'parked' });
    await run.resume();
    expect(await run.advance()).toEqual(acted('completed', 'lane-received', `${KEY}/retry${tries}`));
    expect(run.requests).toHaveLength(tries + 1);
  });

  it('ends a first round whose commits change nothing as one without a commit, before the gate', async () => {
    const run = await ownLane();
    run.lane.changedPaths = [];
    expect(await run.advance()).toEqual(acted('completed', 'lane-received'));
    expect(run.log).toEqual([`inspect ${PATH}`, 'receive', 'changed-paths bbbb..aaaa']);
    expect(await run.attempt()).toMatchObject({
      state: 'collected', outcome: 'no-commit', stopReason: 'no-commit', artifacts: { commitsSinceBase: [HEAD] },
      laneFolder: { ...OWN, receivedHead: HEAD },
    });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
    expect(await run.written()).toEqual([`intent ${KEY}`, `result ${KEY} completed lane-received`, 'conduct seat-failed']);
  });

  it('keeps the reason a first round stopped for when its commits change nothing', async () => {
    const run = await setup([attemptOf({ laneFolder: OWN, stopReason: 'length' })]);
    run.lane.changedPaths = [];
    await run.advance();
    expect(await run.attempt()).toMatchObject({ outcome: 'no-commit', stopReason: 'length' });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
  });

  it('goes to the gate when it cannot be read whether the first round changed anything', async () => {
    const run = await ownLane();
    run.lane.changedPaths = null;
    expect(await run.advance()).toEqual(acted('completed', 'lane-received'));
    expect(await run.attempt()).toMatchObject({ outcome: 'done', stopReason: 'none' });
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  });

  it('finds a first round that changed nothing after a crash between the two saves of its record', async () => {
    const run = await ownLane();
    run.lane.changedPaths = [];
    const { attemptRepo } = run.deps;
    let saves = 0;
    run.deps.attemptRepo = new Proxy(attemptRepo, {
      get: (target, key) => key === 'saveAttempt'
        ? async (record: AttemptRecord) => {
          saves += 1;
          if (saves === 2) {
            throw new Error('crash');
          }
          return target.saveAttempt(record);
        }
        : (Reflect.get(target, key) as () => unknown).bind(target),
    });
    await expect(run.advance()).rejects.toThrow('crash');
    expect(await run.attempt()).toMatchObject({ outcome: 'done', laneFolder: { receivedHead: HEAD } });
    run.deps.attemptRepo = attemptRepo;
    expect(await run.advance()).toEqual(acted('completed', 'lane-received'));
    expect(run.requests).toHaveLength(1);
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
  });

  it.each<[string, string, (run: Fixture) => void]>([
    ['the clone gives no answer', 'no-answer', ({ deps }) => { deps.laneRepository = { ...deps.laneRepository!, receiveLaneCommit: async () => { throw new Error('x'); } }; }],
    ['the reason is free text', 'other', ({ deps }) => {
      deps.laneRepository = { ...deps.laneRepository!, receiveLaneCommit: async () => ({ outcome: 'unknown', reason: 'Fatal: /srv/clone' }) };
    }],
    ['the lane folder cannot be read', 'head-unreadable', ({ deps }) => {
      deps.worktreeInspect = { inspectWorktree: async () => { throw new Error('x'); } } as never;
    }],
    ['the lane folder names no commit', 'head-unreadable', ({ lane }) => { lane.head = 'HEAD'; }],
    ['the project has no clone on the host', 'target-unreadable', ({ deps }) => {
      deps.profileRead = { readProjectProfile: async () => ({ repository: 'r', clones: {} }) as never };
    }],
    ['the project profile cannot be read', 'target-unreadable', ({ deps }) => {
      deps.profileRead = { readProjectProfile: async () => { throw new Error('x'); } };
    }],
  ])('gives no answer and records nothing when %s', async (_name, detail, change) => {
    const run = await ownLane();
    change(run);
    expect(await run.advance()).toEqual(acted('completed', 'receive-unknown'));
    expect((await run.written()).at(-1)).toBe(`result ${KEY} completed receive-unknown ${detail}`);
    expect(run.requests).toEqual([]);
    expect(await run.folder()).toEqual(OWN);
  });

  it('refuses a head while a replacement of the received one is not finished', async () => {
    const replacing = { replacedCommit: OTHER, commit: 'e'.repeat(40), newBaseCommit: BASE };
    const run = await setup([attemptOf({ laneFolder: { form: 'own', baseCommit: LANE_BASE, receivedHead: OTHER, replacing } })]);
    await run.advance();
    expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'receive-refused', qualifier: 'replace-unfinished' });
    expect(run.log).toEqual([]);
  });

  it('gives the same answer after a crash at each of its writes', async () => {
    const beforeCall = await ownLane();
    await beforeCall.deps.runJournal.append(laneRunIntentEntry(beforeCall.deps.newUlid(), RUN, KEY, null, NOW));
    expect(await beforeCall.advance()).toEqual(acted('completed', 'lane-received'));
    expect(beforeCall.requests).toEqual([TARGET]);

    const beforeRecord = await ownLane([RECEIVED, { outcome: 'already-received' }]);
    const { attemptRepo, runJournal } = beforeRecord.deps;
    beforeRecord.deps.attemptRepo = new Proxy(attemptRepo, {
      get: (target, key) => key === 'saveAttempt'
        ? async () => { throw new Error('store is gone'); }
        : (Reflect.get(target, key) as () => unknown).bind(target),
    });
    expect(await beforeRecord.advance()).toEqual(acted('completed', 'receive-unknown'));
    expect((await beforeRecord.written()).at(-1)).toMatch(/record-not-saved$/);
    beforeRecord.deps.attemptRepo = attemptRepo;
    expect(await beforeRecord.advance()).toEqual(acted('completed', 'lane-received', `${KEY}/retry1`));
    expect(await beforeRecord.folder()).toEqual({ ...OWN, receivedHead: HEAD });
    expect(runJournal).toBe(beforeRecord.deps.runJournal);

    const beforeResult = await ownLane();
    const journal = beforeResult.deps.runJournal;
    beforeResult.deps.runJournal = new Proxy(journal, {
      get: (target, key) => key === 'append'
        ? async (entry: { readonly kind: string }) => {
          if (entry.kind === 'result') {
            throw new Error('crash');
          }
          return target.append(entry as never);
        }
        : (Reflect.get(target, key) as () => unknown).bind(target),
    });
    await expect(beforeResult.advance()).rejects.toThrow('crash');
    beforeResult.deps.runJournal = journal;
    expect(await beforeResult.advance()).toEqual(acted('completed', 'lane-received'));
    expect(beforeResult.requests).toEqual([TARGET]);
    expect(await beforeResult.written()).toEqual([`intent ${KEY}`, `result ${KEY} completed lane-received`]);
  });

  it('parks a received head that is too large once, and goes to the gate after a resume', async () => {
    const run = await ownLane();
    run.lane.changedLines = 1501;
    expect(await run.advance()).toEqual({ outcome: 'parked', reason: 'diff-too-large', qualifier: null });
    expect(await run.written()).toEqual([
      `intent ${KEY}`, `result ${KEY} completed diff-too-large l1501-max1500-f1-max30`, 'conduct parked',
    ]);
    expect(await run.folder()).toEqual({ ...OWN, receivedHead: HEAD });
    await run.resume();
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'gating' });
    expect(run.requests).toHaveLength(1);
  });

  it('starts and repeats no receive under a halt, and does both under a credit hold', async () => {
    const halted = await ownLane();
    await halted.deps.runJournal.append(laneRunIntentEntry(halted.deps.newUlid(), RUN, KEY, null, NOW));
    expect(await halted.advance({ halted: true })).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(halted.log).toEqual([]);
    expect(await halted.advance({ halted: true, creditHold: true })).toEqual(acted('completed', 'lane-received'));

    const fresh = await ownLane();
    await fresh.advance({ halted: true });
    expect(fresh.log).toEqual([]);
    const held = await ownLane();
    expect(await held.advance({ halted: true, creditHold: true })).toEqual(acted('completed', 'lane-received'));
  });

  it('goes no further, and writes nothing, when the port is not wired', async () => {
    for (const port of ['laneRepository', 'worktreeInspect', 'workOrderRepo', 'profileRead'] as const) {
      const run = await ownLane();
      delete run.deps[port];
      expect(await run.advance(), port).toEqual({ outcome: 'not-wired', step: 'receive' });
      expect(await run.written()).toEqual([]);
    }
  });
});
