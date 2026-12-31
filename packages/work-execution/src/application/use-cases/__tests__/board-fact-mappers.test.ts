// Lane WB6: every mapper's happy path, skip reasons and receipt tie-breaks.
import { describe, expect, it } from 'vitest';

import {
  mapAttemptToFact,
  mapBriefReadToFact,
  mapDeclarationToFact,
  mapForgeObservationToFact,
  mapOwnerItemToFact,
  mapQuestionToFact,
  mapLanePlanToFact,
  mapLaneRunToFact,
  mapLinkConflictToFact,
  mapMergeIntegrityToFact,
  mapMergeRecordToFact,
  mapProjectProfileToFact,
  mapPullRequestLinkToFact,
  mapReservationToFact,
  mapReviewReceiptsToFact,
  mapWorkOrderToFact,
} from '../board-fact-mappers.js';

const NOW = '2026-10-27T10:00:00.000Z';
const EARLIER = '2026-10-26T10:00:00.000Z';

function omit<T extends object>(record: T, key: keyof T): Record<string, unknown> {
  const copy = { ...record } as Record<string, unknown>;
  delete copy[key as string];
  return copy;
}

const PLAN_LANE = {
  laneId: 'A1',
  aliases: ['A0'],
  scope: 'scope-a',
  packages: ['work-execution'],
  sharedFiles: [],
  tier: 2,
  after: [{ projectId: 'example-project', planId: '2026-10-27_other', laneId: 'B1' }],
  decisions: [],
  status: 'planned' as const,
  brief: null,
  mergedPr: null,
  rollupOf: false,
};

const PLAN_RECORD = {
  version: 1,
  projectId: 'example-project',
  planId: '2026-10-27_example',
  revision: 3,
  digest: 'a'.repeat(64),
  doc: 'doc.md',
  lanes: [PLAN_LANE],
  decisions: [{ id: 'D1', question: 'q', default: 'd', state: 'decided' as const }],
  exclusiveOrder: [{ file: 'shared.txt', lanes: ['A1', 'B1'] }],
  importedAtIso: EARLIER,
};

const WORK_ORDER_RECORD = {
  id: 'wo-1',
  projectId: 'example-project',
  taskId: 'task-1',
  laneId: 'A1',
  repository: 'example-repo',
  baseCommit: 'b'.repeat(40),
  ownedPaths: ['src/a.ts'],
  policyRevision: 'pol-1',
  prerequisiteWorkOrderIds: [],
  state: 'implementing' as const,
  revision: 2,
  createdAtIso: EARLIER,
  updatedAtIso: NOW,
  planRef: { projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
};

const ATTEMPT_RECORD = {
  id: 'att-1',
  workOrderId: 'wo-1',
  kind: 'initial' as const,
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/wt/att-1',
  baseCommit: 'b'.repeat(40),
  state: 'collected' as const,
  outcome: null,
  briefDigest: 'c'.repeat(64),
  briefPackagePath: null,
  sessionId: null,
  completionReceipt: null,
  artifacts: {
    headCommit: 'd'.repeat(40),
    commitsSinceBase: [],
    collectedArtifactPaths: [],
    notes: 'present' as const,
  },
  seatSelection: {
    role: 'first-pass' as const,
    seatIndex: 0,
    seatId: 'seat-1',
    model: 'model-a',
    tool: 'opencode',
    variant: null,
    agent: null,
  },
  createdAtIso: EARLIER,
  updatedAtIso: NOW,
};

const RUN_RECORD = {
  version: 1,
  runId: 'run-1',
  workOrderId: 'wo-1',
  tier: 2,
  seatPlanRef: 'e'.repeat(64),
  cursors: {},
  round: 0,
  attemptIds: ['att-1'],
  prNumber: 7,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'pol-1',
  baseBranch: 'main' as const,
};

const DECLARATION_RECORD = {
  version: 1,
  lane: { kind: 'plan' as const, projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
  step: 'pr' as const,
  seatRole: 'first-pass',
  model: 'model-a',
  declaredAtIso: NOW,
  lapsesAtIso: '2026-10-27T11:30:00.000Z',
  outcome: 'opened',
};

const LINK_RECORD = {
  version: 1,
  repository: 'example-repo',
  number: 7,
  projectId: 'example-project',
  planId: '2026-10-27_example',
  laneId: 'A1',
  source: 'run' as const,
  linkedAtIso: NOW,
};

const CONFLICT_RECORD = {
  schemaVersion: 1,
  repository: 'example-repo',
  number: 7,
  linkedLane: { projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
  refusedLane: { projectId: 'example-project', planId: null, laneId: 'wo-2' },
  recordedAtIso: NOW,
};

const MERGE_RECORD = {
  schemaVersion: 1,
  repository: 'example-repo',
  number: 7,
  headSha: 'f'.repeat(40),
  mergedAtIso: NOW,
  firstSeenAtIso: NOW,
  source: 'fleet-forge-action' as const,
  merger: 'fleet' as const,
};

const RESERVATION_RECORD = {
  schemaVersion: 1,
  id: 'res-1',
  attemptId: 'att-1',
  hostId: 'host-1',
  slotIndex: 0,
  held: true,
  seatTool: 'opencode' as const,
  reservedAtIso: EARLIER,
  releasedAtIso: null,
};

const BRIEF_READ_RECORD = {
  version: 1,
  lane: { kind: 'plan' as const, projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
  path: '.lane/brief/A1.md',
  outcome: 'read' as const,
  sha256: '1'.repeat(64),
  bytes: 128,
  readAtIso: NOW,
};

/** One throwing getter hidden in an otherwise valid record. */
function withThrowingGetter(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record } as Record<string, unknown>;
  delete copy[key];
  Object.defineProperty(copy, key, {
    enumerable: true,
    get() {
      throw new Error('hostile getter');
    },
  });
  return copy;
}

describe('mapProjectProfileToFact', () => {
  it('maps a valid profile view', () => {
    const result = mapProjectProfileToFact({
      projectId: 'example-project',
      repository: 'example-repo',
      maxConcurrentLanes: 4,
      status: 'active',
    });
    expect(result).toEqual({
      ok: true,
      fact: { projectId: 'example-project', repository: 'example-repo', maxConcurrentLanes: 4, status: 'active' },
    });
  });

  it('skips a null, an array, a primitive and a missing field', () => {
    expect(mapProjectProfileToFact(null).ok).toBe(false);
    expect(mapProjectProfileToFact([]).ok).toBe(false);
    expect(mapProjectProfileToFact('profile').ok).toBe(false);
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', maxConcurrentLanes: 2 }).ok).toBe(false);
    // An absent or null cap is an uncapped project, not a read failure.
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', status: 'active' })).toEqual({
      ok: true, fact: { projectId: 'p', repository: 'r', maxConcurrentLanes: null, status: 'active' },
    });
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', maxConcurrentLanes: null, status: 'active' }).ok).toBe(true);
  });

  it('skips an invalid maxConcurrentLanes, an unknown status and a throwing getter', () => {
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', maxConcurrentLanes: 0, status: 'active' }).ok).toBe(false);
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', maxConcurrentLanes: 1.5, status: 'active' }).ok).toBe(false);
    expect(mapProjectProfileToFact({ projectId: 'p', repository: 'r', maxConcurrentLanes: 2, status: 'unknown' }).ok).toBe(false);
    expect(
      mapProjectProfileToFact(withThrowingGetter({ projectId: 'p', repository: 'r', maxConcurrentLanes: 2, status: 'active' }, 'status')).ok,
    ).toBe(false);
  });
});

describe('mapLanePlanToFact', () => {
  it('maps a valid plan record with lane, decision and exclusive order', () => {
    const result = mapLanePlanToFact(PLAN_RECORD);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fact).toEqual({
      projectId: 'example-project',
      planId: '2026-10-27_example',
      revision: 3,
      featureSet: null,
      lanes: [
        {
          laneId: 'A1',
          aliases: ['A0'],
          status: 'planned',
          scope: 'scope-a',
          packages: ['work-execution'],
          sharedFiles: [],
          tier: 2,
          after: [{ projectId: 'example-project', planId: '2026-10-27_other', laneId: 'B1' }],
          decisions: [],
          brief: null,
          rollupOf: false,
        },
      ],
      decisions: [{ id: 'D1', state: 'decided' }],
      exclusiveOrder: [{ file: 'shared.txt', lanes: ['A1', 'B1'] }],
    });
  });

  it('maps an optional feature set when present', () => {
    const result = mapLanePlanToFact({ ...PLAN_RECORD, featureSet: { id: 'fs-1', title: 'Feature set' } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fact.featureSet).toEqual({ id: 'fs-1', title: 'Feature set' });
  });

  it('skips a lane with an unknown status or an unresolved after reference', () => {
    expect(mapLanePlanToFact({ ...PLAN_RECORD, lanes: [{ ...PLAN_LANE, status: 'unknown' }] }).ok).toBe(false);
    expect(mapLanePlanToFact({ ...PLAN_RECORD, lanes: [{ ...PLAN_LANE, after: [{ projectId: 'p', laneId: 'l' }] }] }).ok).toBe(false);
  });

  it('skips a missing revision, a wrong-typed revision and a throwing getter', () => {
    const withoutRevision = omit(PLAN_RECORD, 'revision');
    expect(mapLanePlanToFact(withoutRevision).ok).toBe(false);
    expect(mapLanePlanToFact({ ...PLAN_RECORD, revision: '3' }).ok).toBe(false);
    expect(mapLanePlanToFact(withThrowingGetter(PLAN_RECORD as unknown as Record<string, unknown>, 'lanes')).ok).toBe(false);
  });
});

describe('mapWorkOrderToFact', () => {
  it('maps a valid work order with a planRef', () => {
    const result = mapWorkOrderToFact(WORK_ORDER_RECORD);
    expect(result).toEqual({
      ok: true,
      fact: {
        id: 'wo-1',
        projectId: 'example-project',
        laneId: 'A1',
        state: 'implementing',
        ownedPaths: ['src/a.ts'],
        planRef: { projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
        updatedAtIso: NOW,
      },
    });
  });

  it('maps null planRef when absent', () => {
    const withoutPlanRef = omit(WORK_ORDER_RECORD, 'planRef');
    const result = mapWorkOrderToFact(withoutPlanRef);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.fact.planRef).toBeNull();
  });

  it('skips an unknown state and a non-canonical updatedAtIso', () => {
    expect(mapWorkOrderToFact({ ...WORK_ORDER_RECORD, state: 'flying' }).ok).toBe(false);
    expect(mapWorkOrderToFact({ ...WORK_ORDER_RECORD, updatedAtIso: '2026-10-27' }).ok).toBe(false);
  });
});

describe('mapAttemptToFact', () => {
  it('maps a valid attempt with seat, model and head commit', () => {
    const result = mapAttemptToFact(ATTEMPT_RECORD);
    expect(result).toEqual({
      ok: true,
      fact: {
        id: 'att-1',
        workOrderId: 'wo-1',
        kind: 'initial',
        fixNumber: 0,
        state: 'collected',
        seatRole: 'first-pass',
        model: 'model-a',
        stopReason: null,
        headCommit: 'd'.repeat(40),
        briefDigest: 'c'.repeat(64),
        createdAtIso: EARLIER,
        updatedAtIso: NOW,
      },
    });
  });

  it('falls back to adoptedHeadCommit and the selection model when runner is null', () => {
    const withoutArtifacts = omit(ATTEMPT_RECORD, 'artifacts');
    const result = mapAttemptToFact({
      ...withoutArtifacts,
      adoptedHeadCommit: '9'.repeat(40),
      runner: null,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fact.headCommit).toBe('9'.repeat(40));
      expect(result.fact.model).toBe('model-a');
    }
  });

  it('skips an unknown state, a bad seat role and a throwing getter', () => {
    expect(mapAttemptToFact({ ...ATTEMPT_RECORD, state: 'teleporting' }).ok).toBe(false);
    expect(mapAttemptToFact({ ...ATTEMPT_RECORD, seatSelection: { ...ATTEMPT_RECORD.seatSelection, role: 'owner' } }).ok).toBe(false);
    expect(mapAttemptToFact(withThrowingGetter(ATTEMPT_RECORD as unknown as Record<string, unknown>, 'state')).ok).toBe(false);
  });
});

describe('mapLaneRunToFact', () => {
  it('maps a valid run with its projection context', () => {
    const result = mapLaneRunToFact(RUN_RECORD, {
      state: 'running',
      updatedAtIso: NOW,
      latestAttempt: { seatRole: 'first-pass', model: 'model-a' },
    });
    expect(result).toEqual({
      ok: true,
      fact: {
        runId: 'run-1',
        workOrderId: 'wo-1',
        baseBranch: 'main',
        state: 'running',
        round: 0,
        seatRole: 'first-pass',
        model: 'model-a',
        parkReason: null,
        prNumber: 7,
        updatedAtIso: NOW,
      },
    });
  });

  it('skips a missing or invalid projection state and updatedAtIso', () => {
    expect(mapLaneRunToFact(RUN_RECORD, { state: 'flying', updatedAtIso: NOW }).ok).toBe(false);
    expect(mapLaneRunToFact(RUN_RECORD, { state: 'running', updatedAtIso: undefined }).ok).toBe(false);
    expect(mapLaneRunToFact(RUN_RECORD, { state: 'running', updatedAtIso: 'not-an-instant' }).ok).toBe(false);
  });

  it('skips an invalid parked reason and an invalid baseBranch', () => {
    expect(mapLaneRunToFact({ ...RUN_RECORD, parked: { reason: 'because' } }, { state: 'parked', updatedAtIso: NOW }).ok).toBe(false);
    expect(mapLaneRunToFact({ ...RUN_RECORD, baseBranch: 'feature/x' }, { state: 'running', updatedAtIso: NOW }).ok).toBe(false);
  });
});

describe('mapDeclarationToFact', () => {
  it('maps a valid declaration with an allowed outcome', () => {
    const result = mapDeclarationToFact(DECLARATION_RECORD);
    expect(result).toEqual({
      ok: true,
      fact: {
        lane: { kind: 'plan', projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
        step: 'pr',
        seatRole: 'first-pass',
        model: 'model-a',
        declaredAtIso: NOW,
        outcome: 'opened',
      },
    });
  });

  it('skips an outcome the step does not allow and an unknown step', () => {
    expect(mapDeclarationToFact({ ...DECLARATION_RECORD, step: 'gate', outcome: 'opened' }).ok).toBe(false);
    expect(mapDeclarationToFact({ ...DECLARATION_RECORD, step: 'unknown-step' }).ok).toBe(false);
  });
});

describe('mapPullRequestLinkToFact', () => {
  it('maps a plan-scoped link', () => {
    const result = mapPullRequestLinkToFact(LINK_RECORD);
    expect(result).toEqual({
      ok: true,
      fact: {
        repository: 'example-repo',
        number: 7,
        lane: { kind: 'plan', projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
        linkedAtIso: NOW,
      },
    });
  });

  it('maps a planless link to a provisional work-order lane keyed by its laneId (the gatherer resolves the real id)', () => {
    const result = mapPullRequestLinkToFact({ ...LINK_RECORD, planId: null });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fact.lane).toEqual({ kind: 'work-order', projectId: 'example-project', workOrderId: 'A1' });
    }
  });

  it('skips a missing linkedAtIso and a wrong-typed number', () => {
    const withoutLinkedAt = omit(LINK_RECORD, 'linkedAtIso');
    expect(mapPullRequestLinkToFact(withoutLinkedAt).ok).toBe(false);
    expect(mapPullRequestLinkToFact({ ...LINK_RECORD, number: '7' }).ok).toBe(false);
  });
});

describe('mapLinkConflictToFact', () => {
  it('maps both lanes of a conflict', () => {
    const result = mapLinkConflictToFact(CONFLICT_RECORD);
    expect(result).toEqual({
      ok: true,
      fact: {
        repository: 'example-repo',
        number: 7,
        linkedLane: { kind: 'plan', projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
        refusedLane: { kind: 'work-order', projectId: 'example-project', workOrderId: 'wo-2' },
        recordedAtIso: NOW,
      },
    });
  });

  it('skips a malformed lane tuple and a throwing getter', () => {
    expect(mapLinkConflictToFact({ ...CONFLICT_RECORD, refusedLane: { planId: null, laneId: 'wo-2' } }).ok).toBe(false);
    expect(mapLinkConflictToFact(withThrowingGetter(CONFLICT_RECORD as unknown as Record<string, unknown>, 'linkedLane')).ok).toBe(false);
  });
});

describe('mapMergeRecordToFact', () => {
  it('maps a valid merge record', () => {
    expect(mapMergeRecordToFact(MERGE_RECORD)).toEqual({
      ok: true,
      fact: {
        repository: 'example-repo',
        number: 7,
        headSha: 'f'.repeat(40),
        mergedAtIso: NOW,
        firstSeenAtIso: NOW,
        merger: 'fleet',
      },
    });
  });

  it('skips an unknown merger, a missing headSha and a primitive record', () => {
    expect(mapMergeRecordToFact({ ...MERGE_RECORD, merger: 'robot' }).ok).toBe(false);
    const withoutHeadSha = omit(MERGE_RECORD, 'headSha');
    expect(mapMergeRecordToFact(withoutHeadSha).ok).toBe(false);
    expect(mapMergeRecordToFact(42).ok).toBe(false);
  });
});

describe('mapMergeIntegrityToFact', () => {
  it('maps a valid integrity read and skips a wrong-typed number or instant', () => {
    expect(mapMergeIntegrityToFact({ repository: 'example-repo', number: 7, readAtIso: NOW })).toEqual({
      ok: true,
      fact: { repository: 'example-repo', number: 7, readAtIso: NOW },
    });
    expect(mapMergeIntegrityToFact({ repository: 'example-repo', number: -1, readAtIso: NOW }).ok).toBe(false);
    expect(mapMergeIntegrityToFact({ repository: 'example-repo', number: 7, readAtIso: 'yesterday' }).ok).toBe(false);
    expect(mapMergeIntegrityToFact({ repository: 'example-repo', number: 7 }).ok).toBe(false);
  });
});

describe('mapReservationToFact', () => {
  it('maps a valid reservation and skips a wrong-typed held or a missing attemptId', () => {
    expect(mapReservationToFact(RESERVATION_RECORD)).toEqual({
      ok: true,
      fact: { attemptId: 'att-1', held: true },
    });
    expect(mapReservationToFact({ ...RESERVATION_RECORD, held: 'yes' }).ok).toBe(false);
    const withoutAttempt = omit(RESERVATION_RECORD, 'attemptId');
    expect(mapReservationToFact(withoutAttempt).ok).toBe(false);
  });
});

describe('mapBriefReadToFact', () => {
  it('maps a valid brief read and skips a wrong outcome or instant', () => {
    expect(mapBriefReadToFact(BRIEF_READ_RECORD)).toEqual({
      ok: true,
      fact: {
        lane: { kind: 'plan', projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
        path: '.lane/brief/A1.md',
        outcome: 'read',
        sha256: '1'.repeat(64),
        bytes: 128,
        readAtIso: NOW,
      },
    });
    expect(mapBriefReadToFact({ ...BRIEF_READ_RECORD, outcome: 'skimmed' }).ok).toBe(false);
    expect(mapBriefReadToFact({ ...BRIEF_READ_RECORD, readAtIso: '2026-10-27T10:00Z' }).ok).toBe(false);
    expect(mapBriefReadToFact({ ...BRIEF_READ_RECORD, bytes: '128' }).ok).toBe(false);
  });
});

describe('mapReviewReceiptsToFact', () => {
  const review = (kind: string, completedAtIso: string, blocker = 0, result: unknown = 'pass') => ({
    receiptId: 'r-' + kind,
    kind,
    result,
    findings: { blocker, major: 0, minor: 2, nit: 3 },
    completedAtIso,
  });

  it('takes the last stored receipt in stored order and copies its result', () => {
    const result = mapReviewReceiptsToFact({
      outcome: 'found',
      verification: [],
      review: [review('brief-check', EARLIER), review('code-review', NOW)],
    }, 'f'.repeat(40));
    expect(result).toEqual({
      ok: true,
      fact: {
        headSha: 'f'.repeat(40),
        result: 'pass',
        blocker: 0,
        major: 0,
        minor: 2,
        nit: 3,
        readAtIso: NOW,
      },
    });
  });

  it('takes the last stored receipt whatever kind it is', () => {
    const result = mapReviewReceiptsToFact({
      outcome: 'found',
      headSha: 'f'.repeat(40),
      verification: [],
      review: [review('brief-check', NOW, 0), review('pre-merge', NOW, 2), review('code-review', NOW, 1)],
    }, 'f'.repeat(40));
    expect(result).toEqual({
      ok: true,
      fact: {
        headSha: 'f'.repeat(40),
        result: 'fail',
        blocker: 1,
        major: 0,
        minor: 2,
        nit: 3,
        readAtIso: NOW,
      },
    });
  });

  it('reads every valid review receipt result and takes the last stored receipt even with an earlier completion time', () => {
    for (const token of ['pending', 'pass', 'fail', 'unknown', 'not-applicable']) {
      expect(mapReviewReceiptsToFact({
        outcome: 'found',
        verification: [],
        review: [review('code-review', NOW, 0, token)],
      }, 'f'.repeat(40))).toEqual({
        ok: true,
        fact: {
          headSha: 'f'.repeat(40),
          // Only minor findings: the rule for stored reviews counts such a fail as passed.
          result: token === 'fail' ? 'pass' : token,
          blocker: 0,
          major: 0,
          minor: 2,
          nit: 3,
          readAtIso: NOW,
        },
      });
    }
    const stored = mapReviewReceiptsToFact({
      outcome: 'found',
      verification: [],
      review: [review('brief-check', NOW, 0, 'pass'), review('code-review', EARLIER, 1, 'fail')],
    }, 'f'.repeat(40));
    expect(stored).toEqual({
      ok: true,
      fact: {
        headSha: 'f'.repeat(40),
        result: 'fail',
        blocker: 1,
        major: 0,
        minor: 2,
        nit: 3,
        readAtIso: EARLIER,
      },
    });
  });

  it('never hides a failed or unanswered review behind a later passing one', () => {
    const shown = (...rows: ReturnType<typeof review>[]) => {
      const mapped = mapReviewReceiptsToFact({ outcome: 'found', verification: [], review: rows }, 'f'.repeat(40));
      return mapped.ok && mapped.fact !== null ? [mapped.fact.result, mapped.fact.blocker] : mapped;
    };
    const failed = review('code-review', EARLIER, 2, 'fail');
    // Another kind, and the same kind by a reviewer the read does not name.
    expect(shown(failed, review('pre-merge', NOW, 0))).toEqual(['fail', 2]);
    expect(shown(failed, review('code-review', NOW, 0))).toEqual(['fail', 2]);
    expect(shown(failed, review('pre-merge', NOW, 3, 'fail'), review('brief-check', NOW))).toEqual(['fail', 3]);
    for (const open of ['unknown', 'pending']) {
      const unanswered = review('code-review', EARLIER, 0, open);
      expect(shown(unanswered, review('pre-merge', NOW, 0))).toEqual([open, 0]);
      // The repeated review of the same kind answers it.
      expect(shown(unanswered, review('code-review', NOW, 0))).toEqual(['pass', 0]);
    }
    expect(shown(review('brief-check', EARLIER, 0), review('pre-merge', NOW, 0, 'not-applicable'))).toEqual(['pass', 0]);
    // A pass that carries a blocking finding is no pass.
    expect(shown(review('code-review', EARLIER, 1), review('pre-merge', NOW, 0))).toEqual(['fail', 1]);
    // A fail without any finding says nothing.
    const empty = { ...review('code-review', NOW, 0, 'fail'), findings: { blocker: 0, major: 0, minor: 0, nit: 0 } };
    expect(shown(empty, review('pre-merge', NOW, 0))).toEqual(['unknown', 0]);
  });

  it('refuses a review receipt projection with a missing, wrong-typed, unrecognized, or throwing result', () => {
    const missing = omit(review('code-review', NOW), 'result');
    expect(mapReviewReceiptsToFact({ outcome: 'found', verification: [], review: [missing] }, 'f'.repeat(40))).toEqual({
      ok: false,
      reason: 'invalid-field-type',
    });
    expect(mapReviewReceiptsToFact({ outcome: 'found', verification: [], review: [review('code-review', NOW, 0, 42)] }, 'f'.repeat(40))).toEqual({
      ok: false,
      reason: 'invalid-field-type',
    });
    expect(mapReviewReceiptsToFact({ outcome: 'found', verification: [], review: [review('code-review', NOW, 0, 'passed')] }, 'f'.repeat(40))).toEqual({
      ok: false,
      reason: 'invalid-field-type',
    });
    // An entry before the last stored receipt is validated too.
    expect(mapReviewReceiptsToFact({
      outcome: 'found',
      verification: [],
      review: [review('brief-check', NOW, 0, 'passed'), review('code-review', NOW)],
    }, 'f'.repeat(40))).toEqual({
      ok: false,
      reason: 'invalid-field-type',
    });
    expect(mapReviewReceiptsToFact({
      outcome: 'found',
      verification: [],
      review: [withThrowingGetter(review('code-review', NOW) as Record<string, unknown>, 'result')],
    }, 'f'.repeat(40))).toEqual({
      ok: false,
      reason: 'invalid-shape',
    });
  });

  it('maps outcome none and an empty review list to a null fact', () => {
    expect(mapReviewReceiptsToFact({ outcome: 'none' }, 'f'.repeat(40))).toEqual({ ok: true, fact: null });
    expect(mapReviewReceiptsToFact({ outcome: 'found', verification: [], review: [] }, 'f'.repeat(40))).toEqual({
      ok: true,
      fact: null,
    });
  });

  it('skips an unavailable outcome, an unknown kind, bad findings and a throwing getter', () => {
    expect(mapReviewReceiptsToFact({ outcome: 'unavailable', reason: 'evidence-unreadable' }, 'f'.repeat(40)).ok).toBe(false);
    expect(
      mapReviewReceiptsToFact({
        outcome: 'found',
        verification: [],
        review: [review('post-merge', NOW)],
      }, 'f'.repeat(40)).ok,
    ).toBe(false);
    expect(
      mapReviewReceiptsToFact({
        outcome: 'found',
        verification: [],
        review: [{ kind: 'code-review', findings: { blocker: '1', major: 0, minor: 0, nit: 0 }, completedAtIso: NOW }],
      }, 'f'.repeat(40)).ok,
    ).toBe(false);
    expect(mapReviewReceiptsToFact(withThrowingGetter({ outcome: 'none' }, 'outcome'), 'f'.repeat(40)).ok).toBe(false);
    expect(mapReviewReceiptsToFact({ outcome: 'none' }, '').ok).toBe(false);
  });
});

describe('mapOwnerItemToFact, mapQuestionToFact and mapForgeObservationToFact', () => {
  const ITEM = {
    itemId: 'i1', projectId: 'p', kind: 'decision', subject: null,
    refs: [{ kind: 'pr', repository: 'r', number: 3 }], blocks: [{ kind: 'lane', ref: 'A1' }],
    createdAtIso: EARLIER, state: 'open',
  };
  const QUESTION = {
    questionId: 'q1', title: 't', state: 'answered', askedAtIso: EARLIER,
    blocks: [], answer: { shape: 'accept', hasOption: true, hasText: false },
  };
  const OBSERVATION = {
    projectId: 'p', repository: 'r', readAtIso: NOW, outcome: 'read',
    pullRequests: [{ number: 3, state: 'open', headSha: 'a'.repeat(40), title: null, mergedAtIso: null, closedAtIso: null, ciState: 'passed' }],
  };

  it('maps valid records to fresh copies', () => {
    const item = mapOwnerItemToFact(ITEM);
    expect(item).toEqual({ ok: true, fact: ITEM });
    expect(mapQuestionToFact(QUESTION)).toEqual({ ok: true, fact: QUESTION });
    expect(mapForgeObservationToFact(OBSERVATION)).toEqual({ ok: true, fact: OBSERVATION });
  });

  it('skips an invalid kind, state, instant, ref or block in an owner item', () => {
    for (const bad of [
      { ...ITEM, kind: 'nope' }, { ...ITEM, state: 'x' }, { ...ITEM, createdAtIso: 'yesterday' },
      { ...ITEM, refs: [{ kind: 'pr', repository: 'r', number: 0 }] }, { ...ITEM, blocks: [{ kind: 'x', ref: 'a' }] },
      { ...ITEM, refs: 'none' }, omit(ITEM, 'subject'), null, [],
    ]) {
      expect(mapOwnerItemToFact(bad).ok).toBe(false);
    }
  });

  it('skips an invalid question state, answer shape or non-boolean flag', () => {
    for (const bad of [
      { ...QUESTION, state: 'x' }, { ...QUESTION, askedAtIso: 1 },
      { ...QUESTION, answer: { shape: 'x', hasOption: true, hasText: false } },
      { ...QUESTION, answer: { shape: 'accept', hasOption: 1, hasText: false } }, omit(QUESTION, 'answer'),
    ]) {
      expect(mapQuestionToFact(bad).ok).toBe(false);
    }
  });

  it('skips a forge observation with an unknown outcome, bad repository, bad instant or bad pull request', () => {
    const pr = OBSERVATION.pullRequests[0]!;
    for (const bad of [
      { ...OBSERVATION, outcome: 'weird' }, { ...OBSERVATION, repository: '' }, { ...OBSERVATION, readAtIso: 'x' },
      { ...OBSERVATION, pullRequests: [{ ...pr, ciState: 'x' }] }, { ...OBSERVATION, pullRequests: [{ ...pr, number: -1 }] },
      { ...OBSERVATION, pullRequests: 'none' },
    ]) {
      expect(mapForgeObservationToFact(bad).ok).toBe(false);
    }
  });

  it('refuses negative review finding counts and an empty link lane id', () => {
    const base = { outcome: 'read', reviews: [{ kind: 'code-review', result: 'fail', completedAtIso: NOW, findings: { blocker: -1, major: 0, minor: 0, nit: 0 } }] };
    expect(mapReviewReceiptsToFact(base, 'a'.repeat(40)).ok).toBe(false);
    expect(mapPullRequestLinkToFact({ repository: 'r', number: 1, projectId: 'p', planId: null, laneId: '', linkedAtIso: NOW, headSha: 'a'.repeat(40) }).ok).toBe(false);
  });

  it('refuses a sparse string array, a missing conflict planId and negative brief bytes', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = ['a', , 'c'] as unknown as string[];
    expect(mapLanePlanToFact({ ...PLAN_RECORD, lanes: [{ ...PLAN_LANE, aliases: sparse }] }).ok).toBe(false);
    expect(mapLinkConflictToFact({
      repository: 'r', number: 1, recordedAtIso: NOW,
      linkedLane: { projectId: 'p', laneId: 'A1' }, refusedLane: { projectId: 'p', planId: null, laneId: 'w' },
    }).ok).toBe(false);
    expect(mapBriefReadToFact({
      version: 1, lane: { kind: 'plan', projectId: 'p', planId: 'x', laneId: 'A1' }, path: '.lane/b.md',
      outcome: 'read', sha256: null, bytes: -1, readAtIso: NOW,
    }).ok).toBe(false);
  });
});
