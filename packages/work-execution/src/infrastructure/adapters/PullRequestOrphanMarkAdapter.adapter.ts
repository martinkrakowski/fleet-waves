/**
 * PullRequestOrphanMarkAdapter implements PullRequestOrphanMarkPort through the
 * reviewed GitHub CLI subprocess: one `gh pr view` to verify the pull request
 * is still open on the expected head branch and not yet marked, one fixed
 * neutral comment, one label. It never closes, merges or edits a pull request
 * and never passes caller text to the forge: the comment is composed here from
 * the cause code and a validated pull request number. The label is the
 * idempotence marker. A failed, timed-out or unreadable call is a refusal
 * value; the adapter never throws.
 */

import type {
  MarkOrphanPullRequestRequest,
  MarkOrphanPullRequestResult,
  PullRequestOrphanMarkPort,
} from '../../application/ports/out/PullRequestOrphanMarkPort.out-port.js';
import {
  labelOfCause,
  ORPHAN_PULL_REQUEST_LABEL,
  SUPERSEDED_PULL_REQUEST_LABEL,
} from '../../domain/orphan-pull-requests.js';
import type { OrphanCause } from '../../domain/orphan-pull-requests.js';
import { MAX_PULL_REQUEST_NUMBER } from '../../domain/held-work-order.js';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';

export interface PullRequestOrphanMarkAdapterOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** Test hook: the clock the absolute deadline is read against; default `Date.now`. */
  readonly nowMs?: () => number;
}

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_VIEW_BYTES = 262_144;

const LABEL_SPECS: Readonly<Record<string, { readonly color: string; readonly description: string }>> = {
  [ORPHAN_PULL_REQUEST_LABEL]: { color: 'B60205', description: 'No live conductor run is conducting this pull request' },
  [SUPERSEDED_PULL_REQUEST_LABEL]: { color: 'FBCA04', description: 'A newer conductor run conducts this work order' },
};

/** The fixed comment text of one cause; no run id, title or path ever enters it. */
export function orphanCommentOf(cause: OrphanCause, successorPrNumber: number | null): string {
  switch (cause) {
    case 'run-stopped':
      return 'The conductor run that opened this pull request has stopped and no run is conducting it now. It stays open, labelled `orphaned`, for a person to land or close.';
    case 'run-superseded':
      return successorPrNumber === null
        ? 'A newer conductor run now conducts this work order, so this pull request is superseded. It stays open, labelled `superseded`, for a person to close.'
        : `A newer conductor run now conducts this work order and opened #${successorPrNumber}, so this pull request is superseded. It stays open, labelled \`superseded\`, for a person to close.`;
    case 'run-merged-pr-open':
      return 'The conductor run that opened this pull request is recorded as merged, yet the pull request is still open. It stays open, labelled `orphaned`, for a person to check.';
    case 'run-unknown':
    default:
      return 'The conductor holds no record of the run that opened this pull request. It stays open, labelled `orphaned`, for a person to check.';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class PullRequestOrphanMarkAdapter implements PullRequestOrphanMarkPort {
  constructor(private readonly options: PullRequestOrphanMarkAdapterOptions) {}

  /** Runs one call, or answers null (a failure) when the absolute deadline has passed; the call is bounded by the time left. */
  private async gh(args: readonly string[], timeoutMs: number, deadlineAtMs: number | undefined): Promise<GhInvocationResult | null> {
    const runGh = this.options.runGh;
    if (runGh === undefined) {
      return null;
    }
    let boundMs = timeoutMs;
    if (deadlineAtMs !== undefined) {
      const left = deadlineAtMs - (this.options.nowMs ?? Date.now)();
      if (!(left > 0)) {
        return null;
      }
      boundMs = Math.min(timeoutMs, left);
    }
    try {
      return await runGh(args, boundMs);
    } catch {
      return null;
    }
  }

  async markOrphanPullRequest(request: MarkOrphanPullRequestRequest): Promise<MarkOrphanPullRequestResult> {
    try {
      const { owner, repo } = this.options;
      if (
        this.options.runGh === undefined ||
        typeof owner !== 'string' ||
        typeof repo !== 'string' ||
        !REPOSITORY_PATTERN.test(owner) ||
        !REPOSITORY_PATTERN.test(repo)
      ) {
        return { outcome: 'refused', reason: 'forge-not-configured' };
      }
      const number = request.number;
      if (!Number.isSafeInteger(number) || number < 1 || number > MAX_PULL_REQUEST_NUMBER) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      if (
        request.successorPrNumber !== null &&
        (!Number.isSafeInteger(request.successorPrNumber) ||
          request.successorPrNumber < 1 ||
          request.successorPrNumber > MAX_PULL_REQUEST_NUMBER)
      ) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const timeoutMs =
        request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
          ? Math.min(request.timeoutMs, DEFAULT_TIMEOUT_MS)
          : DEFAULT_TIMEOUT_MS;
      const deadlineAtMs =
        request.deadlineAtMs !== undefined && Number.isFinite(request.deadlineAtMs) ? request.deadlineAtMs : undefined;
      const label = labelOfCause(request.cause);
      const slug = `${owner}/${repo}`;

      const view = await this.gh(
        ['pr', 'view', String(number), '-R', slug, '--json', 'state,headRefName,labels,comments'],
        timeoutMs,
        deadlineAtMs,
      );
      if (view === null || view.exitCode !== 0 || Buffer.byteLength(view.stdout, 'utf8') > MAX_VIEW_BYTES) {
        return { outcome: 'refused', reason: 'view-failed' };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(view.stdout);
      } catch {
        return { outcome: 'refused', reason: 'view-unreadable' };
      }
      if (!isRecord(parsed) || typeof parsed.state !== 'string' || typeof parsed.headRefName !== 'string') {
        return { outcome: 'refused', reason: 'view-unreadable' };
      }
      if (parsed.state !== 'OPEN') {
        return { outcome: 'refused', reason: 'not-open' };
      }
      if (parsed.headRefName !== request.expectedHeadRef) {
        return { outcome: 'refused', reason: 'head-changed' };
      }
      if (!Array.isArray(parsed.labels)) {
        return { outcome: 'refused', reason: 'view-unreadable' };
      }
      const names = parsed.labels.map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : ''));
      if (names.includes(label)) {
        return { outcome: 'already-marked' };
      }
      // The comment is posted before the label, so a label failure must not repeat it on the
      // next pass: an identical comment already on the pull request is never posted again.
      const text = orphanCommentOf(request.cause, request.successorPrNumber);
      const alreadyCommented =
        Array.isArray(parsed.comments) &&
        parsed.comments.some((entry) => isRecord(entry) && entry.body === text);
      const spec = LABEL_SPECS[label];
      if (spec !== undefined) {
        // Creates the label when missing and refreshes it otherwise; a failure surfaces at `--add-label`.
        await this.gh(
          ['label', 'create', label, '-R', slug, '--force', '--color', spec.color, '--description', spec.description],
          timeoutMs,
          deadlineAtMs,
        );
      }
      if (!alreadyCommented) {
        const comment = await this.gh(['pr', 'comment', String(number), '-R', slug, '--body', text], timeoutMs, deadlineAtMs);
        if (comment === null || comment.exitCode !== 0) {
          return { outcome: 'refused', reason: 'comment-failed' };
        }
      }
      const edit = await this.gh(['pr', 'edit', String(number), '-R', slug, '--add-label', label], timeoutMs, deadlineAtMs);
      if (edit === null || edit.exitCode !== 0) {
        return { outcome: 'refused', reason: 'label-failed' };
      }
      return { outcome: 'marked' };
    } catch {
      return { outcome: 'refused', reason: 'mark-failed' };
    }
  }
}
