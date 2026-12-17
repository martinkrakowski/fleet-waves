/**
 * CB26B: a collect intent refused duplicate-key journals a spent-key streak.
 * A refusal that cannot be written, or an attempt journal that cannot be
 * listed, parks the run intent-key-spent; a reset write stays advisory. Every
 * store is in-memory.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CollectedAttemptArtifacts,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { CollectAttemptArtifactsRequest } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import { DuplicateJournalEntryError, type ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { INTENT_KEY_SPENT_DETAIL } from '../advance-lane-run/frozen-manifest.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROSE = '# brief\n';
const GOOD_MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const BRIEF_DIGEST = simpleDeterministicHexDigest(PROSE + '\n' + GOOD_MANIFEST);
const ATTEMPT_ID = 'attempt-example-1';

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: 'model-example-1',
  variant: null,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  ownedPaths: ['src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function endedAttempt(): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'ended',
    outcome: null,
    briefDigest: BRIEF_DIGEST,
    briefPackagePath: '.lane/brief-package',
    sessionId: 'session-example-1',
    completionReceipt: {
      attemptId: ATTEMPT_ID,
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function collectKey(): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'collect', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a collect key');
  }
  return built.key;
}

const PREFIX = `${ATTEMPT_ID}:collect:${collectKey()}:${INTENT_KEY_SPENT_DETAIL}:`;

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly collectRequests: CollectAttemptArtifactsRequest[];
}

async function makeHarness(options: { readonly spentKey: boolean }): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const collectRequests: CollectAttemptArtifactsRequest[] = [];
  let next = 0;
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => GOOD_MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'active' }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    newUlid: () => {
      const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
      next += 1;
      return id;
    },
    collectAttemptArtifacts: {
      collectAttemptArtifacts: async (request) => {
        collectRequests.push(request);
        const existing = await attemptRepo.findAttemptById(request.attemptId);
        await attemptRepo.saveAttempt({
          ...(existing ?? endedAttempt()),
          revision: (existing?.revision ?? 0) + 1,
          state: 'collected',
          artifacts: COLLECTED_ARTIFACTS,
          updatedAtIso: LATER,
        });
        return { outcome: 'collected', artifacts: COLLECTED_ARTIFACTS };
      },
    },
    commitEditOnlyAttempt: {
      commitEditOnlyAttempt: async () => ({ outcome: 'committed', headCommit: COMMIT, alreadyCommitted: false }),
    },
  };
  expect((await runRepo.create(runRecord())).outcome).toBe('saved');
  expect((await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW })).outcome).toBe('saved');
  await attemptRepo.saveAttempt(endedAttempt());
  const conducted = await runJournal.append(laneRunConductEntry(deps.newUlid(), RUN_ID, 'collecting' as LaneRunStateValue, NOW));
  expect(conducted.outcome).toBe('appended');
  const harness: Harness = { runRepo, runJournal, executionJournal, deps, collectRequests };
  if (options.spentKey) {
    // A collect intent with a final result: the key is spent and not pending. The result is
    // `completed`, not `refused`: a refused collect result parks the run `step-refused` before
    // the decider can act on the key again.
    const intent = await runJournal.append(laneRunIntentEntry(deps.newUlid(), RUN_ID, collectKey(), null, NOW));
    expect(intent.outcome).toBe('appended');
    const result = await runJournal.append(laneRunResultEntry(deps.newUlid(), RUN_ID, collectKey(), 'completed', 'collected', NOW));
    expect(result.outcome).toBe('appended');
  }
  return harness;
}

function advance(harness: Harness, deps: AdvanceLaneRunDependencies = harness.deps) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER,
  });
}

interface JournalFaults {
  list?: (attemptId: string) => Promise<unknown>;
  append?: ((entry: ActionJournalEntryRecord) => Promise<void>) | undefined;
}

/** An execution journal over the harness store with chosen faults; `appendJournalEntry: undefined` removes the method. */
function journalWith(harness: Harness, faults: JournalFaults): AdvanceLaneRunDependencies {
  const base = harness.executionJournal;
  const wrapped = Object.create(base) as Record<string, unknown>;
  if (faults.list !== undefined) {
    wrapped.listJournalEntriesForAttempt = faults.list;
  }
  if ('append' in faults) {
    wrapped.appendJournalEntry = faults.append;
  }
  return { ...harness.deps, executionJournal: wrapped as unknown as ExecutionJournalPort };
}

const PARKED = { outcome: 'parked', reason: 'intent-key-spent', qualifier: null } as const;
const DUPLICATE_KEY_REFUSAL = {
  outcome: 'refused', reason: 'journal-refused', journalRefusal: 'duplicate-key', detail: null,
} as const;
const SAVED_PARK = {
  reason: 'intent-key-spent', qualifier: null, parkedFrom: 'collecting', questionId: null, class: 'other',
} as const;

async function spentEntries(harness: Harness): Promise<readonly ActionJournalEntryRecord[]> {
  const entries = await harness.executionJournal.listJournalEntriesForAttempt(ATTEMPT_ID);
  return entries.filter((entry) => entry.id.startsWith(PREFIX));
}

async function seedSpentEntry(harness: Harness, ordinal: number): Promise<void> {
  await harness.executionJournal.appendJournalEntry({
    id: `${PREFIX}${ordinal}`,
    attemptId: ATTEMPT_ID,
    workOrderId: 'wo-example-1',
    action: 'collect',
    baseCommit: COMMIT,
    recordedAtIso: NOW,
    status: 'refused',
    sessionId: null,
    detail: INTENT_KEY_SPENT_DETAIL,
  });
}

async function expectParked(harness: Harness): Promise<void> {
  expect((await harness.runRepo.get(RUN_ID))?.parked).toEqual(SAVED_PARK);
  expect(harness.collectRequests).toHaveLength(0);
}

describe('CB26B: a spent collect key that cannot be journalled parks', () => {
  it('a throwing or rejected refusal append parks intent-key-spent', async () => {
    const appends: Array<(entry: ActionJournalEntryRecord) => Promise<void>> = [
      () => {
        throw new Error('append failed');
      },
      async () => {
        throw new Error('append rejected');
      },
    ];
    for (const append of appends) {
      const harness = await makeHarness({ spentKey: true });
      expect(await advance(harness, journalWith(harness, { append }))).toEqual(PARKED);
      await expectParked(harness);
    }
  });

  it('a throwing or rejected attempt-journal list parks intent-key-spent', async () => {
    const lists: Array<(attemptId: string) => Promise<unknown>> = [
      () => {
        throw new Error('list failed');
      },
      async () => {
        throw new Error('list rejected');
      },
    ];
    for (const list of lists) {
      const harness = await makeHarness({ spentKey: true });
      expect(await advance(harness, journalWith(harness, { list }))).toEqual(PARKED);
      await expectParked(harness);
    }
  });

  it('a missing appendJournalEntry on a duplicate-key collect parks intent-key-spent', async () => {
    const harness = await makeHarness({ spentKey: true });
    let lists = 0;
    const deps = journalWith(harness, {
      append: undefined,
      list: async (attemptId) => {
        lists += 1;
        return harness.executionJournal.listJournalEntriesForAttempt(attemptId);
      },
    });
    expect(await advance(harness, deps)).toEqual(PARKED);
    expect(lists).toBe(0);
    await expectParked(harness);
  });

  it('DuplicateJournalEntryError on a refusal append parks intent-key-spent', async () => {
    const harness = await makeHarness({ spentKey: true });
    const append = async (entry: ActionJournalEntryRecord): Promise<void> => {
      throw new DuplicateJournalEntryError(entry.id);
    };
    expect(await advance(harness, journalWith(harness, { append }))).toEqual(PARKED);
    await expectParked(harness);
  });

  it('two recorded refusals stay a duplicate-key refusal and the third parks intent-key-spent', async () => {
    const harness = await makeHarness({ spentKey: true });
    for (const ordinal of [1, 2]) {
      expect(await advance(harness)).toEqual(DUPLICATE_KEY_REFUSAL);
      const entries = await spentEntries(harness);
      expect(entries).toHaveLength(ordinal);
      expect(entries[ordinal - 1]).toMatchObject({
        id: `${ATTEMPT_ID}:collect:${collectKey()}:${INTENT_KEY_SPENT_DETAIL}:${ordinal}`,
        detail: INTENT_KEY_SPENT_DETAIL,
        action: 'collect',
        status: 'refused',
        sessionId: null,
      });
      expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    }
    expect(await advance(harness)).toEqual(PARKED);
    expect(await spentEntries(harness)).toHaveLength(2);
    await expectParked(harness);
  });

  it('null, undefined, a wrong primitive, array holes, a Proxy, a lying length, prototype-polluting keys, and an over-long list park intent-key-spent', async () => {
    let trapCalls = 0;
    const trap = (): never => {
      trapCalls += 1;
      throw new Error('trap ran');
    };
    // Resolving the async list answer reads `then` once; that read is the promise machinery's, not the code under test.
    const proxyGet = (_target: unknown, property: PropertyKey): never | undefined => {
      if (property === 'then') {
        return undefined;
      }
      return trap();
    };
    const accessorList: unknown[] = [{}];
    let accessorReads = 0;
    Object.defineProperty(accessorList, 0, {
      enumerable: true,
      get: () => {
        accessorReads += 1;
        return {};
      },
    });
    // A list answer that is an object carrying the key as an own data property, not an array.
    const hostile = (key: string): object => {
      const list = {};
      Object.defineProperty(list, key, { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
      return list;
    };
    const lists: Array<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', 'entries'],
      ['number', 7],
      ['boolean', true],
      ['hole', new Array(2)],
      ['proxy', new Proxy([], { get: proxyGet, has: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap })],
      ['lying length', { length: 2 }],
      ['accessor', accessorList],
      ['__proto__', hostile('__proto__')],
      ['constructor', hostile('constructor')],
      ['prototype', hostile('prototype')],
      ['over-long', Array.from({ length: 4097 }, () => ({}))],
    ];
    for (const [name, value] of lists) {
      const harness = await makeHarness({ spentKey: true });
      let appends = 0;
      const deps = journalWith(harness, {
        list: async () => value,
        append: async (entry) => {
          appends += 1;
          await harness.executionJournal.appendJournalEntry(entry);
        },
      });
      expect(await advance(harness, deps), name).toEqual(PARKED);
      expect(appends, name).toBe(0);
      await expectParked(harness);
    }
    expect(trapCalls).toBe(0);
    expect(accessorReads).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const harness = await makeHarness({ spentKey: true });
    const throwingProxy: AdvanceLaneRunDependencies = {
      ...harness.deps,
      isProxy: () => {
        throw new Error('isProxy failed');
      },
    };
    expect(await advance(harness, throwingProxy)).toEqual(PARKED);
    await expectParked(harness);
  });

  it('a reset write or list failure leaves the collected result', async () => {
    const collected = (): unknown => ({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'completed', reasonCode: 'collected',
    });
    const throwingAppend = (): Promise<void> => {
      throw new Error('append failed');
    };

    const failingList = await makeHarness({ spentKey: false });
    expect(await advance(failingList, journalWith(failingList, {
      list: async () => {
        throw new Error('list failed');
      },
    }))).toEqual(collected());
    expect((await failingList.runRepo.get(RUN_ID))?.parked).toBeNull();

    const noAppend = await makeHarness({ spentKey: false });
    expect(await advance(noAppend, journalWith(noAppend, { append: undefined }))).toEqual(collected());
    expect((await noAppend.runRepo.get(RUN_ID))?.parked).toBeNull();

    const quiet = await makeHarness({ spentKey: false });
    let quietAppends = 0;
    expect(await advance(quiet, journalWith(quiet, {
      append: async () => {
        quietAppends += 1;
      },
    }))).toEqual(collected());
    expect(quietAppends).toBe(0);

    const spent = await makeHarness({ spentKey: false });
    await seedSpentEntry(spent, 1);
    let spentAppends = 0;
    expect(await advance(spent, journalWith(spent, {
      append: async () => {
        spentAppends += 1;
        return throwingAppend();
      },
    }))).toEqual(collected());
    expect(spentAppends).toBe(1);
    expect((await spent.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(spent.collectRequests).toHaveLength(1);
  });

  it('a park save that throws or is refused is a typed refusal', async () => {
    const failingList = { list: async (): Promise<unknown> => { throw new Error('list failed'); } };
    const withSave = (harness: Harness, save: LaneRunRepositoryPort['save']): { deps: AdvanceLaneRunDependencies; parkSaves: () => number } => {
      let parkSaves = 0;
      const wrapped = Object.create(harness.runRepo) as Record<string, unknown>;
      wrapped.save = async (...args: Parameters<LaneRunRepositoryPort['save']>) => {
        if (args[0].parked !== null) {
          parkSaves += 1;
          return save(...args);
        }
        return harness.runRepo.save(...args);
      };
      const base = journalWith(harness, failingList);
      return { deps: { ...base, runRepo: wrapped as unknown as LaneRunRepositoryPort }, parkSaves: () => parkSaves };
    };

    const throwing = await makeHarness({ spentKey: true });
    const thrown = withSave(throwing, async () => {
      throw new Error('save failed');
    });
    const thrownResult = await advance(throwing, thrown.deps);
    expect(thrownResult).toEqual({ outcome: 'refused', reason: 'journal-refused' });
    expect(thrown.parkSaves()).toBe(1);
    expect((await throwing.runRepo.get(RUN_ID))?.parked).toBeNull();

    const refused = await makeHarness({ spentKey: true });
    const refusedSave = withSave(refused, async () => ({ outcome: 'stale-revision' }) as never);
    expect(await advance(refused, refusedSave.deps)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    expect(refusedSave.parkSaves()).toBe(1);
    expect((await refused.runRepo.get(RUN_ID))?.parked).toBeNull();
  });
});
