import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { LandAdoptionRecord } from '../../../../domain/land-adoption.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import type { LandAdoptionReadResult } from '../../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type {
  ReceiptCarryEvidenceRequest,
  ReceiptCarryEvidenceResult,
} from '../../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import { gatherAdoptedPremergeCarry, type AdoptedCarryDependencies } from '../premerge-carry-facts.js';

const REVIEWED = '1'.repeat(40);
const H1 = '2'.repeat(40);
const H2 = '3'.repeat(40);
const H3 = '4'.repeat(40);
const H4 = '5'.repeat(40);
const MAIN_PARENT = '9'.repeat(40);
const TREE = '7'.repeat(40);
const KEY_DIGEST = 'b'.repeat(64);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';
const PATHS = ['src/a.ts'];

function adoption(overrides: Record<string, unknown> = {}): LandAdoptionRecord {
  return {
    schemaVersion: 1, repositoryDigest: KEY_DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2,
    reviewedHeadOid: REVIEWED, receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x',
    reviewedPaths: PATHS, ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T09:00:00.000Z', status: 'adopted',
    ...overrides,
  } as unknown as LandAdoptionRecord;
}

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: '01JB0000000000000000000001', repository: { owner: 'o', repo: 'r' },
    repoDigest: '0123456789ab', pullRequest: 12, headOid: H1, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: NOW, enqueuedBy: 'update', supersedes: null, runId: null, attemptId: null, workOrderId: null, tier: 2,
    verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
    mergeCommitOid: null, mergedAtIso: null, revision: 1, ...overrides,
  } as MergeQueueEntryRecord;
}

type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;

/** A clean base merge: parents [from, mainParent], tree equal, paths equal to the reviewed paths. */
function clean(from: string, overrides: Partial<Evidence> = {}): Evidence {
  return {
    ok: true, newHeadParents: [from, MAIN_PARENT], secondParentOnBase: true, mainRangeBaseSha: MAIN_PARENT,
    automaticMergeTreeSha: TREE, newHeadTreeSha: TREE, prChangedPaths: PATHS, ...overrides,
  };
}

interface Rig {
  readonly deps: AdoptedCarryDependencies;
  readonly evidenceCalls: ReceiptCarryEvidenceRequest[];
  readonly ciCalls: string[];
  repositoryCalls: number;
}

/** `answers` maps `<reviewed>><new>` (or `*><new>` for any reviewed) to an evidence answer. */
function rig(options: {
  readonly stored?: LandAdoptionReadResult;
  readonly answers?: Record<string, ReceiptCarryEvidenceResult | 'throw'>;
  readonly ci?: 'passed' | 'failed' | 'pending' | 'unknown' | 'throw';
  readonly omit?: ReadonlyArray<'repo' | 'evidence' | 'digest'>;
} = {}): Rig {
  const evidenceCalls: ReceiptCarryEvidenceRequest[] = [];
  const ciCalls: string[] = [];
  const state: Rig = {
    evidenceCalls, ciCalls, repositoryCalls: 0,
    deps: {
      isProxy: types.isProxy,
      nowIso: () => NOW,
      landAdoptionRepository: options.omit?.includes('repo') ? undefined : {
        async read() {
          state.repositoryCalls += 1;
          return options.stored ?? { status: 'ok', record: adoption() };
        },
      },
      receiptCarryEvidence: options.omit?.includes('evidence') ? undefined : {
        async readCarryEvidence(request) {
          evidenceCalls.push(request);
          const answer = options.answers?.[`${request.reviewedHeadSha}>${request.newHeadSha}`] ?? options.answers?.[`*>${request.newHeadSha}`];
          if (answer === 'throw') {
            throw new Error('mirror exploded');
          }
          return answer ?? { ok: false, reason: 'refused', code: 'no-mirror' };
        },
      },
      ciState: {
        async readHeadCiState(request) {
          ciCalls.push(request.headSha);
          if (options.ci === 'throw') {
            throw new Error('ci exploded');
          }
          return { headSha: request.headSha, state: options.ci ?? 'passed', reason: 'read' };
        },
      },
      adoptionRepositoryDigest: options.omit?.includes('digest') ? undefined : () => KEY_DIGEST,
    },
  };
  return state;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    entry: entry(), repository: { owner: 'o', repo: 'r' }, mirrorDigest: '0123456789ab',
    landAdoption: 'shadow' as const, deadlineIso: DEADLINE, ...overrides,
  };
}

const ONE_LINK = { [`${REVIEWED}>${H1}`]: clean(REVIEWED) };

describe('gatherAdoptedPremergeCarry', () => {
  it('is unknown with no port call for a conducted entry', async () => {
    const r = rig({ answers: ONE_LINK });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ runId: 'run-01JB0000000000000000000000' }) }));
    expect(out.fact).toEqual({ status: 'unknown' });
    expect(r.repositoryCalls + r.evidenceCalls.length + r.ciCalls.length).toBe(0);
  });

  it('is unknown with no port call when landAdoption is off or absent', async () => {
    for (const mode of ['off', undefined]) {
      const r = rig({ answers: ONE_LINK });
      const out = await gatherAdoptedPremergeCarry(r.deps, request({ landAdoption: mode }));
      expect(out.fact).toEqual({ status: 'unknown' });
      expect(r.repositoryCalls + r.evidenceCalls.length + r.ciCalls.length).toBe(0);
    }
  });

  it('is unknown when an unadopted entry (runId null, no record) is imported', async () => {
    for (const stored of [{ status: 'missing' }, { status: 'unreadable' }, { status: 'unknown-version' }] as const) {
      const r = rig({ stored, answers: ONE_LINK });
      const out = await gatherAdoptedPremergeCarry(r.deps, request());
      expect(out.fact).toEqual({ status: 'unknown' });
      expect(out.adopted).toBe(false);
      expect(r.evidenceCalls.length).toBe(0);
    }
  });

  it('is unknown when a port is unbound', async () => {
    for (const omit of ['repo', 'evidence', 'digest'] as const) {
      const out = await gatherAdoptedPremergeCarry(rig({ omit: [omit], answers: ONE_LINK }).deps, request());
      expect(out.fact).toEqual({ status: 'unknown' });
    }
  });

  it('is unknown when the stored record is hostile or for another pull request', async () => {
    const hostile = rig({ stored: { status: 'ok', record: { ...adoption(), extra: 1 } as unknown as LandAdoptionRecord } });
    expect((await gatherAdoptedPremergeCarry(hostile.deps, request())).fact.status).toBe('unknown');
    const other = rig({ stored: { status: 'ok', record: adoption({ pullRequest: 99 }) } });
    expect((await gatherAdoptedPremergeCarry(other.deps, request())).fact.status).toBe('unknown');
    expect(other.evidenceCalls.length).toBe(0);
  });

  it('is ineligible for a review-stale record and unknown for another base or a missing receipt', async () => {
    const stale = adoption({ status: 'review-stale', reReviewKind: 'fable-pass' });
    const out = await gatherAdoptedPremergeCarry(rig({ stored: { status: 'ok', record: stale } }).deps, request());
    expect(out).toMatchObject({ fact: { status: 'ineligible' }, reason: 'review-stale', adopted: true });
    const base = rig({ stored: { status: 'ok', record: adoption({ baseBranch: 'chain/x' }) } });
    expect((await gatherAdoptedPremergeCarry(base.deps, request())).fact.status).toBe('unknown');
    const noReceipt = adoption({ tier: 1, receiptDigest: null, receiptKind: null, receiptModelFamily: null });
    const none = rig({ stored: { status: 'ok', record: noReceipt } });
    expect((await gatherAdoptedPremergeCarry(none.deps, request())).fact.status).toBe('unknown');
  });

  it('is eligible with no evidence read when the head is the reviewed head', async () => {
    const r = rig();
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: REVIEWED }) }));
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.reason).toBe('head-unchanged');
    expect(r.evidenceCalls.length).toBe(0);
  });

  it('is eligible for one clean base merge, with CI read at the final head only', async () => {
    const r = rig({ answers: ONE_LINK });
    const out = await gatherAdoptedPremergeCarry(r.deps, request());
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.chainHeads).toEqual([REVIEWED, H1]);
    expect(r.ciCalls).toEqual([H1]);
  });

  it('is eligible for a three-link chain, reads CI only at the final head, and stays within five evidence reads', async () => {
    const answers = {
      [`${REVIEWED}>${H3}`]: clean(H2),
      [`*>${H3}`]: clean(H2),
      [`*>${H2}`]: clean(H1),
      [`${REVIEWED}>${H1}`]: clean(REVIEWED),
    };
    const r = rig({ answers });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: H3 }) }));
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.chainHeads).toEqual([REVIEWED, H1, H2, H3]);
    expect(r.ciCalls).toEqual([H3]);
    expect(r.evidenceCalls.length).toBeLessThanOrEqual(5);
  });

  it('is ineligible for a chain of four links', async () => {
    const answers = { [`*>${H4}`]: clean(H3), [`*>${H3}`]: clean(H2), [`*>${H2}`]: clean(H1) };
    const r = rig({ answers });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: H4 }) }));
    expect(out).toMatchObject({ fact: { status: 'ineligible' }, reason: 'chain-too-long' });
    expect(r.ciCalls.length).toBe(0);
  });

  it.each([
    ['not-a-merge-commit', clean(REVIEWED, { newHeadParents: [REVIEWED] }), 'ineligible'],
    ['second-parent-not-on-base', clean(REVIEWED, { secondParentOnBase: false }), 'unknown'],
    ['conflict-resolved', clean(REVIEWED, { newHeadTreeSha: '8'.repeat(40) }), 'ineligible'],
    ['lane-authored-change', clean(REVIEWED, { prChangedPaths: ['src/a.ts', 'src/b.ts'] }), 'ineligible'],
    ['too-many-paths', clean(REVIEWED, { prChangedPaths: Array.from({ length: 5001 }, (_, i) => `f${i}`) }), 'ineligible'],
    ['unknown-evidence', clean(REVIEWED, { secondParentOnBase: null }), 'unknown'],
    ['unknown-evidence', clean(REVIEWED, { automaticMergeTreeSha: null }), 'unknown'],
    ['unknown-evidence', clean(REVIEWED, { prChangedPaths: null }), 'unknown'],
  ] as const)('maps the %s refusal to %s', async (reason, evidence, kind) => {
    const out = await gatherAdoptedPremergeCarry(rig({ answers: { [`${REVIEWED}>${H1}`]: evidence } }).deps, request());
    expect(out.reason).toBe(reason);
    expect(out.fact.status).toBe(kind);
  });

  it('passes through only the four known port refusal codes: a missing, non-string or unlisted code is an unreadable answer (unknown)', async () => {
    for (const bad of [undefined, 7, null, {}, 'surprise', 'conflict-resolved', 'ci-red', 'not-a-merge-commit']) {
      const answers = { [`*>${H1}`]: { ok: false, reason: 'refused', code: bad } as unknown as ReceiptCarryEvidenceResult };
      const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'evidence-error' });
    }
    const missing = { [`*>${H1}`]: { ok: false, reason: 'refused' } as unknown as ReceiptCarryEvidenceResult };
    expect((await gatherAdoptedPremergeCarry(rig({ answers: missing }).deps, request())).fact.status).toBe('unknown');
  });

  it('keeps a first parent that is not the reviewed head as ineligible once the walk ends', async () => {
    const answers = { [`*>${H1}`]: clean(H2), [`*>${H2}`]: clean(H2) };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
    expect(out.fact.status).toBe('ineligible');
  });

  it('maps port refusals, a throwing port and unreadable parents to unknown', async () => {
    for (const code of ['bad-digest', 'bad-sha', 'bad-base', 'no-mirror'] as const) {
      const answers = { [`*>${H1}`]: { ok: false, reason: 'refused', code } as const };
      const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: code });
    }
    expect((await gatherAdoptedPremergeCarry(rig({ answers: { [`*>${H1}`]: 'throw' } }).deps, request())).fact.status).toBe('unknown');
    const nullParents = { [`*>${H1}`]: clean(REVIEWED, { newHeadParents: null }) };
    expect((await gatherAdoptedPremergeCarry(rig({ answers: nullParents }).deps, request())).fact.status).toBe('unknown');
  });

  it('treats a base ref that lacks the second parent as unknown, never a definitive refusal, at any link', async () => {
    const answers = {
      [`*>${H2}`]: clean(H1),
      [`*>${H1}`]: clean(REVIEWED, { secondParentOnBase: false }),
    };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request({ entry: entry({ headOid: H2 }) }));
    expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'second-parent-not-on-base' });
  });

  it('never carries from a stale mirror that cannot say whether the second parent is on the base', async () => {
    const answers = { [`${REVIEWED}>${H1}`]: clean(REVIEWED, { secondParentOnBase: null, mainRangeBaseSha: null }) };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
    expect(out.fact.status).toBe('unknown');
  });

  it('maps CI red to ineligible and pending, unknown or a throwing CI port to unknown', async () => {
    expect((await gatherAdoptedPremergeCarry(rig({ answers: ONE_LINK, ci: 'failed' }).deps, request())).fact.status).toBe('ineligible');
    for (const ci of ['pending', 'unknown', 'throw'] as const) {
      const out = await gatherAdoptedPremergeCarry(rig({ answers: ONE_LINK, ci }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'ci-not-ready' });
    }
  });

  it('is unknown when the pass deadline has passed and never throws on a hostile entry', async () => {
    const r = rig({ answers: ONE_LINK });
    expect((await gatherAdoptedPremergeCarry(r.deps, request({ deadlineIso: NOW }))).fact.status).toBe('unknown');
    expect(r.evidenceCalls.length).toBe(0);
    const hostile = new Proxy({}, { get() { throw new Error('trap'); } });
    expect((await gatherAdoptedPremergeCarry(rig().deps, request({ entry: hostile }))).fact.status).toBe('unknown');
  });
});
