/**
 * GhLandingReviewNoticeAdapter implements LandingReviewNoticePort through the
 * reviewed GitHub CLI subprocess: one `gh pr view` to verify the pull request
 * is open on the expected head and to find the fixed marker or label, then one
 * comment or one label. It never passes caller text to the forge: the comment
 * is a constant plus a marker built from a validated head. A failed, timed-out
 * or unreadable call is a refusal value; the adapter never throws.
 */

import type {
  LandingReviewNoticePort,
  LandingReviewNoticeRequest,
  LandingReviewNoticeStepResult,
} from '../../application/ports/out/LandingReviewNoticePort.out-port.js';
import { MAX_PULL_REQUEST_NUMBER } from '../../domain/held-work-order.js';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';

export interface GhLandingReviewNoticeAdapterOptions {
  readonly owner?: string;
  readonly repo?: string;
  /** The account the adapter's `gh` posts as; only its own comments count as the marker. Required. */
  readonly authorLogin?: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** Test hook: the clock the absolute deadline is read against; default `Date.now`. */
  readonly nowMs?: () => number;
}

export const NEEDS_RE_REVIEW_LABEL = 'needs-re-review';
export const LANDING_REVIEW_REQUESTED_COMMENT = 'The head changed since review; a fresh review is requested.';

/** The hidden marker that makes the comment findable; it names the full head. */
export function landingReviewMarker(headOid: string): string {
  return `<!-- landing-review-requested:${headOid} -->`;
}

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_VIEW_BYTES = 262_144;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface View {
  readonly labels: readonly string[];
  /** The bodies of the comments written by the configured account only. */
  readonly comments: readonly string[];
}

export class GhLandingReviewNoticeAdapter implements LandingReviewNoticePort {
  constructor(private readonly options: GhLandingReviewNoticeAdapterOptions) {}

  private async gh(args: readonly string[], deadlineAtMs: number | undefined): Promise<GhInvocationResult | null> {
    const runGh = this.options.runGh;
    if (runGh === undefined) {
      return null;
    }
    let boundMs = DEFAULT_TIMEOUT_MS;
    if (deadlineAtMs !== undefined) {
      const left = deadlineAtMs - (this.options.nowMs ?? Date.now)();
      if (!(left > 0)) {
        return null;
      }
      boundMs = Math.min(boundMs, left);
    }
    try {
      return await runGh(args, boundMs);
    } catch {
      return null;
    }
  }

  private slugOf(): string | null {
    const { owner, repo } = this.options;
    const login = this.options.authorLogin;
    return typeof owner === 'string' && typeof repo === 'string' && REPOSITORY_PATTERN.test(owner) && REPOSITORY_PATTERN.test(repo) &&
      typeof login === 'string' && LOGIN_PATTERN.test(login)
      ? `${owner}/${repo}`
      : null;
  }

  private async view(request: LandingReviewNoticeRequest, slug: string): Promise<View | string> {
    const deadline = Number.isFinite(request.deadlineAtMs) ? request.deadlineAtMs : undefined;
    const view = await this.gh(
      ['pr', 'view', String(request.pullRequest), '-R', slug, '--json', 'state,headRefOid,labels,comments'],
      deadline,
    );
    if (view === null || view.exitCode !== 0 || Buffer.byteLength(view.stdout, 'utf8') > MAX_VIEW_BYTES) {
      return 'view-failed';
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(view.stdout);
    } catch {
      return 'view-unreadable';
    }
    if (!isRecord(parsed) || typeof parsed.state !== 'string' || typeof parsed.headRefOid !== 'string' || !Array.isArray(parsed.labels) || !Array.isArray(parsed.comments)) {
      return 'view-unreadable';
    }
    if (parsed.state !== 'OPEN') {
      return 'not-open';
    }
    if (parsed.headRefOid !== request.headOid) {
      return 'head-changed';
    }
    return {
      labels: parsed.labels.map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : '')),
      comments: parsed.comments.map((entry) =>
        isRecord(entry) && typeof entry.body === 'string' && isRecord(entry.author) && entry.author.login === this.options.authorLogin
          ? entry.body
          : '',
      ),
    };
  }

  private validated(): string | null {
    const slug = this.slugOf();
    if (this.options.runGh === undefined || slug === null) {
      return null;
    }
    return slug;
  }

  private invalid(request: LandingReviewNoticeRequest): boolean {
    return (
      !Number.isSafeInteger(request.pullRequest) || request.pullRequest < 1 || request.pullRequest > MAX_PULL_REQUEST_NUMBER ||
      typeof request.headOid !== 'string' || !HEAD_PATTERN.test(request.headOid)
    );
  }

  async postReviewRequestedComment(request: LandingReviewNoticeRequest): Promise<LandingReviewNoticeStepResult> {
    try {
      const slug = this.validated();
      if (slug === null) {
        return { outcome: 'refused', reason: 'forge-not-configured' };
      }
      if (this.invalid(request)) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const view = await this.view(request, slug);
      if (typeof view === 'string') {
        return { outcome: 'refused', reason: view };
      }
      const marker = landingReviewMarker(request.headOid);
      if (view.comments.some((body) => body.includes(marker))) {
        return { outcome: 'already-done' };
      }
      const deadline = Number.isFinite(request.deadlineAtMs) ? request.deadlineAtMs : undefined;
      const body = `${LANDING_REVIEW_REQUESTED_COMMENT}\n\n${marker}`;
      const comment = await this.gh(['pr', 'comment', String(request.pullRequest), '-R', slug, '--body', body], deadline);
      return comment === null || comment.exitCode !== 0
        ? { outcome: 'refused', reason: 'comment-failed' }
        : { outcome: 'done' };
    } catch {
      return { outcome: 'refused', reason: 'notice-failed' };
    }
  }

  async addNeedsReReviewLabel(request: LandingReviewNoticeRequest): Promise<LandingReviewNoticeStepResult> {
    try {
      const slug = this.validated();
      if (slug === null) {
        return { outcome: 'refused', reason: 'forge-not-configured' };
      }
      if (this.invalid(request)) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const view = await this.view(request, slug);
      if (typeof view === 'string') {
        return { outcome: 'refused', reason: view };
      }
      if (view.labels.includes(NEEDS_RE_REVIEW_LABEL)) {
        return { outcome: 'already-done' };
      }
      const deadline = Number.isFinite(request.deadlineAtMs) ? request.deadlineAtMs : undefined;
      // Creates the label only when missing: no `--force`, so an existing label's colour and
      // description are never overwritten. A failed create (it exists) surfaces, if at all, at `--add-label`.
      await this.gh(
        ['label', 'create', NEEDS_RE_REVIEW_LABEL, '-R', slug, '--color', 'FBCA04', '--description', 'A fresh review is requested'],
        deadline,
      );
      const edit = await this.gh(['pr', 'edit', String(request.pullRequest), '-R', slug, '--add-label', NEEDS_RE_REVIEW_LABEL], deadline);
      return edit === null || edit.exitCode !== 0
        ? { outcome: 'refused', reason: 'label-failed' }
        : { outcome: 'done' };
    } catch {
      return { outcome: 'refused', reason: 'notice-failed' };
    }
  }
}
