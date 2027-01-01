// Adapter tests for WorkspaceAdapter.listWorktrees, inspectWorktreeForRemoval
// and readFilesystemSpace (KW2, D18): fake-executor tests script a recording
// CommandExecutorPort and assert the exact argv sequence and the guards; a
// real-git describe proves the reads against actual git in a temporary
// repository.

import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  InspectWorktreeForRemovalRequest,
  ListWorktreesRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';

const execFileAsync = promisify(execFile);

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

/**
 * Recording fake executor. Canned results are matched by the first marker that
 * is a substring of the joined argv; unmatched runs default to exit 2 so an
 * unscripted argv is never a silent pass.
 */
function fakeExecutor(
  canned: Readonly<Record<string, Partial<CommandRunResult>>> = {},
): { executor: CommandExecutorPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  return {
    executor: {
      run: async (
        argv: readonly string[],
        options?: CommandRunOptions,
      ): Promise<CommandRunResult> => {
        const call: RunCall = { argv, options };
        calls.push(call);
        const joined = argv.join(' ');
        // The process probe also runs `find`: only a '/proc' entry may answer it.
        const marker = Object.keys(canned).find(
          (key) => joined.includes(key) && (key === '/proc' || !joined.includes(' /proc ')),
        );
        const partial =
          marker !== undefined ? { exitCode: 0, ...canned[marker] } : { exitCode: argv.includes('ls-files') ? 0 : 2 };
        return { signal: null, stdout: '', stderr: '', ...partial };
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${WORKTREE_ROOT}/wt1`;
const LOCKED_WT = `${WORKTREE_ROOT}/wt-locked`;
const PRUNABLE_WT = `${WORKTREE_ROOT}/wt-prunable`;
const HEAD = 'a'.repeat(40);
const DEFAULT_REF = 'origin/main';

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

function listRequest(overrides: Partial<ListWorktreesRequest> = {}): ListWorktreesRequest {
  return { repositoryRoot: CLONE, recordedHost: RECORDED_HOST, ...overrides };
}

function inspectRequest(
  overrides: Partial<InspectWorktreeForRemovalRequest> = {},
): InspectWorktreeForRemovalRequest {
  return {
    repositoryRoot: CLONE,
    worktreePath: WORKTREE,
    defaultRef: DEFAULT_REF,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

/** The recorded host resolves to the scripted executor; anything else refuses. */
function executorForRecordedHost(executor: CommandExecutorPort): {
  (recorded: AttemptRunnerRecord | null | undefined): ExecutorForRecordedHostResult;
} {
  return (recorded) => {
    if (recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host') {
      return { ok: true, executor };
    }
    return { ok: false, reason: 'no executor for the recorded host' };
  };
}

const LIST_MARKER = 'worktree list --porcelain';
const STATUS_MARKER = 'status --porcelain --untracked-files=all';
const GIT_DIR_MARKER = 'rev-parse --git-dir';
const INDEX_PATH_MARKER = 'rev-parse --git-path index';
const REFLOG_MARKER = 'reflog';
const STAT_GNU_MARKER = 'stat -c %Y';
const FIND_MARKER = 'find';
const DU_MARKER = 'du -sk';
const MERGE_BASE_MARKER = 'merge-base';
const TEST_E_MARKER = 'test -e';
const PWD_MARKER = 'pwd -P';
/** The scan of the threads of processes that seemed ended. */
const THREADS_MARKER = '/task -maxdepth';
/** The nested-commit probe of the inspection (it starts with `sh`). */
const NESTED_MARKER = 'fleet-nested-commits';

/** The porcelain list of a main checkout plus one clean linked worktree at WORKTREE. */
function worktreeListWith(head: string = HEAD, extra: string = ''): string {
  return (
    `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
    `worktree ${WORKTREE}\nHEAD ${head}\nbranch refs/heads/feature/wt\n${extra}`
  );
}

function listWithoutWorktree(): string {
  return `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;
}

describe('worktree listing and removal-fact reads over a fake executor', () => {
  it('listWorktrees lists the main checkout, a locked linked worktree and a prunable entry with exactly one command', async () => {
    const { executor, calls } = fakeExecutor({
      [LIST_MARKER]: {
        stdout:
          `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
          `worktree ${LOCKED_WT}\nHEAD ${HEAD}\nbranch refs/heads/feature/locked\nlocked reason here\n\n` +
          `worktree ${PRUNABLE_WT}\nHEAD ${HEAD}\nbranch refs/heads/feature/prunable\nprunable reason here\n`,
      },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.listWorktrees(listRequest());
    expect(result).toEqual({
      outcome: 'listed',
      worktrees: [
        { path: CLONE, head: 'c'.repeat(40), branch: 'main', locked: false, prunable: false },
        { path: LOCKED_WT, head: HEAD, branch: 'feature/locked', locked: true, prunable: false },
        { path: PRUNABLE_WT, head: HEAD, branch: 'feature/prunable', locked: false, prunable: true },
      ],
    });
    expect(calls.map((call) => call.argv)).toEqual([
      [
        'env',
        'GIT_ALLOW_PROTOCOL=none',
        'GIT_NO_LAZY_FETCH=1',
        'GIT_TERMINAL_PROMPT=0',
        'GIT_NO_REPLACE_OBJECTS=1',
        'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
        'git',
        '--no-optional-locks',
        ...CLONE_GIT_CONFIG_PINS,
        '-c',
        'protocol.allow=never',
        '-C',
        CLONE,
        'worktree',
        'list',
        '--porcelain',
      ],
    ]);
  });

  it('refuses or answers unknown without throwing on null, primitive, throwing-getter, oversized-path, and dash-prefixed defaultRef inputs', async () => {
    const { executor, calls } = fakeExecutor();
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const oversized = `/${'a'.repeat(4096)}`;
    const throwingGetter = (field: string): unknown =>
      Object.defineProperty({}, field, {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });

    const listInputs: unknown[] = [
      null,
      undefined,
      42,
      'path',
      [],
      throwingGetter('repositoryRoot'),
      { recordedHost: RECORDED_HOST },
      { repositoryRoot: 7, recordedHost: RECORDED_HOST },
      listRequest({ repositoryRoot: oversized }),
    ];
    for (const input of listInputs) {
      await expect(adapter.listWorktrees(input as never)).resolves.toEqual({
        outcome: 'unknown',
        reason: 'invalid-request',
      });
    }

    const inspectInputs: unknown[] = [
      null,
      undefined,
      42,
      'path',
      [],
      throwingGetter('worktreePath'),
      { repositoryRoot: CLONE, defaultRef: DEFAULT_REF },
      inspectRequest({ repositoryRoot: oversized }),
      inspectRequest({ worktreePath: oversized }),
      inspectRequest({ defaultRef: '--upload-pack=evil' }),
      inspectRequest({ defaultRef: '-x' }),
      inspectRequest({ defaultRef: '' }),
      inspectRequest({ defaultRef: 'origin/main with space' }),
      inspectRequest({ defaultRef: 'a'.repeat(257) }),
      inspectRequest({ defaultRef: 7 as never }),
    ];
    for (const input of inspectInputs) {
      await expect(adapter.inspectWorktreeForRemoval(input as never)).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('answers unknown, never throws, when a git read rejects inside listWorktrees or inspectWorktreeForRemoval', async () => {
    const throwing: CommandExecutorPort = {
      run: async () => {
        throw new Error('spawn exploded');
      },
    };
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(throwing) });
    await expect(adapter.listWorktrees(listRequest())).resolves.toEqual({
      outcome: 'unknown',
      reason: 'git worktree list did not report an exit code',
    });
    await expect(adapter.inspectWorktreeForRemoval(inspectRequest())).resolves.toEqual({
      outcome: 'unknown',
      reason: 'git worktree list did not report an exit code',
    });
  });

  it('`listWorktrees` and `inspectWorktreeForRemoval` run every git read with the clone pins', async () => {
    const { executor, calls } = fakeExecutor({
      [NESTED_MARKER]: { stdout: '' },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const listed = await adapter.listWorktrees(listRequest());
    expect(listed.outcome).toBe('listed');
    const inspected = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(inspected.outcome).toBe('inspected');

    const hardenedPrefix = [
      'env',
      'GIT_ALLOW_PROTOCOL=none',
      'GIT_NO_LAZY_FETCH=1',
      'GIT_TERMINAL_PROMPT=0',
      'GIT_NO_REPLACE_OBJECTS=1',
      'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
      'git',
      '--no-optional-locks',
      ...CLONE_GIT_CONFIG_PINS,
      '-c',
      'protocol.allow=never',
    ];
    // The nested-commit probe starts with `sh` and carries its own output cap,
    // so it is not one of the pinned git reads; it is asserted below.
    const gitCalls = calls.filter((call) => call.argv.includes('git') && !call.argv.includes(NESTED_MARKER));
    // list (x2: list + inspect), merge-base, status, git-dir, reflog, index path.
    expect(gitCalls.length).toBeGreaterThanOrEqual(7);
    for (const call of gitCalls) {
      expect(call.argv.slice(0, hardenedPrefix.length)).toEqual(hardenedPrefix);
      // The index listing grows with the number of tracked files and has its own cap.
      expect(call.options?.maxBufferBytes).toBe(call.argv.includes('ls-files') ? 16_777_216 : 1_048_576);
    }
    const subcommands = gitCalls.map((call) => call.argv.slice(hardenedPrefix.length + 2).join(' '));
    expect(subcommands).toEqual(
      expect.arrayContaining([
        'worktree list --porcelain',
        `merge-base --is-ancestor ${HEAD} ${DEFAULT_REF}`,
        'status --porcelain --untracked-files=all --ignore-submodules=dirty',
        'ls-files -z --stage',
        'rev-parse --git-dir',
        'reflog show -1 --date=iso-strict --format=%gD HEAD',
        'rev-parse --git-path index',
      ]),
    );
    // The activity and size reads are bounded as well; the file walk has its own 32 MiB cap.
    for (const call of calls.filter((entry) => entry.argv[0] === 'du' || entry.argv[0] === 'find')) {
      const isWalk = call.argv[0] === 'find' && call.argv.includes('-exec');
      expect(call.options?.maxBufferBytes).toBe(isWalk ? 32 * 1024 * 1024 : 1_048_576);
    }
    // The probe ran exactly once, bounded by its own output cap.
    const nestedCalls = calls.filter((call) => call.argv.includes(NESTED_MARKER));
    expect(nestedCalls).toHaveLength(1);
    expect(nestedCalls[0]?.argv[0]).toBe('sh');
    expect(nestedCalls[0]?.options?.maxBufferBytes).toBe(64 * 1024);
  });

  it('listWorktrees answers unknown when git exits 128', async () => {
    const { executor, calls } = fakeExecutor({
      [LIST_MARKER]: { exitCode: 128, stderr: 'fatal: not a git repository' },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.listWorktrees(listRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'git worktree list failed' });
    expect(calls).toHaveLength(1);
  });

  it('listWorktrees and inspectWorktreeForRemoval answer unknown for a timed-out read and for ssh exit 255', async () => {
    const cases: Array<[Partial<CommandRunResult>, string]> = [
      [{ exitCode: null, error: 'timeout', errorCode: 'timeout' }, 'git worktree list never answered'],
      [{ exitCode: 255, stderr: 'ssh: connect to host lane-host: Connection refused' }, 'ssh transport unreachable'],
    ];
    for (const [canned, reason] of cases) {
      const { executor, calls } = fakeExecutor({ [LIST_MARKER]: canned });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      expect(await adapter.listWorktrees(listRequest())).toEqual({ outcome: 'unknown', reason });
      expect(await adapter.inspectWorktreeForRemoval(inspectRequest())).toEqual({ outcome: 'unknown', reason });
      expect(calls).toHaveLength(2);
    }
  });

  it('listWorktrees answers unknown when git worktree list exits 0 with empty or malformed output', async () => {
    const { executor: emptyExecutor } = fakeExecutor({
      [LIST_MARKER]: { stdout: '' },
    });
    const emptyAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(emptyExecutor),
    });
    const emptyResult = await emptyAdapter.listWorktrees(listRequest());
    expect(emptyResult).toEqual({
      outcome: 'unknown',
      reason: 'git worktree list output could not be parsed',
    });

    const { executor: malformedExecutor } = fakeExecutor({
      [LIST_MARKER]: { stdout: 'unexpected output before any worktree\n' },
    });
    const malformedAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(malformedExecutor),
    });
    const malformedResult = await malformedAdapter.listWorktrees(listRequest());
    expect(malformedResult).toEqual({
      outcome: 'unknown',
      reason: 'git worktree list output could not be parsed',
    });
  });

  it('listWorktrees answers unknown invalid-request and runs no command for a relative repositoryRoot', async () => {
    const { executor, calls } = fakeExecutor();
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.listWorktrees(listRequest({ repositoryRoot: 'relative/path' }));
    expect(result).toEqual({ outcome: 'unknown', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });

  it('inspectWorktreeForRemoval answers unknown (not refused) when git worktree list exits 0 with empty or malformed output', async () => {
    const { executor: emptyExecutor, calls: emptyCalls } = fakeExecutor({
      [LIST_MARKER]: { stdout: '' },
    });
    const emptyAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(emptyExecutor),
    });
    const emptyResult = await emptyAdapter.inspectWorktreeForRemoval(inspectRequest());
    expect(emptyResult).toEqual({
      outcome: 'unknown',
      reason: 'git worktree list output could not be parsed',
    });
    expect(emptyCalls).toHaveLength(1);

    const { executor: malformedExecutor, calls: malformedCalls } = fakeExecutor({
      [LIST_MARKER]: { stdout: 'corrupt worktree list output\n' },
    });
    const malformedAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(malformedExecutor),
    });
    const malformedResult = await malformedAdapter.inspectWorktreeForRemoval(inspectRequest());
    expect(malformedResult).toEqual({
      outcome: 'unknown',
      reason: 'git worktree list output could not be parsed',
    });
    expect(malformedCalls).toHaveLength(1);
  });

  it('inspectWorktreeForRemoval refuses not-a-linked-worktree for a path the list does not carry and runs no other command', async () => {
    const { executor, calls } = fakeExecutor({
      [LIST_MARKER]: { stdout: listWithoutWorktree() },
      [PWD_MARKER]: { stdout: `${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    const joined = calls.map((call) => call.argv.join(' ')).join('\n');
    expect(joined).not.toContain(MERGE_BASE_MARKER);
    expect(joined).not.toContain(STATUS_MARKER);
    expect(joined).not.toContain(GIT_DIR_MARKER);
    expect(joined).not.toContain(DU_MARKER);
  });

  it('inspectWorktreeForRemoval reads on the recorded host\'s own executor and never on another host\'s', async () => {
    const lane = fakeExecutor({ [LIST_MARKER]: { stdout: listWithoutWorktree() } });
    const solstice = fakeExecutor({ [LIST_MARKER]: { stdout: listWithoutWorktree() } });
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: (recorded) =>
        recorded?.hostName === 'solstice'
          ? { ok: true, executor: solstice.executor }
          : { ok: true, executor: lane.executor },
    });
    const result = await adapter.inspectWorktreeForRemoval(
      inspectRequest({ recordedHost: { ...RECORDED_HOST, hostName: 'solstice', host: 'sol' } }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(solstice.calls.length).toBeGreaterThan(0);
    expect(lane.calls).toEqual([]);
  });

  it('inspectWorktreeForRemoval answers unknown and runs nothing when the recorded host does not resolve', async () => {
    const { executor, calls } = fakeExecutor({ [LIST_MARKER]: { stdout: worktreeListWith() } });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(
      inspectRequest({ recordedHost: { ...RECORDED_HOST, hostName: 'solstice', host: 'sol' } }),
    );
    expect(result).toEqual({ outcome: 'unknown', reason: 'no executor for the read' });
    expect(calls).toEqual([]);
  });

  it('inspectWorktreeForRemoval refuses invalid-request for a relative worktreePath and runs no command', async () => {
    const { executor, calls } = fakeExecutor();
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(
      inspectRequest({ worktreePath: 'relative/path' }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });

  it('GCU4: inspectWorktreeForRemoval reports a live process inside the worktree, none, and an unanswered probe', async () => {
    const base = {
      [NESTED_MARKER]: { stdout: '' },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    };
    const probe = async (proc: Partial<CommandRunResult> | null) => {
      const threads = { exitCode: 1, stderr: 'find: \u2018/proc/41/task\u2019: No such file or directory\n' };
      const { executor, calls } = fakeExecutor(proc === null ? base : { [THREADS_MARKER]: threads, '/proc': proc, ...base });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
      if (result.outcome !== 'inspected') throw new Error('not inspected');
      return { value: result.facts.processInside, calls };
    };
    const yes = await probe({ stdout: '/proc/123/cwd\n' });
    expect(yes.value).toBe(true);
    const probeCall = yes.calls.find((call) => call.argv.includes('/proc'));
    expect(probeCall?.argv).toEqual(expect.arrayContaining([WORKTREE, `${WORKTREE}/*`]));
    expect((await probe({ stdout: '', exitCode: 0 })).value).toBe(false);
    expect((await probe({ stdout: '', exitCode: 1 })).value).toBeNull();
    const denied = "find: \u2018/proc/77/cwd\u2019: Permission denied\nfind: '/proc/78/cwd': Permission denied\n";
    expect((await probe({ stdout: '', exitCode: 1, stderr: denied })).value).toBe(false);
    const gone = denied + 'find: \u2018/proc/41\u2019: No such file or directory\n';
    expect((await probe({ stdout: '', exitCode: 1, stderr: gone })).value).toBe(false);
    // A process that ends while its directory is being listed: every entry of that pid answers `No such process`.
    const ended = denied + ['task', 'map_files', 'cwd'].map((name) => `find: \u2018/proc/41/${name}\u2019: No such process\n`).join('');
    expect((await probe({ stdout: '', exitCode: 1, stderr: ended })).value).toBe(false);
    expect((await probe({ stdout: '/proc/5/cwd\n', exitCode: 1, stderr: ended })).value).toBe(true);
    for (const other of ['/proc', '/proc/self/cwd', '/proc/41/task/41', '/srv/41/cwd']) {
      expect((await probe({ stdout: '', exitCode: 1, stderr: `${denied}find: '${other}': No such process\n` })).value, other).toBeNull();
    }
    expect((await probe({ stdout: '', exitCode: 1, stderr: denied + "find: '/proc/9/fd': Permission denied\n" })).value).toBeNull();
    expect((await probe({ stdout: '', exitCode: 1, stderr: 'find: /proc: No such file or directory\n' })).value).toBeNull();
    expect((await probe({ stdout: '', exitCode: 2, stderr: denied })).value).toBeNull();
    expect((await probe({ stdout: '/proc/5/cwd\n', exitCode: 1, stderr: denied })).value).toBe(true);
    expect((await probe(null)).value).toBeNull();
  });

  describe('the messages of a process scan that met processes ending', () => {
    const DENIED = 'find: \u2018/proc/77/cwd\u2019: Permission denied\n';
    const gone = (entry: string) => `find: \u2018/proc/${entry}\u2019: No such file or directory\n`;
    const THREADS_GONE = { exitCode: 1, stderr: gone('41/task') };
    const probe = async (
      stderr: string,
      more: Partial<CommandRunResult> = {},
      threads: Partial<CommandRunResult> = THREADS_GONE,
    ) => {
      const { executor, calls } = fakeExecutor({
        [NESTED_MARKER]: { stdout: '' },
        [THREADS_MARKER]: threads,
        '/proc': { stdout: '', exitCode: 1, stderr, ...more },
        [LIST_MARKER]: { stdout: worktreeListWith() },
        [PWD_MARKER]: { stdout: `${CLONE}\n` },
        [MERGE_BASE_MARKER]: { exitCode: 0 },
        [STATUS_MARKER]: { stdout: '' },
        [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
        [TEST_E_MARKER]: { exitCode: 1 },
        [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
        [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
        [FIND_MARKER]: { stdout: '1767225600\n' },
        [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
        [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
      if (result.outcome !== 'inspected') throw new Error('not inspected');
      const scans = calls.map((call) => call.argv).filter((argv) => argv.some((part) => part.startsWith('/proc')));
      return { value: result.facts.processInside, scans };
    };
    const inside = async (...args: Parameters<typeof probe>) => (await probe(...args)).value;

    it.each([
      ['one entry that is gone', gone('41/net')],
      ['several, of several processes', gone('41/net') + gone('42/task') + gone('43') + gone('44/cwd') + gone('45/map_files')],
      ['mixed with permission lines', DENIED + gone('41/net') + DENIED],
      ['mixed with entries that answer `No such process`', gone('41/net') + 'find: \u2018/proc/41/attr\u2019: No such process\n'],
      ['with plain quotes', "find: '/proc/41/net': No such file or directory\n"],
    ])('finds no process inside: %s', async (_title, stderr) => {
      expect(await inside(stderr)).toBe(false);
    });

    it.each([
      ['a real error beside a gone entry', `${gone('41/net')}find: \u2018/proc/42/cwd\u2019: Input/output error\n`],
      ['an entry that may not be read', `${gone('41/net')}find: \u2018/proc/42/net\u2019: Permission denied\n`],
      ['an unknown message', `${gone('41/net')}find: something else\n`],
      ['no process number', gone('self/net')],
      ['an entry of /proc itself', gone('net')],
      ['a deeper entry', gone('41/net/tcp')],
      ['a parent step in the path', gone('41/..')],
      ['a path outside /proc', 'find: \u2018/srv/41/net\u2019: No such file or directory\n'],
      ['no /proc at all', 'find: \u2018/proc\u2019: No such file or directory\n'],
      ['a line cut in its path', `${gone('41/net')}find: \u2018/proc/42/ne`],
      ['a line cut in its message', `${gone('41/net')}find: \u2018/proc/42/net\u2019: No such file or dir`],
      ['a line cut at its start', `/proc/42/net\u2019: No such file or directory\n${gone('41/net')}`],
      ['two messages in one line', `${gone('41/net').trimEnd()} ${gone('42/net')}`],
    ])('gives no answer: %s', async (_title, stderr) => {
      expect(await inside(stderr)).toBeNull();
    });

    it('gives no answer when the scan failed in another way, and reports a process it did find', async () => {
      expect(await inside(gone('41/net'), { exitCode: 2 })).toBeNull();
      expect(await inside(gone('41/net'), { exitCode: null })).toBeNull();
      expect(await inside(gone('41/net'), { stdout: '/proc/5/cwd\n' })).toBe(true);
    });

    it('reads the threads of exactly the processes whose entries were gone, once each', async () => {
      const { value, scans } = await probe(DENIED + gone('41/net') + gone('41/cwd') + gone('43'));
      expect(value).toBe(false);
      expect(scans).toHaveLength(2);
      expect(scans[1]).toEqual(scans[0]?.flatMap((part) => (part === '/proc' ? ['/proc/41/task', '/proc/43/task'] : [part])));
      expect((await probe(DENIED)).scans).toHaveLength(1);
    });

    it.each<[string, Partial<CommandRunResult>, boolean | null]>([
      ['a thread inside', { stdout: '/proc/41/task/42/cwd\n' }, true],
      ['a thread inside beside threads that are gone', { exitCode: 1, stdout: '/proc/41/task/42/cwd\n', stderr: gone('41/task/41/cwd') }, true],
      ['threads elsewhere', {}, false],
      ['only the main thread gone, the others elsewhere', { exitCode: 1, stderr: gone('41/task/41/cwd') + gone('41/task/41/net') }, false],
      ['a thread that may not be read', { exitCode: 1, stderr: gone('41/task/41/cwd') + 'find: \u2018/proc/41/task/42/cwd\u2019: Permission denied\n' }, null],
      ['an unknown message', { exitCode: 1, stderr: `${gone('41/task')}find: something else\n` }, null],
      ['a cut line', { exitCode: 1, stderr: 'find: \u2018/proc/41/task/42/cw' }, null],
      ['no message', { exitCode: 1 }, null],
      ['another exit code', { exitCode: 2, stderr: gone('41/task') }, null],
      ['no exit code', { exitCode: null }, null],
      ['a failed run', { error: 'timeout' }, null],
    ])('answers by the threads of a process whose main thread is gone: %s', async (_title, threads, expected) => {
      expect(await inside(gone('41/cwd'), {}, threads)).toBe(expected);
    });

    it('gives no answer when too many processes ended to read their threads', async () => {
      const many = (count: number) => Array.from({ length: count }, (_, i) => gone(`${i + 1}/cwd`)).join('');
      expect(await inside(many(1000))).toBe(false);
      const over = await probe(many(1001));
      expect(over.value).toBeNull();
      expect(over.scans).toHaveLength(1);
    });
  });

  it('inspectWorktreeForRemoval never runs a mutating command', async () => {
    const { executor, calls } = fakeExecutor({
      [NESTED_MARKER]: { stdout: '' },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.head).toBe(HEAD);
    expect(result.facts.branch).toBe('feature/wt');
    expect(result.facts.detached).toBe(false);
    expect(result.facts.headOnDefault).toBe(true);
    expect(result.facts.status).toEqual({ tracked: 0, untracked: 0, unmerged: 0 });
    expect(result.facts.locked).toBe(false);
    expect(result.facts.inProgressOperations).toEqual([]);
    expect(typeof result.facts.lastActivity.iso).toBe('string');
    expect(result.facts.lastActivity.unknown).toBe(false);
    expect(result.facts.sizeBytes).toBe(8192);
    const banned = [
      '--force', 'prune', 'remove', 'lock', 'fetch', 'push', 'checkout',
      'reset', 'clean', 'update-ref', 'merge',
    ];
    for (const call of calls) {
      for (const token of call.argv) {
        expect(banned).not.toContain(token);
      }
    }
  });

  it('inspectWorktreeForRemoval requests reflog with --format=%gD and parses reflog selector timestamp', async () => {
    const { executor, calls } = fakeExecutor({
      [NESTED_MARKER]: { stdout: '' },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: 'HEAD@{2026-06-01T12:00:00+00:00}\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    const reflogCall = calls.find((call) => call.argv.includes('reflog'));
    expect(reflogCall?.argv).toContain('--format=%gD');
    expect(reflogCall?.argv).not.toContain('--format=%cd');
    expect(result.facts.lastActivity.iso).toBe('2026-06-01T12:00:00.000Z');
  });

  it('inspectWorktreeForRemoval runs status with --no-optional-locks and core.fsmonitor=false', async () => {
    const { executor, calls } = fakeExecutor({
      [NESTED_MARKER]: { stdout: '' },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(result.outcome).toBe('inspected');
    const statusCall = calls.find((call) => call.argv.includes('status'));
    expect(statusCall).toBeDefined();
    expect(statusCall?.argv).toContain('--no-optional-locks');
    expect(statusCall?.argv).toContain('core.fsmonitor=false');
  });

  it('answers unknown when the nested search does not answer the inspection', async () => {
    const { executor, calls } = fakeExecutor({
      [NESTED_MARKER]: { exitCode: 2 },
      [LIST_MARKER]: { stdout: worktreeListWith() },
      [PWD_MARKER]: { stdout: `${CLONE}\n` },
      [MERGE_BASE_MARKER]: { exitCode: 0 },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: '2026-01-01T00:00:00+00:00\n' },
      [INDEX_PATH_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
      [FIND_MARKER]: { stdout: '1767225600\n' },
      [STAT_GNU_MARKER]: { stdout: '1767225600\n' },
      [DU_MARKER]: { stdout: `8\t${WORKTREE}\n` },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.inspectWorktreeForRemoval(inspectRequest());
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'the nested commit search could not answer',
    });
    expect(calls.some((call) => call.argv.includes(NESTED_MARKER))).toBe(true);
  });

  it('readFilesystemSpace calls df with -P and parses POSIX output', async () => {
    const { executor, calls } = fakeExecutor({
      df: {
        stdout:
          'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
          '/dev/mapper/very-long-filesystem-name 52428800 25736136 26205688 50% /\n',
      },
    });
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.readFilesystemSpace({
      path: CLONE,
      recordedHost: RECORDED_HOST,
    });
    expect(result).toEqual({
      outcome: 'read',
      freeBytes: 26205688 * 1024,
      totalBytes: 52428800 * 1024,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toContain('-P');
  });

  it('readFilesystemSpace answers unknown for non-numeric or negative values', async () => {
    const { executor: nonNumericExecutor } = fakeExecutor({
      df: {
        stdout:
          'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
          '/dev/sda1 NaN 100 50% /\n',
      },
    });
    const nonNumericAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(nonNumericExecutor),
    });
    const nonNumericResult = await nonNumericAdapter.readFilesystemSpace({
      path: CLONE,
      recordedHost: RECORDED_HOST,
    });
    expect(nonNumericResult).toEqual({
      outcome: 'unknown',
      reason: 'df output could not be parsed',
    });

    const { executor: negativeExecutor } = fakeExecutor({
      df: {
        stdout:
          'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
          '/dev/sda1 1000 500 -200 50% /\n',
      },
    });
    const negativeAdapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(negativeExecutor),
    });
    const negativeResult = await negativeAdapter.readFilesystemSpace({
      path: CLONE,
      recordedHost: RECORDED_HOST,
    });
    expect(negativeResult).toEqual({
      outcome: 'unknown',
      reason: 'df output could not be parsed',
    });
  });
});

describe('worktree listing and removal-fact reads against real git', () => {
  const createdDirs = new Set<string>();

  afterAll(async () => {
    await Promise.all(
      [...createdDirs].map((directory) => fs.rm(directory, { recursive: true, force: true })),
    );
  });

  interface ReaperReadSetup {
    repositoryRoot: string;
    worktreeRoot: string;
    worktreePath: string;
    branch: string;
    head: string;
    adapter: WorkspaceAdapter;
    git: (args: readonly string[], cwd?: string) => Promise<{ stdout: string; stderr: string }>;
  }

  async function setup(withGitignore = false): Promise<ReaperReadSetup> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-reaper-reads-'));
    createdDirs.add(root);
    const repositoryRoot = path.join(root, 'clone');
    const worktreeRoot = path.join(root, 'worktrees');
    const worktreePath = path.join(worktreeRoot, 'wt');
    const git = (args: readonly string[], cwd: string = repositoryRoot) =>
      execFileAsync(
        'git',
        ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args],
        { cwd },
      );
    await fs.mkdir(repositoryRoot);
    await git(['init']);
    await git(['config', 'user.name', 'Fleet Test']);
    await git(['config', 'user.email', 'fleet-test@example.invalid']);
    if (withGitignore) {
      await fs.writeFile(path.join(repositoryRoot, '.gitignore'), 'ignored.txt\n', 'utf8');
    }
    await fs.writeFile(path.join(repositoryRoot, 'README.md'), '# fleet test\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'initial commit']);
    const { stdout: headStdout } = await git(['rev-parse', 'HEAD']);
    const head = headStdout.trim();
    await git(['update-ref', 'refs/remotes/origin/main', head]);
    const branch = 'feature/wt';
    await fs.mkdir(worktreeRoot);
    await git(['worktree', 'add', '-b', branch, worktreePath, head]);
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }),
    });
    return { repositoryRoot, worktreeRoot, worktreePath, branch, head, adapter, git };
  }

  function listedRequest(setup_: ReaperReadSetup): ListWorktreesRequest {
    return { repositoryRoot: setup_.repositoryRoot, recordedHost: RECORDED_HOST };
  }

  function inspectedRequest(
    setup_: ReaperReadSetup,
    overrides: Partial<InspectWorktreeForRemovalRequest> = {},
  ): InspectWorktreeForRemovalRequest {
    return {
      repositoryRoot: setup_.repositoryRoot,
      worktreePath: setup_.worktreePath,
      defaultRef: 'origin/main',
      recordedHost: RECORDED_HOST,
      ...overrides,
    };
  }

  it('listWorktrees lists the clone and the linked worktree with its branch and HEAD', async () => {
    const s = await setup();
    const result = await s.adapter.listWorktrees(listedRequest(s));
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    const linked = result.worktrees.find((entry) => entry.path === s.worktreePath);
    expect(linked).toBeDefined();
    expect(linked?.head).toBe(s.head);
    expect(linked?.branch).toBe(s.branch);
    expect(linked?.locked).toBe(false);
    expect(linked?.prunable).toBe(false);
    expect(result.worktrees.some((entry) => entry.path === s.repositoryRoot)).toBe(true);
  });

  it('listWorktrees marks a locked worktree and a prunable entry', async () => {
    const s = await setup();
    const lockedWt = path.join(s.worktreeRoot, 'wt-locked');
    const prunableWt = path.join(s.worktreeRoot, 'wt-prunable');
    await s.git(['worktree', 'add', '-b', 'feature/locked', lockedWt, s.head]);
    await s.git(['worktree', 'add', '-b', 'feature/prunable', prunableWt, s.head]);
    await s.git(['worktree', 'lock', lockedWt]);
    await fs.rm(prunableWt, { recursive: true, force: true });
    const result = await s.adapter.listWorktrees(listedRequest(s));
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    const lockedEntry = result.worktrees.find((entry) => entry.path === lockedWt);
    const prunableEntry = result.worktrees.find((entry) => entry.path === prunableWt);
    expect(lockedEntry?.locked).toBe(true);
    expect(prunableEntry?.prunable).toBe(true);
  });

  it('inspectWorktreeForRemoval reads the facts of a merged worktree', async () => {
    const s = await setup();
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.path).toBe(s.worktreePath);
    expect(result.facts.head).toBe(s.head);
    expect(result.facts.branch).toBe(s.branch);
    expect(result.facts.detached).toBe(false);
    expect(result.facts.headOnDefault).toBe(true);
    expect(result.facts.status).toEqual({ tracked: 0, untracked: 0, unmerged: 0 });
    expect(result.facts.locked).toBe(false);
    expect(result.facts.inProgressOperations).toEqual([]);
    expect(typeof result.facts.lastActivity.iso).toBe('string');
    expect(result.facts.sizeBytes).toBeGreaterThan(0);
  });

  it('inspectWorktreeForRemoval reports headOnDefault false for an unmerged worktree', async () => {
    const s = await setup();
    await fs.writeFile(path.join(s.worktreePath, 'second.txt'), 'second\n', 'utf8');
    await s.git(['add', '.'], s.worktreePath);
    await s.git(['commit', '-m', 'second commit'], s.worktreePath);
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.headOnDefault).toBe(false);
    expect(result.facts.branch).toBe(s.branch);
  });

  it('inspectWorktreeForRemoval counts a dirty tracked file', async () => {
    const s = await setup();
    await fs.writeFile(path.join(s.worktreePath, 'README.md'), '# changed\n', 'utf8');
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.status.tracked).toBe(1);
    expect(result.facts.status.untracked).toBe(0);
    expect(result.facts.status.unmerged).toBe(0);
  });

  it('inspectWorktreeForRemoval counts zero for a worktree holding only an ignored file', async () => {
    const s = await setup(true);
    await fs.writeFile(path.join(s.worktreePath, 'ignored.txt'), 'ignored\n', 'utf8');
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.status).toEqual({ tracked: 0, untracked: 0, unmerged: 0 });
    expect(typeof result.facts.lastActivity.iso).toBe('string');
  });

  it('inspectWorktreeForRemoval reports a locked worktree', async () => {
    const s = await setup();
    await s.git(['worktree', 'lock', s.worktreePath]);
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.locked).toBe(true);
  });

  // Only Linux has the /proc that the probe reads.
  it.skipIf(process.platform !== 'linux')('inspectWorktreeForRemoval sees a process whose main thread has ended while another works in the worktree', async () => {
    const s = await setup();
    const program = [
      'import ctypes, threading, time',
      'threading.Thread(target=time.sleep, args=(120,)).start()',
      'ctypes.CDLL(None).pthread_exit(None)',
    ].join('\n');
    const child = spawn('python3', ['-c', program], { cwd: s.worktreePath, stdio: 'ignore' });
    const ended = new Promise<void>((resolve) => void child.once('close', () => resolve()));
    try {
      await vi.waitFor(async () => {
        expect(await fs.readFile(`/proc/${child.pid}/status`, 'utf8')).toMatch(/^State:\s+Z/m);
      }, { timeout: 15_000 });
      const during = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
      expect(during).toMatchObject({ outcome: 'inspected', facts: { processInside: true } });
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
    const after = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(after).not.toMatchObject({ facts: { processInside: true } });
  }, 30_000);

  it('inspectWorktreeForRemoval refuses the main checkout itself', async () => {
    const s = await setup();
    const result = await s.adapter.inspectWorktreeForRemoval(
      inspectedRequest(s, { worktreePath: s.repositoryRoot }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
  });

  it('inspectWorktreeForRemoval detects an in-progress MERGE_HEAD', async () => {
    const s = await setup();
    const { stdout: gitDirStdout } = await s.git(['rev-parse', '--git-dir'], s.worktreePath);
    const gitDir = gitDirStdout.trim();
    const mergeHead = path.isAbsolute(gitDir)
      ? path.join(gitDir, 'MERGE_HEAD')
      : path.join(s.worktreePath, gitDir, 'MERGE_HEAD');
    await fs.writeFile(mergeHead, `${'b'.repeat(40)}\n`, 'utf8');
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.inProgressOperations).toContain('MERGE_HEAD');
  });

  it('reports a repository with unpublished commits as an operation in progress', async () => {
    const s = await setup(true);
    const nested = path.join(s.worktreePath, 'scratch', 'leftover');
    await fs.mkdir(nested, { recursive: true });
    await execFileAsync('git', ['init', nested]);
    await execFileAsync(
      'git',
      ['-C', nested, '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '--allow-empty', '-m', 'local commit'],
      { env: { ...process.env, GIT_AUTHOR_NAME: 'Fleet Test', GIT_COMMITTER_NAME: 'Fleet Test' } },
    );
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.inProgressOperations).toContain('nested-commits');
  }, 120_000);

  it('reports nothing for a clone without commits of its own', async () => {
    const s = await setup(true);
    const nested = path.join(s.worktreePath, 'scratch', 'clone');
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await execFileAsync('git', ['clone', '--quiet', s.repositoryRoot, nested]);
    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.inProgressOperations).toEqual([]);
  }, 120_000);

  it('inspectWorktreeForRemoval reports recent reflog timestamp when HEAD commit has an old committer date', async () => {
    const s = await setup();
    const oldCommitDate = '2020-01-01T00:00:00Z';
    await execFileAsync(
      'git',
      ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '--allow-empty', '-m', 'old commit'],
      {
        cwd: s.worktreePath,
        env: {
          ...process.env,
          GIT_COMMITTER_DATE: oldCommitDate,
          GIT_AUTHOR_DATE: oldCommitDate,
        },
      },
    );
    // HEAD was recently updated by switching to a new branch in the worktree:
    await s.git(['checkout', '-b', 'feature/recent-action'], s.worktreePath);

    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.lastActivity.iso).toBeDefined();
    const reportedMs = Date.parse(result.facts.lastActivity.iso!);
    const oldMs = Date.parse(oldCommitDate);
    // %cd would report oldMs (2020), while %gD reports the reflog entry timestamp (recent):
    expect(reportedMs).toBeGreaterThan(oldMs);
  });

  it('inspectWorktreeForRemoval does not execute core.fsmonitor hook configured in worktree', async () => {
    const s = await setup();
    const markerFile = path.join(s.worktreeRoot, 'fsmonitor-executed.marker');
    const hookFile = path.join(s.worktreeRoot, 'fsmonitor-hook.sh');
    await fs.writeFile(
      hookFile,
      '#!/bin/sh\ntouch "' + markerFile + '"\nexit 1\n',
      { mode: 0o755 },
    );
    await s.git(['config', 'core.fsmonitor', hookFile], s.worktreePath);

    const result = await s.adapter.inspectWorktreeForRemoval(inspectedRequest(s));
    expect(result.outcome).toBe('inspected');
    if (result.outcome !== 'inspected') return;
    expect(result.facts.status).toEqual({ tracked: 0, untracked: 0, unmerged: 0 });

    const markerExists = await fs
      .stat(markerFile)
      .then(() => true)
      .catch(() => false);
    expect(markerExists).toBe(false);
  });

  it('readFilesystemSpace reads free and total bytes of the filesystem holding a path', async () => {
    const s = await setup();
    const result = await s.adapter.readFilesystemSpace({
      path: s.repositoryRoot,
      recordedHost: RECORDED_HOST,
    });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    expect(result.freeBytes).toBeGreaterThan(0);
    expect(result.totalBytes).toBeGreaterThanOrEqual(result.freeBytes);
  });
});
