/**
 * F223B6: the premerge carry fact of one ADOPTED queue entry. The merge pass
 * keeps `unknown` for every conducted entry; for an entry with no run that has
 * a readable landing adoption it walks the first-parent chain from the entry's
 * head back to the adoption's reviewed head (at most three base merges), reads
 * the git evidence per link through `ReceiptCarryEvidencePort`, reads CI at the
 * FINAL head only, and lets the pure `qualifyBaseMergeCarryChain` decide.
 *
 * It only gathers; it never writes, enqueues or posts. Every failed or hostile
 * read is `unknown` (the pass waits); a definitive refusal is `ineligible`;
 * only a full qualification is `eligible`. Never throws. Costs at most
 * 2 * RECEIPT_CARRY_MAX_CHAIN_LINKS - 1 evidence reads and one CI read.
 */

import { repositorySpellings, type IsProxy } from '@fleet/shared';

import {
  adoptedCarryFactKindOf,
  readAdoptedCarry,
  type AdoptedCarryRecord,
} from '../../../domain/adopted-carry.js';
import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { readLandAdoption } from '../../../domain/land-adoption.js';
import type { MergePremergeCarryFact } from '../../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { qualifyBaseMergeCarryChain, RECEIPT_CARRY_MAX_CHAIN_LINKS } from '../../../domain/receipt-carry.js';
import type { CiStatePort } from '../../ports/out/CiStatePort.out-port.js';
import type { LandAdoptionRepositoryPort } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type {
  ReceiptCarryEvidencePort,
  ReceiptCarryEvidenceResult,
} from '../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import { readCarryCi, type CarryCi, type CarryQualityPorts } from '../advance-lane-run/index.js';

export interface AdoptedCarryDependencies {
  readonly landAdoptionRepository?: Pick<LandAdoptionRepositoryPort, 'read'>;
  readonly receiptCarryEvidence?: ReceiptCarryEvidencePort;
  readonly ciState?: CiStatePort;
  /** Optional ports for the shared carry CI read (QUALITY-2). When absent, every red check counts as today. */
  readonly carryQuality?: CarryQualityPorts;
  /** The 64-hex key digest of the adoption store for one repository; null when it cannot be derived. */
  readonly adoptionRepositoryDigest?: (repository: { readonly owner: string; readonly repo: string }) => string | null;
  readonly isProxy: IsProxy;
  readonly nowIso: () => string;
}

export interface AdoptedCarryRequest {
  readonly entry: MergeQueueEntryRecord;
  readonly repository: { readonly owner: string; readonly repo: string };
  /** 12-hex repository digest naming the evidence mirror. */
  readonly mirrorDigest: string;
  readonly landAdoption: 'off' | 'shadow' | 'live' | undefined;
  readonly deadlineIso: string;
}

export interface AdoptedCarryResult {
  readonly fact: MergePremergeCarryFact;
  /** The closed refusal or wait code (a lowercase token), or null when none applies. */
  readonly reason: string | null;
  /** The carry record of an `eligible` fact, in memory only. */
  readonly carry: AdoptedCarryRecord | null;
  /** Whether the entry is an adopted one (a readable adoption record exists for it). */
  readonly adopted: boolean;
  /** Whether every spelling of the repository answered `missing` for the adoption; false means not certain. */
  readonly adoptionMissing: boolean;
}

export type PremergeCarryAnchor = { readonly baseBranch: string; readonly reviewedHeadOid: string; readonly reviewedPaths: readonly string[] };

const EVIDENCE_BUDGET_MS = 60_000;
const SHA_40 = /^[0-9a-f]{40}$/;
const PORT_REFUSAL_CODES: ReadonlySet<string> = new Set(['bad-digest', 'bad-sha', 'bad-base', 'no-mirror']);
/** A fixed label for the qualifier's required attempt field; adopted pull requests have no attempt and none is recorded. */
const QUALIFIER_ATTEMPT_LABEL = 'adopted-landing';

const UNKNOWN: AdoptedCarryResult = Object.freeze({ fact: Object.freeze({ status: 'unknown' as const }), reason: null, carry: null, adopted: false, adoptionMissing: false });

function result(
  kind: 'unknown' | 'ineligible',
  reason: string,
  adopted: boolean,
): AdoptedCarryResult {
  return Object.freeze({ fact: Object.freeze({ status: kind } as MergePremergeCarryFact), reason, carry: null, adopted, adoptionMissing: false });
}

function refusal(reason: string, adopted: boolean): AdoptedCarryResult {
  return result(adoptedCarryFactKindOf(reason), reason, adopted);
}

type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;

export async function gatherAdoptedPremergeCarry(
  deps: AdoptedCarryDependencies,
  request: AdoptedCarryRequest,
): Promise<AdoptedCarryResult> {
  try {
    const { entry } = request;
    if (entry.runId !== null) {
      return UNKNOWN;
    }
    if (request.landAdoption !== 'shadow' && request.landAdoption !== 'live') {
      return UNKNOWN;
    }
    const repository = deps.landAdoptionRepository;
    const evidencePort = deps.receiptCarryEvidence;
    if (repository === undefined || evidencePort === undefined || deps.adoptionRepositoryDigest === undefined) {
      return UNKNOWN;
    }
    const digest = deps.adoptionRepositoryDigest(request.repository);
    if (typeof digest !== 'string' || !SHA_40.test(entry.headOid)) {
      return UNKNOWN;
    }
    const read = await repository.read({ repositoryDigest: digest, pullRequest: entry.pullRequest });
    if (read.status !== 'ok') {
      // missing, unreadable or unknown version: never eligible, never ineligible
      const adoptionMissing =
        read.status === 'missing' && await allSpellingsMissing(deps.adoptionRepositoryDigest, repository, request);
      return adoptionMissing ? Object.freeze({ ...UNKNOWN, adoptionMissing: true }) : UNKNOWN;
    }
    const parsed = readLandAdoption(read.record, deps.isProxy);
    if (!parsed.ok) {
      return refusal('record-unreadable', false);
    }
    const adoption = parsed.record;
    if (adoption.pullRequest !== entry.pullRequest || adoption.repositoryDigest !== digest) {
      return refusal('record-mismatch', false);
    }
    if (adoption.status === 'review-stale') {
      return result('ineligible', 'review-stale', true);
    }
    if (adoption.baseBranch !== resolveLaneRunBaseBranch(entry) || adoption.receiptDigest === null) {
      return refusal('record-mismatch', true);
    }
    const now = deps.nowIso();
    const nowMs = Date.parse(now);
    const deadlineMs = Math.min(Date.parse(request.deadlineIso), nowMs + EVIDENCE_BUDGET_MS);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
      return refusal('deadline', true);
    }
    const deadlineIso = new Date(deadlineMs).toISOString();
    if (entry.headOid === adoption.reviewedHeadOid) {
      return eligible(adoption, [adoption.reviewedHeadOid], 'head-unchanged', now, deps.isProxy);
    }
    return await walkPremergeCarry(deps, evidencePort, request, adoption, deadlineIso, now);
  } catch {
    return UNKNOWN;
  }
}

/** Certain `missing` only when every spelling answers `missing`; a null digest, throw or other answer stops it. */
async function allSpellingsMissing(
  digestOf: NonNullable<AdoptedCarryDependencies['adoptionRepositoryDigest']>,
  repository: Pick<LandAdoptionRepositoryPort, 'read'>,
  request: AdoptedCarryRequest,
): Promise<boolean> {
  const spellings = repositorySpellings(`${request.repository.owner}/${request.repository.repo}`);
  for (let index = 1; index < spellings.length; index += 1) {
    const parts = spellings[index].split('/');
    if (parts.length !== 2) return false;
    let digest: string | null;
    try {
      digest = digestOf({ owner: parts[0], repo: parts[1] });
    } catch {
      return false;
    }
    if (typeof digest !== 'string') return false;
    try {
      const answer = await repository.read({ repositoryDigest: digest, pullRequest: request.entry.pullRequest });
      if (answer.status !== 'missing') return false;
    } catch {
      return false;
    }
  }
  return true;
}

function eligible(
  anchor: PremergeCarryAnchor,
  heads: readonly string[],
  reason: 'head-unchanged' | 'base-merge-clean',
  now: string,
  isProxy: IsProxy,
): AdoptedCarryResult {
  const carry = readAdoptedCarry({
    reviewedHeadOid: anchor.reviewedHeadOid,
    carriedHeadOid: heads[heads.length - 1],
    chainHeads: [...heads],
    reason,
    decidedAtIso: new Date(now).toISOString(),
  }, isProxy);
  if (!carry.ok) {
    return refusal('record-unreadable', true);
  }
  return Object.freeze({
    fact: Object.freeze({ status: 'eligible' as const, receiptHeadOid: anchor.reviewedHeadOid }),
    reason: null,
    carry: carry.record,
    adopted: true,
    adoptionMissing: false,
  });
}

export async function readEvidence(
  port: ReceiptCarryEvidencePort,
  request: Pick<AdoptedCarryRequest, 'mirrorDigest'>,
  baseBranch: string,
  reviewedHeadSha: string,
  newHeadSha: string,
  deadlineIso: string,
): Promise<Evidence | { readonly code: string }> {
  try {
    const answer = await port.readCarryEvidence({
      repositoryDigest: request.mirrorDigest,
      reviewedHeadSha,
      newHeadSha,
      baseBranch,
      deadlineIso,
    });
    if (typeof answer !== 'object' || answer === null) {
      return { code: 'evidence-error' };
    }
    if (answer.ok !== true) {
      // Only the four known port refusals pass through; anything else is an unreadable answer.
      const code: unknown = (answer as { readonly code?: unknown }).code;
      return { code: typeof code === 'string' && PORT_REFUSAL_CODES.has(code) ? code : 'evidence-error' };
    }
    return answer;
  } catch {
    return { code: 'evidence-error' };
  }
}

function isEvidence(value: Evidence | { readonly code: string }): value is Evidence {
  return (value as Evidence).ok === true;
}

export async function walkPremergeCarry(
  deps: Pick<AdoptedCarryDependencies, 'ciState' | 'isProxy' | 'carryQuality'>,
  port: ReceiptCarryEvidencePort,
  request: Pick<AdoptedCarryRequest, 'entry' | 'mirrorDigest'>,
  anchor: PremergeCarryAnchor,
  deadlineIso: string,
  now: string,
): Promise<AdoptedCarryResult> {
  const baseBranch = anchor.baseBranch;
  const reviewed = anchor.reviewedHeadOid;
  // Phase 1: first-parent walk from the entry head back to the reviewed head, one read per step.
  const nodes: string[] = [request.entry.headOid];
  let cached: { readonly newHead: string; readonly evidence: Evidence } | null = null;
  let found = false;
  for (let step = 0; step < RECEIPT_CARRY_MAX_CHAIN_LINKS; step += 1) {
    const current = nodes[0] as string;
    const evidence = await readEvidence(port, request, baseBranch, reviewed, current, deadlineIso);
    if (!isEvidence(evidence)) {
      return refusal(evidence.code, true);
    }
    const parents = evidence.newHeadParents;
    if (!Array.isArray(parents)) {
      return refusal('unknown-evidence', true);
    }
    if (parents.length !== 2 || !parents.every((parent) => typeof parent === 'string' && SHA_40.test(parent))) {
      return result('ineligible', 'not-a-merge-commit', true);
    }
    const first = parents[0] as string;
    if (first === reviewed) {
      cached = { newHead: current, evidence };
      found = true;
      break;
    }
    if (nodes.includes(first)) {
      return result('ineligible', 'first-parent-not-reviewed-head', true);
    }
    nodes.unshift(first);
  }
  if (!found) {
    return result('ineligible', 'chain-too-long', true);
  }
  const heads = [reviewed, ...nodes];
  // Phase 2: one evidence answer per link (the link nearest the reviewed head is already read).
  const links: Record<string, unknown>[] = [];
  const ciHead = heads[heads.length - 1] as string;
  let ci: CarryCi = 'unknown';
  for (let index = 0; index < heads.length - 1; index += 1) {
    const from = heads[index] as string;
    const to = heads[index + 1] as string;
    let evidence: Evidence | { readonly code: string };
    if (index === 0 && cached !== null && cached.newHead === to) {
      evidence = cached.evidence;
    } else {
      evidence = await readEvidence(port, request, baseBranch, from, to, deadlineIso);
    }
    if (!isEvidence(evidence)) {
      return refusal(evidence.code, true);
    }
    if (to === ciHead) {
      ci = await readCarryCi({ ...deps.carryQuality, ciState: deps.ciState }, ciHead, request.entry.pullRequest);
    }
    let ciForLink: 'passed' | 'failed' | 'pending' | 'unknown' = 'passed';
    if (to === ciHead) {
      ciForLink = ci === 'quality-unreadable' ? 'unknown' : ci;
    }
    links.push({
      attemptId: QUALIFIER_ATTEMPT_LABEL,
      reviewedHeadSha: from,
      newHeadSha: to,
      newHeadParents: evidence.newHeadParents,
      secondParentOnBase: evidence.secondParentOnBase,
      mainRangeBaseSha: evidence.mainRangeBaseSha,
      automaticMergeTreeSha: evidence.automaticMergeTreeSha,
      newHeadTreeSha: evidence.newHeadTreeSha,
      prChangedPaths: evidence.prChangedPaths,
      laneChangedPaths: [...anchor.reviewedPaths],
      // CI is read at the final head only; an intermediate head's CI is never consulted.
      ci: ciForLink,
      decidedAtIso: now,
    });
  }
  const verdict = qualifyBaseMergeCarryChain({ links }, deps.isProxy);
  if (!verdict.carry) {
    if (ci === 'quality-unreadable' && verdict.reason === 'ci-not-ready') {
      return refusal('ci-error', true);
    }
    return refusal(verdict.reason, true);
  }
  return eligible(anchor, heads, 'base-merge-clean', now, deps.isProxy);
}
