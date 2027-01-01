// The extra-root worktree cleanup: every guard, the happy path, the idle windows, the forge read and the dry run,
// over a fake host; plus the real host over a throwaway git repository.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EXTRA_ROOT_MERGED_IDLE_MS,
  EXTRA_ROOT_MERGED_UNCERTAIN_IDLE_MS,
  EXTRA_ROOT_UNMERGED_IDLE_MS,
  extraRootRefusal,
  sweepExtraRoots,
  type CwdProbe,
  type ExtraRootForge,
  type ExtraRootHost,
  type ExtraRootWorktree,
  type ExtraRootsInput,
} from '../conductor-extra-root-gc.js';
import { createExtraRootHost, isCwdOfLiveProcess, parseWorktreeList } from '../conductor-extra-root-host.js';
import { decisionOfSummary, sweepWorktrees } from '../conductor-worktree-gc.js';
import type { ResolvedConductorReaperPolicy } from '@fleet/installation';
import type { NestedCommitsAnswer } from '@fleet/work-execution';
import type { FleetCliRuntime } from '../composition.js';

const NOW_MS = Date.parse('2026-12-14T12:00:00.000Z');
const ROOT = { path: '/srv/wt/app', repository: '/srv/app', forge: { owner: 'acme', repo: 'app' } };
const SHA = 'a'.repeat(40);

function wt(name: string, extra: Partial<ExtraRootWorktree> = {}): ExtraRootWorktree {
  return { path: `/srv/wt/app/${name}`, head: SHA, branch: `helper/${name}`, locked: false, prunable: false, ...extra };
}

interface Knobs {
  list?: readonly ExtraRootWorktree[] | null;
  clean?: boolean | null;
  ancestor?: boolean | null;
  pushed?: boolean | null;
  /** Age of the newest file in ms. */
  idleMs?: number | null;
  busy?: CwdProbe | null;
  removeOk?: boolean;
  /** Real path per path; null cannot be resolved; absent: the path itself. */
  real?: Record<string, string | null>;
  /** The HEAD read just before removal (default: unchanged). */
  headAtRemove?: string | null;
  /** The answer of the search for nested commits (default: none). */
  nested?: NestedCommitsAnswer;
}

function fakeHost(knobs: Knobs = {}): ExtraRootHost & { removed: string[]; calls: string[] } {
  const removed: string[] = [];
  const calls: string[] = [];
  const pick = <T>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value);
  return {
    removed,
    calls,
    async listWorktrees() {
      return pick(knobs.list, [{ path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false }, wt('one')]);
    },
    async isTrackedClean() { return pick(knobs.clean, true); },
    async isAncestorOfOriginMain() { calls.push('ancestor'); return pick(knobs.ancestor, true); },
    async isInRemoteBranch() { calls.push('pushed'); return pick(knobs.pushed, true); },
    async anyModifiedSince(_path, sinceMs) {
      const idle = pick(knobs.idleMs, 10 * 24 * 3_600_000);
      return idle === null ? null : NOW_MS - idle >= sinceMs;
    },
    async isCwdOfLiveProcess() { return pick(knobs.busy, 'free' as CwdProbe | null); },
    async realPath(path) { return knobs.real !== undefined && path in knobs.real ? (knobs.real[path] as string | null) : path; },
    async readHead() { return pick(knobs.headAtRemove, SHA); },
    async nestedCommits() { return pick(knobs.nested, 'none' as NestedCommitsAnswer); },
    async removeWorktree(_repo, path) { removed.push(path); return pick(knobs.removeOk, true); },
  };
}

function run(host: ExtraRootHost, over: Partial<ExtraRootsInput> = {}) {
  return sweepExtraRoots({
    roots: [ROOT],
    homeDir: '/home/op',
    poolRoots: ['/pool/worktrees'],
    records: { paths: new Set(), runIds: new Set() },
    host,
    nowMs: NOW_MS,
    dryRun: false,
    ...over,
  });
}

function completed(summary: Awaited<ReturnType<typeof run>>) {
  if (summary.outcome !== 'completed') {
    throw new Error(`not completed: ${summary.reason}`);
  }
  return summary;
}

describe('extra-root worktree cleanup guards', () => {
  it('removes a registered, clean, merged, idle entry with git worktree remove only (happy path)', async () => {
    const host = fakeHost();
    const summary = completed(await run(host));
    expect(host.removed).toEqual(['/srv/wt/app/one']);
    expect(summary).toMatchObject({ roots: 1, registered: 1, candidates: 1, removed: 1, refused: 0, skipped: 0, capped: false });
    expect(summary.wouldRemove).toBeUndefined();
  });

  it('never touches the clone itself or an entry outside the root, and counts only direct children', async () => {
    const host = fakeHost({
      list: [
        { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false },
        wt('one', { path: '/srv/elsewhere/one' }),
        wt('two', { path: '/srv/wt/app/two/nested' }),
        wt('three', { path: '/srv/wt/app2/three' }),
      ],
    });
    const summary = completed(await run(host));
    expect(summary.registered).toBe(0);
    expect(host.removed).toEqual([]);
  });

  it('refuses an entry a conductor run records (path, run id name, or fleet/<runId> branch)', async () => {
    for (const [records, entry] of [
      [{ paths: new Set(['/srv/wt/app/one']), runIds: new Set<string>() }, wt('one')],
      [{ paths: new Set<string>(), runIds: new Set(['run-1']) }, wt('run-1')],
      [{ paths: new Set<string>(), runIds: new Set(['run-2']) }, wt('x', { branch: 'fleet/run-2' })],
    ] as const) {
      const host = fakeHost({ list: [{ path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false }, entry] });
      const summary = completed(await run(host, { records }));
      expect(host.removed).toEqual([]);
      expect(summary.refusedByCode).toEqual({ recorded: 1 });
    }
  });

  it('removes nothing when the records could not be read', async () => {
    const host = fakeHost();
    expect(await run(host, { records: null })).toEqual({ outcome: 'unknown', reason: 'records-unreadable' });
    expect(host.removed).toEqual([]);
  });

  it('refuses a dirty tracked tree', async () => {
    const host = fakeHost({ clean: false });
    expect(completed(await run(host)).refusedByCode).toEqual({ dirty: 1 });
    expect(host.removed).toEqual([]);
  });

  it('refuses a locked, a prunable and a headless entry', async () => {
    const base = { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false };
    const host = fakeHost({ list: [base, wt('a', { locked: true }), wt('b', { prunable: true }), wt('c', { head: null })] });
    expect(completed(await run(host)).refusedByCode).toEqual({ locked: 1, prunable: 1, 'no-head': 1 });
    expect(host.removed).toEqual([]);
  });

  it('refuses an entry that is the cwd of a live process', async () => {
    const host = fakeHost({ busy: 'in-use' });
    expect(completed(await run(host)).refusedByCode).toEqual({ busy: 1 });
    expect(host.removed).toEqual([]);
  });

  it('refuses unmerged work that is not pushed, and removes it once pushed and idle for 24 hours', async () => {
    const unpushed = fakeHost({ ancestor: false, pushed: false });
    expect(completed(await run(unpushed)).refusedByCode).toEqual({ unpushed: 1 });
    expect(unpushed.removed).toEqual([]);
    const pushed = fakeHost({ ancestor: false, pushed: true, idleMs: EXTRA_ROOT_UNMERGED_IDLE_MS + 1000 });
    expect(completed(await run(pushed)).removed).toBe(1);
  });

  it('keeps unmerged pushed work idle for under 24 hours', async () => {
    const host = fakeHost({ ancestor: false, pushed: true, idleMs: EXTRA_ROOT_UNMERGED_IDLE_MS - 60_000 });
    expect(completed(await run(host)).refusedByCode).toEqual({ recent: 1 });
    expect(host.removed).toEqual([]);
  });

  it('removes merged work after one hour of quiet, not before', async () => {
    const young = fakeHost({ ancestor: true, idleMs: EXTRA_ROOT_MERGED_IDLE_MS - 60_000 });
    expect(completed(await run(young)).refusedByCode).toEqual({ recent: 1 });
    const old = fakeHost({ ancestor: true, idleMs: EXTRA_ROOT_MERGED_IDLE_MS + 60_000 });
    expect(completed(await run(old)).removed).toBe(1);
  });

  it('counts a merged-or-closed pull request with exactly this head as merged, with no push needed', async () => {
    const forge: ExtraRootForge = {
      readPullRequest: vi.fn(async () => ({ outcome: 'found' as const, pullRequest: { state: 'closed' as const, headSha: SHA } })),
    };
    const host = fakeHost({ ancestor: false, pushed: false, idleMs: 2 * 3_600_000 });
    expect(completed(await run(host, { forge })).removed).toBe(1);
    expect(forge.readPullRequest).toHaveBeenCalledWith(expect.objectContaining({ repository: ROOT.forge, ref: { kind: 'branch', branchName: 'helper/one' } }));
  });

  it('does not trust a pull request whose head differs, an open one, or a failing read: it falls back to ancestry and the 24 hour rule', async () => {
    const reads = [
      async () => ({ outcome: 'found' as const, pullRequest: { state: 'merged' as const, headSha: 'b'.repeat(40) } }),
      async () => ({ outcome: 'found' as const, pullRequest: { state: 'open' as const, headSha: SHA } }),
      async () => ({ outcome: 'unavailable' as const }),
      async () => { throw new Error('boom'); },
    ];
    for (const readPullRequest of reads) {
      const host = fakeHost({ ancestor: false, pushed: true, idleMs: 2 * 3_600_000 });
      const summary = completed(await run(host, { forge: { readPullRequest } }));
      expect(summary.refusedByCode).toEqual({ recent: 1 });
      expect(host.removed).toEqual([]);
    }
  });

  it('reads no pull request for a root without a forge repository', async () => {
    const forge: ExtraRootForge = { readPullRequest: vi.fn(async () => ({ outcome: 'not-found' as const })) };
    const host = fakeHost({ ancestor: false, pushed: false });
    await run(host, { forge, roots: [{ path: ROOT.path, repository: ROOT.repository }] });
    expect(forge.readPullRequest).not.toHaveBeenCalled();
  });

  it('refuses on any unreadable answer', async () => {
    for (const knobs of [{ clean: null }, { busy: null }, { ancestor: null, pushed: true }, { ancestor: false, pushed: null }, { idleMs: null }] as Knobs[]) {
      const host = fakeHost(knobs);
      expect(completed(await run(host)).refusedByCode).toEqual({ unknown: 1 });
      expect(host.removed).toEqual([]);
    }
    const unreadable = fakeHost({ list: null });
    expect(completed(await run(unreadable)).refusedByCode).toEqual({ 'list-unreadable': 1 });
  });

  it('reports a removal git refuses, and never retries or forces it', async () => {
    const host = fakeHost({ removeOk: false });
    const summary = completed(await run(host));
    expect(summary).toMatchObject({ candidates: 1, removed: 0, refused: 1, refusedByCode: { 'remove-refused': 1 } });
    expect(host.removed).toHaveLength(1);
  });

  it('honours the removal bound and the deadline, counting the rest as skipped', async () => {
    const base = { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false };
    const list = [base, wt('a'), wt('b'), wt('c')];
    const bounded = completed(await run(fakeHost({ list }), { maxRemovals: 1 }));
    expect(bounded).toMatchObject({ removed: 1, skipped: 2, capped: true });
    const late = completed(await run(fakeHost({ list }), { deadlineAtMs: Date.now() - 1 }));
    expect(late).toMatchObject({ removed: 0, skipped: 3, capped: true });
    const lost = completed(await run(fakeHost({ list }), { renew: async () => false }));
    expect(lost).toMatchObject({ removed: 0, capped: true });
  });

  it('a dry run removes nothing and lists the candidates by name', async () => {
    const base = { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false };
    const host = fakeHost({ list: [base, wt('a'), wt('b', { locked: true }), wt('c')] });
    const summary = completed(await run(host, { dryRun: true }));
    expect(host.removed).toEqual([]);
    expect(summary).toMatchObject({ candidates: 2, removed: 0, refused: 1, wouldRemove: ['a', 'c'] });
  });

  it('refuses a root that is the filesystem root, home, or the conductor pool', async () => {
    expect(extraRootRefusal({ path: '/', repository: '/r' }, '/home/op', [])).toBe('filesystem-root');
    expect(extraRootRefusal({ path: '/home/op', repository: '/r' }, '/home/op', [])).toBe('home');
    expect(extraRootRefusal({ path: '/home', repository: '/r' }, '/home/op', [])).toBe('home');
    expect(extraRootRefusal({ path: '/pool/worktrees', repository: '/r' }, '/home/op', ['/pool/worktrees'])).toBe('pool-root');
    expect(extraRootRefusal({ path: '/pool/worktrees/x', repository: '/r' }, '/home/op', ['/pool/worktrees'])).toBe('pool-root');
    expect(extraRootRefusal({ path: '/pool', repository: '/r' }, '/home/op', ['/pool/worktrees'])).toBe('pool-root');
    expect(extraRootRefusal({ path: '/home/op/Projects/.worktrees/app', repository: '/r' }, '/home/op', ['/pool/worktrees'])).toBeNull();
    const host = fakeHost();
    const summary = completed(await run(host, { roots: [{ path: '/home/op', repository: '/srv/app' }] }));
    expect(summary.refusedByCode).toEqual({ 'root-home': 1 });
    expect(host.removed).toEqual([]);
  });
});

describe('live-process cwd check', () => {
  it('reports in-use for a readable cwd inside the path, free for one elsewhere, and a vanished pid as free', async () => {
    const proc = mkdtempSync(join(tmpdir(), 'fake-proc-'));
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'cwd-target-')));
    try {
      mkdirSync(join(proc, '10'));
      symlinkSync('/srv/elsewhere', join(proc, '10', 'cwd'));
      mkdirSync(join(proc, 'self'));
      mkdirSync(join(proc, '13'));
      expect(await isCwdOfLiveProcess(target, proc)).toBe('free');
      mkdirSync(join(proc, '11'));
      symlinkSync(`${target}/sub`, join(proc, '11', 'cwd'));
      expect(await isCwdOfLiveProcess(target, proc)).toBe('in-use');
      rmSync(join(proc, '11'), { recursive: true });
      // A cwd that fails for a reason other than gone or denied (here: not a link) fails closed.
      mkdirSync(join(proc, '12', 'cwd'), { recursive: true });
      expect(await isCwdOfLiveProcess(target, proc)).toBe('in-use');
    } finally {
      rmSync(proc, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('reports uncertain when a process cwd is permission-denied and none is inside the path', async () => {
    const proc = mkdtempSync(join(tmpdir(), 'fake-proc-'));
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'cwd-target-')));
    try {
      mkdirSync(join(proc, '20'));
      symlinkSync('/srv/elsewhere', join(proc, '20', 'cwd'));
      chmodSync(join(proc, '20'), 0o000);
      const denied = await isCwdOfLiveProcess(target, proc);
      chmodSync(join(proc, '20'), 0o755);
      // Running as root nothing is denied, so the probe then simply sees a free process.
      expect(denied).toBe(process.getuid?.() === 0 ? 'free' : 'uncertain');
    } finally {
      chmodSync(join(proc, '20'), 0o755);
      rmSync(proc, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('an uncertain probe needs 6 hours of quiet for merged work: 2 hours is refused, 7 hours is removed', async () => {
    const young = fakeHost({ busy: 'uncertain', ancestor: true, idleMs: 2 * 3_600_000 });
    const refused = completed(await run(young));
    expect(refused.refusedByCode).toEqual({ recent: 1 });
    expect(refused.uncertain).toBe(1);
    expect(young.removed).toEqual([]);
    const old = fakeHost({ busy: 'uncertain', ancestor: true, idleMs: EXTRA_ROOT_MERGED_UNCERTAIN_IDLE_MS + 3_600_000 });
    const removed = completed(await run(old));
    expect(removed).toMatchObject({ removed: 1, uncertain: 1 });
  });

  it('an uncertain probe keeps the 24 hour rule for unmerged work, and a certain one is not counted', async () => {
    const unmerged = fakeHost({ busy: 'uncertain', ancestor: false, pushed: true, idleMs: 7 * 3_600_000 });
    expect(completed(await run(unmerged)).refusedByCode).toEqual({ recent: 1 });
    const certain = completed(await run(fakeHost({ ancestor: true, idleMs: 2 * 3_600_000 })));
    expect(certain).toMatchObject({ removed: 1, uncertain: 0 });
  });

  it('a readable in-use process blocks the entry outright, however long it has been idle', async () => {
    const host = fakeHost({ busy: 'in-use', ancestor: true, idleMs: 30 * 24 * 3_600_000 });
    expect(completed(await run(host)).refusedByCode).toEqual({ busy: 1 });
    expect(host.removed).toEqual([]);
  });
});

describe('the check just before removal', () => {
  it('refuses an entry a process entered between the judgment and the removal', async () => {
    const host = fakeHost();
    let probes = 0;
    host.isCwdOfLiveProcess = async () => (++probes === 1 ? 'free' : 'in-use');
    const summary = completed(await run(host));
    expect(probes).toBe(2);
    expect(summary).toMatchObject({ candidates: 1, removed: 0, refusedByCode: { 'busy-at-remove': 1 } });
    expect(host.removed).toEqual([]);
  });

  it('refuses an entry whose tracked tree became dirty, or whose probe or clean check cannot be read, at removal', async () => {
    for (const [late, code] of [
      [{ clean: false }, 'dirty-at-remove'],
      [{ clean: null }, 'dirty-at-remove'],
      [{ busy: null }, 'busy-at-remove'],
    ] as const) {
      const host = fakeHost();
      let calls = 0;
      const first = { busy: 'free' as const, clean: true };
      host.isCwdOfLiveProcess = async () => (++calls === 1 ? first.busy : 'busy' in late ? late.busy : 'free');
      let cleanCalls = 0;
      host.isTrackedClean = async () => (++cleanCalls === 1 ? first.clean : 'clean' in late ? late.clean : true);
      expect(completed(await run(host)).refusedByCode).toEqual({ [code]: 1 });
      expect(host.removed).toEqual([]);
    }
  });

  it('an uncertain probe at removal does not block merged work that already passed the 6 hour window', async () => {
    const host = fakeHost({ busy: 'uncertain', ancestor: true, idleMs: 7 * 3_600_000 });
    let probes = 0;
    const probe = host.isCwdOfLiveProcess;
    host.isCwdOfLiveProcess = async (path) => { probes += 1; return probe(path); };
    const summary = completed(await run(host));
    expect(probes).toBe(2);
    expect(summary).toMatchObject({ removed: 1, refused: 0, uncertain: 1 });
    expect(host.removed).toEqual(['/srv/wt/app/one']);
  });

  it('free at judgment with 2 hours idle, then uncertain at removal, is refused; with 7 hours idle it is removed', async () => {
    for (const [idleMs, removed] of [[2 * 3_600_000, 0], [7 * 3_600_000, 1]] as const) {
      const host = fakeHost({ ancestor: true, idleMs });
      let probes = 0;
      host.isCwdOfLiveProcess = async () => (++probes === 1 ? 'free' : 'uncertain');
      const summary = completed(await run(host));
      expect(summary.removed).toBe(removed);
      expect(summary.refusedByCode).toEqual(removed === 0 ? { 'busy-at-remove': 1 } : {});
      expect(host.removed).toHaveLength(removed);
    }
  });

  it('a dry run does not re-check, so it lists the same candidates', async () => {
    const host = fakeHost();
    let probes = 0;
    host.isCwdOfLiveProcess = async () => { probes += 1; return 'free'; };
    completed(await run(host, { dryRun: true }));
    expect(probes).toBe(1);
  });
});

describe('repositories nested in an extra-root worktree', () => {
  it('keeps an extra-root worktree with unpublished nested commits', async () => {
    const host = fakeHost({ nested: 'present' });
    const summary = completed(await run(host));
    expect(summary).toMatchObject({ candidates: 0, removed: 0, refused: 1, refusedByCode: { 'nested-commits': 1 } });
    expect(host.removed).toEqual([]);
  });

  it('keeps an extra-root worktree when the search does not answer', async () => {
    const unknown = fakeHost({ nested: 'unknown' });
    expect(completed(await run(unknown)).refusedByCode).toEqual({ unknown: 1 });
    expect(unknown.removed).toEqual([]);
    const throwing = fakeHost();
    throwing.nestedCommits = async () => { throw new Error('the search did not answer'); };
    expect(completed(await run(throwing)).refusedByCode).toEqual({ unknown: 1 });
    expect(throwing.removed).toEqual([]);
  });

  it('keeps a worktree whose repository appeared before the removal', async () => {
    const host = fakeHost();
    let answers = 0;
    host.nestedCommits = async () => (++answers === 1 ? 'none' : 'present');
    const summary = completed(await run(host));
    expect(summary).toMatchObject({ candidates: 1, removed: 0, refused: 1, refusedByCode: { 'nested-commits': 1 } });
    expect(host.removed).toEqual([]);
  });

  it('keeps a worktree when the second look at its nested repositories is unknown or throws', async () => {
    // The judgment proved none; the second look must not let the entry through on an answer it does not know.
    const unknown = fakeHost();
    let unknownAnswers = 0;
    unknown.nestedCommits = async () => (++unknownAnswers === 1 ? 'none' : 'unknown');
    const unknownSummary = completed(await run(unknown));
    expect(unknownSummary).toMatchObject({ candidates: 1, removed: 0, refused: 1, refusedByCode: { unknown: 1 } });
    expect(unknown.removed).toEqual([]);
    // A throw in the second look is the removal's own refusal code, never a removed entry.
    const throwing = fakeHost();
    let throwAnswers = 0;
    throwing.nestedCommits = async () => {
      throwAnswers += 1;
      if (throwAnswers > 1) {
        throw new Error('the search did not answer');
      }
      return 'none';
    };
    const throwingSummary = completed(await run(throwing));
    expect(throwingSummary).toMatchObject({ candidates: 1, removed: 0, refused: 1, refusedByCode: { 'busy-at-remove': 1 } });
    expect(throwing.removed).toEqual([]);
  });

  it('lists the same worktrees in a dry run as in a live run', async () => {
    const dry = completed(await run(fakeHost(), { dryRun: true }));
    const live = completed(await run(fakeHost()));
    expect(dry.wouldRemove).toEqual(['one']);
    expect(live.removed).toBe(1);
    // A worktree with a nested repository is in neither list.
    const keptDry = completed(await run(fakeHost({ nested: 'present' }), { dryRun: true }));
    const keptLive = completed(await run(fakeHost({ nested: 'present' })));
    expect(keptDry.wouldRemove).toEqual([]);
    expect(keptLive.removed).toBe(0);
  });
});

describe('real paths and a moved HEAD', () => {
  it('refuses an entry whose HEAD moved after the judgment, though the tree is clean and old', async () => {
    const host = fakeHost({ headAtRemove: 'c'.repeat(40) });
    const summary = completed(await run(host));
    expect(summary).toMatchObject({ candidates: 1, removed: 0, refusedByCode: { 'head-moved': 1 } });
    expect(host.removed).toEqual([]);
    const unreadable = fakeHost({ headAtRemove: null });
    expect(completed(await run(unreadable)).refusedByCode).toEqual({ 'head-moved': 1 });
  });

  it('refuses a root that is an alias into the pool or home, and one that cannot be resolved', async () => {
    for (const [target, code] of [['/pool/worktrees/inner', 'root-pool-root'], ['/home/op', 'root-home'], ['/', 'root-filesystem-root']] as const) {
      const host = fakeHost({ real: { [ROOT.path]: target } });
      const summary = completed(await run(host));
      expect(summary.refusedByCode).toEqual({ [code]: 1 });
      expect(host.removed).toEqual([]);
    }
    const lost = fakeHost({ real: { [ROOT.path]: null } });
    expect(completed(await run(lost)).refusedByCode).toEqual({ 'root-unresolved': 1 });
  });

  it('compares home and pool by real path too', async () => {
    const host = fakeHost({ real: { '/pool-alias': '/srv/wt/app' } });
    const summary = completed(await run(host, { poolRoots: ['/pool-alias'] }));
    expect(summary.refusedByCode).toEqual({ 'root-pool-root': 1 });
  });

  it('refuses a worktree path that is a symlink to elsewhere, or cannot be resolved', async () => {
    const base = { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false };
    const host = fakeHost({
      list: [base, wt('link'), wt('lost'), wt('plain')],
      real: { '/srv/wt/app/link': '/srv/other/place', '/srv/wt/app/lost': null },
    });
    const summary = completed(await run(host));
    expect(summary.refusedByCode).toEqual({ symlinked: 1, unresolved: 1 });
    expect(host.removed).toEqual(['/srv/wt/app/plain']);
  });
});

describe('invalid timestamp', () => {
  it('refuses the whole extra-root sweep at the module when the clock is not finite', async () => {
    const host = fakeHost();
    expect(await run(host, { nowMs: Number.NaN })).toEqual({ outcome: 'unknown', reason: 'invalid-now' });
    expect(host.removed).toEqual([]);
  });
});

describe('the starting root of an extra-root pass', () => {
  const LIB = { path: '/srv/wt/lib', repository: '/srv/lib' };
  const clone = (path: string): ExtraRootWorktree => ({ path, head: SHA, branch: 'main', locked: false, prunable: false });

  /** A host whose listing answers per repository and records the order the roots were visited. */
  function rotatingHost(): ExtraRootHost & { removed: string[]; order: string[] } {
    const order: string[] = [];
    const base = fakeHost();
    return {
      ...base,
      order,
      async listWorktrees(repository: string) {
        order.push(repository);
        return repository === ROOT.repository
          ? [clone(ROOT.repository), wt('app-one')]
          : [clone(LIB.repository), { ...wt('lib-one'), path: `${LIB.path}/lib-one` }];
      },
    };
  }

  it('starts at another extra root in the next hour and visits each root once', async () => {
    const host = rotatingHost();
    const roots = [ROOT, LIB];
    const first = completed(await run(host, { roots }));
    expect(first.removed).toBe(2);
    expect(host.order).toHaveLength(2);
    expect(new Set(host.order)).toEqual(new Set([ROOT.repository, LIB.repository]));
    const firstOrder = [...host.order];
    host.order.length = 0;
    // One hour later the pass begins at the next root around the clock, and still goes once around all of them.
    const second = completed(await run(host, { roots, nowMs: NOW_MS + 3_600_000 }));
    expect(second.removed).toBe(2);
    expect(host.order).toHaveLength(2);
    expect(new Set(host.order)).toEqual(new Set([ROOT.repository, LIB.repository]));
    expect(host.order).not.toEqual(firstOrder);
  });

  it('visits every extra root once when the clock is before the epoch', async () => {
    const host = rotatingHost();
    const roots = [ROOT, LIB];
    const summary = completed(await run(host, { roots, nowMs: -1 }));
    expect(summary.roots).toBe(2);
    // Hour -1 of two roots starts at the second one.
    expect(host.order).toEqual([LIB.repository, ROOT.repository]);
  });

  it('keeps the order of a single extra root', async () => {
    const host = rotatingHost();
    const first = completed(await run(host, { nowMs: NOW_MS }));
    const second = completed(await run(host, { nowMs: NOW_MS + 5 * 3_600_000 }));
    expect(first.removed).toBe(1);
    expect(second.removed).toBe(1);
    expect(host.order).toEqual([ROOT.repository, ROOT.repository]);
    expect(host.removed).toEqual([`${ROOT.path}/app-one`, `${ROOT.path}/app-one`]);
  });
});

describe('parseWorktreeList', () => {
  it('reads path, head, branch, lock and prunable marks', () => {
    const text = [
      `worktree /srv/app\nHEAD ${SHA}\nbranch refs/heads/main`,
      `worktree /srv/wt/app/a\nHEAD ${SHA}\ndetached\nlocked reason`,
      `worktree /srv/wt/app/b\nHEAD ${SHA}\nbranch refs/heads/helper/b\nprunable gitdir file points to non-existent location`,
    ].join('\n\n') + '\n';
    expect(parseWorktreeList(text)).toEqual([
      { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false },
      { path: '/srv/wt/app/a', head: SHA, branch: null, locked: true, prunable: false },
      { path: '/srv/wt/app/b', head: SHA, branch: 'helper/b', locked: false, prunable: true },
    ]);
  });
});

describe('the real host over a throwaway repository', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Git's automatic maintenance is off: newer versions detach it after a commit, and it then removes its lock file
   * under `.git/objects` at a moment of its own, which gives that folder a fresh time after the test set it back.
   */
  function git(cwd: string, ...args: string[]): string {
    return execFileSync(
      'git',
      ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
      { cwd, encoding: 'utf8' },
    );
  }

  /** The real host, with the process table swapped for an empty one (this machine's own table has unreadable entries). */
  function quietHost(): ExtraRootHost {
    const proc = mkdtempSync(join(tmpdir(), 'empty-proc-'));
    dirs.push(proc);
    return { ...createExtraRootHost(), isCwdOfLiveProcess: (path) => isCwdOfLiveProcess(path, proc) };
  }

  /** Sets the times of a tree back, so the idle window sees the whole worktree as old. */
  function age(path: string, when: Date): void {
    if (lstatSync(path).isDirectory()) {
      for (const entry of readdirSync(path)) {
        age(join(path, entry), when);
      }
    }
    utimesSync(path, when, when);
  }

  function fixture() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'extra-root-')));
    dirs.push(base);
    const origin = join(base, 'origin.git');
    const clone = join(base, 'clone');
    const trees = join(base, 'trees');
    mkdirSync(trees);
    git(base, 'init', '-q', '--bare', '-b', 'main', origin);
    // The receiving side of a push reads only its own configuration, not the settings of the command line.
    git(origin, 'config', 'gc.auto', '0');
    git(origin, 'config', 'maintenance.auto', 'false');
    git(base, 'clone', '-q', origin, clone);
    writeFileSync(join(clone, 'f.txt'), 'x\n');
    git(clone, 'add', 'f.txt');
    git(clone, 'commit', '-q', '-m', 'init');
    git(clone, 'push', '-q', 'origin', 'main');
    git(clone, 'worktree', 'add', '-q', '-b', 'helper/one', join(trees, 'one'));
    return { base, clone, trees, one: join(trees, 'one') };
  }

  it('removes a merged, idle, clean worktree and keeps its branch; refuses it while busy or recently changed', async () => {
    const { clone, trees, one } = fixture();
    const host = quietHost();
    const old = new Date('2026-01-01T00:00:00Z');
    for (const path of [one, join(one, 'f.txt'), join(one, '.git')]) {
      utimesSync(path, old, old);
    }
    const input = (over: Partial<ExtraRootsInput>): ExtraRootsInput => ({
      roots: [{ path: trees, repository: clone }],
      homeDir: '/nonexistent-home',
      poolRoots: [],
      records: { paths: new Set(), runIds: new Set() },
      host,
      nowMs: Date.now(),
      dryRun: false,
      ...over,
    });
    // A file touched just now is a recent change: kept.
    writeFileSync(join(one, 'fresh.txt'), 'new');
    const recent = completed(await sweepExtraRoots(input({})));
    expect(recent.refusedByCode).toMatchObject({ recent: 1 });
    expect(existsSync(one)).toBe(true);
    rmSync(join(one, 'fresh.txt'));
    utimesSync(one, old, old);
    // A process standing in the worktree keeps it.
    const stay = completed(await sweepExtraRoots(input({ host: { ...host, isCwdOfLiveProcess: async () => 'in-use' as const } })));
    expect(stay.refusedByCode).toEqual({ busy: 1 });
    // Dry run lists, removes nothing.
    const dry = completed(await sweepExtraRoots(input({ dryRun: true })));
    expect(dry.wouldRemove).toEqual(['one']);
    expect(existsSync(one)).toBe(true);
    const live = completed(await sweepExtraRoots(input({})));
    expect(live.removed).toBe(1);
    expect(existsSync(one)).toBe(false);
    expect(git(clone, 'branch', '--list', 'helper/one')).toContain('helper/one');
  });

  it('reads a dirty tree, an unpushed commit and a missing worktree through the real host', async () => {
    const { clone, trees, one } = fixture();
    const host = quietHost();
    writeFileSync(join(one, 'f.txt'), 'changed\n');
    expect(await host.isTrackedClean(one)).toBe(false);
    git(one, 'checkout', '-q', '--', 'f.txt');
    expect(await host.isTrackedClean(one)).toBe(true);
    writeFileSync(join(one, 'g.txt'), 'g\n');
    git(one, 'add', 'g.txt');
    git(one, 'commit', '-q', '-m', 'own work');
    const head = git(one, 'rev-parse', 'HEAD').trim();
    expect(await host.isAncestorOfOriginMain(clone, head)).toBe(false);
    expect(await host.isInRemoteBranch(clone, head)).toBe(false);
    expect(await host.removeWorktree(clone, join(trees, 'missing'))).toBe(false);
  });

  /** A program that leaves a marker file when it is started, and passes its input on. */
  function markerProgram(base: string): { readonly program: string; readonly marker: string } {
    const program = join(base, 'helper.sh');
    const marker = join(base, 'started');
    writeFileSync(program, `#!/bin/sh\n: > '${marker}'\ncat\n`);
    chmodSync(program, 0o755);
    return { program, marker };
  }

  function sweepInput(clone: string, trees: string): ExtraRootsInput {
    return {
      roots: [{ path: trees, repository: clone }],
      homeDir: '/nonexistent-home',
      poolRoots: [],
      records: { paths: new Set(), runIds: new Set() },
      host: quietHost(),
      nowMs: Date.now(),
      dryRun: false,
    };
  }

  /** Gives the file another time, so that git reads its content again. */
  function touch(path: string): void {
    utimesSync(path, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  }

  it.each([
    ['core.fsmonitor', null],
    ['filter.mark.clean', '* filter=mark\n'],
    ['filter.mark.process', '* filter=mark\n'],
  ])('starts no program that %s names, and keeps the worktree', async (key, attributes) => {
    const { base, clone, trees, one } = fixture();
    const { program, marker } = markerProgram(base);
    git(clone, 'config', key, program);
    if (attributes !== null) {
      writeFileSync(join(clone, '.git', 'info', 'attributes'), attributes);
    }
    age(one, new Date('2026-01-01T00:00:00Z'));
    const host = quietHost();
    const head = git(one, 'rev-parse', 'HEAD').trim();
    const answers = {
      head: await host.readHead(one),
      listed: await host.listWorktrees(clone),
      clean: await host.isTrackedClean(one),
      merged: await host.isAncestorOfOriginMain(clone, head),
      pushed: await host.isInRemoteBranch(clone, head),
      nested: await host.nestedCommits(one),
      removed: await host.removeWorktree(clone, one),
    };
    await sweepExtraRoots(sweepInput(clone, trees));
    expect(existsSync(marker)).toBe(false);
    expect(answers).toEqual({ head, listed: null, clean: null, merged: true, pushed: true, nested: 'none', removed: false });
    expect(existsSync(one)).toBe(true);
    // The program does start for a plain call, so the missing marker above says something.
    touch(join(one, 'f.txt'));
    try {
      git(one, 'status', '--porcelain');
    } catch {
      // A program that does not speak the filter protocol ends the call.
    }
    expect(existsSync(marker)).toBe(true);
  });

  it('keeps a worktree whose .git file names another repository, and starts none of its programs', async () => {
    const { base, clone, trees, one } = fixture();
    const { program, marker } = markerProgram(base);
    const other = join(base, 'other');
    git(base, 'clone', '-q', join(base, 'origin.git'), other);
    writeFileSync(join(one, '.git'), `gitdir: ${join(other, '.git')}\n`);
    const old = new Date('2026-01-01T00:00:00Z');
    age(one, old);
    // The other repository answers clean with the same commit; git itself then refuses the removal.
    const plain = completed(await sweepExtraRoots(sweepInput(clone, trees)));
    expect(plain).toMatchObject({ registered: 1, candidates: 1, removed: 0, refused: 1 });
    expect(existsSync(join(one, 'f.txt'))).toBe(true);
    git(other, 'config', 'core.fsmonitor', program);
    const named = completed(await sweepExtraRoots(sweepInput(clone, trees)));
    expect(existsSync(marker)).toBe(false);
    expect(named.refusedByCode).toEqual({ unknown: 1 });
    expect(named.removed).toBe(0);
    expect(existsSync(join(one, 'f.txt'))).toBe(true);
  });

  it('keeps a real worktree with a nested repository that holds its own commit', async () => {
    const { clone, trees, one } = fixture();
    const host = quietHost();
    // The nested repository is ignored, so the worktree itself is removable; only the search keeps it.
    writeFileSync(join(clone, '.git', 'info', 'exclude'), 'nested/\n');
    const nested = join(one, 'nested');
    mkdirSync(nested);
    git(nested, 'init', '-q', '-b', 'main');
    writeFileSync(join(nested, 'n.txt'), 'n\n');
    git(nested, 'add', 'n.txt');
    git(nested, 'commit', '-q', '-m', 'own work');
    const old = new Date('2026-01-01T00:00:00Z');
    age(one, old);
    const summary = completed(await sweepExtraRoots({
      roots: [{ path: trees, repository: clone }],
      homeDir: '/nonexistent-home',
      poolRoots: [],
      records: { paths: new Set(), runIds: new Set() },
      host,
      nowMs: Date.now(),
      dryRun: false,
    }));
    expect(summary.refusedByCode).toEqual({ 'nested-commits': 1 });
    expect(summary.removed).toBe(0);
    expect(existsSync(one)).toBe(true);
  });
});

describe('sweepWorktrees wiring of the extra roots', () => {
  const NOW = '2026-12-14T12:00:00.000Z';
  const REAPER_BASE = {
    enabled: true, intervalMinutes: 5, graceMinutes: 5, staleStopMinutes: 30,
    repairs: { 'dead-attempt': false, 'leaked-slot': false, 'stale-stop': false, 'stale-attention': false, 'merged-worktree': false, 'park-release': false, 'orphan-session': false },
    worktrees: { retentionHours: 24, maxRemovalsPerPass: 10, passBudgetSeconds: 120, gateJobRetentionDays: 3 },
    disk: { minFreePercent: 15, clearFreePercent: 20 },
    archive: { destination: null, retentionDays: 30, excludeProjects: [] },
  } as unknown as ResolvedConductorReaperPolicy;
  const withRoots = {
    ...REAPER_BASE,
    worktrees: { ...REAPER_BASE.worktrees, extraRoots: [ROOT] },
  } as ResolvedConductorReaperPolicy;

  function runtime(records: { runs?: unknown; attempts?: unknown } = {}): FleetCliRuntime {
    return {
      installation: { hosts: { lane: { worktreeRoot: '/pool/worktrees' } } },
      conductor: {
        halt: { read: vi.fn(async () => ({ state: 'clear', record: null })) },
        killallHalt: { read: vi.fn(async () => ({ state: 'clear' })) },
        laneRunRepository: { list: async () => records.runs ?? [{ runId: 'run-9' }] },
        reapLaneWorktrees: { reapLaneWorktrees: vi.fn(async () => ({ outcome: 'reaped', dryRun: false, removed: [], alreadyRemoved: [], refused: [], skipped: [], journalFailed: [] })) },
        sweepGateJobs: { sweep: vi.fn(async () => ({ outcome: 'swept', removed: 0, keptLive: 0, keptYoung: 0, keptNoExit: 0, refused: 0, hostsFailed: 0, capped: false })) },
        reapZombies: { reapZombies: vi.fn(async () => ({ outcome: 'completed', findings: [], attention: [], repairs: [], worktrees: [], unknown: [] })) },
      },
      coordination: { listProjectProfiles: { listProjectProfiles: vi.fn(async () => ({ outcome: 'listed', profiles: [] })) } },
      execution: {
        attemptRepository: { listAllAttempts: async () => records.attempts ?? [{ worktreePath: '/srv/wt/app/recorded' }] },
        executionJournal: { listActiveReservations: async () => [] },
      },
    } as unknown as FleetCliRuntime;
  }

  const base = { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false };

  it('does nothing and reports nothing when no extra root is configured', async () => {
    const host = fakeHost();
    const summary = await sweepWorktrees({ runtime: runtime(), reaper: REAPER_BASE, nowIso: NOW, dryRun: false, extraRootHost: host });
    expect(summary.extraRoots).toBeUndefined();
    expect(host.calls).toEqual([]);
  });

  it('a dry run lists the candidates and keeps recorded entries; a live sweep removes them with git worktree remove', async () => {
    const list = [base, wt('free'), wt('recorded')];
    const dryHost = fakeHost({ list });
    const dry = await sweepWorktrees({ runtime: runtime(), reaper: withRoots, nowIso: NOW, dryRun: true, extraRootHost: dryHost });
    expect(dry.extraRoots).toMatchObject({ outcome: 'completed', candidates: 1, removed: 0, refusedByCode: { recorded: 1 }, wouldRemove: ['free'] });
    expect(dryHost.removed).toEqual([]);
    const liveHost = fakeHost({ list });
    const live = await sweepWorktrees({ runtime: runtime(), reaper: withRoots, nowIso: NOW, dryRun: false, extraRootHost: liveHost });
    expect(live.extraRoots).toMatchObject({ outcome: 'completed', removed: 1 });
    expect(liveHost.removed).toEqual(['/srv/wt/app/free']);
    expect(decisionOfSummary(live)).toMatchObject({ extraRoots: { removed: 1, candidates: 1 } });
  });

  it('removes nothing when the conductor records cannot be read, and the sweep asks for a retry', async () => {
    const host = fakeHost({ list: [base, wt('free')] });
    const rt = runtime({ attempts: undefined });
    (rt.execution as unknown as { attemptRepository: unknown }).attemptRepository = { listAllAttempts: async () => { throw new Error('boom'); } };
    const summary = await sweepWorktrees({ runtime: rt, reaper: withRoots, nowIso: NOW, dryRun: false, extraRootHost: host });
    expect(summary.extraRoots).toEqual({ outcome: 'unknown', reason: 'records-unreadable' });
    expect(summary.retrySoon).toBe(true);
    expect(host.removed).toEqual([]);
  });

  it('refuses the extra-root sweep when nowIso is not a timestamp', async () => {
    const host = fakeHost({ list: [base, wt('free')] });
    const summary = await sweepWorktrees({ runtime: runtime(), reaper: withRoots, nowIso: 'not-a-time', dryRun: false, extraRootHost: host });
    expect(summary.extraRoots).toEqual({ outcome: 'unknown', reason: 'invalid-now' });
    expect(host.removed).toEqual([]);
  });

  it('is off with the reaper off, and runs once per manual command', async () => {
    const host = fakeHost();
    const off = { ...withRoots, enabled: false } as ResolvedConductorReaperPolicy;
    expect((await sweepWorktrees({ runtime: runtime(), reaper: off, nowIso: NOW, dryRun: false, extraRootHost: host })).extraRoots).toBeUndefined();
    const later = await sweepWorktrees({ runtime: runtime(), reaper: withRoots, nowIso: NOW, dryRun: false, skipExtraRoots: true, extraRootHost: host });
    expect(later.extraRoots).toBeUndefined();
    // A direct caller (including a --dry-run one) that only skips the parked release still runs the extra roots.
    const direct = await sweepWorktrees({ runtime: runtime(), reaper: withRoots, nowIso: NOW, dryRun: false, skipParkedRelease: true, extraRootHost: fakeHost({ list: [base] }) });
    expect(direct.extraRoots).toMatchObject({ outcome: 'completed', registered: 0 });
    expect(host.removed).toEqual([]);
  });
});
