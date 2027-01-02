import { types } from 'node:util';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest, RunMergePassResult } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ForgeMergeReadPort, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { ForgeReadPort } from '../../ports/out/ForgeReadPort.out-port.js';
import type { LandAdoptionReadResult } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { LandAdoptionRecord } from '../../../domain/land-adoption.js';
import type { MergeForgeActionBase, MergeForgeActionRequest, MergeForgeActionResult } from '../../ports/out/MergeForgeActionPort.out-port.js';
import type { ReceiptCarryEvidenceResult } from '../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import type { MergeOwnerRecordRead } from '../../../domain/merge-owner.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { buildReadyEntry, buildSupersession } from '../../../domain/merge-pass-transitions.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { FenceToken } from '../../../domain/fence-token.js';
import type { LaneRunJournalAppendResult } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { MergeQueueRepositoryAdapter, mergeQueueRepositoryDigest } from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';

const REPOSITORY = { owner: 'fleet', repo: 'v2' } as const;
const DIGEST = mergeQueueRepositoryDigest(REPOSITORY);
const KEY_DIGEST = createHash('sha256').update('fleet/v2').digest('hex');
const POLICY = 'rev-1';
const POSTER = 'premerge-bot';
const PR = 7;
const REVIEWED = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const ORDINARY = '3'.repeat(40);
const MAIN_PARENT = '9'.repeat(40);
const TREE = '7'.repeat(40);
const PATHS = ['src/a.ts'];
const RUN_ID = 'run-01JB0000000000000000000000';
const BASE_MS = Date.now() + 14 * 24 * 60 * 60 * 1000;
const NOW = new Date(BASE_MS).toISOString();
const deadlineAt = (ms: number): string => new Date(ms + 10 * 60_000).toISOString();
const minutesAgo = (minutes: number): string => new Date(BASE_MS - minutes * 60_000).toISOString();
const ulid = (ordinal: number): string => `01JB${String(ordinal).padStart(22, '0')}`;
const LIVE_ADOPTION: LandAdoptionRecord = {
  schemaVersion: 1, repositoryDigest: KEY_DIGEST, pullRequest: PR, baseBranch: 'main', tier: 2, reviewedHeadOid: REVIEWED,
  receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: PATHS,
  ownerOk: [], adopter: 'orchestrator', adoptedAtIso: NOW, status: 'adopted', mode: 'live',
};
type EvidenceRequest = { readonly reviewedHeadSha: string; readonly newHeadSha: string; readonly repositoryDigest: string };
type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;
const cleanEvidence = (from: string): Evidence =>
  ({ ok: true, newHeadParents: [from, MAIN_PARENT], secondParentOnBase: true, mainRangeBaseSha: MAIN_PARENT, automaticMergeTreeSha: TREE, newHeadTreeSha: TREE, prChangedPaths: PATHS });
const ordinaryEvidence = (): Evidence =>
  ({ ok: true, newHeadParents: [ORDINARY], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS });
const unknownEvidence = (): ReceiptCarryEvidenceResult => ({ ok: false, reason: 'refused', code: 'no-mirror' });

function defaultEvidence(request: EvidenceRequest): ReceiptCarryEvidenceResult {
  if (request.reviewedHeadSha === REVIEWED && request.newHeadSha === REVIEWED) {
    return { ok: true, newHeadParents: [MAIN_PARENT], secondParentOnBase: null, mainRangeBaseSha: null, automaticMergeTreeSha: null, newHeadTreeSha: TREE, prChangedPaths: PATHS };
  }
  if (request.reviewedHeadSha === REVIEWED && request.newHeadSha === HEAD) return cleanEvidence(REVIEWED);
  return unknownEvidence();
}

/**
 * Mirrors the real journal adapter's `this`-dependent `listForRun` while
 * omitting `listAll`, so the pass reads the journal directly instead of through
 * its scoped snapshot wrapper. A detached `listForRun` throws here as it does
 * on the real adapter.
 */
class ThisDependentJournal {
  private readonly inner = new LaneRunJournalAdapter();
  async append(
    entry: LaneRunJournalEntryRecord,
    fence?: FenceToken,
  ): Promise<LaneRunJournalAppendResult> {
    return this.inner.append(entry, fence);
  }
  listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.inner.listForKey(key);
  }
  listForKeyPrefix(prefix: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.inner.listForKeyPrefix(prefix);
  }
  listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.inner.listForRun(runId);
  }
}

interface RigOptions {
  readonly tier?: 0 | 1 | 2; readonly policy?: Record<string, unknown>; readonly noConductedCarry?: boolean;
  readonly evidence?: (request: EvidenceRequest) => ReceiptCarryEvidenceResult;
  readonly updateIntentAtIso?: string | null; readonly updateIntentRetry?: number; readonly olderBaseIntentAtIso?: string | null;
  readonly noPredecessor?: boolean; readonly cutoverStates?: readonly MergeOwnerRecordRead[];
  readonly adoptionAnswer?: (query: { readonly repositoryDigest: string; readonly pullRequest: number }) => LandAdoptionReadResult;
}

function rig(options: RigOptions = {}) {
  const queue = new MergeQueueRepositoryAdapter();
  const journal = new ThisDependentJournal();
  const clock = { ms: BASE_MS };
  let ordinal = 1;
  const mintId = (): string => ulid(ordinal++);
  const writes: Array<MergeForgeActionBase & { readonly kind?: string }> = [];
  const evidenceCalls: EvidenceRequest[] = [];
  const cutoverCalls: number[] = [];
  const adoptionCalls: unknown[] = [];
  const a = {
    evidence: options.evidence ?? defaultEvidence,
    adoption: options.adoptionAnswer ?? ((): LandAdoptionReadResult => ({ status: 'missing' })),
    cutover: options.cutoverStates ?? [{ status: 'ok', record: { state: 'switched', revision: 3 } }],
    forge: ((request: MergeForgeActionBase & { readonly kind?: string }): MergeForgeActionResult => ({ outcome: 'executed', headSha: request.expectedHeadSha })),
    forgeGuard: null as null | (() => void),
    statusPresent: false,
  };
  const forgeRead: ForgeMergeReadPort = {
    isConfigured: () => true,
    readForgeMerge: async (): Promise<ReadForgeMergeResult> => ({
      outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', baseRef: 'main', mergedAtIso: null, mergeCommitOid: null, unresolvedThreads: 0,
      contexts: [
        { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null },
        ...(a.statusPresent ? [{ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER }] : []),
      ],
    }),
  };
  const forgePrRead: Pick<ForgeReadPort, 'readPullRequest'> = {
    readPullRequest: async () => ({ outcome: 'found', pullRequest: {
      number: PR, state: 'open', mergeState: 'clean', headSha: HEAD, headRef: 'feature/branch', baseRef: 'main',
      isCrossRepository: false, headRepositoryOwner: REPOSITORY.owner, mergedAtIso: null, closedAtIso: null, mergeCommitSha: null,
    } }),
  };
  type PassLiveActions = NonNullable<RunMergePassDependencies['liveActions']>;
  const liveActions: PassLiveActions = {
    journal, forgeRead, forgePrRead, mintId: () => mintId(), shellStop: { read: async () => ({ status: 'stopped', revision: 3 }) },
    identityConfigured: () => true,
    mergeGrant: { issueMergeGrant: async () => ({ outcome: 'issued', requestId: 'request-1', grantId: 'grant-1', decisionRevision: `policy:merge@${POLICY}`, cancelledGrantIds: [] }) },
    forgeAction: {
      isConfigured: () => true, readMergeBranchHead: async () => ({ outcome: 'not-found' }),
      async performMergeForgeAction(request: MergeForgeActionRequest) {
        const base = request as MergeForgeActionBase & { readonly kind?: string };
        writes.push(base);
        if (a.forgeGuard !== null) a.forgeGuard();
        if (base.kind === 'post-status') a.statusPresent = true;
        return a.forge(base);
      },
    },
    readCutoverRecord: async () => {
      const index = cutoverCalls.length;
      cutoverCalls.push(index);
      return a.cutover[Math.min(index, a.cutover.length - 1)] as MergeOwnerRecordRead;
    },
    adoptions: {
      store: { async read(query) { adoptionCalls.push(query); return a.adoption(query); } },
      repositoryDigest: (slug) => createHash('sha256').update(slug).digest('hex'),
    },
  };
  const deps: RunMergePassDependencies = {
    isProxy: types.isProxy, queue, queueWriter: queue, journal, forgeRead, newUlid: mintId, liveActions,
    notifier: { async notifyMergeEvent() { return { outcome: 'notified' }; } },
    verification: { readVerification: async () => ({ outcome: 'unknown', reasonCode: 'no-receipt' }), runVerification: async () => ({ outcome: 'unknown', reasonCode: 'no-receipt' }) },
    halt: { read: async () => ({ state: 'clear', record: null }) },
    nowIso: () => new Date(clock.ms).toISOString(),
    conductedCarry: options.noConductedCarry === true ? undefined : {
      receiptCarryEvidence: { async readCarryEvidence(request: EvidenceRequest) { evidenceCalls.push(request); return a.evidence(request); } },
      ciState: { async readHeadCiState(request: { headSha: string }) { return { headSha: request.headSha, state: 'passed', reason: 'read' as const }; } },
    },
  };
  const policy = Object.fromEntries(Object.entries({
    policyRevision: POLICY, shadow: options.policy?.shadow ?? false, unattended: true, updateBranch: false,
    premergePosterLogin: POSTER, macosProcedure: null, veto: { mode: 'off' }, ...options.policy,
  }).filter(([, value]) => value !== undefined));
  const request: RunMergePassRequest = {
    repository: REPOSITORY, repoDigest: DIGEST, projectId: 'proj-1', policy: policy as unknown as MergeRepoPolicy, deadlineIso: deadlineAt(clock.ms),
  };
  const seedIntent = async (key: string, atIso: string): Promise<void> => {
    const appended = await journal.append(laneRunIntentEntry(mintId(), RUN_ID, key, null, atIso));
    expect(appended.outcome).toBe('appended');
  };
  const seedUpdateIntents = async (prefix: string): Promise<void> => {
    if (options.updateIntentAtIso !== null) {
      const at = options.updateIntentAtIso ?? minutesAgo(1);
      await seedIntent(`${prefix}/update-branch${options.updateIntentRetry === 0 ? '' : `/r${options.updateIntentRetry ?? 1}`}`, at);
    }
    if (options.olderBaseIntentAtIso !== null) {
      await seedIntent(`${prefix}/update-branch`, options.olderBaseIntentAtIso ?? minutesAgo(180));
    }
  };
  const useCase = new RunMergePassUseCase(deps);
  return {
    a, clock, cutoverCalls, adoptionCalls, evidenceCalls, journal, queue, request, writes, mintId, seedIntent, useCase,
    pass: (): Promise<RunMergePassResult> => useCase.runMergePass({ ...request, deadlineIso: deadlineAt(clock.ms) }),
    async seed(enqueuedAtIso = NOW): Promise<{ readonly predecessor: MergeQueueEntryRecord; readonly successor: MergeQueueEntryRecord }> {
      const enqueued = await queue.enqueueMergeEntry({
        repository: REPOSITORY, pullRequest: PR, headOid: REVIEWED, tier: options.tier ?? 2, enqueuedBy: 'conductor', runId: RUN_ID,
        entryId: mintId(), successorEntryId: mintId(), enqueuedAtIso, deadlineIso: deadlineAt(clock.ms),
      });
      expect(enqueued.outcome).toBe('created'); if (enqueued.outcome !== 'created') throw new Error('enqueue');
      const superseded = buildSupersession(enqueued.record, HEAD, mintId());
      expect(superseded.ok).toBe(true); if (!superseded.ok) throw new Error('supersession');
      const transition = await queue.applyMergeTransition({
        entryId: enqueued.record.entryId, expectedRevision: enqueued.record.revision,
        next: superseded.predecessor, successor: superseded.successor, deadlineIso: deadlineAt(clock.ms),
      });
      expect(transition.outcome).toBe('applied'); if (transition.outcome !== 'applied' || transition.successor === null) throw new Error('transition');
      const ready = buildReadyEntry(transition.successor, {
        verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: POLICY, premergeReceiptHeadOid: null,
      });
      expect(ready.ok).toBe(true); if (!ready.ok) throw new Error('ready');
      const applied = await queue.applyMergeTransition({
        entryId: transition.successor.entryId, expectedRevision: transition.successor.revision,
        next: ready.record, successor: null, deadlineIso: deadlineAt(clock.ms),
      });
      expect(applied.outcome).toBe('applied'); if (applied.outcome !== 'applied') throw new Error('ready write');
      const reviewKey = `${RUN_ID}/r0/premerge@${REVIEWED.slice(0, 12)}`;
      await seedIntent(reviewKey, minutesAgo(120));
      const reviewResult = await journal.append(laneRunResultEntry(mintId(), RUN_ID, reviewKey, 'completed', 'premerge-success', minutesAgo(120)));
      expect(reviewResult.outcome).toBe('appended');
      if (!options.noPredecessor) await seedUpdateIntents(`merge/${DIGEST}/${PR}/${REVIEWED.slice(0, 12)}`);
      return { predecessor: transition.record, successor: applied.record };
    },
    stored: async (entryId: string): Promise<MergeQueueEntryRecord | undefined> =>
      (await queue.listMergeEntries({ deadlineIso: deadlineAt(clock.ms) })).find((row) => row.entryId === entryId),
    postStatusCalls: (): number => writes.filter((write) => write.kind === 'post-status').length,
  };
}

describe('RunMergePassUseCase conducted carry', () => {
  it('posts premerge again after a clean update, for every tier', async () => {
    for (const tier of [0, 1, 2] as const) {
      const r = rig({ tier });
      const { successor } = await r.seed();
      const first = await r.pass();
      expect(first.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
      expect(r.postStatusCalls()).toBe(1);
      expect(r.writes.map((write) => write.kind)).toEqual(['post-status']);
      expect(r.evidenceCalls.length).toBeGreaterThan(0);

      const second = await r.pass();
      expect(second.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
      expect(r.postStatusCalls()).toBe(1);
      expect(r.writes.map((write) => write.kind)).toEqual(['post-status', 'merge-pr']);
      expect((await r.stored(successor.entryId))?.state).toBe('merging');
    }
  });

  it('parks a tier 2 entry whose new head is not a clean update', async () => {
    const r = rig({ tier: 2, evidence: () => ordinaryEvidence() });
    const { successor } = await r.seed();
    const first = await r.pass();
    expect(first.entries[0]?.reasonCode).toBe('premerge');
    expect(r.postStatusCalls()).toBe(0);
    expect(r.writes).toHaveLength(0);
    expect(r.cutoverCalls).toHaveLength(0);
    expect(r.adoptionCalls).toHaveLength(0);
    const parked = await r.stored(successor.entryId);
    expect(parked).toMatchObject({ state: 'parked', reason: 'premerge' });

    const second = await r.pass();
    expect(second.entries[0]?.reasonCode).toBe('premerge');
    expect(r.postStatusCalls()).toBe(0);
    expect((await r.stored(successor.entryId))?.state).toBe('parked');
  });

  it('never posts for a lower tier without the proof', async () => {
    for (const tier of [0, 1] as const) {
      const r = rig({ tier, evidence: () => ordinaryEvidence(), policy: { maxAttempts: 2 } });
      const { successor } = await r.seed();
      expect((await r.pass()).entries[0]?.reasonCode).toBe('checks-pending');
      expect((await r.pass()).entries[0]?.reasonCode).toBe('checks-pending');
      expect(r.postStatusCalls()).toBe(0);

      r.clock.ms = BASE_MS + 21 * 60_000;
      expect((await r.pass()).entries[0]?.reasonCode).toBe('checks');
      expect((await r.stored(successor.entryId))).toMatchObject({ state: 'parked', reason: 'checks', attempt: 1 });

      r.clock.ms += 30_000;
      expect((await r.pass()).entries[0]?.reasonCode).toBe('checks');
      expect((await r.stored(successor.entryId))).toMatchObject({ state: 'parked', reason: 'checks', attempt: 2 });

      r.clock.ms += 60_000;
      expect((await r.pass()).entries[0]?.reasonCode).toBe('checks');
      expect(r.postStatusCalls()).toBe(0);
      expect((await r.stored(successor.entryId))?.state).toBe('dropped');
    }
  });

  it('waits for late evidence and then posts', async () => {
    for (const tier of [1, 2] as const) {
      const r = rig({ tier, evidence: () => unknownEvidence(), updateIntentAtIso: minutesAgo(1) });
      await r.seed();
      expect((await r.pass()).entries[0]?.reasonCode).toBe(tier === 2 ? 'premerge-carry-unknown' : 'checks-pending');
      expect(r.postStatusCalls()).toBe(0);

      r.a.evidence = defaultEvidence;
      const posted = await r.pass();
      expect(posted.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
      expect(r.postStatusCalls()).toBe(1);
    }
    // A lower tier parked on checks after the grace time resumes after the backoff once the proof arrives.
    const parked = rig({ tier: 1, evidence: () => unknownEvidence(), updateIntentAtIso: minutesAgo(31) });
    await parked.seed();
    expect((await parked.pass()).entries[0]?.reasonCode).toBe('checks');
    parked.clock.ms = BASE_MS + 30_000;
    parked.a.evidence = defaultEvidence;
    expect((await parked.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
    expect(parked.postStatusCalls()).toBe(1);
  });

  it('counts the waiting time from the update, not from the enqueue', async () => {
    for (const intentMinutesAgo of [1, 31] as const) {
      for (const tier of [1, 2] as const) {
        const r = rig({
          tier, evidence: () => unknownEvidence(),
          updateIntentAtIso: minutesAgo(intentMinutesAgo), updateIntentRetry: 1, olderBaseIntentAtIso: minutesAgo(180),
        });
        const { successor } = await r.seed(minutesAgo(180));
        const first = await r.pass();
        if (intentMinutesAgo === 1) {
          expect(first.entries[0]?.reasonCode).toBe(tier === 2 ? 'premerge-carry-unknown' : 'checks-pending');
        } else {
          expect(first.entries[0]?.reasonCode).toBe(tier === 2 ? 'carry-evidence-timeout' : 'checks');
          expect((await r.stored(successor.entryId))?.state).toBe('parked');
        }
        expect(r.postStatusCalls()).toBe(0);
      }
    }
  });

  it('counts from the enqueue when no update intent is found', async () => {
    for (const enqueuedMinutesAgo of [1, 31] as const) {
      for (const mode of ['no-superseded', 'no-intent', 'future-intent'] as const) {
        const r = rig({
          tier: 2, evidence: () => unknownEvidence(),
          updateIntentAtIso: mode === 'future-intent' ? new Date(BASE_MS + 5 * 60_000).toISOString() : null,
          olderBaseIntentAtIso: null,
          noPredecessor: mode === 'no-superseded',
        });
        const { successor } = await r.seed(minutesAgo(enqueuedMinutesAgo));
        const first = await r.pass();
        expect(first.entries[0]?.reasonCode).toBe(enqueuedMinutesAgo === 31 ? 'carry-evidence-timeout' : 'premerge-carry-unknown');
        expect((await r.stored(successor.entryId))?.state).toBe(enqueuedMinutesAgo === 31 ? 'parked' : 'ready');
        expect(r.postStatusCalls()).toBe(0);
      }
    }
  });

  it('parks a tier 2 entry after thirty minutes without evidence', async () => {
    const r = rig({ tier: 2, evidence: () => unknownEvidence(), updateIntentAtIso: minutesAgo(31) });
    const { successor } = await r.seed();
    expect((await r.pass()).entries[0]?.reasonCode).toBe('carry-evidence-timeout');
    expect((await r.stored(successor.entryId))).toMatchObject({ state: 'parked', reason: 'carry-evidence-timeout' });
    expect((await r.pass()).entries[0]?.reasonCode).toBe('carry-evidence-timeout');
    expect((await r.stored(successor.entryId))?.state).toBe('parked');
    expect(r.postStatusCalls()).toBe(0);
  });

  it('posts nothing once the platform does not merge any more, or for a live or unreadable adoption', async () => {
    const switched: MergeOwnerRecordRead = { status: 'ok', record: { state: 'switched', revision: 3 } };
    const rolledBack: MergeOwnerRecordRead = { status: 'ok', record: { state: 'rolled-back', revision: 3 } };
    const lastLook = rig({ cutoverStates: [switched, rolledBack] });
    lastLook.a.forgeGuard = () => { throw new Error('forge called after the last look'); };
    await lastLook.seed();
    expect((await lastLook.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'merge-owner-changed' });
    expect(lastLook.cutoverCalls.length).toBe(2);
    expect(lastLook.evidenceCalls.length).toBeGreaterThan(0);
    expect(lastLook.postStatusCalls()).toBe(0);

    for (const kind of ['adopted-live', 'adoption-unreadable'] as const) {
      const r = rig({
        adoptionAnswer: (query): LandAdoptionReadResult => {
          if (query.pullRequest !== PR) return { status: 'missing' };
          return kind === 'adopted-live'
            ? { status: 'ok', record: LIVE_ADOPTION }
            : { status: 'unreadable' };
        },
      });
      await r.seed();
      expect((await r.pass()).entries[0]).toMatchObject({ decision: 'live-deferred', reasonCode: kind });
      expect(r.evidenceCalls.length).toBeGreaterThan(0);
      expect(r.postStatusCalls()).toBe(0);
      expect(r.writes).toHaveLength(0);
    }
  });

  it('a failing gathering reads as unknown', async () => {
    const r = rig({
      tier: 2, evidence: (request) => {
        if (request.reviewedHeadSha === REVIEWED && request.newHeadSha === HEAD) throw new Error('mirror exploded');
        return defaultEvidence(request);
      },
      updateIntentAtIso: minutesAgo(1),
    });
    await r.seed();
    const beforeFailingPass = r.evidenceCalls.length;
    expect((await r.pass()).entries[0]?.reasonCode).toBe('premerge-carry-unknown');
    const afterFailingPass = r.evidenceCalls.length;
    expect(afterFailingPass).toBeGreaterThan(beforeFailingPass);
    expect(r.postStatusCalls()).toBe(0);

    // The same rig recovers once the evidence port answers, so the unknown above came from the failure.
    r.a.evidence = defaultEvidence;
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
    expect(r.evidenceCalls.length).toBeGreaterThan(afterFailingPass);
    expect(r.postStatusCalls()).toBe(1);
  });

  it('gathers nothing under a shadow policy or without the dependency', async () => {
    const control = rig();
    await control.seed();
    expect((await control.pass()).entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
    expect(control.evidenceCalls.length).toBeGreaterThan(0);
    expect(control.postStatusCalls()).toBe(1);

    for (const variant of ['shadow', 'unbound'] as const) {
      const r = rig({ policy: { shadow: variant === 'shadow' }, noConductedCarry: variant === 'unbound' });
      await r.seed();
      expect((await r.pass()).entries[0]?.reasonCode).toBe('premerge-carry-unknown');
      expect(r.evidenceCalls).toHaveLength(0);
      expect(r.postStatusCalls()).toBe(0);
    }
  });

  it('does not post again when the status is already there', async () => {
    const r = rig();
    r.a.forge = (request) => request.kind === 'post-status'
      ? { outcome: 'ambiguous', reason: 'time limit' }
      : { outcome: 'executed', headSha: request.expectedHeadSha };
    await r.seed();
    expect((await r.pass()).entries[0]).toMatchObject({ decision: 'no-action', reasonCode: 'forge-ambiguous' });
    expect(r.postStatusCalls()).toBe(1);

    const reconciled = await r.pass();
    expect(reconciled.entries[0]).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    expect(r.postStatusCalls()).toBe(1);
    expect(r.writes.map((write) => write.kind)).toEqual(['post-status', 'merge-pr']);
  });
});
