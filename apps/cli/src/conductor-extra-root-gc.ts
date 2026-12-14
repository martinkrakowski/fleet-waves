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
 *  7. no file in it changed within the idle window: one hour for merged or closed work, 24 hours otherwise.
 * Removal is `git worktree remove` without force: never a recursive delete, never a repository-wide prune. Any
 * answer that cannot be read refuses the entry. Counts and codes are reported; a dry run also lists the names that
 * would be removed.
 *
 * This module decides; every filesystem, process and git call goes through `ExtraRootHost`.
 */

import type { ConductorReaperExtraRoot } from '@fleet/installation';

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
  /** True when a live process has `path` (or a directory below it) as its working directory. */
  isCwdOfLiveProcess(path: string): Promise<boolean | null>;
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

/** What the conductor's records say owns worktrees. */
export interface ExtraRootRecords {
  readonly paths: ReadonlySet<string>;
  readonly runIds: ReadonlySet<string>;
}

/** Idle time required of merged or closed work. */
export const EXTRA_ROOT_MERGED_IDLE_MS = 60 * 60 * 1000;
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

type Verdict = { readonly keep: string } | { readonly keep: null };

/** Applies the guards in order, cheapest first; `keep` is the refusal code, null when every guard held. */
async function judge(
  input: ExtraRootsInput,
  root: ConductorReaperExtraRoot,
  worktree: ExtraRootWorktree,
  records: ExtraRootRecords,
): Promise<Verdict> {
  const { host, nowMs } = input;
  if (recordedBy(records, worktree)) {
    return { keep: 'recorded' };
  }
  if (worktree.locked) {
    return { keep: 'locked' };
  }
  if (worktree.prunable) {
    return { keep: 'prunable' };
  }
  const head = worktree.head;
  if (head === null || !/^[0-9a-f]{40,64}$/.test(head)) {
    return { keep: 'no-head' };
  }
  const busy = await host.isCwdOfLiveProcess(worktree.path);
  if (busy === null) {
    return { keep: 'unknown' };
  }
  if (busy) {
    return { keep: 'busy' };
  }
  const clean = await host.isTrackedClean(worktree.path);
  if (clean === null) {
    return { keep: 'unknown' };
  }
  if (!clean) {
    return { keep: 'dirty' };
  }
  const ancestor = await host.isAncestorOfOriginMain(root.repository, head);
  let merged = ancestor === true;
  if (!merged) {
    merged = (await forgeSaysDone(input.forge, root, worktree)) === true;
  }
  if (!merged) {
    if (ancestor === null) {
      return { keep: 'unknown' };
    }
    const pushed = await host.isInRemoteBranch(root.repository, head);
    if (pushed === null) {
      return { keep: 'unknown' };
    }
    if (!pushed) {
      return { keep: 'unpushed' };
    }
  }
  const idleMs = merged ? EXTRA_ROOT_MERGED_IDLE_MS : EXTRA_ROOT_UNMERGED_IDLE_MS;
  const recent = await host.anyModifiedSince(worktree.path, nowMs - idleMs);
  if (recent === null) {
    return { keep: 'unknown' };
  }
  return recent ? { keep: 'recent' } : { keep: null };
}

/** One sweep over every extra root. Never throws; a refused entry is counted and never removed. */
export async function sweepExtraRoots(input: ExtraRootsInput): Promise<ExtraRootsSummary> {
  if (input.records === null) {
    return { outcome: 'unknown', reason: 'records-unreadable' };
  }
  const records = input.records;
  const refusedByCode = new Map<string, number>();
  const refuse = (code: string): void => {
    refusedByCode.set(code, (refusedByCode.get(code) ?? 0) + 1);
  };
  let rootsSwept = 0;
  let registered = 0;
  let candidates = 0;
  let removed = 0;
  let skipped = 0;
  let capped = false;
  const wouldRemove: string[] = [];
  const bound = input.maxRemovals;
  const expired = (): boolean => input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs;

  for (const root of input.roots) {
    const rootPath = trimSlash(root.path);
    const repository = trimSlash(root.repository);
    const why = extraRootRefusal(root, input.homeDir, input.poolRoots);
    if (why !== null) {
      refuse(`root-${why}`);
      continue;
    }
    let listed: readonly ExtraRootWorktree[] | null;
    try {
      listed = await input.host.listWorktrees(repository);
    } catch {
      listed = null;
    }
    if (listed === null) {
      refuse('list-unreadable');
      continue;
    }
    rootsSwept += 1;
    // Only direct children of the root; the clone's own checkout (first entry) is never a candidate.
    const entries = listed
      .slice(1)
      .filter((worktree) => worktree.path !== repository && worktree.path.startsWith(`${rootPath}/`) && !worktree.path.slice(rootPath.length + 1).includes('/'));
    registered += entries.length;
    for (let index = 0; index < entries.length; index += 1) {
      const worktree = entries[index] as ExtraRootWorktree;
      if (expired() || (bound !== undefined && removed >= bound && !input.dryRun)) {
        skipped += entries.length - index;
        capped = true;
        break;
      }
      let verdict: Verdict;
      try {
        verdict = await judge(input, root, worktree, records);
      } catch {
        verdict = { keep: 'unknown' };
      }
      if (verdict.keep !== null) {
        refuse(verdict.keep);
        continue;
      }
      candidates += 1;
      if (input.dryRun) {
        wouldRemove.push(nameOf(worktree.path));
        continue;
      }
      if (input.renew !== undefined && !(await input.renew())) {
        skipped += entries.length - index;
        capped = true;
        break;
      }
      let ok = false;
      try {
        ok = await input.host.removeWorktree(repository, worktree.path);
      } catch {
        ok = false;
      }
      if (ok) {
        removed += 1;
      } else {
        refuse('remove-refused');
      }
    }
  }
  const refused = [...refusedByCode.values()].reduce((sum, n) => sum + n, 0);
  return {
    outcome: 'completed',
    roots: rootsSwept,
    registered,
    candidates,
    removed,
    refused,
    refusedByCode: Object.fromEntries(refusedByCode),
    skipped,
    capped,
    ...(input.dryRun ? { wouldRemove } : {}),
  };
}
