/**
 * OrphanPullRequestNoticeAdapter implements OrphanPullRequestNoticePort by
 * delegating in-process to operator-coordination's record, clear and list
 * attention use cases, bound by the composition root (the delegate pattern of
 * StallAttentionAdapter). One item per orphan pull request: kind
 * `conductor-orphan-pr`, subject `{ kind: 'pr', ref: <owner>/<repo>#<number> }`,
 * so a repeat refreshes the open item and a second never appears. The summary
 * is fixed text from the cause code and ids; never caller text, never a path.
 * A refused or thrown delegate call is a refusal value; the adapter never
 * throws.
 */

import { containsSecretShape } from '@fleet/shared';

import type {
  ListOpenOrphanPullRequestNoticesResult,
  OrphanPullRequestNoticePort,
  OrphanPullRequestNoticeResult,
  RaiseOrphanPullRequestNoticeCommand,
} from '../../application/ports/out/OrphanPullRequestNoticePort.out-port.js';
import { MAX_PULL_REQUEST_NUMBER } from '../../domain/held-work-order.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import { ORPHAN_PULL_REQUEST_ATTENTION_KIND } from '../../domain/orphan-pull-requests.js';
import type { OrphanCause } from '../../domain/orphan-pull-requests.js';

/** The actor orphan items are raised and resolved as. */
export const ORPHAN_PULL_REQUEST_ACTOR = 'conductor';

export interface OrphanPullRequestNoticeDelegate {
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem?: (request: unknown, via: string, actor: string) => Promise<unknown>;
  readonly listAttentionItems?: (request: { readonly kind?: string; readonly state: 'open' }) => Promise<unknown>;
}

export interface OrphanPullRequestNoticeAdapterOptions {
  readonly projectId?: string;
  readonly owner?: string;
  readonly repo?: string;
}

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const FALLBACK_WORK_ORDER_ID = 'unknown';
const CAUSES: readonly OrphanCause[] = ['run-stopped', 'run-unknown', 'run-merged-pr-open', 'run-superseded'];

function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(source, key)?.value;
}

export class OrphanPullRequestNoticeAdapter implements OrphanPullRequestNoticePort {
  constructor(
    private readonly options: OrphanPullRequestNoticeAdapterOptions,
    private readonly delegate?: OrphanPullRequestNoticeDelegate,
  ) {}

  private identity(): { readonly projectId: string; readonly prefix: string } | null {
    const { projectId, owner, repo } = this.options;
    if (
      typeof projectId !== 'string' ||
      !SLUG_PATTERN.test(projectId) ||
      containsSecretShape(projectId) ||
      typeof owner !== 'string' ||
      !SEGMENT_PATTERN.test(owner) ||
      typeof repo !== 'string' ||
      !SEGMENT_PATTERN.test(repo)
    ) {
      return null;
    }
    return { projectId, prefix: `${owner}/${repo}#` };
  }

  async raiseOrphanPullRequestNotice(command: RaiseOrphanPullRequestNoticeCommand): Promise<OrphanPullRequestNoticeResult> {
    try {
      const identity = this.identity();
      const number = ownValue(command, 'number');
      const cause = ownValue(command, 'cause');
      const runId = ownValue(command, 'runId');
      const workOrderId = ownValue(command, 'workOrderId');
      if (
        identity === null ||
        typeof number !== 'number' ||
        !Number.isSafeInteger(number) ||
        number < 1 ||
        number > MAX_PULL_REQUEST_NUMBER ||
        typeof cause !== 'string' ||
        !CAUSES.includes(cause as OrphanCause) ||
        (runId !== null && (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId))) ||
        (workOrderId !== null && (typeof workOrderId !== 'string' || !SLUG_PATTERN.test(workOrderId) || containsSecretShape(workOrderId)))
      ) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const record = this.delegate?.recordAttentionItem;
      if (record === undefined) {
        return { outcome: 'refused', reason: 'not-configured' };
      }
      const summary = `orphan-pr:${number} cause=${cause} run=${runId ?? 'none'} work-order=${workOrderId ?? FALLBACK_WORK_ORDER_ID}`;
      const answer = await record(
        {
          projectId: identity.projectId,
          kind: ORPHAN_PULL_REQUEST_ATTENTION_KIND,
          subject: { kind: 'pr', ref: `${identity.prefix}${number}` },
          workOrderId: workOrderId ?? FALLBACK_WORK_ORDER_ID,
          summary,
        },
        ORPHAN_PULL_REQUEST_ACTOR,
      );
      const outcome = ownValue(answer, 'outcome');
      if (outcome === 'raised' || outcome === 'refreshed' || outcome === 'reopened') {
        return { outcome };
      }
      return { outcome: 'refused', reason: typeof ownValue(answer, 'code') === 'string' ? String(ownValue(answer, 'code')) : 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async clearOrphanPullRequestNotice(number: number): Promise<OrphanPullRequestNoticeResult> {
    try {
      const identity = this.identity();
      if (identity === null || !Number.isSafeInteger(number) || number < 1 || number > MAX_PULL_REQUEST_NUMBER) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const clear = this.delegate?.clearAttentionItem;
      if (clear === undefined) {
        return { outcome: 'refused', reason: 'not-configured' };
      }
      const answer = await clear(
        {
          action: 'resolve',
          projectId: identity.projectId,
          kind: ORPHAN_PULL_REQUEST_ATTENTION_KIND,
          subject: { kind: 'pr', ref: `${identity.prefix}${number}` },
          reason: 'resolved',
        },
        'machine',
        ORPHAN_PULL_REQUEST_ACTOR,
      );
      const outcome = ownValue(answer, 'outcome');
      if (outcome === 'cleared' || outcome === 'unchanged' || outcome === 'not-found') {
        return { outcome };
      }
      return { outcome: 'refused', reason: 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async listOpenOrphanPullRequestNotices(): Promise<ListOpenOrphanPullRequestNoticesResult> {
    try {
      const identity = this.identity();
      const list = this.delegate?.listAttentionItems;
      if (identity === null || list === undefined) {
        return { outcome: 'unavailable' };
      }
      const answer = await list({ kind: ORPHAN_PULL_REQUEST_ATTENTION_KIND, state: 'open' });
      const entries = ownValue(answer, 'items');
      if (!Array.isArray(entries)) {
        return { outcome: 'unavailable' };
      }
      const numbers: number[] = [];
      for (const entry of entries) {
        const item = ownValue(entry, 'item');
        const subject = ownValue(item, 'subject');
        const ref = ownValue(subject, 'ref');
        if (
          ownValue(item, 'kind') === ORPHAN_PULL_REQUEST_ATTENTION_KIND &&
          ownValue(item, 'projectId') === identity.projectId &&
          ownValue(subject, 'kind') === 'pr' &&
          typeof ref === 'string' &&
          ref.startsWith(identity.prefix)
        ) {
          const suffix = ref.slice(identity.prefix.length);
          if (/^[1-9][0-9]{0,8}$/.test(suffix)) {
            numbers.push(Number(suffix));
          }
        }
      }
      return { outcome: 'found', numbers };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}
