/**
 * CUTLIVE-4: the premerge carry fact of one conducted queue entry whose head
 * was updated after review. It proves the new head is only the reviewed head
 * plus clean base merges by reading the run journal (which head was reviewed)
 * and the git evidence (what changed). It only gathers; it never writes,
 * enqueues or posts. Never throws.
 */

import type { IsProxy } from '@fleet/shared';

import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { laneRunPremergePost } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { MergePremergeCarryFact } from '../../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { RECEIPT_CARRY_MAX_CHAIN_LINKS } from '../../../domain/receipt-carry.js';
import type { CiStatePort } from '../../ports/out/CiStatePort.out-port.js';
import type { ReceiptCarryEvidencePort } from '../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import { readEvidence, walkPremergeCarry, type PremergeCarryAnchor } from './premerge-carry-facts.js';
import { type CarryQualityPorts } from '../advance-lane-run/index.js';

export interface ConductedCarryDependencies {
  readonly receiptCarryEvidence?: ReceiptCarryEvidencePort;
  readonly ciState?: CiStatePort;
  readonly journal?: { listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> };
  /** Optional ports for the shared carry CI read (QUALITY-2). When absent, every red check counts as today. */
  readonly carryQuality?: CarryQualityPorts;
  readonly isProxy: IsProxy;
  readonly nowIso: () => string;
}

export interface ConductedCarryRequest {
  readonly entry: MergeQueueEntryRecord;
  readonly repoRecords: readonly MergeQueueEntryRecord[];
  readonly mirrorDigest: string;
  readonly deadlineIso: string;
}

export interface ConductedCarryResult {
  readonly fact: MergePremergeCarryFact;
  readonly reason: string | null;
}

const EVIDENCE_BUDGET_MS = 60_000;
const UNKNOWN: ConductedCarryResult = Object.freeze({ fact: Object.freeze({ status: 'unknown' as const }), reason: null });

function unknown(reason: string | null): ConductedCarryResult {
  return Object.freeze({ fact: Object.freeze({ status: 'unknown' as const }), reason });
}

export async function gatherConductedPremergeCarry(
  deps: ConductedCarryDependencies,
  request: ConductedCarryRequest,
): Promise<ConductedCarryResult> {
  try {
    const { entry } = request;
    if (typeof entry.runId !== 'string' || entry.enqueuedBy !== 'update' || typeof entry.supersedes !== 'string') {
      return UNKNOWN;
    }
    const runId = entry.runId;

    const now = deps.nowIso();
    const nowMs = Date.parse(now);
    const deadlineMs = Math.min(Date.parse(request.deadlineIso), nowMs + EVIDENCE_BUDGET_MS);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
      return unknown('deadline');
    }
    const deadlineIso = new Date(deadlineMs).toISOString();

    const journal = deps.journal;
    const evidencePort = deps.receiptCarryEvidence;
    if (journal === undefined || evidencePort === undefined) {
      return UNKNOWN;
    }

    const journalEntries = await journal.listForRun(runId);

    const ownPost = laneRunPremergePost(journalEntries, runId, entry.headOid.slice(0, 12));
    if (ownPost === 'failure' || ownPost === 'refused') {
      return unknown('no-reviewed-head');
    }

    const byId = new Map<string, MergeQueueEntryRecord>();
    for (const record of request.repoRecords) {
      if (record !== null && typeof record === 'object' && typeof (record as { entryId?: unknown }).entryId === 'string') {
        byId.set((record as { entryId: string }).entryId, record);
      }
    }

    let reviewedHeadOid: string | null = null;
    let cursor: string | null = entry.supersedes;
    const baseBranch = resolveLaneRunBaseBranch(entry);
    for (let step = 0; step < RECEIPT_CARRY_MAX_CHAIN_LINKS && cursor !== null; step += 1) {
      const record = byId.get(cursor);
      if (record === undefined) {
        return unknown('no-reviewed-head');
      }
      if (
        record.state !== 'superseded' ||
        record.pullRequest !== entry.pullRequest ||
        record.repoDigest !== entry.repoDigest ||
        record.runId !== runId ||
        record.tier !== entry.tier ||
        resolveLaneRunBaseBranch(record) !== baseBranch
      ) {
        return unknown('no-reviewed-head');
      }
      const post = laneRunPremergePost(journalEntries, runId, record.headOid.slice(0, 12));
      if (post === 'success') {
        reviewedHeadOid = record.headOid;
        break;
      }
      if (post === 'failure' || post === 'refused') {
        return unknown('no-reviewed-head');
      }
      cursor = typeof record.supersedes === 'string' ? record.supersedes : null;
    }
    if (reviewedHeadOid === null) {
      return unknown('no-reviewed-head');
    }

    const evidence = await readEvidence(evidencePort, { mirrorDigest: request.mirrorDigest }, baseBranch, reviewedHeadOid, reviewedHeadOid, deadlineIso);
    if ((evidence as { ok?: unknown }).ok !== true) {
      return unknown('unknown-evidence');
    }
    const reviewedPaths = (evidence as { prChangedPaths?: unknown }).prChangedPaths;
    if (!Array.isArray(reviewedPaths) || reviewedPaths.length === 0) {
      return unknown('unknown-evidence');
    }

    const anchor: PremergeCarryAnchor = { baseBranch, reviewedHeadOid, reviewedPaths: reviewedPaths as readonly string[] };
    const out = await walkPremergeCarry(
      { ciState: deps.ciState, isProxy: deps.isProxy, carryQuality: deps.carryQuality },
      evidencePort,
      { entry, mirrorDigest: request.mirrorDigest },
      anchor,
      deadlineIso,
      now,
    );
    return Object.freeze({ fact: out.fact, reason: out.reason });
  } catch {
    return UNKNOWN;
  }
}
