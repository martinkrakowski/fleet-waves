import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import { LAND_ADOPTION_MAX_PATHS, readLandAdoption, type LandAdoptionRecord } from '../../domain/land-adoption.js';
import { reReviewKindOf } from '../../domain/land-adoption-rereview.js';
import type {
  MarkLandingReviewStalePort,
  MarkLandingReviewStaleRequest,
  MarkLandingReviewStaleResult,
} from '../ports/in/MarkLandingReviewStalePort.in-port.js';
import type { AttentionRecordPort } from '../ports/out/AttentionRecordPort.out-port.js';
import type { LandAdoptionRepositoryPort } from '../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { LandingReviewNoticePort } from '../ports/out/LandingReviewNoticePort.out-port.js';

export interface MarkLandingReviewStaleDeps {
  readonly repository: Pick<LandAdoptionRepositoryPort, 'read' | 'update'>;
  readonly notice: LandingReviewNoticePort;
  readonly attention: AttentionRecordPort;
  readonly nowMs: () => number;
  /** The trusted Proxy detector (`types.isProxy`, bound in infrastructure). Required. */
  readonly isProxy: IsProxy;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_40 = /^[0-9a-f]{40}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_PULL_REQUEST = 999_999_999;
const LIMITS = Object.freeze({ maxKeys: 16, maxArrayLength: LAND_ADOPTION_MAX_PATHS + 1, maxNodes: 16_000, maxStringLength: 4096 });

interface Parsed {
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  readonly headOid: string;
  readonly prChangedPaths: readonly string[];
  readonly projectId: string;
  readonly deadlineMs: number;
}

const REQUEST_KEYS = ['repositoryDigest', 'pullRequest', 'headOid', 'prChangedPaths', 'projectId', 'deadlineIso'];

function parse(request: unknown, isProxy: IsProxy): Parsed | null {
  try {
    const snapshot = snapshotPlainData(request, isProxy, LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
      return null;
    }
    const value = snapshot.value as Record<string, unknown>;
    const keys = Object.keys(value);
    if (keys.length !== REQUEST_KEYS.length || !REQUEST_KEYS.every((key) => Object.hasOwn(value, key))) {
      return null;
    }
    const paths = value.prChangedPaths;
    if (
      typeof value.repositoryDigest !== 'string' || !HEX_64.test(value.repositoryDigest) ||
      typeof value.pullRequest !== 'number' || !Number.isSafeInteger(value.pullRequest) || value.pullRequest < 1 || value.pullRequest > MAX_PULL_REQUEST ||
      typeof value.headOid !== 'string' || !HEX_40.test(value.headOid) ||
      !Array.isArray(paths) || paths.length > LAND_ADOPTION_MAX_PATHS || !paths.every((entry) => typeof entry === 'string') ||
      typeof value.projectId !== 'string' || !PROJECT_ID.test(value.projectId) ||
      typeof value.deadlineIso !== 'string' || !ISO_ZONED.test(value.deadlineIso) || Number.isNaN(Date.parse(value.deadlineIso))
    ) {
      return null;
    }
    return {
      repositoryDigest: value.repositoryDigest,
      pullRequest: value.pullRequest,
      headOid: value.headOid,
      prChangedPaths: paths as string[],
      projectId: value.projectId,
      deadlineMs: Date.parse(value.deadlineIso),
    };
  } catch {
    return null;
  }
}

const STALE_SUMMARY = (pullRequest: number): string =>
  `Pull request #${pullRequest}: the head changed since review and a fresh review is requested.`;

/** Mark a live landing adoption review-stale and ask for a fresh review; see the port for the contract. */
export class MarkLandingReviewStaleUseCase implements MarkLandingReviewStalePort {
  constructor(private readonly deps: MarkLandingReviewStaleDeps) {}

  async markStale(request: MarkLandingReviewStaleRequest): Promise<MarkLandingReviewStaleResult> {
    try {
      const parsed = parse(request, this.deps.isProxy);
      if (parsed === null) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      if (this.deps.nowMs() >= parsed.deadlineMs) {
        return { outcome: 'refused', reason: 'deadline-exceeded' };
      }
      const key = { repositoryDigest: parsed.repositoryDigest, pullRequest: parsed.pullRequest };
      const first = await this.readRecord(key);
      if (first === null) {
        return { outcome: 'refused', reason: 'record-unavailable' };
      }
      // Shadow, absent or any other mode: silent, with no write and no notice.
      if (first.mode !== 'live') {
        return { outcome: 'silent' };
      }
      if (first.reviewedHeadOid === parsed.headOid) {
        return { outcome: 'refused', reason: 'head-not-moved' };
      }
      let wasStale = first.status === 'review-stale';
      if (wasStale) {
        // A head that moved again can need the stronger review: escalate, never weaken.
        const escalated = await this.escalate(key, first, parsed);
        if (escalated !== null) {
          return { outcome: 'refused', reason: escalated };
        }
      } else {
        const written = await this.markRecord(key, first, parsed);
        if (typeof written === 'string') {
          return { outcome: 'refused', reason: written };
        }
        wasStale = written.alreadyStale;
      }
      return await this.notify(parsed, wasStale);
    } catch {
      return { outcome: 'refused', reason: 'record-unavailable' };
    }
  }

  private async readRecord(key: { readonly repositoryDigest: string; readonly pullRequest: number }): Promise<LandAdoptionRecord | null> {
    const read = await this.deps.repository.read(key);
    if (read.status !== 'ok') {
      return null;
    }
    const checked = readLandAdoption(read.record, this.deps.isProxy);
    return checked.ok ? checked.record : null;
  }

  /** `review-stale` with a light kind and a recomputed heavier one: CAS the kind up. Null when nothing is needed or it was done. */
  private async escalate(
    key: { readonly repositoryDigest: string; readonly pullRequest: number },
    record: LandAdoptionRecord,
    parsed: Parsed,
  ): Promise<'conflict' | 'write-refused' | null> {
    if (record.reReviewKind !== 'luna-recheck' || reReviewKindOf(record.reviewedPaths, parsed.prChangedPaths) !== 'fable-pass') {
      return null;
    }
    const written = await this.deps.repository.update({
      key,
      expected: { status: 'review-stale', mode: 'live', reviewedHeadOid: record.reviewedHeadOid },
      next: { ...record, reReviewKind: 'fable-pass' },
    });
    if (written.outcome === 'saved') {
      return null;
    }
    if (written.outcome === 'conflict') {
      const again = await this.readRecord(key);
      return again !== null && again.status === 'review-stale' && again.reReviewKind === 'fable-pass' ? null : 'conflict';
    }
    return 'write-refused';
  }

  /** The compare-and-set write; one re-read on a conflict. Returns a refusal reason, or whether another writer already marked it. */
  private async markRecord(
    key: { readonly repositoryDigest: string; readonly pullRequest: number },
    record: LandAdoptionRecord,
    parsed: Parsed,
  ): Promise<{ readonly alreadyStale: boolean } | 'conflict' | 'write-refused' | 'record-unavailable'> {
    const next: LandAdoptionRecord = {
      ...record,
      status: 'review-stale',
      reReviewKind: reReviewKindOf(record.reviewedPaths, parsed.prChangedPaths),
    };
    const written = await this.deps.repository.update({
      key,
      expected: { status: 'adopted', mode: 'live', reviewedHeadOid: record.reviewedHeadOid },
      next,
    });
    if (written.outcome === 'saved') {
      return { alreadyStale: false };
    }
    if (written.outcome === 'conflict') {
      const again = await this.readRecord(key);
      return again !== null && again.status === 'review-stale' ? { alreadyStale: true } : 'conflict';
    }
    return written.outcome === 'missing' ? 'record-unavailable' : 'write-refused';
  }

  /** Comment first, label last, attention between; a failed step is reported and a retry repeats only what is missing. */
  private async notify(parsed: Parsed, wasStale: boolean): Promise<MarkLandingReviewStaleResult> {
    const target = { pullRequest: parsed.pullRequest, headOid: parsed.headOid, deadlineAtMs: parsed.deadlineMs };
    const comment = await this.deps.notice.postReviewRequestedComment(target);
    if (comment.outcome === 'refused') {
      return { outcome: 'notice-failed', step: 'comment', reason: comment.reason };
    }
    const attention = await this.deps.attention.recordAttention({
      projectId: parsed.projectId,
      kind: `landing-review-stale-${parsed.repositoryDigest.slice(0, 12)}-${parsed.pullRequest}`,
      subject: { kind: 'project', ref: parsed.projectId },
      workOrderId: null,
      summary: STALE_SUMMARY(parsed.pullRequest),
    });
    if (attention.outcome === 'refused') {
      return { outcome: 'notice-failed', step: 'attention', reason: attention.reasonCode };
    }
    const label = await this.deps.notice.addNeedsReReviewLabel(target);
    if (label.outcome === 'refused') {
      return { outcome: 'notice-failed', step: 'label', reason: label.reason };
    }
    return wasStale && comment.outcome === 'already-done' && label.outcome === 'already-done'
      ? { outcome: 'already-marked' }
      : { outcome: 'marked' };
  }
}
