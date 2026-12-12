/**
 * RSTPARK1a: an unreadable frozen manifest (a read that threw or returned
 * null) waits a bounded number of passes at dispatch, counted in the execution
 * journal, before the existing park. Every store is in-memory; no runner, no
 * subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, AttemptRunnerRecord, ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AdvanceLaneRunRequest, SessionStartGate } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { DispatchAttemptRequest } from '../../ports/in/DispatchAttemptPort.in-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import {
  FROZEN_MANIFEST_UNREADABLE_DETAIL,
  FROZEN_MANIFEST_UNREADABLE_MAX_RETRIES,
  frozenManifestUnreadableRetryOf,
  classifyCollectManifestRead,
} from '../advance-lane-run/frozen-manifest.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROSE = '# brief\n';
const MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const digestFor = (json: string): string => simpleDeterministicHexDigest(PROSE + '\n' + json);
const PREFIX = 'attempt-example-1:dispatch:frozen-manifest-unreadable:';

const CONDUCTED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

function attemptFixture(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: digestFor(MANIFEST_JSON),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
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
    attemptIds: ['attempt-example-1'],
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

type ReadStep = 'throw' | 'null' | 'ok' | { readonly raw: string } | 'bad-digest';

interface Harness {
  readonly runJournal: LaneRunJournalAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly dispatchRequests: DispatchAttemptRequest[];
  readonly deps: AdvanceLaneRunDependencies;
  reads: number;
}

interface HarnessOptions {
  /** One entry per manifest read; reads past the end are `ok`. */
  readonly reads: readonly ReadStep[];
  readonly manifestJson?: string;
  readonly list?: (attemptId: string) => Promise<unknown>;
  readonly withoutAppend?: boolean;
  readonly isProxy?: (value: unknown) => boolean;
  readonly appendThrows?: boolean;
  /** The error name a `throw` step raises. */
  readonly throwName?: string;
  /** RSTPARK1c: make the attempt a fix attempt on the named fix seat. */
  readonly fixSeat?: { readonly tool: string; readonly planTool?: string; readonly seatId?: string };
  /** RSTPARK1c: records `dispatch` when the runner is called. */
  readonly order?: string[];
}

async function makeHarness(options: HarnessOptions): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const dispatchRequests: DispatchAttemptRequest[] = [];
  const manifestJson = options.manifestJson ?? MANIFEST_JSON;
  const fix = options.fixSeat;
  const attempt: AttemptRecord = {
    ...attemptFixture(),
    briefDigest: digestFor(manifestJson),
    ...(fix === undefined
      ? {}
      : {
          kind: 'fix' as const,
          fixNumber: 1,
          priorAttemptId: 'attempt-prior-1',
          seatPlan: {
            ...SEAT_PLAN,
            fix: [{ id: 'fx-agy', model: 'model-example-3', tool: fix.planTool ?? fix.tool }],
          },
          seatSelection: {
            role: 'fix' as const,
            seatIndex: 0,
            seatId: fix.seatId ?? 'fx-agy',
            model: 'model-example-3',
            tool: fix.tool,
            variant: null,
            agent: null,
          },
        }),
  };
  expect((await runRepo.create(runRecord())).outcome).toBe('saved');
  expect(
    (await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW }))
      .outcome,
  ).toBe('saved');
  await attemptRepo.saveAttempt(attempt);
  await executionJournal.saveCapacityReservation({
    id: '01JB0000000000000000000099',
    attemptId: 'attempt-example-1',
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  let ulid = 0;
  const harness: Harness = {
    runJournal,
    executionJournal,
    dispatchRequests,
    reads: 0,
    deps: {
      runRepo,
      runJournal,
      attemptRepo,
      executionJournal: {
        listActiveReservations: () => executionJournal.listActiveReservations(),
        listJournalEntriesForAttempt: (attemptId) =>
          options.list === undefined
            ? executionJournal.listJournalEntriesForAttempt(attemptId)
            : (options.list(attemptId) as Promise<readonly ActionJournalEntryRecord[]>),
        ...(options.withoutAppend === true
          ? {}
          : {
              appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
                if (options.appendThrows === true) {
                  throw new Error('example append failure');
                }
                await executionJournal.appendJournalEntry(entry);
              },
            }),
      },
      artifactPort: {
        readBriefManifest: async () => {
          const step = options.reads[harness.reads] ?? 'ok';
          harness.reads += 1;
          if (step === 'throw') {
            const error = new Error('example ssh exit 255');
            if (options.throwName !== undefined) {
              error.name = options.throwName;
            }
            throw error;
          }
          if (step === 'null') {
            return null;
          }
          if (step === 'bad-digest') {
            return JSON.stringify({ stepLimit: 101, timeLimitSeconds: 2700, expectedArtifacts: [] });
          }
          return step === 'ok' ? manifestJson : step.raw;
        },
        readBriefFile: async () => PROSE,
        verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      },
      reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not-found' }) },
      admission: { admit: async () => ({ outcome: 'admitted' }) },
      sameModelFamily: (left, right) => left.split('-')[0] === right.split('-')[0],
      newUlid: () => {
        const id = '01JB00000000000000000000' + String(ulid).padStart(2, '0');
        ulid += 1;
        return id;
      },
      dispatchAttempt: {
        dispatchAttempt: async (request) => {
          dispatchRequests.push(request);
          options.order?.push('dispatch');
          return { outcome: 'started', attempt: { ...attempt, id: request.attemptId }, sessionId: 'session-example-1' };
        },
      },
      ...(options.isProxy === undefined ? {} : { isProxy: options.isProxy }),
    },
  };
  return harness;
}

function advance(harness: Harness, startGate?: AdvanceLaneRunRequest['startGate']) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...(startGate === undefined ? {} : { startGate }),
  });
}

async function waitEntries(harness: Harness): Promise<readonly ActionJournalEntryRecord[]> {
  const entries = await harness.executionJournal.listJournalEntriesForAttempt('attempt-example-1');
  return entries.filter((entry) => entry.detail === FROZEN_MANIFEST_UNREADABLE_DETAIL);
}

async function expectImmediatePark(harness: Harness): Promise<void> {
  const result = await advance(harness);
  expect(result).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
  expect(harness.dispatchRequests).toEqual([]);
  expect(await harness.runJournal.listForRun(RUN_ID)).toContainEqual(
    expect.objectContaining({ kind: 'result', outcome: 'refused', reasonCode: 'dispatch-inputs-unreadable' }),
  );
  expect(await waitEntries(harness)).toEqual([]);
}

describe('RSTPARK1a: an unreadable frozen manifest at dispatch waits before it parks', () => {
  it('a thrown or null frozen-manifest read at dispatch waits manifest-unreadable, journals one refused dispatch entry, and does not park or call the runner', async () => {
    for (const step of ['throw', 'null'] as const) {
      const harness = await makeHarness({ reads: [step] });
      const result = await advance(harness);
      expect(result).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
      expect(harness.dispatchRequests).toEqual([]);
      const entries = await waitEntries(harness);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        id: `${PREFIX}1`,
        attemptId: 'attempt-example-1',
        workOrderId: 'wo-example-1',
        action: 'dispatch',
        status: 'refused',
        sessionId: null,
        detail: FROZEN_MANIFEST_UNREADABLE_DETAIL,
      });
      // No run-journal intent was appended: the wait leaves crash-replay unchanged.
      expect(await harness.runJournal.listForRun(RUN_ID)).toEqual([]);
      expect((await harness.deps.runRepo.get(RUN_ID))?.parked).toBeNull();
    }
  });

  it('after one thrown read, a readable manifest at dispatch calls the runner once with stepLimit 100', async () => {
    const harness = await makeHarness({ reads: ['throw'] });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    const second = await advance(harness);
    expect(second).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.stepLimit).toBe(100);
    expect(await waitEntries(harness)).toHaveLength(1);
  });

  it('two journalled unreadable dispatch reads stay waiting, and the third unreadable read parks step-refused dispatch with dispatch-inputs-unreadable and still two wait entries', async () => {
    expect(FROZEN_MANIFEST_UNREADABLE_MAX_RETRIES).toBe(2);
    const harness = await makeHarness({ reads: ['throw', 'null', 'throw', 'ok'] });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect((await waitEntries(harness)).map((entry) => entry.id)).toEqual([`${PREFIX}1`, `${PREFIX}2`]);
    const third = await advance(harness);
    expect(third).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    expect(harness.dispatchRequests).toEqual([]);
    expect(await harness.runJournal.listForRun(RUN_ID)).toContainEqual(
      expect.objectContaining({ kind: 'result', outcome: 'refused', reasonCode: 'dispatch-inputs-unreadable' }),
    );
    expect(await waitEntries(harness)).toHaveLength(2);
  });

  it('a readable manifest whose digest does not match parks step-refused dispatch with dispatch-inputs-unreadable on the first advance and journals no wait entry', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['bad-digest'] }));
  });

  it('manifest bytes that are not JSON park dispatch on the first advance with dispatch-inputs-unreadable and journal no wait entry', async () => {
    const notJson = '{ not json';
    await expectImmediatePark(await makeHarness({ reads: [{ raw: notJson }], manifestJson: notJson }));
  });

  it('a verified manifest whose stepLimit is a string parks step-refused dispatch on the first advance and journals no wait entry', async () => {
    const json = JSON.stringify({ stepLimit: '100', timeLimitSeconds: 2700, expectedArtifacts: [] });
    await expectImmediatePark(await makeHarness({ reads: ['ok'], manifestJson: json }));
  });

  it('a throwing execution-journal list on an unreadable manifest parks dispatch with dispatch-inputs-unreadable on the first advance', async () => {
    await expectImmediatePark(
      await makeHarness({
        reads: ['throw'],
        list: async () => {
          throw new Error('example journal read failure');
        },
      }),
    );
  });

  it('a non-array execution-journal list on an unreadable manifest parks dispatch with dispatch-inputs-unreadable on the first advance', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['null'], list: async () => ({ length: 0 }) }));
  });

  it('a missing appendJournalEntry on an unreadable manifest parks dispatch with dispatch-inputs-unreadable on the first advance', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['throw'], withoutAppend: true }));
  });

  it('an unknown recorded host parks at the first dispatch without waiting', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['throw'], throwName: 'UnresolvableRecordedHostError' }));
  });

  it('a throwing appendJournalEntry on an unreadable manifest parks dispatch with dispatch-inputs-unreadable on the first advance', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['throw'], appendThrows: true }));
  });

  it('a journal list the snapshot refuses parks dispatch with dispatch-inputs-unreadable on the first advance', async () => {
    await expectImmediatePark(await makeHarness({ reads: ['throw'], isProxy: () => true }));
  });
});

const AGY_MANIFEST = JSON.stringify({
  stepLimit: 100,
  timeLimitSeconds: 2700,
  expectedArtifacts: [],
  modelAssignment: { seatTool: 'agy' },
});
const AGY_FIX = { tool: 'agy' } as const;

async function expectInputsUnreadablePark(harness: Harness): Promise<void> {
  expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
  expect(harness.dispatchRequests).toEqual([]);
  const results = (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'result');
  expect(results).toContainEqual(expect.objectContaining({ outcome: 'refused', reasonCode: 'dispatch-inputs-unreadable' }));
  expect(results).not.toContainEqual(expect.objectContaining({ reasonCode: 'seat-not-expressible' }));
}

describe('RSTPARK1c: a fix attempt on a non-opencode seat gets the same bounded manifest wait', () => {
  it('an agy fix attempt with a null manifest read waits twice, journals two refused wait entries, then dispatches on the agy fix seat when the third read is readable', async () => {
    const harness = await makeHarness({ reads: ['null', 'null', 'ok'], manifestJson: AGY_MANIFEST, fixSeat: AGY_FIX });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect((await waitEntries(harness)).map((entry) => entry.id)).toEqual([`${PREFIX}1`, `${PREFIX}2`]);
    expect(harness.dispatchRequests).toEqual([]);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.seatOverride).toMatchObject({ model: 'model-example-3', setBy: 'conductor' });
  });

  it('an agy fix attempt whose manifest read throws a transient error waits twice and dispatches when the third read is readable', async () => {
    const harness = await makeHarness({ reads: ['throw', 'throw', 'ok'], manifestJson: AGY_MANIFEST, fixSeat: AGY_FIX });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });
    expect(harness.dispatchRequests).toHaveLength(1);
  });

  it('an agy fix attempt whose manifest read returns null on every pass waits twice, then parks dispatch-inputs-unreadable and never seat-not-expressible', async () => {
    const harness = await makeHarness({ reads: ['null', 'null', 'null'], manifestJson: AGY_MANIFEST, fixSeat: AGY_FIX });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    await expectInputsUnreadablePark(harness);
    expect(await waitEntries(harness)).toHaveLength(2);
  });

  it('an agy fix attempt on an unresolvable recorded host parks dispatch-inputs-unreadable at once with no wait entry', async () => {
    const harness = await makeHarness({
      reads: ['throw'], throwName: 'UnresolvableRecordedHostError', manifestJson: AGY_MANIFEST, fixSeat: AGY_FIX,
    });
    await expectInputsUnreadablePark(harness);
    expect(await waitEntries(harness)).toEqual([]);
  });

  it('a fix attempt whose seat is not the frozen plan seat parks at once with a null manifest and journals no wait entry', async () => {
    const harness = await makeHarness({
      reads: ['null'], manifestJson: AGY_MANIFEST, fixSeat: { tool: 'agy', planTool: 'opencode' },
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    expect(harness.dispatchRequests).toEqual([]);
    expect(await waitEntries(harness)).toEqual([]);
  });

  it('no endpoint stagger is consulted while the manifest is unreadable, and on the readable pass it is consulted before the runner is called', async () => {
    // The stagger is only consulted when inputs are readable, so this does not pin the wait/stagger
    // call order; it asserts the stagger is not consulted during a wait and precedes the runner call.
    const order: string[] = [];
    const startGate: SessionStartGate = {
      tryStart: () => ({ ok: true }),
      tryStartForEndpoint: () => {
        order.push('stagger');
        return { ok: true };
      },
    };
    const harness = await makeHarness({ reads: ['null', 'ok'], manifestJson: AGY_MANIFEST, fixSeat: AGY_FIX, order });
    expect(await advance(harness, startGate)).toEqual({ outcome: 'waiting', reason: 'manifest-unreadable' });
    expect(order).toEqual([]);
    expect(await advance(harness, startGate)).toMatchObject({ outcome: 'acted', reasonCode: 'dispatch-started' });
    expect(order).toEqual(['stagger', 'dispatch']);
  });
});

describe('classifyCollectManifestRead on a null read', () => {
  it('returns manifest-unreadable with cause null when the manifest read returns null', async () => {
    const harness = await makeHarness({ reads: ['null'] });
    const attempt = await harness.deps.attemptRepo.findAttemptById('attempt-example-1');
    expect(await classifyCollectManifestRead(attempt as AttemptRecord, harness.deps.artifactPort)).toMatchObject({
      kind: 'manifest-unreadable',
      cause: 'null',
    });
  });
});

function waitEntry(index: number, prefix: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `${prefix}${index}`,
    attemptId: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    action: 'dispatch',
    baseCommit: COMMIT,
    recordedAtIso: NOW,
    status: 'refused',
    sessionId: null,
    detail: FROZEN_MANIFEST_UNREADABLE_DETAIL,
    ...overrides,
  };
}

describe('collect classification is unchanged for an unresolvable recorded host', () => {
  it('an unresolvable recorded host at collect is still manifest-unreadable, the class collect journals as detail manifest-unreadable', async () => {
    const harness = await makeHarness({ reads: ['throw'], throwName: 'UnresolvableRecordedHostError' });
    const attempt = await harness.deps.attemptRepo.findAttemptById('attempt-example-1');
    const classified = await classifyCollectManifestRead(attempt as AttemptRecord, harness.deps.artifactPort);
    expect(classified.kind).toBe('manifest-unreadable');
    expect(classified).toMatchObject({ cause: 'threw' });
  });
});

describe('frozenManifestUnreadableRetryOf (hostile journal list)', () => {
  const noProxy = (): boolean => false;

  it('with 4000 filler entries and two entries under another prefix, frozenManifestUnreadableRetryOf still returns wait count 0', () => {
    const filler = Array.from({ length: 4000 }, (_, index) =>
      waitEntry(index, 'attempt-example-1:dispatch:other-detail:', { detail: 'something-else', status: 'completed' }),
    );
    const foreign = [waitEntry(1, 'attempt-example-2:dispatch:frozen-manifest-unreadable:'), waitEntry(2, 'attempt-example-2:dispatch:frozen-manifest-unreadable:')];
    expect(frozenManifestUnreadableRetryOf([...filler, ...foreign], 'dispatch', noProxy, PREFIX)).toEqual({
      kind: 'wait',
      count: 0,
    });
    // The same two entries counted when no prefix is named: the prefix is what excludes them.
    expect(frozenManifestUnreadableRetryOf(foreign, 'dispatch', noProxy)).toEqual({ kind: 'park' });
  });

  it('counts only refused entries of the named action and detail under the prefix', () => {
    const entries = [
      waitEntry(1, PREFIX),
      waitEntry(2, PREFIX, { action: 'collect' }),
      waitEntry(3, PREFIX, { status: 'completed' }),
      waitEntry(4, PREFIX, { detail: 'other' }),
    ];
    expect(frozenManifestUnreadableRetryOf(entries, 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'wait', count: 1 });
    expect(frozenManifestUnreadableRetryOf([waitEntry(1, PREFIX), waitEntry(2, PREFIX)], 'dispatch', noProxy, PREFIX)).toEqual({
      kind: 'park',
    });
  });

  it('null, undefined and non-array entries park', () => {
    for (const value of [null, undefined, 'text', 7, { length: 0 }, {}]) {
      expect(frozenManifestUnreadableRetryOf(value, 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'park' });
    }
  });

  it('a sparse entries array parks', () => {
    const sparse: unknown[] = [waitEntry(1, PREFIX)];
    sparse[2] = waitEntry(2, PREFIX);
    expect(frozenManifestUnreadableRetryOf(sparse, 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'park' });
  });

  it('a throwing getter on an entry parks and the getter is not called', () => {
    let called = false;
    const hostile = waitEntry(1, PREFIX);
    Object.defineProperty(hostile, 'detail', {
      enumerable: true,
      get() {
        called = true;
        return FROZEN_MANIFEST_UNREADABLE_DETAIL;
      },
    });
    expect(frozenManifestUnreadableRetryOf([hostile], 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'park' });
    expect(called).toBe(false);
  });

  it('a Proxy entry parks when the detector returns true and counts when it does not', () => {
    const proxied = new Proxy(waitEntry(1, PREFIX), {});
    expect(frozenManifestUnreadableRetryOf([proxied], 'dispatch', (value) => value === proxied, PREFIX)).toEqual({ kind: 'park' });
    expect(frozenManifestUnreadableRetryOf([waitEntry(1, PREFIX)], 'dispatch', (value) => value === proxied, PREFIX)).toEqual({
      kind: 'wait',
      count: 1,
    });
  });

  it('an entries array longer than the snapshot array limit parks', () => {
    const tooMany = Array.from({ length: 4097 }, () => 0);
    expect(frozenManifestUnreadableRetryOf(tooMany, 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'park' });
  });

  it('an entry with more own keys than the snapshot key limit parks', () => {
    const wide: Record<string, unknown> = waitEntry(1, PREFIX);
    for (let index = 0; index < 40; index += 1) {
      wide[`extra${index}`] = index;
    }
    expect(frozenManifestUnreadableRetryOf([wide], 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'park' });
  });

  it('a throwing detector parks and never throws', () => {
    expect(
      frozenManifestUnreadableRetryOf([waitEntry(1, PREFIX)], 'dispatch', () => {
        throw new Error('example detector failure');
      }, PREFIX),
    ).toEqual({ kind: 'park' });
  });

  it('own __proto__, constructor and prototype keys stay data and the entry still counts', () => {
    const entry = JSON.parse(
      JSON.stringify(waitEntry(1, PREFIX)).replace('{', '{"__proto__":{"polluted":true},"constructor":1,"prototype":2,'),
    ) as unknown;
    expect(frozenManifestUnreadableRetryOf([entry], 'dispatch', noProxy, PREFIX)).toEqual({ kind: 'wait', count: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
