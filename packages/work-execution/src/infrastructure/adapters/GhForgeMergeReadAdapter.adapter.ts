// @generated adapter scaffold — implemented for lane DT5.
/**
 * GhForgeMergeReadAdapter implements ForgeMergeReadPort through the reviewed
 * GitHub CLI subprocess: one read-only `gh api graphql` reader per page,
 * allow-listed argv, racing every call against the budget rule (plan
 * §3.1): each call takes `min(normal timeout, deadlineIso − now)`, a call
 * with under 2 s left is not started and returns `budget-exhausted`, and a
 * call that loses the race is a `forge-error`, never a guess. Contexts
 * (`statusCheckRollup.contexts`, a CheckRun/StatusContext union) and review
 * threads (`reviewThreads`) are both fully paginated with cursor variables;
 * green is `SUCCESS` only, `premerge` additionally needs the poster's login,
 * a required name absent from every fully read page is missing (never green),
 * and an unreadable page makes the whole fact unknown rather than a partial
 * answer.
 */

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { parseMergeStateStatus } from './ForgeReadAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type { MergeCheckConclusion } from '../../domain/merge-rule-checks.js';
import type {
  ForgeMergeReadPort,
  ForgeMergeState,
  ForgeMergeStateDetail,
  ForgePrState,
  MergeCheckSnapshot,
  MergeContextSnapshot,
  ReadForgeMergeRequest,
  ReadForgeMergeResult,
} from '../../application/ports/out/ForgeMergeReadPort.out-port.js';

export interface GhForgeMergeReadAdapterOptions {
  /** Host-side delegate; the composition root binds the reviewed subprocess. */
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** Normal timeout for one graphql call; min(≤ this, deadlineIso − now) bounds each call. */
  readonly timeoutMs?: number; // default 30_000, ForgeReadAdapter.adapter.ts:40 precedent
  /** Test hook: wall clock (epoch ms) for the budget rule; default Date.now. */
  readonly now?: () => number;
}

const GRAPHQL_TIMEOUT_MS = 30_000;
const GRAPHQL_MAX_STDOUT_BYTES = 1_048_576;
const BUDGET_MIN_REMAINING_MS = 2_000;
const GRAPHQL_TIMED_OUT = 'gh api graphql timed out';
const PAGE_SIZE = 100;
const MAX_MERGE_READ_PAGES = 50;
const MISSING_CURSOR_REASON = 'pageInfo hasNextPage is true but endCursor is null';
const REPEATED_CURSOR_REASON = 'a connection cursor repeated';
const PAGE_CAP_REASON = 'the forge read exceeded the page cap';
const HEX_40 = /^[0-9a-f]{40}$/;

/** A base ref name as the forge reports it: 1-255 of letters, digits, `.`, `_`, `/`, `-`, never a leading dash. */
const BASE_REF_PATTERN = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,254}$/;

const MERGE_READ_QUERY = `
  query MergeRead(
    $owner: String!, $repo: String!, $number: Int!,
    $contextsAfter: String, $threadsAfter: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        state
        headRefOid
        mergeStateStatus
        baseRefName
        mergedAt
        mergeCommit { oid }
        statusCheckRollup {
          contexts(first: ${PAGE_SIZE}, after: $contextsAfter) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                completedAt
              }
              ... on StatusContext {
                context
                state
                createdAt
                creator { login }
              }
            }
          }
        }
        reviewThreads(first: ${PAGE_SIZE}, after: $threadsAfter) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved }
        }
      }
    }
  }
`;

/** The same query plus the start of a check run, only for a caller who asks for every check. */
const MERGE_READ_ALL_CHECKS_QUERY = MERGE_READ_QUERY.replace('completedAt\n', 'completedAt\n                startedAt\n');

// Maps, not objects: a word of the forge such as `constructor` must find nothing.
const MERGE_STATE_DETAILS: ReadonlyMap<unknown, ForgeMergeStateDetail> = new Map([
  ['CLEAN', 'clean'],
  ['HAS_HOOKS', 'clean'],
  ['BEHIND', 'behind'],
  ['BLOCKED', 'blocked'],
  ['DRAFT', 'blocked'],
  ['DIRTY', 'dirty'],
  ['UNSTABLE', 'unstable'],
]);

const CHECK_RUN_CONCLUSIONS: ReadonlyMap<unknown, MergeCheckConclusion> = new Map([
  ['SUCCESS', 'success'],
  ['FAILURE', 'failure'],
  ['STARTUP_FAILURE', 'failure'],
  ['CANCELLED', 'cancelled'],
  ['SKIPPED', 'skipped'],
  ['TIMED_OUT', 'timed-out'],
  ['ACTION_REQUIRED', 'action-required'],
  ['NEUTRAL', 'neutral'],
  ['STALE', 'stale'],
]);

const STATUS_CONCLUSIONS: ReadonlyMap<unknown, MergeCheckConclusion> = new Map([
  ['SUCCESS', 'success'],
  ['FAILURE', 'failure'],
  ['ERROR', 'failure'],
  ['PENDING', 'pending'],
  ['EXPECTED', 'pending'],
]);

/** One context node normalized from a rollup page. */
export interface MergeContextNode {
  readonly name: string;
  readonly state: string;
  readonly creatorLogin: string | null;
  /** The node's own `createdAt` as a zoned ISO instant; null when absent or unparsable. */
  readonly createdAtIso: string | null;
}

export type MergeContextsPageResult =
  | {
      readonly kind: 'page';
      readonly nodes: readonly MergeContextNode[];
      readonly hasNextPage: boolean;
      readonly endCursor: string | null;
      /** Every check of the page, only when asked for. */
      readonly checks?: readonly MergeCheckSnapshot[];
    }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unknown'; readonly reason: string };

export type MergeThreadsPageResult =
  | {
      readonly kind: 'page';
      readonly unresolved: number;
      readonly hasNextPage: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unknown'; readonly reason: string };

export type MergePrMetaResult =
  | { readonly kind: 'ok'; readonly prState: ForgePrState; readonly liveHeadSha: string; readonly mergeState: ForgeMergeState; readonly mergeStateDetail?: ForgeMergeStateDetail; readonly baseRef: string; readonly mergedAtIso: string | null; readonly mergeCommitOid: string | null }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unknown'; readonly reason: string };

interface MergePrMetaPayload {
  readonly prState: ForgePrState;
  readonly liveHeadSha: string;
  readonly mergeState: ForgeMergeState;
  readonly mergeStateDetail?: ForgeMergeStateDetail;
  readonly baseRef: string;
  readonly mergedAtIso: string | null;
  readonly mergeCommitOid: string | null;
}

function isValidRepository(repository: { readonly owner?: unknown; readonly repo?: unknown }): boolean {
  return isValidRepositorySegment(repository.owner) && isValidRepositorySegment(repository.repo);
}

function isPullRequestNotFound(gh: GhInvocationResult): boolean {
  const text = `${gh.stderr}\n${gh.stdout}`.toLowerCase();
  return text.includes('could not resolve to a pullrequest');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Navigate a GraphQL page answer to the pullRequest object, or `undefined` when unusable. */
function readPullRequest(stdout: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    return undefined;
  }
  if (!isRecord(parsed.data)) {
    return undefined;
  }
  if (!isRecord(parsed.data.repository)) {
    return undefined;
  }
  const pullRequest = parsed.data.repository.pullRequest;
  if (!isRecord(pullRequest)) {
    return undefined;
  }
  return pullRequest;
}

interface PageInfo {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

function parsePageInfo(value: unknown): PageInfo | null {
  if (!isRecord(value)) {
    return null;
  }
  const hasNextPage = value.hasNextPage;
  if (typeof hasNextPage !== 'boolean') {
    return null;
  }
  const endCursor = value.endCursor;
  if (endCursor !== null && endCursor !== undefined && typeof endCursor !== 'string') {
    return null;
  }
  const cursor = typeof endCursor === 'string' && endCursor.trim().length > 0 ? endCursor : null;
  return { hasNextPage, endCursor: cursor };
}

function extractCreatorLogin(creator: unknown): string | null | undefined {
  if (creator === null || creator === undefined) {
    return null;
  }
  if (!isRecord(creator)) {
    return undefined;
  }
  const login = creator.login;
  if (login === null || login === undefined) {
    return null;
  }
  return typeof login === 'string' ? login : undefined;
}

/**
 * The node's own creation time (`createdAt`): a zoned ISO instant, null when
 * absent, and null again when unparsable — the EV2 retro check refuses an
 * unparsable timestamp rather than the whole read, so null is the exact
 * "unobservable" answer for every non-timestamp value.
 */
function parseCreatedAtIso(value: unknown): string | null {
  if (typeof value !== 'string' || !isZonedIsoDateTime(value)) {
    return null;
  }
  return value;
}

function normalizeContextNode(node: unknown): MergeContextNode | null {
  if (!isRecord(node)) {
    return null;
  }
  const record = node as Record<string, unknown>;
  const typename = record.__typename;
  let name: unknown;
  let state: unknown;
  let creator: unknown;
  let createdAtIso: string | null;
  if (typename === 'CheckRun') {
    name = record.name;
    state = typeof record.conclusion === 'string' ? record.conclusion : record.status;
    creator = record.creator;
    // GitHub's CheckRun has no `createdAt`; its verdict exists from
    // `completedAt` (never `startedAt`: a run still pending at merge time
    // must not count as posted before the merge).
    createdAtIso = parseCreatedAtIso(record.completedAt);
  } else if (typename === 'StatusContext') {
    name = record.context;
    state = record.state;
    creator = record.creator;
    createdAtIso = parseCreatedAtIso(record.createdAt);
  } else {
    return null;
  }
  if (typeof name !== 'string' || name.length === 0 || typeof state !== 'string' || state.length === 0) {
    return null;
  }
  const creatorLogin = extractCreatorLogin(creator);
  if (creatorLogin === undefined) {
    return null;
  }
  return { name, state, creatorLogin, createdAtIso };
}

/**
 * The check behind a node that `normalizeContextNode` accepted. A run that has
 * not ended has no conclusion yet, so only a completed run needs the field.
 */
function readCheck(node: unknown, name: string): MergeCheckSnapshot | null {
  if (!isRecord(node)) {
    return null;
  }
  if (node.__typename === 'StatusContext') {
    return {
      name,
      conclusion: STATUS_CONCLUSIONS.get(node.state) ?? 'other',
      startedAtIso: parseCreatedAtIso(node.createdAt),
    };
  }
  const { status, conclusion } = node;
  if (typeof status !== 'string' || status.length === 0) {
    return null;
  }
  const isCompleted = status === 'COMPLETED';
  const isNotYetThere = conclusion === undefined && !isCompleted;
  if (typeof conclusion !== 'string' && conclusion !== null && !isNotYetThere) {
    return null;
  }
  // The forge gives a run that still waits for a runner the time it was queued: that is no start.
  const hasStarted = isCompleted || status === 'IN_PROGRESS';
  return {
    name,
    conclusion: isCompleted ? (CHECK_RUN_CONCLUSIONS.get(conclusion) ?? 'other') : 'pending',
    startedAtIso: hasStarted ? parseCreatedAtIso(node.startedAt) : null,
  };
}

/** Pure parse of one page's contexts connection (`statusCheckRollup.contexts`). */
export function parseMergeContextsPage(stdout: string, withAllChecks = false): MergeContextsPageResult {
  const pullRequest = readPullRequest(stdout);
  if (pullRequest === undefined) {
    return { kind: 'unreadable' };
  }
  const rollup = pullRequest.statusCheckRollup;
  if (rollup !== null && !isRecord(rollup)) {
    return { kind: 'unreadable' };
  }
  const contexts = rollup === null ? null : (rollup as Record<string, unknown>).contexts;
  if (contexts === null) {
    return { kind: 'page', nodes: [], hasNextPage: false, endCursor: null, ...(withAllChecks ? { checks: [] } : {}) };
  }
  if (!isRecord(contexts)) {
    return { kind: 'unreadable' };
  }
  const pageInfo = parsePageInfo((contexts as Record<string, unknown>).pageInfo);
  if (pageInfo === null) {
    return { kind: 'unreadable' };
  }
  if (pageInfo.hasNextPage && pageInfo.endCursor === null) {
    return { kind: 'unknown', reason: MISSING_CURSOR_REASON };
  }
  const rawNodes = (contexts as Record<string, unknown>).nodes;
  if (!Array.isArray(rawNodes)) {
    return { kind: 'unreadable' };
  }
  const nodes: MergeContextNode[] = [];
  const checks: MergeCheckSnapshot[] = [];
  for (const raw of rawNodes) {
    const node = normalizeContextNode(raw);
    if (node === null) {
      return { kind: 'unknown', reason: 'a context node is malformed' };
    }
    nodes.push(node);
    if (withAllChecks) {
      const check = readCheck(raw, node.name);
      if (check === null) {
        return { kind: 'unknown', reason: 'a context node is malformed' };
      }
      checks.push(check);
    }
  }
  return {
    kind: 'page',
    nodes,
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor,
    ...(withAllChecks ? { checks } : {}),
  };
}

/** Pure parse of one page's review threads connection (`reviewThreads`). */
export function parseReviewThreadsPage(stdout: string): MergeThreadsPageResult {
  const pullRequest = readPullRequest(stdout);
  if (pullRequest === undefined) {
    return { kind: 'unreadable' };
  }
  const threads = pullRequest.reviewThreads;
  if (!isRecord(threads)) {
    return { kind: 'unreadable' };
  }
  const pageInfo = parsePageInfo((threads as Record<string, unknown>).pageInfo);
  if (pageInfo === null) {
    return { kind: 'unreadable' };
  }
  if (pageInfo.hasNextPage && pageInfo.endCursor === null) {
    return { kind: 'unknown', reason: MISSING_CURSOR_REASON };
  }
  const rawNodes = (threads as Record<string, unknown>).nodes;
  if (!Array.isArray(rawNodes)) {
    return { kind: 'unreadable' };
  }
  let unresolved = 0;
  for (const raw of rawNodes) {
    if (!isRecord(raw)) {
      return { kind: 'unknown', reason: 'a review thread node is malformed' };
    }
    const isResolved = (raw as Record<string, unknown>).isResolved;
    if (typeof isResolved !== 'boolean') {
      return { kind: 'unknown', reason: 'a review thread node is malformed' };
    }
    if (!isResolved) {
      unresolved += 1;
    }
  }
  return { kind: 'page', unresolved, hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor };
}

/** Pure parse of the PR-level meta (`state`, `headRefOid`, `mergeStateStatus`, `baseRefName`). */
export function parseMergePrMeta(stdout: string, withDetail = false): MergePrMetaResult {
  const pullRequest = readPullRequest(stdout);
  if (pullRequest === undefined) {
    return { kind: 'unreadable' };
  }
  const state = pullRequest.state;
  let prState: ForgePrState;
  if (state === 'OPEN') {
    prState = 'open';
  } else if (state === 'MERGED') {
    prState = 'merged';
  } else if (state === 'CLOSED') {
    prState = 'closed';
  } else {
    return { kind: 'unreadable' };
  }
  const headRefOid = pullRequest.headRefOid;
  if (typeof headRefOid !== 'string' || !HEX_40.test(headRefOid)) {
    return { kind: 'unknown', reason: 'the head oid is not 40 hex' };
  }
  const baseRef = pullRequest.baseRefName;
  if (typeof baseRef !== 'string' || !BASE_REF_PATTERN.test(baseRef)) {
    return { kind: 'unreadable' };
  }
  const mergeState = parseMergeStateStatus(pullRequest.mergeStateStatus);
  // EV2: the merge-commit time; null when absent or unparsable (the retro
  // check refuses an unobservable merge time rather than the whole read).
  const mergedAtIso = parseCreatedAtIso(pullRequest.mergedAt);
  // The external-merge reconciliation reads the merge-commit oid; null when
  // absent or not a 40-hex oid — a null never fails the whole read (the
  // caller leaves the entry untouched for the pass, fail closed).
  const mergeCommit = pullRequest.mergeCommit;
  const mergeCommitOid =
    isRecord(mergeCommit) && typeof mergeCommit.oid === 'string' && HEX_40.test(mergeCommit.oid)
      ? mergeCommit.oid
      : null;
  const detail = withDetail
    ? { mergeStateDetail: MERGE_STATE_DETAILS.get(pullRequest.mergeStateStatus) ?? ('unknown' as const) }
    : {};
  return { kind: 'ok', prState, liveHeadSha: headRefOid, mergeState, ...detail, baseRef, mergedAtIso, mergeCommitOid };
}

function guardRequest(
  request: ReadForgeMergeRequest,
  runGh: ((args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>) | undefined,
): string | null {
  if (runGh === undefined) {
    return 'merge read is not configured';
  }
  if (!isValidRepository(request.repository)) {
    return 'forge repository is not configured or not valid';
  }
  if (!Number.isSafeInteger(request.pullRequestNumber) || request.pullRequestNumber < 1) {
    return 'pull request number is not valid';
  }
  return null;
}

interface ContextsPaginationState {
  readonly checks: MergeCheckSnapshot[];
  hasNext: boolean;
  cursor: string | null;
  firstPage: string | null;
  usedCursors: Set<string>;
}

interface ThreadsPaginationState {
  unresolved: number;
  hasNext: boolean;
  cursor: string | null;
  unknown: boolean;
  firstPage: string | null;
  usedCursors: Set<string>;
}

type PageApplyResult = 'ok' | 'changed' | 'repeated-cursor' | 'missing-cursor';

function advanceCursor(
  hasNext: boolean,
  endCursor: string | null,
  usedCursors: Set<string>,
): { readonly kind: 'ok'; readonly cursor: string | null } | { readonly kind: 'repeated' | 'missing' } {
  if (!hasNext) {
    return { kind: 'ok', cursor: null };
  }
  if (endCursor === null) {
    return { kind: 'missing' };
  }
  if (usedCursors.has(endCursor)) {
    return { kind: 'repeated' };
  }
  usedCursors.add(endCursor);
  return { kind: 'ok', cursor: endCursor };
}

function applyRefusal(result: Exclude<PageApplyResult, 'ok'>): ReadForgeMergeResult {
  if (result === 'changed') {
    return { outcome: 'unavailable', code: 'unknown', reason: 'a finished connection changed between pages' };
  }
  const reason = result === 'repeated-cursor' ? REPEATED_CURSOR_REASON : MISSING_CURSOR_REASON;
  return { outcome: 'unavailable', code: 'unknown', reason };
}

function contextsPageSignature(page: MergeContextsPageResult & { kind: 'page' }): string {
  return JSON.stringify([page.nodes, page.hasNextPage, page.endCursor, page.checks]);
}

function threadsPageSignature(page: MergeThreadsPageResult & { kind: 'page' }): string {
  return JSON.stringify([page.unresolved, page.hasNextPage, page.endCursor]);
}

/**
 * The later of two creation instants, failing closed. Several SUCCESS nodes
 * for one context (a rerun, or a second producer) leave the deciding status
 * unknowable after the fact, so the retro check must compare `mergedAt` with
 * the LATEST reported instant: a rerun created after the merge then refuses
 * the retro row. A missing or unparseable instant on either node yields
 * `null`, which the retro check refuses. Instants are compared with
 * `Date.parse`, not text (a shorter fractional second or a numeric offset
 * does not sort as text). The merge state at merge time stays unobservable.
 */
function laterCreatedAt(left: string | null, right: string | null): string | null {
  if (left === null || right === null) {
    return null;
  }
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isFinite(leftMs) || !Number.isFinite(rightMs)) {
    return null;
  }
  return rightMs > leftMs ? right : left;
}

/**
 * Two producers can report one context name. The read fails safe: any node
 * that is not SUCCESS decides, and SUCCESS nodes by different creators lose
 * their creator, so the premerge creator check cannot pass on a mix.
 */
function combineContextNodes(
  existing: MergeContextNode | undefined,
  node: MergeContextNode,
): MergeContextNode {
  if (existing === undefined) {
    return node;
  }
  if (existing.state !== 'SUCCESS') {
    return existing;
  }
  if (node.state !== 'SUCCESS') {
    return node;
  }
  const createdAtIso = laterCreatedAt(existing.createdAtIso, node.createdAtIso);
  if (existing.creatorLogin !== node.creatorLogin) {
    return { ...existing, creatorLogin: null, createdAtIso };
  }
  // Same creator: which SUCCESS decided is unknowable, so keep the latest instant (fail closed).
  return { ...existing, createdAtIso };
}

/**
 * One query reads both connections, so a finished connection comes back as a
 * replay of its first page. An identical replay is ignored so counts do not
 * double; a different one means the forge moved mid-read, and returns false.
 */
function applyContextsPage(
  state: ContextsPaginationState,
  contextsByName: Map<string, MergeContextNode>,
  page: MergeContextsPageResult & { kind: 'page' },
): PageApplyResult {
  const signature = contextsPageSignature(page);
  if (!state.hasNext) {
    return signature === state.firstPage ? 'ok' : 'changed';
  }
  const next = advanceCursor(page.hasNextPage, page.endCursor, state.usedCursors);
  if (next.kind !== 'ok') {
    return next.kind === 'repeated' ? 'repeated-cursor' : 'missing-cursor';
  }
  state.firstPage ??= signature;
  for (const node of page.nodes) {
    contextsByName.set(node.name, combineContextNodes(contextsByName.get(node.name), node));
  }
  state.checks.push(...(page.checks ?? []));
  state.hasNext = page.hasNextPage;
  state.cursor = next.cursor;
  return 'ok';
}

function applyThreadsPage(
  state: ThreadsPaginationState,
  page: MergeThreadsPageResult,
): PageApplyResult {
  if (!state.hasNext) {
    return state.unknown || (page.kind === 'page' && threadsPageSignature(page) === state.firstPage)
      ? 'ok'
      : 'changed';
  }
  if (page.kind !== 'page') {
    if (page.kind === 'unknown' && page.reason === MISSING_CURSOR_REASON) {
      return 'missing-cursor';
    }
    state.unknown = true;
    state.hasNext = false;
    state.cursor = null;
    return 'ok';
  }
  const next = advanceCursor(page.hasNextPage, page.endCursor, state.usedCursors);
  if (next.kind !== 'ok') {
    return next.kind === 'repeated' ? 'repeated-cursor' : 'missing-cursor';
  }
  state.firstPage ??= threadsPageSignature(page);
  state.unresolved += page.unresolved;
  state.hasNext = page.hasNextPage;
  state.cursor = next.cursor;
  return 'ok';
}

function buildContextSnapshots(
  requiredContexts: readonly string[],
  contextsByName: ReadonlyMap<string, MergeContextNode>,
  posterLogin?: string,
): MergeContextSnapshot[] {
  return requiredContexts.map((name) => {
    const node = contextsByName.get(name);
    if (node === undefined) {
      return { name, state: 'missing', isGreen: false, creatorLogin: null, createdAtIso: null };
    }
    const isGreen =
      node.state === 'SUCCESS' &&
      (name !== 'premerge' || (node.creatorLogin !== null && node.creatorLogin === posterLogin));
    return { name, state: node.state, isGreen, creatorLogin: node.creatorLogin, createdAtIso: node.createdAtIso };
  });
}

type RunPageResult =
  | {
      kind: 'page';
      meta: MergePrMetaPayload;
      contexts: MergeContextsPageResult & { kind: 'page' };
      threads: MergeThreadsPageResult;
    }
  | { kind: 'not-found' }
  | { kind: 'unavailable'; code: 'forge-error' | 'unreadable' | 'unknown'; reason: string };

function mapFetchFailure(fetched: Exclude<RunPageResult, { kind: 'page' }>): ReadForgeMergeResult {
  if (fetched.kind === 'not-found') {
    return { outcome: 'not-found' };
  }
  return { outcome: 'unavailable', code: fetched.code, reason: fetched.reason };
}

export class GhForgeMergeReadAdapter implements ForgeMergeReadPort {
  private readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: GhForgeMergeReadAdapterOptions = {}) {
    this.runGh = options.runGh;
    this.timeoutMs = options.timeoutMs ?? GRAPHQL_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  isConfigured(): boolean {
    return this.runGh !== undefined;
  }

  private checkBudget(
    deadlineIso: string,
  ): { ok: true; timerMs: number } | { ok: false; result: ReadForgeMergeResult } {
    const budget = this.budget(deadlineIso);
    if (budget === null) {
      return {
        ok: false,
        result: { outcome: 'unavailable', code: 'unknown', reason: 'deadline is not a valid ISO time' },
      };
    }
    if (budget.remainingToDeadline < BUDGET_MIN_REMAINING_MS) {
      return { ok: false, result: { outcome: 'budget-exhausted' } };
    }
    return { ok: true, timerMs: budget.timerMs };
  }

  async readForgeMerge(request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult> {
    const guardReason = guardRequest(request, this.runGh);
    if (guardReason !== null) {
      return { outcome: 'unavailable', code: 'forge-error', reason: guardReason };
    }

    const contextsByName = new Map<string, MergeContextNode>();
    const contexts: ContextsPaginationState = {
      checks: [],
      hasNext: true,
      cursor: null,
      firstPage: null,
      usedCursors: new Set<string>(),
    };
    const threads: ThreadsPaginationState = {
      unresolved: 0,
      hasNext: true,
      cursor: null,
      unknown: false,
      firstPage: null,
      usedCursors: new Set<string>(),
    };
    let meta: MergePrMetaPayload | null = null;
    let pagesRead = 0;

    while (contexts.hasNext || threads.hasNext) {
      if (pagesRead >= MAX_MERGE_READ_PAGES) {
        return { outcome: 'unavailable', code: 'unknown', reason: PAGE_CAP_REASON };
      }
      const budgetCheck = this.checkBudget(request.deadlineIso);
      if (!budgetCheck.ok) {
        return budgetCheck.result;
      }
      const fetched = await this.runPage(request, contexts.cursor, threads.cursor, budgetCheck.timerMs);
      if (fetched.kind !== 'page') {
        return mapFetchFailure(fetched);
      }
      pagesRead += 1;
      if (meta !== null && fetched.meta.liveHeadSha !== meta.liveHeadSha) {
        return { outcome: 'unavailable', code: 'unknown', reason: 'the head oid changed between pages' };
      }
      meta = fetched.meta;
      const contextsResult = applyContextsPage(contexts, contextsByName, fetched.contexts);
      if (contextsResult !== 'ok') {
        return applyRefusal(contextsResult);
      }
      const threadsResult = applyThreadsPage(threads, fetched.threads);
      if (threadsResult !== 'ok') {
        return applyRefusal(threadsResult);
      }
    }

    if (meta === null) {
      return { outcome: 'unavailable', code: 'unknown', reason: 'no forge page was read' };
    }

    const resolvedContexts = buildContextSnapshots(request.requiredContexts, contextsByName, request.posterLogin);

    return {
      outcome: 'ok',
      prState: meta.prState,
      liveHeadSha: meta.liveHeadSha,
      mergeState: meta.mergeState,
      ...(meta.mergeStateDetail === undefined
        ? {}
        : { mergeStateDetail: meta.mergeStateDetail, allChecks: contexts.checks }),
      baseRef: meta.baseRef,
      mergedAtIso: meta.mergedAtIso,
      mergeCommitOid: meta.mergeCommitOid,
      contexts: resolvedContexts,
      unresolvedThreads: threads.unknown ? 'unknown' : threads.unresolved,
    };
  }

  private async runPage(
    request: ReadForgeMergeRequest,
    contextsCursor: string | null,
    threadsCursor: string | null,
    remaining: number,
  ): Promise<RunPageResult> {
    const args = this.graphqlArgs(request, contextsCursor, threadsCursor);
    const raced = await this.runGhWithinTimeout(args, remaining);
    if (raced.kind === 'failed') {
      return { kind: 'unavailable', code: 'forge-error', reason: 'gh api graphql could not complete' };
    }
    if (raced.kind === 'timed-out') {
      return { kind: 'unavailable', code: 'forge-error', reason: 'gh api graphql timed out' };
    }
    const gh = raced.gh;
    if (gh.exitCode !== 0) {
      if (isPullRequestNotFound(gh)) {
        return { kind: 'not-found' };
      }
      return { kind: 'unavailable', code: 'forge-error', reason: `gh api graphql failed (exit ${gh.exitCode})` };
    }
    if (gh.stdout.trim() === '') {
      return { kind: 'unavailable', code: 'forge-error', reason: 'gh api graphql returned no output' };
    }
    if (Buffer.byteLength(gh.stdout, 'utf8') > GRAPHQL_MAX_STDOUT_BYTES) {
      return { kind: 'unavailable', code: 'forge-error', reason: 'gh api graphql output too large' };
    }
    const meta = parseMergePrMeta(gh.stdout, request.withAllChecks);
    if (meta.kind !== 'ok') {
      return meta.kind === 'unreadable'
        ? { kind: 'unavailable', code: 'unreadable', reason: 'gh api graphql returned an unreadable answer' }
        : { kind: 'unavailable', code: 'unknown', reason: meta.reason };
    }
    const contexts = parseMergeContextsPage(gh.stdout, request.withAllChecks);
    if (contexts.kind !== 'page') {
      return contexts.kind === 'unreadable'
        ? { kind: 'unavailable', code: 'unreadable', reason: 'gh api graphql returned an unreadable contexts page' }
        : { kind: 'unavailable', code: 'unknown', reason: contexts.reason };
    }
    const threads = parseReviewThreadsPage(gh.stdout);
    return { kind: 'page', meta, contexts, threads };
  }

  /**
   * Budget rule (plan §3.1): a call is started only while more than 2 s
   * remain to the deadline, and the call itself is raced against
   * `min(timeoutMs, deadlineIso − now)` — the deadline floor is about the
   * pass, never a test hook shrinking the per-call timeout.
   */
  private budget(deadlineIso: string): { readonly remainingToDeadline: number; readonly timerMs: number } | null {
    const nowMs = this.now();
    const deadlineMs = Date.parse(deadlineIso);
    if (!Number.isFinite(deadlineMs)) {
      return null;
    }
    const remainingToDeadline = Math.max(0, deadlineMs - nowMs);
    return { remainingToDeadline, timerMs: Math.min(this.timeoutMs, remainingToDeadline) };
  }

  private graphqlArgs(
    request: ReadForgeMergeRequest,
    contextsCursor: string | null,
    threadsCursor: string | null,
  ): string[] {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${request.withAllChecks === true ? MERGE_READ_ALL_CHECKS_QUERY : MERGE_READ_QUERY}`,
      '-f',
      `owner=${request.repository.owner}`,
      '-f',
      `repo=${request.repository.repo}`,
      '-F',
      `number=${request.pullRequestNumber}`,
    ];
    if (contextsCursor !== null && contextsCursor.trim().length > 0) {
      args.push('-f', `contextsAfter=${contextsCursor}`);
    }
    if (threadsCursor !== null && threadsCursor.trim().length > 0) {
      args.push('-f', `threadsAfter=${threadsCursor}`);
    }
    return args;
  }

  /**
   * One gh invocation raced against its remaining budget: a call that
   * settles after the deadline won must not become an unhandled rejection.
   * The caller maps the three outcomes onto its own result shapes.
   */
  private async runGhWithinTimeout(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<
    | { kind: 'ok'; gh: GhInvocationResult }
    | { kind: 'timed-out' }
    | { kind: 'failed' }
  > {
    const runGh = this.runGh;
    if (runGh === undefined) {
      return { kind: 'failed' };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The subprocess gets the same deadline the race uses, so a hung gh
      // never outlives the caller's budget (CO25: merge wait --max).
      const pending = runGh(args, timeoutMs);
      pending.catch(() => undefined);
      const gh = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(GRAPHQL_TIMED_OUT)), timeoutMs);
        }),
      ]);
      return { kind: 'ok', gh };
    } catch (error) {
      if (error instanceof Error && error.message === GRAPHQL_TIMED_OUT) {
        return { kind: 'timed-out' };
      }
      return { kind: 'failed' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
