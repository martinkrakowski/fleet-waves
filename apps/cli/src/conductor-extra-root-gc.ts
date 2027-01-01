/**
 * Extra-root worktree cleanup: the opt-in `policy.conductor.reaper.worktrees.extraRoots` of an installation.
 *
 * The conductor's own sweeps cover only the conductor pool and recorded runs. Helper and release worktrees that
 * live elsewhere (registered in an operator's clone) pile up, so an installation may name further roots. An entry
 * under such a root is removed only when ALL of these hold:
 *  1. it is a registered worktree of the root's repository (an unregistered directory is never touched);
 *  2. no conductor run records it (attempt path, run id as name, or `fleet/<runId>` branch);
 *  3. it is not locked and not prunable, and its HEAD is known;
 *  4. its path is not the working directory of any live process;
 *  5. its tracked tree is clean;
 *  6. its HEAD is an ancestor of origin/main, or a merged-or-closed pull request of its branch has exactly this head,
 *     or (neither) a remote branch contains the HEAD;
 *  7. no file in it changed within the idle window: one hour for merged or closed work, 24 hours otherwise;
 *  8. no repository nested in it holds a commit of its own: the search must answer `none`, and an answer that is not
 *     known refuses the entry.
 * Removal is `git worktree remove` without force: never a recursive delete, never a repository-wide prune. Any
 * answer that cannot be read refuses the entry. Counts and codes are reported; a dry run also lists the names that
 * would be removed.
 *
 * This module decides; every filesystem, process and git call goes through `ExtraRootHost`.
 */

import type { ConductorReaperExtraRoot } from '@fleet/installation';
import type { NestedCommitsAnswer } from '@fleet/work-execution';

/** One worktree of a repository, as `git worktree list --porcelain` reports it. */
export interface ExtraRootWorktree {
  readonly path: string;
  readonly head: string | null;
  /** The short branch name; null when detached. */
  readonly branch: string | null;
  readonly locked: boolean;
  readonly prunable: boolean;
}

/** The outside world of the sweep; a null answer means "could not be read" and refuses the entry. */
export interface ExtraRootHost {
  /** Registered worktrees of the clone, the clone's own first; null when unreadable. */
  listWorktrees(repository: string): Promise<readonly ExtraRootWorktree[] | null>;
  /** True when no tracked file is modified, staged or unmerged. */
  isTrackedClean(path: string): Promise<boolean | null>;
  isAncestorOfOriginMain(repository: string, sha: string): Promise<boolean | null>;
  isInRemoteBranch(repository: string, sha: string): Promise<boolean | null>;
  /** True when any file or directory under `path` was modified at or after `sinceMs`. */
  anyModifiedSince(path: string, sinceMs: number): Promise<boolean | null>;
  /**
   * Whether a live process stands in `path` (or below it): `in-use` for a readable cwd inside it, `uncertain` when
   * some process's cwd could not be read (permission denied) and none was seen inside, `free` otherwise.
   */
  isCwdOfLiveProcess(path: string): Promise<CwdProbe | null>;
  /** The real path (symlinks resolved); null when it cannot be resolved. */
  realPath(path: string): Promise<string | null>;
  /** The commit the worktree's HEAD names now; null when unreadable. */
  readHead(path: string): Promise<string | null>;
  /**
   * Whether a repository nested in the worktree holds a commit that is on no remote branch: `none` when it is proven
   * that there is none, `present` when one may hold one, `unknown` when anything about the answer is uncertain.
   */
  nestedCommits(path: string): Promise<NestedCommitsAnswer>;
  /** `git worktree remove` (no force). */
  removeWorktree(repository: string, path: string): Promise<boolean>;
}

/** The pull-request read the sweep may use; absent or failing falls back to ancestry. */
export interface ExtraRootForge {
  readPullRequest(request: {
    readonly ref: { readonly kind: 'branch'; readonly branchName: string };
    readonly repository: { readonly owner: string; readonly repo: string };
    readonly timeoutMs: number;
  }): Promise<
    | {
        readonly outcome: 'found';
        readonly pullRequest: { readonly state: 'open' | 'merged' | 'closed'; readonly headSha: string };
      }
    | { readonly outcome: 'not-found' | 'unavailable' }
  >;
}

export type CwdProbe = 'in-use' | 'uncertain' | 'free';

/** What the conductor's records say owns worktrees. */
export interface ExtraRootRecords {
  readonly paths: ReadonlySet<string>;
  readonly runIds: ReadonlySet<string>;
}

/** Idle time required of merged or closed work. */
export const EXTRA_ROOT_MERGED_IDLE_MS = 60 * 60 * 1000;
/** Idle time required of merged or closed work when some process could not be inspected. */
export const EXTRA_ROOT_MERGED_UNCERTAIN_IDLE_MS = 6 * 60 * 60 * 1000;
/** Idle time required of work that is not merged (it must also be pushed). */
export const EXTRA_ROOT_UNMERGED_IDLE_MS = 24 * 60 * 60 * 1000;
const FORGE_TIMEOUT_MS = 10_000;

export type ExtraRootsSummary =
  | {
      readonly outcome: 'completed';
      readonly roots: number;
      /** Registered entries under the roots. */
      readonly registered: number;
      /** Entries that passed every guard (removed, or listed in a dry run). */
      readonly candidates: number;
      readonly removed: number;
      /** Entries a guard (or git itself) kept, counted by reason code. */
      readonly refused: number;
      readonly refusedByCode: Readonly<Record<string, number>>;
      /** Entries not looked at because the bound or the deadline came first. */
      readonly skipped: number;
      /** Entries judged while some process's cwd was unreadable (they needed the stricter idle window). */
      readonly uncertain: number;
      readonly capped: boolean;
      /** Dry run only: the directory names that would be removed. */
      readonly wouldRemove?: readonly string[];
    }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface ExtraRootsInput {
  readonly roots: readonly ConductorReaperExtraRoot[];
  readonly homeDir: string;
  /** Every host's `worktreeRoot`: an extra root may not be, contain or sit inside one. */
  readonly poolRoots: readonly string[];
  /** Null when the records could not be read: nothing is removed. */
  readonly records: ExtraRootRecords | null;
  readonly host: ExtraRootHost;
  readonly forge?: ExtraRootForge;
  readonly nowMs: number;
  readonly dryRun: boolean;
  readonly maxRemovals?: number;
  readonly deadlineAtMs?: number;
  readonly renew?: () => Promise<boolean>;
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? '/' : `${root}/`);
}

/** Why a configured root is refused at sweep time, or null when it may be swept. */
export function extraRootRefusal(
  root: ConductorReaperExtraRoot,
  homeDir: string,
  poolRoots: readonly string[],
): string | null {
  const path = trimSlash(root.path);
  if (!path.startsWith('/') || path === '/') {
    return 'filesystem-root';
  }
  if (path === trimSlash(homeDir) || within(trimSlash(homeDir), path)) {
    return 'home';
  }
  for (const pool of poolRoots) {
    const poolPath = trimSlash(pool);
    if (within(path, poolPath) || within(poolPath, path)) {
      return 'pool-root';
    }
  }
  return null;
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function recordedBy(records: ExtraRootRecords, worktree: ExtraRootWorktree): boolean {
  return (
    records.paths.has(worktree.path) ||
    records.runIds.has(nameOf(worktree.path)) ||
    (worktree.branch !== null && records.runIds.has(worktree.branch.replace(/^fleet\//, '')))
  );
}

/** A merged or closed pull request of the branch whose head is exactly `head`; null on any failure. */
async function forgeSaysDone(
  forge: ExtraRootForge | undefined,
  root: ConductorReaperExtraRoot,
  worktree: ExtraRootWorktree,
): Promise<boolean | null> {
  if (forge === undefined || root.forge === undefined || worktree.branch === null || worktree.head === null) {
    return null;
  }
  try {
    const read = await forge.readPullRequest({
      ref: { kind: 'branch', branchName: worktree.branch },
      repository: root.forge,
      timeoutMs: FORGE_TIMEOUT_MS,
    });
    if (read.outcome !== 'found') {
      return null;
    }
    const pr = read.pullRequest;
    return (pr.state === 'merged' || pr.state === 'closed') && pr.headSha === worktree.head;
  } catch {
    return null;
  }
}

/** `strictOk`: the entry also met the uncertain-probe idle window, so a probe that turns uncertain later may not block it. */
type Verdict = { readonly keep: string | null; readonly uncertain?: boolean; readonly strictOk?: boolean };

/** Applies the guards in order, cheapest first; `keep` is the refusal code, null when every guard held. */
/** The refusals that need no outside call. */
function staticRefusal(records: ExtraRootRecords, worktree: ExtraRootWorktree): string | null {
  if (recordedBy(records, worktree)) {
    return 'recorded';
  }
  if (worktree.locked) {
    return 'locked';
  }
  if (worktree.prunable) {
    return 'prunable';
  }
  return worktree.head === null || !/^[0-9a-f]{40,64}$/.test(worktree.head) ? 'no-head' : null;
}

/** Whether the work is merged or closed (`merged`), or the refusal code when it is neither merged nor pushed. */
async function mergedOrPushed(
  input: ExtraRootsInput,
  root: ConductorReaperExtraRoot,
  worktree: ExtraRootWorktree,
  head: string,
): Promise<{ readonly merged: boolean } | { readonly keep: string }> {
  const { host } = input;
  const ancestor = await host.isAncestorOfOriginMain(root.repository, head);
  if (ancestor === true || (await forgeSaysDone(input.forge, root, worktree)) === true) {
    return { merged: true };
  }
  if (ancestor === null) {
    return { keep: 'unknown' };
  }
  const pushed = await host.isInRemoteBranch(root.repository, head);
  if (pushed === null) {
    return { keep: 'unknown' };
  }
  return pushed ? { merged: false } : { keep: 'unpushed' };
}

/**
 * The refusal code of the nested-commit search: `nested-commits` when a nested repository may hold a commit of its
 * own, `unknown` when the answer is not known, null when the search proved that no nested repository holds one.
 */
function nestedRefusal(answer: NestedCommitsAnswer): string | null {
  if (answer === 'present') {
    return 'nested-commits';
  }
  return answer === 'none' ? null : 'unknown';
}

/** Applies the guards in order, cheapest first; `keep` is the refusal code, null when every guard held. */
async function judge(
  input: ExtraRootsInput,
  root: ConductorReaperExtraRoot,
  worktree: ExtraRootWorktree,
  records: ExtraRootRecords,
): Promise<Verdict> {
  const { host, nowMs } = input;
  const fixed = staticRefusal(records, worktree);
  if (fixed !== null) {
    return { keep: fixed };
  }
  const busy = await host.isCwdOfLiveProcess(worktree.path);
  if (busy === null) {
    return { keep: 'unknown' };
  }
  if (busy === 'in-use') {
    return { keep: 'busy' };
  }
  const uncertain = busy === 'uncertain';
  const clean = await host.isTrackedClean(worktree.path);
  if (clean === null) {
    return { keep: 'unknown' };
  }
  if (!clean) {
    return { keep: 'dirty' };
  }
  const state = await mergedOrPushed(input, root, worktree, worktree.head as string);
  if ('keep' in state) {
    return { keep: state.keep };
  }
  const idleMs = !state.merged
    ? EXTRA_ROOT_UNMERGED_IDLE_MS
    : uncertain
      ? EXTRA_ROOT_MERGED_UNCERTAIN_IDLE_MS
      : EXTRA_ROOT_MERGED_IDLE_MS;
  const recent = await host.anyModifiedSince(worktree.path, nowMs - idleMs);
  if (recent === null) {
    return { keep: 'unknown', uncertain };
  }
  if (recent) {
    return { keep: 'recent', uncertain };
  }
  let strictOk = true;
  if (state.merged && !uncertain) {
    strictOk = (await host.anyModifiedSince(worktree.path, nowMs - EXTRA_ROOT_MERGED_UNCERTAIN_IDLE_MS)) === false;
  }
  // The last guard: the search for nested commits is the slow one, so it runs only for an entry every other guard
  // accepted. It belongs here, in the judgment, so a dry run lists the same entries as a live run.
  const nested = nestedRefusal(await host.nestedCommits(worktree.path));
  if (nested !== null) {
    return { keep: nested, uncertain };
  }
  return { keep: null, uncertain, strictOk };
}

/** Just before removal: the nested repositories, the process table and the tracked tree are looked at once more. */
async function recheckBeforeRemove(
  input: ExtraRootsInput,
  worktree: ExtraRootWorktree,
  strictOk: boolean,
): Promise<string | null> {
  const path = worktree.path;
  try {
    // The slow question comes first: the quick ones stay closest to the removal.
    const nested = nestedRefusal(await input.host.nestedCommits(path));
    if (nested !== null) {
      return nested;
    }
    // A commit made since the judgment changes what is being removed: the entry is not removed.
    if ((await input.host.readHead(path)) !== worktree.head) {
      return 'head-moved';
    }
    const busy = await input.host.isCwdOfLiveProcess(path);
    // An uncertain probe is allowed only for an entry that already met the stricter idle window.
    if (busy === null || busy === 'in-use' || (busy === 'uncertain' && !strictOk)) {
      return 'busy-at-remove';
    }
    const clean = await input.host.isTrackedClean(path);
    return clean === true ? null : 'dirty-at-remove';
  } catch {
    return 'busy-at-remove';
  }
}

interface SweepState {
  rootsSwept: number;
  registered: number;
  candidates: number;
  removed: number;
  skipped: number;
  uncertain: number;
  capped: boolean;
  readonly wouldRemove: string[];
  readonly refusedByCode: Map<string, number>;
}

function refuse(state: SweepState, code: string): void {
  state.refusedByCode.set(code, (state.refusedByCode.get(code) ?? 0) + 1);
}

async function safeRealPath(host: ExtraRootHost, path: string): Promise<string | null> {
  try {
    return await host.realPath(path);
  } catch {
    return null;
  }
}

/** The direct children of the root registered in the clone; the clone's own checkout is never one. */
function entriesUnder(listed: readonly ExtraRootWorktree[], rootPath: string, repository: string): readonly ExtraRootWorktree[] {
  return listed
    .slice(1)
    .filter(
      (worktree) =>
        worktree.path !== repository &&
        worktree.path.startsWith(`${rootPath}/`) &&
        !worktree.path.slice(rootPath.length + 1).includes('/'),
    );
}

async function safeJudge(
  input: ExtraRootsInput,
  root: ConductorReaperExtraRoot,
  worktree: ExtraRootWorktree,
  records: ExtraRootRecords,
): Promise<Verdict> {
  try {
    return await judge(input, root, worktree, records);
  } catch {
    return { keep: 'unknown' };
  }
}

async function safeRemove(input: ExtraRootsInput, repository: string, path: string): Promise<boolean> {
  try {
    return await input.host.removeWorktree(repository, path);
  } catch {
    return false;
  }
}

/** True when the bound, the deadline or the lease says no further entry may be looked at. */
async function mustStop(input: ExtraRootsInput, state: SweepState): Promise<boolean> {
  if (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) {
    return true;
  }
  return input.maxRemovals !== undefined && !input.dryRun && state.removed >= input.maxRemovals;
}

async function sweepEntries(
  input: ExtraRootsInput,
  root: ConductorReaperExtraRoot,
  repository: string,
  entries: readonly ExtraRootWorktree[],
  records: ExtraRootRecords,
  state: SweepState,
): Promise<void> {
  for (let index = 0; index < entries.length; index += 1) {
    const worktree = entries[index] as ExtraRootWorktree;
    if (await mustStop(input, state)) {
      state.skipped += entries.length - index;
      state.capped = true;
      return;
    }
    const verdict = await safeJudge(input, root, worktree, records);
    if (verdict.uncertain === true) {
      state.uncertain += 1;
    }
    if (verdict.keep !== null) {
      refuse(state, verdict.keep);
      continue;
    }
    state.candidates += 1;
    if (input.dryRun) {
      state.wouldRemove.push(nameOf(worktree.path));
      continue;
    }
    if (input.renew !== undefined && !(await input.renew())) {
      state.skipped += entries.length - index;
      state.capped = true;
      return;
    }
    const changed = await recheckBeforeRemove(input, worktree, verdict.strictOk !== false);
    if (changed !== null) {
      refuse(state, changed);
      continue;
    }
    if (await safeRemove(input, repository, worktree.path)) {
      state.removed += 1;
    } else {
      refuse(state, 'remove-refused');
    }
  }
}

async function sweepOneRoot(input: ExtraRootsInput, root: ConductorReaperExtraRoot, records: ExtraRootRecords, state: SweepState): Promise<void> {
  const repository = trimSlash(root.repository);
  // Every comparison is made on real paths, so an alias (symlink) cannot walk a root into home or the pool.
  const resolvedRoot = await safeRealPath(input.host, trimSlash(root.path));
  if (resolvedRoot === null) {
    refuse(state, 'root-unresolved');
    return;
  }
  const rootPath = trimSlash(resolvedRoot);
  const homeDir = (await safeRealPath(input.host, input.homeDir)) ?? input.homeDir;
  const poolRoots = await Promise.all(input.poolRoots.map(async (pool) => (await safeRealPath(input.host, pool)) ?? pool));
  const why = extraRootRefusal({ ...root, path: rootPath }, homeDir, poolRoots);
  if (why !== null) {
    refuse(state, `root-${why}`);
    return;
  }
  let listed: readonly ExtraRootWorktree[] | null;
  try {
    listed = await input.host.listWorktrees(repository);
  } catch {
    listed = null;
  }
  if (listed === null) {
    refuse(state, 'list-unreadable');
    return;
  }
  state.rootsSwept += 1;
  const entries = entriesUnder(listed, rootPath, repository);
  state.registered += entries.length;
  const real: ExtraRootWorktree[] = [];
  for (const entry of entries) {
    const resolved = await safeRealPath(input.host, entry.path);
    if (resolved === null) {
      refuse(state, 'unresolved');
    } else if (resolved !== entry.path) {
      refuse(state, 'symlinked');
    } else {
      real.push(entry);
    }
  }
  await sweepEntries(input, root, repository, real, records, state);
}

/** One sweep over every extra root. Never throws; a refused entry is counted and never removed. */
export async function sweepExtraRoots(input: ExtraRootsInput): Promise<ExtraRootsSummary> {
  if (input.records === null) {
    return { outcome: 'unknown', reason: 'records-unreadable' };
  }
  if (!Number.isFinite(input.nowMs)) {
    return { outcome: 'unknown', reason: 'invalid-now' };
  }
  const state: SweepState = {
    rootsSwept: 0,
    registered: 0,
    candidates: 0,
    removed: 0,
    skipped: 0,
    uncertain: 0,
    capped: false,
    wouldRemove: [],
    refusedByCode: new Map(),
  };
  // Rotate the starting root by the hour, so a pass ended by the removal cap or the deadline never starves
  // the roots that happen to be configured later; each pass still goes once around all of them.
  const hour = Math.floor(input.nowMs / 3_600_000);
  const startAt = input.roots.length === 0 ? 0 : ((hour % input.roots.length) + input.roots.length) % input.roots.length;
  for (let visited = 0; visited < input.roots.length; visited += 1) {
    await sweepOneRoot(input, input.roots[(startAt + visited) % input.roots.length] as ConductorReaperExtraRoot, input.records, state);
  }
  const refused = [...state.refusedByCode.values()].reduce((sum, n) => sum + n, 0);
  return {
    outcome: 'completed',
    roots: state.rootsSwept,
    registered: state.registered,
    candidates: state.candidates,
    removed: state.removed,
    refused,
    refusedByCode: Object.fromEntries(state.refusedByCode),
    skipped: state.skipped,
    uncertain: state.uncertain,
    capped: state.capped,
    ...(input.dryRun ? { wouldRemove: state.wouldRemove } : {}),
  };
}
