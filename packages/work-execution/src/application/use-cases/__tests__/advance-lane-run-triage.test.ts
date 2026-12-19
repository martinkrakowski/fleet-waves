/**
 * POL-TRIAGE-WIRE: the conductor's optional park triage.
 *
 * The harness follows advance-lane-run-park-escalation.test.ts: the real
 * in-memory run, attempt and journal adapters are used, with no runner,
 * subprocess or network. A review receipt supplies the bounded findings that
 * cause a blocker-after-round-2 park.
 */

import { types } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IsProxy } from '@fleet/shared';
import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { causingParkFindingsView } from '../../../domain/park-findings-view.js';
import { triageParkFindings } from '../../../domain/park-triage.js';
import { buildLaneRunStepKey, laneRunParkLabelKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { parkLabelOf } from '../../../domain/park-label.js';
import { REVIEW_CITATION_INVALID_DETAIL } from '../../../domain/review-citation.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ReviewRequestFinding } from '../../ports/out/ReviewRequestPort.out-port.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { performPark } from '../advance-lane-run/step-context.js';

vi.mock('../../../domain/park-triage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../domain/park-triage.js')>();
  return { ...actual, triageParkFindings: vi.fn(actual.triageParkFindings) };
});

const RUN_ID = 'run-01JB0000000000000000000000';
const WORK_ORDER_ID = 'wo-example-1';
const ATTEMPT_ID = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const OWNED_PATHS = ['packages/example/src'] as const;

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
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
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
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

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  ownedPaths: [...OWNED_PATHS],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const REQUEST: AdvanceLaneRunRequest = {
  runId: RUN_ID,
  lease: { holderId: HOLDER, fence: 1 },
  halted: false,
  nowIso: LATER,
};

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: {
      headCommit: COMMIT,
      commitsSinceBase: [COMMIT],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    runner: CONDUCTED_RUNNER,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return '01JB00000000000000000000' + String(next).padStart(2, '0');
  };
}

function robustnessFinding(overrides: Partial<ReviewRequestFinding> = {}): ReviewRequestFinding {
  return {
    findingId: 'finding-1',
    severity: 'blocker',
    summary: 'A proxy input must fail closed.',
    filePath: 'packages/example/src/parser.ts',
    line: 4,
    ...overrides,
  };
}

function ordinaryFinding(overrides: Partial<ReviewRequestFinding> = {}): ReviewRequestFinding {
  return {
    findingId: 'finding-1',
    severity: 'blocker',
    summary: 'The parser returns the wrong value.',
    filePath: 'packages/example/src/parser.ts',
    line: 7,
    ...overrides,
  };
}

type TriageMode = 'on' | 'off' | 'absent' | 'invalid';
type WorkOrderMode = 'known' | 'absent' | 'null' | 'throw';

interface HarnessOptions {
  readonly mode?: TriageMode;
  readonly findings?: readonly ReviewRequestFinding[];
  readonly workOrder?: WorkOrderMode;
  readonly detector?: IsProxy;
  readonly withoutDetector?: boolean;
  readonly record?: LaneRunRecord;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly detector: ReturnType<typeof vi.fn<IsProxy>>;
  readonly record: LaneRunRecord;
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const fixture = options.record ?? runRecord();
  const created = await runRepo.create(fixture);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(attemptFixture());

  const detector = options.detector === undefined
    ? vi.fn<IsProxy>((value) => types.isProxy(value))
    : vi.fn<IsProxy>(options.detector);
  const mode = options.mode ?? 'on';
  const workOrderMode = options.workOrder ?? 'known';
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefFile: async () => null,
      readBriefManifest: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      readChangedPaths: async () => [],
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    newUlid: makeUlidMinter(),
    ...(options.withoutDetector === true ? {} : { isProxy: detector }),
    reviewRequest: {
      requestReview: async () => ({ outcome: 'refused', reason: 'invalid-request', detail: null }),
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async () => ({
        outcome: 'found',
        receipt: {
          receiptId: 'receipt-example-1',
          requestId: null,
          kind: 'code-review',
          reviewerModel: 'review-model-1',
          candidateHeadSha: COMMIT,
          verdict: 'failed',
          findings: [...(options.findings ?? [robustnessFinding()])],
        },
      }),
    },
    ...(mode === 'absent' ? {} : { escalationTriage: mode as 'off' | 'on' }),
    ...(workOrderMode === 'absent'
      ? {}
      : {
          workOrderRepo: {
            findWorkOrderById: async () => {
              if (workOrderMode === 'throw') {
                throw new Error('work-order store unavailable');
              }
              if (workOrderMode === 'null') {
                return null;
              }
              return { ...WORK_ORDER, ownedPaths: [...OWNED_PATHS] };
            },
          },
        }),
  };
  const stored = await runRepo.get(RUN_ID);
  expect(stored).not.toBeNull();
  if (stored === null) {
    throw new Error('fixture must create a stored run');
  }
  return { runRepo, runJournal, attemptRepo, deps, detector, record: stored };
}

async function park(
  harness: Harness,
  deps: AdvanceLaneRunDependencies = harness.deps,
): Promise<void> {
  const result = await performPark(
    { deps },
    harness.record,
    'blocker-after-round-2',
    null,
    'fixing',
    REQUEST,
  );
  expect(result).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
}

async function parkFacts(harness: Harness) {
  const record = await harness.runRepo.get(RUN_ID);
  const entries = await harness.runJournal.listForRun(RUN_ID);
  return {
    class: record?.parked?.class,
    label: parkLabelOf(entries, RUN_ID),
    findings: record?.parked?.findings,
    entries,
  };
}

function reviewKey(retry: number | null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'code-review',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: HEAD12,
    retry,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

async function seedClearedCitation(harness: Harness): Promise<void> {
  const first = reviewKey(null);
  const retry = reviewKey(1);
  const entries: readonly LaneRunJournalEntryRecord[] = [
    laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, first, null, NOW),
    laneRunResultEntry(
      harness.deps.newUlid(),
      RUN_ID,
      first,
      'completed',
      'review-failed',
      NOW,
      REVIEW_CITATION_INVALID_DETAIL,
    ),
    laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, retry, null, NOW),
    laneRunResultEntry(
      harness.deps.newUlid(),
      RUN_ID,
      retry,
      'completed',
      'review-passed',
      NOW,
      null,
    ),
  ];
  for (const entry of entries) {
    const appended = await harness.runJournal.append(entry);
    expect(appended.outcome).toBe('appended');
  }
}

function withOperatorLabel(harness: Harness): AdvanceLaneRunDependencies {
  let injected = false;
  const journal = new Proxy(harness.runJournal, {
    get(target, property, receiver) {
      if (property !== 'append') {
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (
        entry: LaneRunJournalEntryRecord,
        fence?: Parameters<LaneRunJournalAdapter['append']>[1],
        options?: Parameters<LaneRunJournalAdapter['append']>[2],
      ) => {
        const appended = await target.append(entry, fence, options);
        if (appended.outcome === 'appended' && entry.kind === 'conduct' && entry.state === 'parked' && !injected) {
          injected = true;
          const built = laneRunParkLabelKey(RUN_ID, harness.deps.newUlid());
          expect(built.ok).toBe(true);
          if (!built.ok) {
            throw new Error('fixture must build a park-label key');
          }
          const intent = await target.append(
            laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, built.key, null, NOW),
            fence,
          );
          expect(intent.outcome).toBe('appended');
          const result = await target.append(
            laneRunResultEntry(
              harness.deps.newUlid(),
              RUN_ID,
              built.key,
              'completed',
              'park-labelled-by-operator',
              NOW,
              'true-blocker',
            ),
            fence,
          );
          expect(result.outcome).toBe('appended');
        }
        return appended;
      };
    },
  });
  return { ...harness.deps, runJournal: journal };
}

describe('park triage wiring', () => {
  beforeEach(() => {
    vi.mocked(triageParkFindings).mockClear();
  });

  it('parks a robustness finding with the robustness class and label when triage is on', async () => {
    const harness = await makeHarness({ mode: 'on', findings: [robustnessFinding()] });

    await park(harness);

    const facts = await parkFacts(harness);
    expect(facts.class).toBe('robustness');
    expect(facts.label).toBe('robustness');
    expect(harness.detector).toHaveBeenCalled();
  });

  it('parks an ordinary blocker with the true-blocker label when triage is on', async () => {
    const harness = await makeHarness({ mode: 'on', findings: [ordinaryFinding()] });

    await park(harness);

    const facts = await parkFacts(harness);
    expect(facts.class).toBe('blocker');
    expect(vi.mocked(triageParkFindings).mock.results[0]?.value).toEqual({ kind: 'true-blocker' });
    // The true-blocker label stays operator-owned.
    expect(facts.label).toBe('unlabelled');
    expect(harness.detector).toHaveBeenCalled();
  });

  it('labels a cleared citation false-positive when triage is on', async () => {
    const harness = await makeHarness({ mode: 'on', findings: [ordinaryFinding()] });
    await seedClearedCitation(harness);

    await park(harness);

    const facts = await parkFacts(harness);
    expect(facts.class).toBe('other');
    expect(facts.label).toBe('false-positive');
  });

  it('changes no class or label while escalationTriage is off or absent', async () => {
    const scenarios = [
      { name: 'robustness', findings: [robustnessFinding()], class: 'blocker', label: 'unlabelled' },
      { name: 'ordinary', findings: [ordinaryFinding()], class: 'blocker', label: 'unlabelled' },
      { name: 'cleared citation', findings: [ordinaryFinding()], class: 'blocker', label: 'false-positive' },
    ] as const;

    for (const mode of ['off', 'absent', 'invalid'] as const) {
      for (const scenario of scenarios) {
        const harness = await makeHarness({ mode, findings: scenario.findings });
        if (scenario.name === 'cleared citation') {
          await seedClearedCitation(harness);
        }

        await park(harness);

        const facts = await parkFacts(harness);
        expect(facts.class, `${mode}/${scenario.name}`).toBe(scenario.class);
        expect(facts.label, `${mode}/${scenario.name}`).toBe(scenario.label);
        expect(harness.detector, `${mode}/${scenario.name}`).not.toHaveBeenCalled();
        expect(vi.mocked(triageParkFindings), `${mode}/${scenario.name}`).not.toHaveBeenCalled();
      }
    }
  });

  it('repairs a crash-lost park label with the triage label', async () => {
    const findings = causingParkFindingsView([robustnessFinding()]);
    const harness = await makeHarness({
      mode: 'on',
      findings: [robustnessFinding()],
      record: runRecord({
        parkCount: 1,
        parked: {
          reason: 'blocker-after-round-2',
          qualifier: null,
          parkedFrom: 'fixing',
          questionId: null,
          findings,
          class: 'blocker',
        },
      }),
    });
    const conduct = await harness.runJournal.append(
      laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'fixing', NOW),
    );
    expect(conduct.outcome).toBe('appended');

    const result = await new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun(REQUEST);

    expect(result).toEqual({ outcome: 'repaired', state: 'parked' });
    const facts = await parkFacts(harness);
    expect(facts.label).toBe('robustness');
  });

  it('reads owned paths from the work order for a non-gating park and gives unknown when unreadable', async () => {
    const known = await makeHarness({ mode: 'on', findings: [robustnessFinding()] });

    await park(known);

    const knownFacts = await parkFacts(known);
    expect(knownFacts.class).toBe('robustness');
    expect(knownFacts.label).toBe('robustness');

    for (const workOrder of ['absent', 'null', 'throw'] as const) {
      const unreadable = await makeHarness({ mode: 'on', findings: [robustnessFinding()], workOrder });

      await park(unreadable);

      const facts = await parkFacts(unreadable);
      expect(facts.class, workOrder).toBe('blocker');
      expect(facts.label, workOrder).toBe('unlabelled');
    }
  });

  it('keeps an operator label over the triage label', async () => {
    const harness = await makeHarness({ mode: 'on', findings: [robustnessFinding()] });

    await park(harness, withOperatorLabel(harness));

    const facts = await parkFacts(harness);
    expect(facts.label).toBe('true-blocker');
    expect(facts.entries.filter((entry) => entry.reasonCode === 'park-labelled')).toEqual([]);
    expect(facts.entries.filter((entry) => entry.reasonCode === 'park-labelled-by-operator')).toHaveLength(1);
  });

  it('parks as with the key off when triage cannot be computed', async () => {
    const throwingDetector: IsProxy = () => {
      throw new Error('proxy detector unavailable');
    };
    const harness = await makeHarness({
      mode: 'on',
      findings: [robustnessFinding()],
      detector: throwingDetector,
    });

    await park(harness);

    const facts = await parkFacts(harness);
    expect(facts.class).toBe('blocker');
    expect(facts.label).toBe('unlabelled');
  });

  it('does not triage without a detector or without blocking findings', async () => {
    const withoutDetector = await makeHarness({
      mode: 'on',
      findings: [robustnessFinding()],
      withoutDetector: true,
    });

    await park(withoutDetector);

    const detectorFacts = await parkFacts(withoutDetector);
    expect(detectorFacts.class).toBe('blocker');
    expect(detectorFacts.label).toBe('unlabelled');
    expect(withoutDetector.detector).not.toHaveBeenCalled();

    const empty = await makeHarness({ mode: 'on', findings: [] });

    await park(empty);

    const emptyFacts = await parkFacts(empty);
    expect(emptyFacts.class).toBe('other');
    expect(emptyFacts.label).toBe('unlabelled');
    expect(empty.detector).not.toHaveBeenCalled();
    expect(vi.mocked(triageParkFindings)).not.toHaveBeenCalled();
  });

  it('passes null when the bounded view drops a blocking finding', async () => {
    const findings = Array.from({ length: 6 }, (_unused, index) =>
      robustnessFinding({ findingId: 'finding-' + String(index + 1) }));
    const harness = await makeHarness({ mode: 'on', findings });
    await seedClearedCitation(harness);

    await park(harness);

    expect(vi.mocked(triageParkFindings).mock.calls[0]?.[0].findings).toBeNull();
    const facts = await parkFacts(harness);
    expect(facts.findings).toHaveLength(5);
    // The null findings view is unknown even though the citation is cleared.
    expect(facts.class).toBe('blocker');
    expect(facts.label).toBe('false-positive');
  });
});
