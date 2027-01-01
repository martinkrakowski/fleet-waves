// Adapter tests for the activity file walk's output cap: a recording fake
// executor enforces `options.maxBufferBytes` the way the real executor does
// (an overrun answers `exitCode: null` with `error` set), so a large worktree
// walk is read through `inspectWorktreeForRemoval` and `removeWorktree`.

import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  InspectWorktreeForRemovalRequest,
  RemoveWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import type { ArtifactManifestRemovalCheckResult } from '../../../application/ports/out/AttemptArtifactPort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };
type Canned = Readonly<Record<string, Partial<CommandRunResult> | ((callIndex: number) => Partial<CommandRunResult>)>>;

const WALK_CAP_BYTES = 32 * 1024 * 1024;
const WALK_KEY = 'find-walk';

function isWalk(argv: readonly string[]): boolean {
  return argv[0] === 'find' && argv.includes('-exec');
}

/**
 * Recording fake executor that enforces `options.maxBufferBytes`. The tree
 * walk is answered under the `find-walk` key; every other canned result is
 * matched by the first marker that is a substring of the joined argv, and an
 * unscripted argv exits 2 so it is never a silent pass.
 */
function fakeExecutor(canned: Canned): { executor: CommandExecutorPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const counts = new Map<string, number>();
  return {
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push({ argv, options });
        const joined = argv.join(' ');
        const marker = isWalk(argv)
          ? WALK_KEY
          : Object.keys(canned).find((key) => key !== WALK_KEY && joined.includes(key));
        if (marker === undefined || canned[marker] === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: argv.includes('ls-files') ? 0 : 2 }; // An index without nested repositories.
        }
        const callIndex = counts.get(marker) ?? 0;
        counts.set(marker, callIndex + 1);
        const spec = canned[marker];
        const partial = typeof spec === 'function' ? spec(callIndex) : spec;
        const result: CommandRunResult = { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
        if (
          options?.maxBufferBytes !== undefined &&
          Buffer.byteLength(result.stdout, 'utf8') > options.maxBufferBytes
        ) {
          return { exitCode: null, signal: null, stdout: '', stderr: '', error: 'output exceeded maxBufferBytes' };
        }
        return result;
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${WORKTREE_ROOT}/wt1`;
const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const HEAD = 'a'.repeat(40);
const ACTIVITY_ISO = '2026-11-06T00:00:00.000Z';

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

/** One `find ... stat -c '%Y %y'` output line (47 bytes). */
const WALK_LINE = '1767225600 2026-01-01 12:00:00.000000000 +0000\n';
/** A line older than `ACTIVITY_ISO`, and one newer than it. */
const QUIET_LINE = '1700000000 2023-11-14 22:13:20.123456789 +0000\n';
const NEWER_LINE = '1793923201 2026-11-06 00:00:01.123456789 +0000\n';

function executorForRecordedHost(executor: CommandExecutorPort): {
  (recorded: AttemptRunnerRecord | null | undefined): ExecutorForRecordedHostResult;
} {
  return (recorded) =>
    recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host'
      ? { ok: true, executor }
      : { ok: false, reason: 'no executor for the recorded host' };
}

function worktreeList(): string {
  return (
    `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
    `worktree ${WORKTREE}\nHEAD ${HEAD}\nbranch refs/heads/${BRANCH}\n`
  );
}

function listWithoutWorktree(): string {
  return `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;
}

function inspectRequest(): InspectWorktreeForRemovalRequest {
  return { repositoryRoot: CLONE, worktreePath: WORKTREE, defaultRef: 'origin/main', recordedHost: RECORDED_HOST };
}

function removeRequest(): RemoveWorktreeRequest {
  return {
    repositoryRoot: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE,
    expectedHead: HEAD,
    expectedBranch: BRANCH,
    expectedLastActivityIso: ACTIVITY_ISO,
    recordedHost: RECORDED_HOST,
    manifest: {
      kind: 'sealed',
      attemptId: 'attempt-1',
      manifestPath: `.lane/artifacts-manifest-${'a'.repeat(16)}.json`,
      expectedManifestSha256: 'a'.repeat(64),
    },
  };
}

/** The scripted set that reaches the activity walk in `inspectWorktreeForRemoval`. */
function inspectCanned(walk: Partial<CommandRunResult>): Canned {
  return {
    'fleet-nested-commits': { stdout: '' },
    'worktree list --porcelain': { stdout: worktreeList() },
    'pwd -P': { stdout: `${CLONE}\n` },
    'merge-base': { exitCode: 0 },
    'status --porcelain --untracked-files=all': { stdout: '' },
    'rev-parse --git-dir': { stdout: `${WORKTREE}/.git\n` },
    'test -e': { exitCode: 1 },
    reflog: { stdout: '2026-01-01T00:00:00+00:00\n' },
    'rev-parse --git-path index': { stdout: `${WORKTREE}/.git/index\n` },
    'stat -c %Y': { stdout: '1767225600\n' },
    'du -sk': { stdout: `8\t${WORKTREE}\n` },
    [WALK_KEY]: walk,
  };
}

async function inspect(walk: Partial<CommandRunResult>) {
  const { executor, calls } = fakeExecutor(inspectCanned(walk));
  const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
  const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
  return { result, calls };
}

/** The scripted set that reaches the bounded activity check in `removeWorktree`. */
async function remove(walkStdout: string) {
  const { executor, calls } = fakeExecutor({
    // The removal asks the nested-commit probe too; it is scripted FIRST so
    // the `find` in its own text is not read as the walk.
    'fleet-nested-commits': { stdout: '' },
    'worktree list --porcelain': (callIndex) => ({
      stdout: callIndex === 0 ? worktreeList() : listWithoutWorktree(),
    }),
    'pwd -P': {},
    'rev-parse HEAD': { stdout: `${HEAD}\n` },
    'status --porcelain --untracked-files=all': { stdout: '' },
    'rev-parse --git-dir': { stdout: `${WORKTREE}/.git\n` },
    'test -e': { exitCode: 1 },
    'reflog show': { stdout: 'HEAD@{2026-11-05T00:00:00+00:00}\n' },
    'rev-parse --git-path index': { stdout: `${WORKTREE}/.git/index\n` },
    'stat -c %Y': { stdout: QUIET_LINE },
    'find /proc': { stdout: '' },
    'worktree remove': { exitCode: 0 },
    [WALK_KEY]: { stdout: walkStdout },
  });
  const physicalPath = executor.run.bind(executor);
  const answering: CommandExecutorPort = {
    run: async (argv, options) => {
      if (argv.join(' ').includes('pwd -P')) {
        const last = argv[argv.length - 1];
        calls.push({ argv, options });
        return { signal: null, stdout: `${last}\n`, stderr: '', exitCode: 0 };
      }
      return physicalPath(argv, options);
    },
  };
  const adapter = new WorkspaceAdapter({
    executorForRecordedHost: executorForRecordedHost(answering),
    checkArtifactManifest: async () => ({ outcome: 'sealed' }) as ArtifactManifestRemovalCheckResult,
  });
  return { result: await adapter.removeWorktree(removeRequest()), calls };
}

describe('activity walk output cap', () => {
  it('reads a 40,000-line walk without marking lastActivity unknown', async () => {
    const { result } = await inspect({ stdout: WALK_LINE.repeat(40_000) });
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.lastActivity.unknown).toBe(false);
    expect(typeof result.facts.lastActivity.iso).toBe('string');
  });

  it('passes a 32 MiB maxBufferBytes on the recorded find walk', async () => {
    const { calls } = await inspect({ stdout: WALK_LINE });
    const walkCalls = calls.filter((call) => isWalk(call.argv));
    expect(walkCalls).toHaveLength(1);
    expect(walkCalls[0]?.options?.maxBufferBytes).toBe(WALK_CAP_BYTES);
  });

  it('marks lastActivity.unknown true when walk stdout exceeds 32 MiB', async () => {
    const stdout = WALK_LINE.repeat(Math.ceil(WALK_CAP_BYTES / WALK_LINE.length) + 1_000);
    expect(Buffer.byteLength(stdout, 'utf8')).toBeGreaterThan(WALK_CAP_BYTES);
    const { result } = await inspect({ stdout });
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.lastActivity.unknown).toBe(true);
  });

  it('marks lastActivity.unknown true when walk exits 1 or null', async () => {
    for (const walk of [
      { exitCode: 1, stdout: WALK_LINE },
      { exitCode: null, stdout: WALK_LINE, error: 'killed' },
    ] as const) {
      const { result } = await inspect(walk);
      expect(result.outcome).toBe('inspected');
      if (result.outcome !== 'inspected') return;
      expect(result.facts.lastActivity.unknown).toBe(true);
    }
  });

  it('removeWorktree removes worktree on 40k-line walk when quiet and refuses busy when a file mtime is newer than baseline', async () => {
    const quiet = await remove(QUIET_LINE.repeat(40_000));
    expect(quiet.result).toEqual({ outcome: 'removed', branchTip: HEAD });

    const newer = await remove(QUIET_LINE.repeat(39_999) + NEWER_LINE);
    expect(newer.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(newer.calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);
  });
});
