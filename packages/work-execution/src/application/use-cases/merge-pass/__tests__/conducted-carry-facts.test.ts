import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import type { ReceiptCarryEvidenceResult } from '../../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import { gatherConductedPremergeCarry } from '../conducted-carry-facts.js';
import type { HeadCiFailureDetails, CiFailureClass } from '../../../../application/ports/out/CiFailureDetailsPort.out-port.js';

const REVIEWED = '1'.repeat(40);
const H1 = '2'.repeat(40);
const H2 = '3'.repeat(40);
const H3 = '4'.repeat(40);
const H4 = '5'.repeat(40);
const MAIN_PARENT = '9'.repeat(40);
const TREE = '7'.repeat(40);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';
const PATHS = ['src/a.ts'];
const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000099';

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: '01JB0000000000000000000001',
    repository: { owner: 'o', repo: 'r' },
    repoDigest: '0123456789ab',
    pullRequest: 12,
    headOid: H1,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW,
    enqueuedBy: 'update',
    supersedes: '01JB0000000000000000000000',
    runId: RUN_ID,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  } as MergeQueueEntryRecord;
}

type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;

function clean(from: string, overrides: Partial<Evidence> = {}): Evidence {
  return {
    ok: true,
    newHeadParents: [from, MAIN_PARENT],
    secondParentOnBase: true,
    mainRangeBaseSha: MAIN_PARENT,
    automaticMergeTreeSha: TREE,
    newHeadTreeSha: TREE,
    prChangedPaths: PATHS,
    ...overrides,
  };
}

function premergeResult(head: string, reasonCode: string, outcome: 'completed' | 'refused' | 'overtaken' = 'completed', runId = RUN_ID) {
  return laneRunResultEntry(
    `01JB0000000000000000000${head.slice(0, 3)}`,
    runId,
    `${runId}/r0/premerge@${head.slice(0, 12)}`,
    outcome,
    reasonCode as never,
    NOW,
  );
}

interface RigOptions {
  readonly answers?: Record<string, ReceiptCarryEvidenceResult | 'throw'>;
  readonly ci?: 'passed' | 'failed' | 'pending' | 'unknown' | 'throw';
  readonly journal?: ReturnType<typeof premergeResult>[];
}

function rig(options: RigOptions = {}) {
  const evidenceCalls: Array<{ reviewedHeadSha: string; newHeadSha: string }> = [];
  const ciCalls: string[] = [];
  const journalCalls: string[] = [];
  const journal = options.journal ?? [];
  return {
    evidenceCalls,
    ciCalls,
    journalCalls,
    deps: {
      isProxy: types.isProxy,
      nowIso: () => NOW,
      receiptCarryEvidence: {
        async readCarryEvidence(request: { reviewedHeadSha: string; newHeadSha: string }) {
          evidenceCalls.push({ reviewedHeadSha: request.reviewedHeadSha, newHeadSha: request.newHeadSha });
          const answer = options.answers?.[`${request.reviewedHeadSha}>${request.newHeadSha}`] ?? options.answers?.[`*>${request.newHeadSha}`];
          if (answer === 'throw') {
            throw new Error('mirror exploded');
          }
          return answer ?? { ok: false as const, reason: 'refused' as const, code: 'no-mirror' as const };
        },
      },
      ciState: {
        async readHeadCiState(request: { headSha: string }) {
          ciCalls.push(request.headSha);
          if (options.ci === 'throw') {
            throw new Error('ci exploded');
          }
          return { headSha: request.headSha, state: options.ci ?? 'passed', reason: 'read' as const };
        },
      },
      journal: {
        async listForRun(runId: string) {
          journalCalls.push(runId);
          return runId === RUN_ID ? journal : [];
        },
      },
    },
  };
}


describe('gatherConductedPremergeCarry', () => {
  it('carries a clean base merge of the reviewed head', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const r = rig({
      answers: {
        [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
        [`${REVIEWED}>${H1}`]: clean(REVIEWED),
      },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    });
    const out = await gatherConductedPremergeCarry(r.deps, { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(out).toEqual({ fact: { status: 'eligible', receiptHeadOid: REVIEWED }, reason: null });
    expect(r.ciCalls).toEqual([H1]);
  });

  it('carries over two updates in a row, both clean', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const mid = entry({ entryId: '01JB0000000000000000000002', headOid: H1, supersedes: reviewed.entryId, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000003', headOid: H2, supersedes: mid.entryId });
    const r = rig({
      answers: {
        [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
        [`${REVIEWED}>${H2}`]: clean(H1),
        [`${REVIEWED}>${H1}`]: clean(REVIEWED),
        [`${H1}>${H2}`]: clean(H1),
      },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    });
    const out = await gatherConductedPremergeCarry(r.deps, { entry: current, repoRecords: [reviewed, mid, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.reason).toBeNull();
    expect(r.ciCalls).toEqual([H2]);
  });

  it('refuses a head with anything but the base merged in', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = {
      entry: current,
      repoRecords: [reviewed, current],
      mirrorDigest: '0123456789ab',
      deadlineIso: DEADLINE,
    };
    const selfEvidence = { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as const;

    const notMerge = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED, { newHeadParents: [REVIEWED] }) },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    }).deps, base);
    expect(notMerge).toEqual({ fact: { status: 'ineligible' }, reason: 'not-a-merge-commit' });

    const edited = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED, { newHeadTreeSha: '8'.repeat(40) }) },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    }).deps, base);
    expect(edited).toEqual({ fact: { status: 'ineligible' }, reason: 'conflict-resolved' });

    const otherPaths = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED, { prChangedPaths: ['src/a.ts', 'src/extra.ts'] }) },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    }).deps, base);
    expect(otherPaths).toEqual({ fact: { status: 'ineligible' }, reason: 'lane-authored-change' });

    const checksFailed = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED) },
      journal: [premergeResult(REVIEWED, 'premerge-success')],
      ci: 'failed',
    }).deps, base);
    expect(checksFailed).toEqual({ fact: { status: 'ineligible' }, reason: 'ci-red' });
  });

  it('waits while the checks run or the evidence is late', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const selfEvidence = { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as const;
    const journal = [premergeResult(REVIEWED, 'premerge-success')];

    const pending = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED) },
      journal,
      ci: 'pending',
    }).deps, base);
    expect(pending).toEqual({ fact: { status: 'unknown' }, reason: 'ci-not-ready' });

    const deadlinePassed = rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED) },
      journal,
    });
    const late = await gatherConductedPremergeCarry(deadlinePassed.deps, { ...base, deadlineIso: NOW });
    expect(late).toEqual({ fact: { status: 'unknown' }, reason: 'deadline' });
    expect(deadlinePassed.evidenceCalls.length).toBe(0);

    const cannotCompute = await gatherConductedPremergeCarry(rig({
      answers: { [`${REVIEWED}>${REVIEWED}`]: selfEvidence, [`${REVIEWED}>${H1}`]: clean(REVIEWED, { automaticMergeTreeSha: null }) },
      journal,
    }).deps, base);
    expect(cannotCompute).toEqual({ fact: { status: 'unknown' }, reason: 'unknown-evidence' });
  });

  it('waits when a read fails', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const journal = [premergeResult(REVIEWED, 'premerge-success')];

    const thrown = await gatherConductedPremergeCarry({
      isProxy: types.isProxy,
      nowIso: () => NOW,
      receiptCarryEvidence: { async readCarryEvidence() { return { ok: false as const, reason: 'refused' as const, code: 'no-mirror' as const }; } },
      ciState: { async readHeadCiState(request: { headSha: string }) { return { headSha: request.headSha, state: 'passed' as const, reason: 'read' as const }; } },
      journal: { async listForRun() { throw new Error('journal exploded'); } },
    }, base);
    expect(thrown).toEqual({ fact: { status: 'unknown' }, reason: null });

    const refused = await gatherConductedPremergeCarry(rig({
      answers: {
        [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
        [`${REVIEWED}>${H1}`]: { ok: false, reason: 'refused', code: 'no-mirror' },
      },
      journal,
    }).deps, base);
    expect(refused).toEqual({ fact: { status: 'unknown' }, reason: 'no-mirror' });
  });

  it('waits when no earlier head was reviewed', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const answers = {
      [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as ReceiptCarryEvidenceResult,
      [`${REVIEWED}>${H1}`]: clean(REVIEWED) as ReceiptCarryEvidenceResult,
    };

    const journal: ReturnType<typeof premergeResult>[] = [];
    const deps = {
      isProxy: types.isProxy,
      nowIso: () => NOW,
      receiptCarryEvidence: {
        async readCarryEvidence(request: { reviewedHeadSha: string; newHeadSha: string }) {
          const answer = answers[`${request.reviewedHeadSha}>${request.newHeadSha}`];
          return answer ?? { ok: false as const, reason: 'refused' as const, code: 'no-mirror' as const };
        },
      },
      ciState: { async readHeadCiState(request: { headSha: string }) { return { headSha: request.headSha, state: 'passed' as const, reason: 'read' as const }; } },
      journal: { async listForRun() { return journal; } },
    };

    const before = await gatherConductedPremergeCarry(deps, base);
    expect(before).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });

    journal.push(premergeResult(REVIEWED, 'premerge-success'));
    const after = await gatherConductedPremergeCarry(deps, base);
    expect(after).toEqual({ fact: { status: 'eligible', receiptHeadOid: REVIEWED }, reason: null });
  });

  it('follows only entries of the same run, pull request, tier and base', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const answers = {
      [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as ReceiptCarryEvidenceResult,
      [`${REVIEWED}>${H1}`]: clean(REVIEWED) as ReceiptCarryEvidenceResult,
    };
    const journal = [premergeResult(REVIEWED, 'premerge-success')];
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };

    const ok = await gatherConductedPremergeCarry(rig({ answers, journal }).deps, base);
    expect(ok.fact.status).toBe('eligible');

    for (const variant of [
      { ...reviewed, state: 'queued' as const },
      { ...reviewed, runId: OTHER_RUN_ID },
      { ...reviewed, pullRequest: 99 },
      { ...reviewed, repoDigest: 'deadbeefdead' },
      { ...reviewed, tier: 1 as const },
      { ...reviewed, version: 2, baseBranch: 'chain/other' } as unknown as MergeQueueEntryRecord,
    ]) {
      const out = await gatherConductedPremergeCarry(rig({ answers, journal }).deps, {
        ...base,
        repoRecords: [variant, current],
      });
      expect(out).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });
    }
  });

  it('takes only a head with a premerge success', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const answers = {
      [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as ReceiptCarryEvidenceResult,
      [`${REVIEWED}>${H1}`]: clean(REVIEWED) as ReceiptCarryEvidenceResult,
    };

    for (const reasonCode of ['premerge-failure', 'forge-refused', 'premerge-overtaken'] as const) {
      const outcome = reasonCode === 'premerge-overtaken' ? 'overtaken' : reasonCode === 'premerge-failure' ? 'completed' : 'refused';
      const out = await gatherConductedPremergeCarry(rig({
        answers,
        journal: [premergeResult(REVIEWED, reasonCode, outcome)],
      }).deps, base);
      expect(out).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });
    }

    const success = await gatherConductedPremergeCarry(rig({
      answers,
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    }).deps, base);
    expect(success.fact.status).toBe('eligible');
  });

  it('does not reach past a later head that was turned down', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const mid = entry({ entryId: '01JB0000000000000000000002', headOid: H2, supersedes: reviewed.entryId, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000003', headOid: H3, supersedes: mid.entryId });
    const answers = {
      [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS } as ReceiptCarryEvidenceResult,
      [`${REVIEWED}>${H3}`]: clean(H2) as ReceiptCarryEvidenceResult,
      [`${REVIEWED}>${H2}`]: clean(REVIEWED) as ReceiptCarryEvidenceResult,
      [`${H2}>${H3}`]: clean(H2) as ReceiptCarryEvidenceResult,
    };

    const ownHeadTurnedDown = await gatherConductedPremergeCarry(rig({
      answers,
      journal: [premergeResult(REVIEWED, 'premerge-success'), premergeResult(H3, 'premerge-failure', 'completed')],
    }).deps, { entry: current, repoRecords: [reviewed, mid, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(ownHeadTurnedDown).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });

    const laterHeadTurnedDown = await gatherConductedPremergeCarry(rig({
      answers,
      journal: [premergeResult(REVIEWED, 'premerge-success'), premergeResult(H2, 'forge-refused', 'refused')],
    }).deps, { entry: current, repoRecords: [reviewed, mid, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(laterHeadTurnedDown).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });
  });

  it('looks back over at most three entries', async () => {
    const p4 = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const p3 = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: p4.entryId, state: 'superseded' });
    const p2 = entry({ entryId: '01JB0000000000000000000002', headOid: H2, supersedes: p3.entryId, state: 'superseded' });
    const p1 = entry({ entryId: '01JB0000000000000000000003', headOid: H3, supersedes: p2.entryId, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000004', headOid: H4, supersedes: p1.entryId });

    const fourBack = await gatherConductedPremergeCarry(rig({
      journal: [premergeResult(REVIEWED, 'premerge-success')],
      answers: {
        [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
      },
    }).deps, { entry: current, repoRecords: [p4, p3, p2, p1, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(fourBack).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });

    // Same case but the reviewed head is three steps back (on p3 = H1): found.
    const threeBackJournal = [premergeResult(H1, 'premerge-success')];
    const threeBack = await gatherConductedPremergeCarry(rig({
      journal: threeBackJournal,
      answers: {
        [`${H1}>${H1}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
        [`${H1}>${H4}`]: clean(H3),
        [`${H1}>${H3}`]: clean(H2),
        [`${H1}>${H2}`]: clean(H1),
        [`${H2}>${H3}`]: clean(H2),
        [`${H3}>${H4}`]: clean(H3),
      },
    }).deps, { entry: current, repoRecords: [p4, p3, p2, p1, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
    expect(threeBack).toEqual({ fact: { status: 'eligible', receiptHeadOid: H1 }, reason: null });
  });

  it('does not carry a reviewed head that changes no path', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const noPaths = clean(REVIEWED, { prChangedPaths: [] });
    const journal = [premergeResult(REVIEWED, 'premerge-success')];

    const ok = rig({ answers: { [`${REVIEWED}>${REVIEWED}`]: clean(REVIEWED), [`${REVIEWED}>${H1}`]: clean(REVIEWED) }, journal });
    expect((await gatherConductedPremergeCarry(ok.deps, base)).fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });

    const r = rig({ answers: { [`${REVIEWED}>${REVIEWED}`]: noPaths, [`${REVIEWED}>${H1}`]: noPaths }, journal });
    expect(await gatherConductedPremergeCarry(r.deps, base)).toEqual({ fact: { status: 'unknown' }, reason: 'unknown-evidence' });
    expect(r.evidenceCalls).toEqual([{ reviewedHeadSha: REVIEWED, newHeadSha: REVIEWED }]);
    expect(r.ciCalls).toEqual([]);
  });

  it('does not carry when the read of the reviewed head throws', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const journal = [premergeResult(REVIEWED, 'premerge-success')];

    const ok = rig({ answers: { [`${REVIEWED}>${REVIEWED}`]: clean(REVIEWED), [`${REVIEWED}>${H1}`]: clean(REVIEWED) }, journal });
    expect((await gatherConductedPremergeCarry(ok.deps, base)).fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });

    const r = rig({ answers: { [`${REVIEWED}>${REVIEWED}`]: 'throw', [`${REVIEWED}>${H1}`]: clean(REVIEWED) }, journal });
    expect(await gatherConductedPremergeCarry(r.deps, base)).toEqual({ fact: { status: 'unknown' }, reason: 'unknown-evidence' });
    expect(r.evidenceCalls).toEqual([{ reviewedHeadSha: REVIEWED, newHeadSha: REVIEWED }]);
    expect(r.ciCalls).toEqual([]);
  });

  it('does not carry a head whose own premerge was refused', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const answers = { [`${REVIEWED}>${REVIEWED}`]: clean(REVIEWED), [`${REVIEWED}>${H1}`]: clean(REVIEWED) };

    const ok = rig({ answers, journal: [premergeResult(REVIEWED, 'premerge-success')] });
    expect((await gatherConductedPremergeCarry(ok.deps, base)).fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });

    const r = rig({
      answers,
      journal: [premergeResult(REVIEWED, 'premerge-success'), premergeResult(H1, 'forge-refused', 'refused')],
    });
    expect(await gatherConductedPremergeCarry(r.deps, base)).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });
    expect(r.evidenceCalls).toEqual([]);
    expect(r.ciCalls).toEqual([]);
  });

  it('answers deadline for a deadline that is no time', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const base = { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const answers = { [`${REVIEWED}>${REVIEWED}`]: clean(REVIEWED), [`${REVIEWED}>${H1}`]: clean(REVIEWED) };
    const journal = [premergeResult(REVIEWED, 'premerge-success')];

    const ok = rig({ answers, journal });
    expect((await gatherConductedPremergeCarry(ok.deps, base)).fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });

    const r = rig({ answers, journal });
    expect(await gatherConductedPremergeCarry(r.deps, { ...base, deadlineIso: 'not-a-time' })).toEqual({ fact: { status: 'unknown' }, reason: 'deadline' });
    expect(r.journalCalls).toEqual([]);
    expect(r.evidenceCalls).toEqual([]);
    expect(r.ciCalls).toEqual([]);
  });

  it('does not reach past a head in the middle whose premerge failed', async () => {
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const mid = entry({ entryId: '01JB0000000000000000000002', headOid: H1, supersedes: reviewed.entryId, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000003', headOid: H2, supersedes: mid.entryId });
    const base = { entry: current, repoRecords: [reviewed, mid, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE };
    const answers = {
      [`${REVIEWED}>${REVIEWED}`]: clean(REVIEWED),
      [`${REVIEWED}>${H2}`]: clean(H1),
      [`${REVIEWED}>${H1}`]: clean(REVIEWED),
      [`${H1}>${H2}`]: clean(H1),
    };
    const success = [premergeResult(REVIEWED, 'premerge-success')];

    const ok = rig({ answers, journal: success });
    expect(await gatherConductedPremergeCarry(ok.deps, base)).toEqual({ fact: { status: 'eligible', receiptHeadOid: REVIEWED }, reason: null });

    const r = rig({ answers, journal: [...success, premergeResult(H1, 'premerge-failure', 'completed')] });
    expect(await gatherConductedPremergeCarry(r.deps, base)).toEqual({ fact: { status: 'unknown' }, reason: 'no-reviewed-head' });
    expect(r.evidenceCalls).toEqual([]);
    expect(r.ciCalls).toEqual([]);
  });
});

describe('reads a red quality check by the shared rule', () => {
  type QualityFailureFacts = {
    readonly headSha?: unknown;
    readonly failureClass?: unknown;
    readonly qualityOnChangedLines?: unknown;
    readonly qualityCheckRequired?: unknown;
    readonly mustPassPassed?: unknown;
  };

  function mockFailureDetails(details: QualityFailureFacts): {
    ciFailureDetails: { readHeadCiFailureDetails: (req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }) => Promise<HeadCiFailureDetails> };
    readCiRule: () => Promise<{ mustPass: string[] }>;
    attestAllowOldQualityFindings: boolean;
  } {
    return {
      ciFailureDetails: {
        async readHeadCiFailureDetails(_req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }): Promise<HeadCiFailureDetails> {
          return {
            headSha: H1,
            failureClass: (details.failureClass ?? 'quality-only') as CiFailureClass,
            qualityCheckRequired: (details.qualityCheckRequired ?? false) as boolean,
            qualityOnChangedLines: (details.qualityOnChangedLines ?? 'none') as HeadCiFailureDetails['qualityOnChangedLines'],
            mustPassPassed: (details.mustPassPassed ?? true) as boolean,
            issues: [],
            failedChecks: [],
          };
        },
      },
      readCiRule: async () => ({ mustPass: ['gate'] }),
      attestAllowOldQualityFindings: true,
    };
  }

  function mockFailureDetailsWithSetting(setting: boolean | 'absent', overrides: Partial<QualityFailureFacts> = {}): {
    ciFailureDetails: { readHeadCiFailureDetails: (req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }) => Promise<HeadCiFailureDetails> };
    readCiRule: () => Promise<{ mustPass: string[] }>;
    attestAllowOldQualityFindings: boolean | 'absent';
  } {
    return {
      ciFailureDetails: {
        async readHeadCiFailureDetails(_req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }): Promise<HeadCiFailureDetails> {
          return {
            headSha: H1,
            failureClass: (overrides.failureClass ?? 'quality-only') as CiFailureClass,
            qualityCheckRequired: (overrides.qualityCheckRequired ?? false) as boolean,
            qualityOnChangedLines: (overrides.qualityOnChangedLines ?? 'none') as HeadCiFailureDetails['qualityOnChangedLines'],
            mustPassPassed: (overrides.mustPassPassed ?? true) as boolean,
            issues: [],
            failedChecks: [],
          };
        },
      },
      readCiRule: async () => ({ mustPass: ['gate'] }),
      attestAllowOldQualityFindings: setting,
    };
  }

  function mockFailureDetailsError(_overrides: Partial<QualityFailureFacts> = {}): {
    ciFailureDetails: { readHeadCiFailureDetails: (req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }) => Promise<HeadCiFailureDetails> };
    readCiRule: () => Promise<{ mustPass: string[] }>;
    attestAllowOldQualityFindings: boolean;
  } {
    return {
      ciFailureDetails: {
        async readHeadCiFailureDetails(_req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }): Promise<HeadCiFailureDetails> {
          throw new Error('details down');
        },
      },
      readCiRule: async () => ({ mustPass: ['gate'] }),
      attestAllowOldQualityFindings: true,
    };
  }

  const runWithMock = async (carryQuality: ReturnType<typeof mockFailureDetails> | ReturnType<typeof mockFailureDetailsWithSetting> | ReturnType<typeof mockFailureDetailsError>) => {
    const r = rig({
      answers: {
        [`${REVIEWED}>${REVIEWED}`]: { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS },
        [`${REVIEWED}>${H1}`]: clean(REVIEWED),
      },
      ci: 'failed',
      journal: [premergeResult(REVIEWED, 'premerge-success')],
    });
    const reviewed = entry({ entryId: '01JB0000000000000000000000', headOid: REVIEWED, enqueuedBy: 'conductor', supersedes: null, state: 'superseded' });
    const current = entry({ entryId: '01JB0000000000000000000001', headOid: H1, supersedes: reviewed.entryId });
    const deps = {
      ...r.deps,
      carryQuality,
      receiptCarryEvidence: r.deps.receiptCarryEvidence,
    };
    return gatherConductedPremergeCarry(deps, { entry: current, repoRecords: [reviewed, current], mirrorDigest: '0123456789ab', deadlineIso: DEADLINE });
  };

  const cases: Array<[string, ReturnType<typeof mockFailureDetails> | ReturnType<typeof mockFailureDetailsWithSetting> | ReturnType<typeof mockFailureDetailsError>, 'eligible' | 'ineligible' | 'unknown', string | undefined]> = [
    ['carries past an old finding with the setting on', mockFailureDetails({}), 'eligible', undefined],
    ['parks the same head with the setting off', mockFailureDetailsWithSetting(false), 'ineligible', 'ci-red'],
    ['parks a finding on a changed line', mockFailureDetailsWithSetting(true, { qualityOnChangedLines: 'some' }), 'ineligible', 'ci-red'],
    ['waits when the lines cannot be read', mockFailureDetailsError(), 'unknown', 'ci-error'],
  ];

  it.each(cases)('%s', async (name, carryQuality, expectedStatus, expectedReason) => {
    const out = await runWithMock(carryQuality);
    expect(out.fact.status).toBe(expectedStatus);
    if (expectedReason !== undefined) {
      expect(out.reason).toBe(expectedReason);
    } else {
      expect(out.reason).toBeNull();
    }
  });
});
