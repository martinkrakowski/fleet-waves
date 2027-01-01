// Adapter tests for GCU3: `WorkspaceAdapter.removeOrphanWorktree` (every git and
// activity guard of `removeWorktree`, no artifact-manifest gate) and
// `WorkspaceAdapter.listWorktreeRootEntries` (two plain `find` argv calls).
// A recording fake executor scripts every answer; an unscripted argv exits 2.

import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { RemoveOrphanWorktreeRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };
type CannedSpec =
  | Partial<CommandRunResult>
  | ((ctx: { callIndex: number; argv: readonly string[] }) => Partial<CommandRunResult>);

function fakeExecutor(canned: Readonly<Record<string, CannedSpec>>): { executor: CommandExecutorPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const counts = new Map<string, number>();
  return {
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push({ argv, options });
        const joined = argv.join(' ');
        const marker = Object.keys(canned).find((key) => joined.includes(key));
        if (marker === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: 2 };
        }
        const callIndex = counts.get(marker) ?? 0;
        counts.set(marker, callIndex + 1);
        const spec = canned[marker];
        const partial = typeof spec === 'function' ? spec({ callIndex, argv }) : spec;
        return { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${ROOT}/orphan1`;
const BRANCH = 'fleet/orphan1';
const HEAD = 'a'.repeat(40);
const ACTIVITY_ISO = '2026-11-06T00:00:00.000Z';
const QUIET_STAT = '1700000000 2023-11-14 22:13:20.123456789 +0000\n';
const HOST: AttemptRunnerRecord = {
  kind: 'opencode', remotePort: null, host: null, hostName: 'lane-host', agent: null, model: null, variant: null,
};

function adapterFor(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({
    executorForRecordedHost: (recorded): ExecutorForRecordedHostResult =>
      recorded?.hostName === 'lane-host' ? { ok: true, executor } : { ok: false, reason: 'no executor' },
  });
}

function request(overrides: Partial<RemoveOrphanWorktreeRequest> = {}): RemoveOrphanWorktreeRequest {
  return {
    repositoryRoot: CLONE,
    worktreeRoot: ROOT,
    worktreePath: WORKTREE,
    expectedHead: HEAD,
    expectedBranch: BRANCH,
    expectedLastActivityIso: ACTIVITY_ISO,
    recordedHost: HOST,
    ...overrides,
  };
}

const listing = `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\nworktree ${WORKTREE}\nHEAD ${HEAD}\nbranch refs/heads/${BRANCH}\n`;
const listingWithout = `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;

/** Every answer a clean, quiet, removable worktree needs; `overrides` replace single markers. */
function cleanCanned(overrides: Readonly<Record<string, CannedSpec>> = {}): Readonly<Record<string, CannedSpec>> {
  return {
    // The nested-commit probe is asked after the last guard; its answer is
    // scripted FIRST because its text holds `find`, which the walk marker
    // would otherwise read.
    'fleet-nested-commits': { stdout: '' },
    // GCU4: the live-process probe (a clean scan prints nothing and exits 0); it must come before `find`.
    '/proc': { stdout: '', exitCode: 0 },
    'worktree list --porcelain': ({ callIndex }) => ({ stdout: callIndex === 0 ? listing : listingWithout }),
    'pwd -P': ({ argv }) => ({ stdout: `${argv[argv.length - 1]}\n` }),
    'rev-parse HEAD': { stdout: `${HEAD}\n` },
    'status --porcelain --untracked-files=all': { stdout: '' },
    'ls-files -z --stage': { stdout: '' },
    'rev-parse --git-dir': { stdout: `${WORKTREE}/.git\n` },
    'reflog show': { stdout: 'HEAD@{2026-11-05T00:00:00+00:00}\n' },
    'rev-parse --git-path index': { stdout: `${WORKTREE}/.git/index\n` },
    'stat -c': { stdout: QUIET_STAT },
    find: { stdout: QUIET_STAT },
    'test -e': { exitCode: 1 },
    'worktree remove': { exitCode: 0 },
    ...overrides,
  };
}

describe('removeOrphanWorktree', () => {
  it('removes a clean listed worktree with no manifest, and issues exactly one remove with no flags', async () => {
    const { executor, calls } = fakeExecutor(cleanCanned());
    expect(await adapterFor(executor).removeOrphanWorktree(request())).toEqual({ outcome: 'removed', branchTip: HEAD });
    const removes = calls.filter((call) => call.argv.includes('remove'));
    expect(removes).toHaveLength(1);
    const tokens = calls.flatMap((call) => [...call.argv]);
    for (const banned of ['--force', 'prune', 'branch', 'checkout', 'fetch', 'push', 'reset', 'clean', 'update-ref', 'rm']) {
      expect(tokens).not.toContain(banned);
    }
  });

  it('`removeOrphanWorktree` runs worktree remove with the clone pins', async () => {
    const { executor, calls } = fakeExecutor(cleanCanned());
    await adapterFor(executor).removeOrphanWorktree(request());
    const removes = calls.filter((call) => call.argv.includes('remove'));
    expect(removes.map((call) => call.argv)).toEqual([
      [
        'env',
        'GIT_ALLOW_PROTOCOL=none',
        'GIT_NO_LAZY_FETCH=1',
        'GIT_TERMINAL_PROMPT=0',
        'GIT_NO_REPLACE_OBJECTS=1',
        'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
        'git',
        '-C',
        CLONE,
        ...CLONE_GIT_CONFIG_PINS,
        'worktree',
        'remove',
        WORKTREE,
      ],
    ]);
  });

  it('keeps an orphan worktree that holds a repository with unpublished commits', async () => {
    const { executor, calls } = fakeExecutor(cleanCanned({ 'fleet-nested-commits': { stdout: 'own\n' } }));
    expect(await adapterFor(executor).removeOrphanWorktree(request())).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('GCU4: refuses busy, and removes nothing, when a live process is inside or the probe cannot answer', async () => {
    for (const probe of [{ stdout: '/proc/42/cwd\n', exitCode: 0 }, { stdout: '', exitCode: 1 }, { stdout: '', exitCode: 2 }]) {
      const { executor, calls } = fakeExecutor(cleanCanned({ '/proc': probe }));
      expect(await adapterFor(executor).removeOrphanWorktree(request())).toEqual({ outcome: 'refused', reason: 'busy' });
      expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
    }
  });

  it('refuses a request that carries a manifest, without running a command', async () => {
    const { executor, calls } = fakeExecutor(cleanCanned());
    const withManifest = { ...request(), manifest: { kind: 'uncollected' } } as unknown as RemoveOrphanWorktreeRequest;
    expect(await adapterFor(executor).removeOrphanWorktree(withManifest)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });

  it('refuses malformed, out-of-root and unnamed-host requests before any command', async () => {
    const { executor, calls } = fakeExecutor(cleanCanned());
    const adapter = adapterFor(executor);
    expect(await adapter.removeOrphanWorktree(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.removeOrphanWorktree(request({ worktreePath: '/elsewhere/x' }))).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(await adapter.removeOrphanWorktree(request({ worktreePath: `${CLONE}/inside` }))).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(await adapter.removeOrphanWorktree(request({ expectedBranch: 'main' }))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.removeOrphanWorktree(request({ recordedHost: null }))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });

  it('keeps every guard of removeWorktree: head moved, detached, dirty (untracked included), locked, busy, activity moved', async () => {
    const cases: readonly [Readonly<Record<string, CannedSpec>>, string][] = [
      [{ 'rev-parse HEAD': { stdout: `${'b'.repeat(40)}\n` } }, 'head-moved'],
      [{ 'worktree list --porcelain': { stdout: listing.replace(`branch refs/heads/${BRANCH}\n`, 'detached\n') } }, 'detached'],
      [{ 'worktree list --porcelain': { stdout: listing.replace(`branch refs/heads/${BRANCH}`, 'branch refs/heads/other') } }, 'branch-mismatch'],
      [{ 'status --porcelain --untracked-files=all': { stdout: '?? scratch.txt\n' } }, 'dirty'],
      [{ 'status --porcelain --untracked-files=all': { stdout: ' M a.ts\n' } }, 'dirty'],
      [{ 'worktree list --porcelain': { stdout: `${listing}locked\n` } }, 'locked'],
      [{ 'test -e': { exitCode: 0 } }, 'busy'],
      [{ 'stat -c': { stdout: '1893456000 2030-01-01 00:00:00.123456789 +0000\n' }, find: { stdout: '1893456000 2030-01-01 00:00:00.123456789 +0000\n' } }, 'busy'],
    ];
    for (const [overrides, reason] of cases) {
      const { executor, calls } = fakeExecutor(cleanCanned(overrides));
      expect(await adapterFor(executor).removeOrphanWorktree(request()), reason).toEqual({ outcome: 'refused', reason });
      expect(calls.some((call) => call.argv.includes('remove')), reason).toBe(false);
    }
  });

  it('answers unknown, never removed, when the remove or the post-checks do not report', async () => {
    const scenarios: readonly Readonly<Record<string, CannedSpec>>[] = [
      { 'worktree remove': { exitCode: null } },
      { 'test -e': ({ argv }) => (argv.includes(WORKTREE) && argv.length === 3 ? { exitCode: null } : { exitCode: 1 }) },
      { 'worktree list --porcelain': ({ callIndex }) => (callIndex === 0 ? { stdout: listing } : { exitCode: 128 }) },
    ];
    for (const overrides of scenarios) {
      const { executor } = fakeExecutor(cleanCanned(overrides));
      const result = await adapterFor(executor).removeOrphanWorktree(request());
      expect(result.outcome).not.toBe('removed');
    }
    const refused = fakeExecutor(cleanCanned({ 'worktree remove': { exitCode: 1 } }));
    expect(await adapterFor(refused.executor).removeOrphanWorktree(request())).toEqual({ outcome: 'refused', reason: 'git-refused' });
  });
});

describe('listWorktreeRootEntries', () => {
  const dirs = `${ROOT}/run-a\n${ROOT}/run-b\n`;
  const files = `${ROOT}/x.patch\n`;
  const findCanned = (overrides: Readonly<Record<string, CannedSpec>> = {}): Readonly<Record<string, CannedSpec>> => ({
    '-type d': ({ argv }) => ({ stdout: argv.includes('!') ? files : dirs }),
    ...overrides,
  });

  it('lists directories and other files with two plain find argv calls and no shell', async () => {
    const { executor, calls } = fakeExecutor(findCanned());
    const result = await adapterFor(executor).listWorktreeRootEntries({ worktreeRoot: ROOT, recordedHost: HOST });
    expect(result).toEqual({
      outcome: 'listed',
      entries: [
        { name: 'run-a', kind: 'dir' },
        { name: 'run-b', kind: 'dir' },
        { name: 'x.patch', kind: 'file' },
      ],
    });
    expect(calls.map((call) => call.argv)).toEqual([
      ['find', '-H', ROOT, '-mindepth', '1', '-maxdepth', '1', '-type', 'd'],
      ['find', '-H', ROOT, '-mindepth', '1', '-maxdepth', '1', '!', '-type', 'd'],
    ]);
    expect(calls.some((call) => call.argv.includes('sh'))).toBe(false);
  });

  it('is unknown on a non-zero exit, a missing exit code, an error, or an entry that is not <root>/<name>', async () => {
    for (const overrides of [
      { '-type d': { exitCode: 1 } },
      { '-type d': { exitCode: null } },
      { '-type d': { error: 'timeout' } },
      { '-type d': { stdout: `${ROOT}/ok\n/other/root/entry\n` } },
      { '-type d': { stdout: `${ROOT}/deeper/entry\n` } },
      { '-type d': { stdout: `${ROOT}/\n` } },
    ] as const) {
      const { executor } = fakeExecutor(findCanned(overrides));
      const result = await adapterFor(executor).listWorktreeRootEntries({ worktreeRoot: ROOT, recordedHost: HOST });
      expect(result.outcome).toBe('unknown');
    }
  });

  it('is unknown on an invalid request, and never runs a command for one', async () => {
    const { executor, calls } = fakeExecutor(findCanned());
    const adapter = adapterFor(executor);
    for (const bad of [null, { worktreeRoot: 'relative' }, { worktreeRoot: `${ROOT}/` }, { worktreeRoot: `${ROOT}/../x` }]) {
      expect((await adapter.listWorktreeRootEntries(bad as never)).outcome).toBe('unknown');
    }
    expect((await adapter.listWorktreeRootEntries({ worktreeRoot: ROOT, recordedHost: { ...HOST, hostName: 'other' } })).outcome).toBe('unknown');
    expect(calls).toEqual([]);
  });
});
