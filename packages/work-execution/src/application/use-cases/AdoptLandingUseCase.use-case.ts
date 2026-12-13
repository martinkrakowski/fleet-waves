import type { IsProxy } from '@fleet/shared';

import {
  evaluateAdoptionRefusals,
  LAND_ADOPTION_MAX_RESTRICTED_ENTRIES,
  LAND_ADOPTION_SCHEMA_VERSION,
  readLandAdoption,
  type LandAdoptionFacts,
} from '../../domain/land-adoption.js';
import type { AdoptLandingPort, AdoptLandingRequest, AdoptLandingResult } from '../ports/in/AdoptLandingPort.in-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { KillallTrainPausePort } from '../ports/out/KillallTrainPausePort.out-port.js';
import type { LandAdoptionKey, LandAdoptionRepositoryPort } from '../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { LandCarryVerdictPort } from '../ports/out/LandCarryVerdictPort.out-port.js';
import type { LandPullRequestMetaPort } from '../ports/out/LandPullRequestMetaPort.out-port.js';
import type { LandReceiptHeadPort } from '../ports/out/LandReceiptHeadPort.out-port.js';
import {
  parseAdoptLandingRequest,
  readCarryAnswer,
  readMetaAnswer,
  readPutAnswer,
  readReceiptAnswer,
  readRestrictedList,
  readStoreReadAnswer,
  type ParsedAdoptLandingRequest,
  type ReceiptFacts,
} from './adopt-landing-facts.js';
import { isKillallTrainPaused, isRequiredPassHalted } from './chain-pass-halt.js';

/** Every read the use case makes; the type has no forge write, no halt or pause set and no repository update. */
export interface AdoptLandingDeps {
  readonly meta: LandPullRequestMetaPort;
  readonly receipt: LandReceiptHeadPort;
  readonly carry: LandCarryVerdictPort;
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  readonly killallTrainPause: Pick<KillallTrainPausePort, 'read'>;
  readonly repository: Pick<LandAdoptionRepositoryPort, 'read' | 'put'>;
  /** The private restricted path roots, supplied by configuration. There is no neutral default: a failure here refuses. */
  readonly readRestrictedPaths: () => Promise<readonly string[]>;
  /** The trusted Proxy detector (`types.isProxy`, bound in infrastructure). Required. */
  readonly isProxy: IsProxy;
}

/** Evaluate one landing adoption; in shadow mode record it. It never enqueues, labels, comments or merges. */
export class AdoptLandingUseCase implements AdoptLandingPort {
  constructor(private readonly deps: AdoptLandingDeps) {}

  async adopt(request: AdoptLandingRequest): Promise<AdoptLandingResult> {
    const parsed = parseAdoptLandingRequest(request, this.deps.isProxy);
    if (parsed === null) return refused('invalid-request');
    if (parsed.nowMs >= parsed.deadlineMs) return refused('deadline-exceeded');
    const restricted = await this.restrictedPaths();
    if (restricted === null) return refused('invalid-input');

    const key: LandAdoptionKey = { repositoryDigest: parsed.repositoryDigest, pullRequest: parsed.pullRequest };
    const meta = await this.safely(() => this.deps.meta.read(key), (raw) => readMetaAnswer(raw, this.deps.isProxy));
    const carry = await this.safely(() => this.deps.carry.read(key), (raw) => readCarryAnswer(raw, this.deps.isProxy));
    const receipt = carry === null ? null : await this.safely(
      () => this.deps.receipt.read({ key, headOid: carry.reviewedHeadOid }),
      (raw) => readReceiptAnswer(raw, this.deps.isProxy),
    );
    const halted = (await isRequiredPassHalted(this.deps.halt, this.deps.isProxy)) ||
      (await isKillallTrainPaused(this.deps.killallTrainPause, this.deps.isProxy));
    const stored = await this.storedState(key, parsed.deadlineIso);

    const receiptHeadLinePresent = receipt !== null && receipt.headLinePresent && (parsed.tier < 2 || receipt.receipt !== null);
    const facts: LandAdoptionFacts = {
      isForkPullRequest: meta === null ? 'unknown' : meta.isForkPullRequest,
      labels: meta === null ? [] : meta.labels,
      declaredTier: parsed.tier,
      headBranch: meta === null ? 'unknown' : meta.headBranch,
      baseBranch: meta === null ? 'unknown' : meta.baseBranch,
      isDraft: meta === null ? 'unknown' : meta.isDraft,
      halted,
      alreadyAdopted: stored,
      receiptHeadLinePresent,
      changedPaths: carry === null ? [] : carry.reviewedPaths,
      ownerOkFlags: parsed.ownerOkFlags,
      headCarryable: carry === null ? 'unknown' : carry.carry,
    };
    const verdict = evaluateAdoptionRefusals(facts, restricted, this.deps.isProxy);
    if (parsed.mode === 'dry-run' || !verdict.ok || carry === null || meta === null) {
      return { outcome: 'verdict', verdict, wrote: false };
    }
    return this.record(parsed, { baseBranch: meta.baseBranch, reviewedHeadOid: carry.reviewedHeadOid, reviewedPaths: carry.reviewedPaths }, receipt);
  }

  private async record(
    parsed: ParsedAdoptLandingRequest,
    reviewed: { readonly baseBranch: string; readonly reviewedHeadOid: string; readonly reviewedPaths: readonly string[] },
    receipt: ReceiptFacts | null,
  ): Promise<AdoptLandingResult> {
    const stored = receipt !== null && (parsed.tier === 2 || receipt.headLinePresent) ? receipt.receipt : null;
    const draft = {
      schemaVersion: LAND_ADOPTION_SCHEMA_VERSION,
      repositoryDigest: parsed.repositoryDigest,
      pullRequest: parsed.pullRequest,
      baseBranch: reviewed.baseBranch,
      tier: parsed.tier,
      reviewedHeadOid: reviewed.reviewedHeadOid,
      receiptDigest: stored === null ? null : stored.digest,
      receiptKind: stored === null ? null : stored.kind,
      receiptModelFamily: stored === null ? null : stored.modelFamily,
      reviewedPaths: reviewed.reviewedPaths,
      ownerOk: parsed.ownerOk,
      adopter: parsed.adopter,
      adoptedAtIso: new Date(parsed.nowMs).toISOString(),
      status: 'adopted',
      mode: 'shadow',
    };
    const read = readLandAdoption(draft, this.deps.isProxy);
    if (!read.ok) return refused('invalid-record');
    let put;
    try {
      put = readPutAnswer(
        await this.deps.repository.put({ record: read.record, deadlineIso: parsed.deadlineIso }),
        this.deps.isProxy,
        { repositoryDigest: parsed.repositoryDigest, pullRequest: parsed.pullRequest },
      );
    } catch {
      return refused('unreadable');
    }
    if (put === null) return refused('unreadable');
    if (put.outcome === 'saved') return { outcome: 'saved', record: put.record, wrote: true };
    if (put.outcome === 'exists') return { outcome: 'exists', record: put.record, wrote: false };
    return refused(put.reason);
  }

  /** `true` stored, `false` missing, `'unknown'` for anything unreadable: never `false` on a doubt. */
  private async storedState(key: LandAdoptionKey, deadlineIso: string): Promise<boolean | 'unknown'> {
    try {
      const read = readStoreReadAnswer(await this.deps.repository.read(key, { deadlineIso }), this.deps.isProxy);
      if (read === 'ok') return true;
      return read === 'missing' ? false : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async restrictedPaths(): Promise<readonly string[] | null> {
    try {
      return readRestrictedList(await this.deps.readRestrictedPaths(), this.deps.isProxy, LAND_ADOPTION_MAX_RESTRICTED_ENTRIES);
    } catch {
      return null;
    }
  }

  private async safely<A, T>(call: () => Promise<A>, read: (raw: unknown) => T | null): Promise<T | null> {
    try {
      return read(await call());
    } catch {
      return null;
    }
  }
}

function refused(reason: Extract<AdoptLandingResult, { outcome: 'refused' }>['reason']): AdoptLandingResult {
  return { outcome: 'refused', reason, wrote: false };
}
