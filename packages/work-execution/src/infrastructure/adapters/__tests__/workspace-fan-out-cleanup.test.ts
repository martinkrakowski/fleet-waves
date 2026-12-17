// Adapter tests for FANOUT-6: workspace support for sibling candidate branches and loser cleanup

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  PrepareLaneWorktreeRequest,
  RemoveLaneWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import {
  WorkspaceAdapter,
  prepareLaneWorktreeRequestIsValid,
} from '../WorkspaceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

// --- Test fixtures ---

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE_0 = `${WORKTREE_ROOT}/wt0`; // candidate 0 (keeps fleet/<runId>)
const WORKTREE_1 = `${WORKTREE_ROOT}/wt1`; // candidate 1
const WORKTREE_2 = `${WORKTREE_ROOT}/wt2`; // candidate 2
const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const RUN_ID = `run-${ULID}`;
const BRANCH_MAIN = `fleet/${RUN_ID}`;
const BRANCH_C1 = `fleet/${RUN_ID}-c1`;
const BRANCH_C2 = `fleet/${RUN_ID}-c2`;
const BRANCH_C0 = `fleet/${RUN_ID}-c0`;
const BRANCH_C3 = `fleet/${RUN_ID}-c3`;
const HEAD = 'a'.repeat(40);

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

function makePrepareRequest(overrides: Partial<PrepareLaneWorktreeRequest> = {}): PrepareLaneWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreePath: WORKTREE_0,
    branch: BRANCH_MAIN,
    baseCommit: HEAD,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

type FanOutRequest = Parameters<WorkspaceAdapter['removeFanOutCandidateWorktree']>[0];

function makeFanOutRequest(overrides: Partial<FanOutRequest> = {}): FanOutRequest {
  return {
    clonePath: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE_1,
    expectedBranch: BRANCH_C1,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

type SiblingBranchRequest = Parameters<WorkspaceAdapter['deleteSiblingBranch']>[0];

function makeSiblingBranchRequest(overrides: Partial<SiblingBranchRequest> = {}): SiblingBranchRequest {
  return {
    clonePath: CLONE,
    runId: RUN_ID,
    branch: BRANCH_C1,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

// --- Fake executor ---

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

type CannedEntry = Partial<CommandRunResult> | Array<Partial<CommandRunResult>>;

/**
 * Recording fake executor. Canned results are matched by the first marker
 * (insertion order) that is a substring of the joined argv; each marker
 * holds a queue, so repeated identical commands (two worktree lists, two
 * rev-parses) script differently per call. Unmatched or exhausted runs
 * default to exit 2, so an unscripted argv is never a silent pass.
 */
function fakeExecutor(canned: Record<string, CannedEntry> = {}): {
  executor: CommandExecutorPort;
  calls: RunCall[];
} {
  const queues: Array<[string, Array<Partial<CommandRunResult>>]> = Object.entries(canned).map(
    ([key, value]) => [key, Array.isArray(value) ? [...value] : [value]],
  );
  const calls: RunCall[] = [];
  return {
    calls,
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push({ argv, options });
        const joined = argv.join(' ');
        const entry = queues.find(([marker]) => joined.includes(marker));
        const partial = entry !== undefined && entry[1].length > 0 ? entry[1].shift() : undefined;
        if (partial === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: 2 };
        }
        return { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
      },
    },
  };
}

const LIST_MARKER = 'worktree list --porcelain';
const REMOVE_MARKER = 'worktree remove';
const CONFIG_MARKER = 'config -z --local --includes --name-only --list';
const CAT_FILE_MARKER = 'cat-file -e';
const PWD_MARKER = 'pwd -P';
// The argv of the one-path existence probe carries the script text, which
// contains `test -e`.
const PROBE_MARKER = 'test -e';

/**
 * One worktree-list entry, with optional porcelain attribute lines
 * (`locked <reason>`, `prunable <reason>`); `branch: null` reads `detached`.
 */
function listEntry(worktreePath: string, branch: string | null, extra: string = ''): string {
  const branchLine =
    branch === null ? 'detached\n' : `branch refs/heads/${branch}\n`;
  return `worktree ${worktreePath}\nHEAD ${HEAD}\n${branchLine}${extra}`;
}

/**
 * The clone plus the two sibling worktrees. `c1Extra` adds porcelain
 * attribute lines to candidate 1's entry; `c1Branch` overrides its branch.
 */
function worktreeList(options: { c1Branch?: string | null; c1Extra?: string } = {}): string {
  const c1Branch = options.c1Branch !== undefined ? options.c1Branch : BRANCH_C1;
  return (
    listEntry(CLONE, 'main') + '\n' +
    listEntry(WORKTREE_0, BRANCH_MAIN) + '\n' +
    listEntry(WORKTREE_1, c1Branch, options.c1Extra ?? '') + '\n' +
    listEntry(WORKTREE_2, BRANCH_C2)
  );
}

function listCloneOnly(): string {
  return listEntry(CLONE, 'main');
}

/** The post-removal list: the target is no longer an admin entry of the clone. */
function listAfterRemoval(): string {
  return listEntry(CLONE, 'main') + '\n' + listEntry(WORKTREE_0, BRANCH_MAIN) + '\n' + listEntry(WORKTREE_2, BRANCH_C2);
}

/** The canned results every `prepareLaneWorktree` happy path needs. */
function prepareCanned(extra: Record<string, CannedEntry> = {}): Record<string, CannedEntry> {
  return {
    // The branch is free; the base commit exists; the path is absent.
    'rev-parse --verify --quiet': { exitCode: 1 },
    [CAT_FILE_MARKER]: { exitCode: 0 },
    [CONFIG_MARKER]: { exitCode: 0 },
    [PROBE_MARKER]: { exitCode: 1 },
    'worktree add': { exitCode: 0 },
    ...extra,
  };
}

/** The canned results the `removeFanOutCandidateWorktree` happy path needs. */
function removalCanned(extra: Record<string, CannedEntry> = {}): Record<string, CannedEntry> {
  return {
    [CONFIG_MARKER]: { exitCode: 0 },
    // Pre-removal list, then post-removal list.
    [LIST_MARKER]: [{ stdout: worktreeList() }, { stdout: listAfterRemoval() }],
    [REMOVE_MARKER]: { exitCode: 0 },
    // The three physical-path resolutions, in call order: root, path, clone.
    [PWD_MARKER]: [{ stdout: WORKTREE_ROOT }, { stdout: WORKTREE_1 }, { stdout: CLONE }],
    // Post-removal path probe and admin-entry probe: both absent.
    [PROBE_MARKER]: [{ exitCode: 1 }, { exitCode: 1 }],
    ...extra,
  };
}

/** The canned results the list-only refusal paths need (through the physical checks). */
function listCanned(list: string): Record<string, CannedEntry> {
  return {
    [CONFIG_MARKER]: { exitCode: 0 },
    [LIST_MARKER]: { stdout: list },
    [PWD_MARKER]: [{ stdout: WORKTREE_ROOT }, { stdout: WORKTREE_1 }, { stdout: CLONE }],
  };
}

function adapterWith(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
}

// --- Tests ---

describe('FANOUT-6: prepareLaneWorktree sibling candidate branches', () => {
  it('accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch', async () => {
    // The plain run branch keeps working.
    const main = await adapterWith(fakeExecutor(prepareCanned()).executor).prepareLaneWorktree(
      makePrepareRequest({ branch: BRANCH_MAIN }),
    );
    expect(main.outcome).toBe('prepared');

    // -c1 and -c2 are accepted.
    for (const [branch, path] of [
      [BRANCH_C1, WORKTREE_1],
      [BRANCH_C2, WORKTREE_2],
    ] as const) {
      const { executor } = fakeExecutor(prepareCanned());
      const result = await adapterWith(executor).prepareLaneWorktree(
        makePrepareRequest({ branch, worktreePath: path }),
      );
      expect(result.outcome).toBe('prepared');
    }

    // -c0, -c3, a second suffix and a non-run branch are refused.
    for (const branch of [BRANCH_C0, BRANCH_C3, `${BRANCH_C1}-c1`, 'main']) {
      const { executor, calls } = fakeExecutor(prepareCanned());
      const result = await adapterWith(executor).prepareLaneWorktree(
        makePrepareRequest({ branch }),
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls).toHaveLength(0);
    }
  });

  it('removeLaneWorktree still refuses the sibling branch form', async () => {
    const request: RemoveLaneWorktreeRequest = {
      clonePath: CLONE,
      worktreeRoot: WORKTREE_ROOT,
      worktreePath: WORKTREE_1,
      branch: BRANCH_C1,
      recordedHost: RECORDED_HOST,
    };
    const { executor, calls } = fakeExecutor();
    const result = await adapterWith(executor).removeLaneWorktree(request);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });
});

describe('FANOUT-6: removeFanOutCandidateWorktree', () => {
  it('removes dirty uncollected sibling worktree and never deletes branch', async () => {
    const { executor, calls } = fakeExecutor(
      removalCanned({
        // The listed entry is stale (prunable, an uncollected worktree);
        // removal must not care.
        [LIST_MARKER]: [
          { stdout: worktreeList({ c1Extra: 'prunable uncollected\n' }) },
          { stdout: listAfterRemoval() },
        ],
      }),
    );
    const result = await adapterWith(executor).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(result).toEqual({ outcome: 'removed' });
    // The branch is kept: no branch command of any kind ran.
    const branchCalls = calls.filter((call) => call.argv.some((arg) => arg.includes('branch')));
    expect(branchCalls).toHaveLength(0);
    // The removal is `git worktree remove --force <path>`, never rm.
    const removeCall = calls.find((call) => call.argv.includes('worktree') && call.argv.includes('--force'));
    expect(removeCall).toBeDefined();
    expect(removeCall?.argv.includes('remove')).toBe(true);
  });

  it('returns already-removed when absent and unlisted', async () => {
    const { executor, calls } = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [LIST_MARKER]: { stdout: listCloneOnly() },
      // The probe answers: parent readable, path absent.
      [PROBE_MARKER]: { exitCode: 1 },
    });
    const result = await adapterWith(executor).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(result).toEqual({ outcome: 'already-removed' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('returns unknown when the path probe is inconclusive', async () => {
    const { executor, calls } = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [LIST_MARKER]: { stdout: listCloneOnly() },
      // The probe cannot tell: exit 2 (an unreadable parent, for example).
      [PROBE_MARKER]: { exitCode: 2 },
    });
    const result = await adapterWith(executor).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(result.outcome).toBe('unknown');
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses locked, branch-mismatch, escaping path, and hostile inputs', async () => {
    // Locked: refused before any removal.
    const locked = await adapterWith(
      fakeExecutor(listCanned(worktreeList({ c1Extra: 'locked reason\n' }))).executor,
    ).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(locked).toEqual({ outcome: 'refused', reason: 'locked' });

    // Branch mismatch: the entry sits on the run branch, not the sibling.
    const mismatch = await adapterWith(
      fakeExecutor(listCanned(worktreeList({ c1Branch: BRANCH_MAIN }))).executor,
    ).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(mismatch).toEqual({ outcome: 'refused', reason: 'branch-mismatch' });

    // Detached entry.
    const detached = await adapterWith(
      fakeExecutor(listCanned(worktreeList({ c1Branch: null }))).executor,
    ).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(detached).toEqual({ outcome: 'refused', reason: 'detached' });

    // Escaping path: refused before any executor call.
    const escaping = fakeExecutor({ [CONFIG_MARKER]: { exitCode: 0 } });
    const escapeResult = await adapterWith(escaping.executor).removeFanOutCandidateWorktree(
      makeFanOutRequest({ worktreePath: '/etc/passwd' }),
    );
    expect(escapeResult).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(escaping.calls).toHaveLength(0);

    // A non-normalised path (`.` or `..` segment) inside the prefix: the
    // prefix checks alone would let it reach the executor, so the
    // normalised-path check must refuse it before any executor call.
    for (const worktreePath of [
      `${WORKTREE_ROOT}/wt1/../passwd`,
      `${WORKTREE_ROOT}/./wt1`,
      `${WORKTREE_ROOT}/wt1/../wt1`,
    ]) {
      const unnormalised = fakeExecutor({ [CONFIG_MARKER]: { exitCode: 0 } });
      const unnormalisedResult = await adapterWith(unnormalised.executor).removeFanOutCandidateWorktree(
        makeFanOutRequest({ worktreePath }),
      );
      expect(unnormalisedResult).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(unnormalised.calls).toHaveLength(0);
    }

    // A path inside the clone: refused before any executor call.
    const insideClone = fakeExecutor({ [CONFIG_MARKER]: { exitCode: 0 } });
    const insideResult = await adapterWith(insideClone.executor).removeFanOutCandidateWorktree(
      makeFanOutRequest({ worktreePath: `${CLONE}/wt` }),
    );
    expect(insideResult).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(insideClone.calls).toHaveLength(0);

    // Hostile inputs: a Proxy request, an own accessor, a prototype-polluting
    // key, an over-wide request (more keys than the snapshot bound) and a
    // plain null field. All refused before any executor call.
    const hostileRequests: unknown[] = [
      new Proxy({}, {}),
      { ...makeFanOutRequest(), get clonePath(): string {
          throw new Error('never read');
        } },
      { ...makeFanOutRequest(), ['__proto__']: { poisoned: true } },
      Object.fromEntries(
        [...Array(24).keys()].map((index) => [`key${index}`, index === 0 ? makeFanOutRequest() : 'x']),
      ),
      makeFanOutRequest({ clonePath: null as unknown as string }),
    ];
    for (const request of hostileRequests) {
      const { executor, calls } = fakeExecutor({ [CONFIG_MARKER]: { exitCode: 0 } });
      const result = await adapterWith(executor).removeFanOutCandidateWorktree(
        request as FanOutRequest,
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls).toHaveLength(0);
    }
  });

  it('reports partial when the directory or the admin entry survives the removal', async () => {
    // The directory survives: the post-removal probe answers present.
    const directoryPartial = await adapterWith(
      fakeExecutor(
        removalCanned({
          [PROBE_MARKER]: [{ exitCode: 0 }, { exitCode: 1 }],
        }),
      ).executor,
    ).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(directoryPartial).toEqual({ outcome: 'partial', detail: 'directory-present' });

    // The directory is gone but the admin entry survives.
    const adminPartial = await adapterWith(
      fakeExecutor(
        removalCanned({
          [PROBE_MARKER]: [{ exitCode: 1 }, { exitCode: 0 }],
        }),
      ).executor,
    ).removeFanOutCandidateWorktree(makeFanOutRequest());
    expect(adminPartial).toEqual({ outcome: 'partial', detail: 'admin-entry-present' });
  });
});

describe('FANOUT-6: deleteSiblingBranch', () => {
  it('deletes fleet/<runId>-c<k> and returns already-deleted when absent', async () => {
    const ref = `refs/heads/${BRANCH_C1}`;
    // Deleted: the branch exists (probe exit 0), no worktree uses it, the
    // delete succeeds, the re-probe answers exit 1.
    const { executor, calls } = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [ref]: [{ exitCode: 0 }, { exitCode: 1 }, { exitCode: 2 }],
      [LIST_MARKER]: { stdout: listCloneOnly() },
      'branch -D': { exitCode: 0 },
    });
    const result = await adapterWith(executor).deleteSiblingBranch(makeSiblingBranchRequest());
    expect(result).toEqual({ outcome: 'deleted' });
    expect(calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(true);

    // Already deleted: the verify probe answers exit 1, show-ref confirms the
    // ref is absent (exit 2) and nothing is deleted.
    const absent = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [ref]: [{ exitCode: 1 }, { exitCode: 2 }],
    });
    const absentResult = await adapterWith(absent.executor).deleteSiblingBranch(
      makeSiblingBranchRequest(),
    );
    expect(absentResult).toEqual({ outcome: 'already-deleted' });
    expect(absent.calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(false);
  });

  it('does not report already-deleted for a ref whose object is missing', async () => {
    const ref = `refs/heads/${BRANCH_C1}`;
    // rev-parse exits 1 for the broken ref, show-ref still finds it, so the
    // branch is listed, deleted and the re-probe confirms it gone.
    const broken = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [ref]: [{ exitCode: 1 }, { exitCode: 0 }, { exitCode: 1 }, { exitCode: 2 }],
      [LIST_MARKER]: { stdout: listCloneOnly() },
      'branch -D': { exitCode: 0 },
    });
    const deleted = await adapterWith(broken.executor).deleteSiblingBranch(makeSiblingBranchRequest());
    expect(deleted).toEqual({ outcome: 'deleted' });
    expect(broken.calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(true);

    // An inconclusive confirmation is unknown and deletes nothing.
    const unclear = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [ref]: [{ exitCode: 1 }, { exitCode: 128 }],
    });
    const unclearResult = await adapterWith(unclear.executor).deleteSiblingBranch(
      makeSiblingBranchRequest(),
    );
    expect(unclearResult).toEqual({ outcome: 'unknown', reason: 'git probe failed' });
    expect(unclear.calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(false);
  });

  it('refuses fleet/<runId> and main', async () => {
    for (const branch of [BRANCH_MAIN, 'main']) {
      const { executor, calls } = fakeExecutor({ [CONFIG_MARKER]: { exitCode: 0 } });
      const result = await adapterWith(executor).deleteSiblingBranch(
        makeSiblingBranchRequest({ branch }),
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls).toHaveLength(0);
    }
  });

  it('refuses branch still checked out in a worktree', async () => {
    const { executor, calls } = fakeExecutor({
      [CONFIG_MARKER]: { exitCode: 0 },
      [`refs/heads/${BRANCH_C1}`]: { exitCode: 0 },
      [LIST_MARKER]: { stdout: worktreeList() },
    });
    const result = await adapterWith(executor).deleteSiblingBranch(makeSiblingBranchRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'branch-in-use' });
    expect(calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(false);
  });
});

// --- Real-probe describe: the existence probe against a real shell ---

describe('FANOUT-6: probePathExists real shell describe', () => {
  it('the existence probe distinguishes a dangling symlink from an absent path', async () => {
    const executor = new LocalExecutor();
    // A unique temp directory per run: concurrent or repeated runs never share
    // a path, and the cleanup only removes what this test created.
    const fixtureDir = mkdtempSync(join(tmpdir(), 'fleet-fanout-probe-dangling-'));
    const dangling = join(fixtureDir, 'dangling');
    const absent = join(fixtureDir, 'absent');
    try {
      const symlinkSetup = await executor.run(['ln', '-sfn', '/nonexistent/target', dangling], {
        timeoutMs: 10_000,
      });
      if (symlinkSetup.exitCode !== 0) {
        // The environment cannot create the fixture; the fake-executor tests
        // already cover the probe decisions. Skip without a failure.
        return;
      }
      const probeAdapter = adapterWith(executor) as unknown as {
        probePathExists(
          path: string,
          executor: CommandExecutorPort,
        ): Promise<'exists' | 'absent' | 'unknown'>;
      };
      const danglingProbe = await probeAdapter.probePathExists(dangling, executor);
      expect(danglingProbe).toBe('exists');
      const absentProbe = await probeAdapter.probePathExists(absent, executor);
      expect(absentProbe).toBe('absent');
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('the existence probe never answers absent when the parent is readable but not searchable', async () => {
    // A directory with read but no search permission still refuses the stat
    // of its children, so an existing path under it is inaccessible, not
    // absent. As root the permission model is bypassed; skip without a
    // failure, the fake-executor tests already cover the probe decisions.
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return;
    }
    const executor = new LocalExecutor();
    // A unique temp directory per run: no fixture can ever collide with
    // existing user data, and the cleanup below only ever removes what this
    // test itself created.
    const parent = mkdtempSync(join(tmpdir(), 'fleet-fanout-probe-parent-'));
    const child = join(parent, 'present');
    try {
      const setup = await executor.run(
        ['sh', '-c', ': > "$2" && chmod 0644 "$1"', 'sh', parent, child],
        { timeoutMs: 10_000 },
      );
      if (setup.exitCode !== 0) {
        return;
      }
      // Confirm the fixture is really readable-but-not-searchable: the
      // parent is readable and an existing child cannot be stat'ed. Anything
      // else means the environment does not enforce the split; skip.
      const parentReadable = await executor.run(['test', '-r', parent], { timeoutMs: 10_000 });
      const childHidden = await executor.run(['test', '-e', child], { timeoutMs: 10_000 });
      if (parentReadable.exitCode !== 0 || childHidden.exitCode !== 1) {
        return;
      }
      const probeAdapter = adapterWith(executor) as unknown as {
        probePathExists(
          path: string,
          executor: CommandExecutorPort,
        ): Promise<'exists' | 'absent' | 'unknown'>;
      };
      // The path exists but cannot be seen: inconclusive, never absent.
      const probe = await probeAdapter.probePathExists(child, executor);
      expect(probe).toBe('unknown');
    } finally {
      // Restore search permission so the removal of this test's own unique
      // directory cannot fail, then remove only that directory.
      await executor.run(['chmod', '0755', parent], { timeoutMs: 10_000 });
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('FANOUT-6: lane run branch shape (handover verification)', () => {
  it('the prepare pattern matches a full ULID run id and requires the run- prefix', () => {
    // The handover scratch verification, finished as assertions: the run id
    // is 'run-' plus a 26-character ULID (a leading 0-7 digit and 25 more
    // Crockford characters), so 'fleet/' + the full id is 6 + 4 + 26 = 36
    // characters and must be a valid prepare branch; the same id without
    // 'run-' must not.
    const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    expect(ulid).toHaveLength(26);
    expect(/^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(`run-${ulid}`)).toBe(true);
    expect(/^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(ulid)).toBe(false);
    const request = (branch: string): PrepareLaneWorktreeRequest => ({
      clonePath: CLONE,
      worktreePath: WORKTREE_0,
      branch,
      baseCommit: HEAD,
      recordedHost: RECORDED_HOST,
    });
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/run-${ulid}`))).toBe(true);
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/run-${ulid}-c1`))).toBe(true);
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/${ulid}`))).toBe(false);
  });
});

describe('FANOUT-6B: clone config list on the fan-out paths', () => {
  const CONFIG_OPTIONS = { timeoutMs: 60_000, maxBufferBytes: 1_048_576 };
  const UNKNOWN_UNREADABLE = { outcome: 'unknown', reason: 'clone configuration unreadable' };
  const GIT_REFUSED = { outcome: 'refused', reason: 'git-refused' };
  const DELETE_REF = `refs/heads/${BRANCH_C1}`;

  function deleteCanned(config: Partial<CommandRunResult>): Record<string, CannedEntry> {
    return {
      [CONFIG_MARKER]: config,
      [DELETE_REF]: [{ exitCode: 0 }, { exitCode: 1 }, { exitCode: 2 }],
      [LIST_MARKER]: { stdout: listCloneOnly() },
      'branch -D': { exitCode: 0 },
    };
  }

  function isMutation(argv: readonly string[]): boolean {
    return (
      (argv.includes('worktree') && argv.includes('add')) ||
      (argv.includes('worktree') && argv.includes('remove')) ||
      (argv.includes('branch') && argv.includes('-D'))
    );
  }

  type MethodName = 'prepare' | 'remove' | 'delete';

  /** One method against a scripted config result; returns the result and the recorded calls. */
  async function runMethod(
    method: MethodName,
    config: Partial<CommandRunResult>,
  ): Promise<{ result: unknown; calls: RunCall[] }> {
    const canned =
      method === 'prepare'
        ? prepareCanned({ [CONFIG_MARKER]: config })
        : method === 'remove'
          ? removalCanned({ [CONFIG_MARKER]: config })
          : deleteCanned(config);
    const { executor, calls } = fakeExecutor(canned);
    const adapter = adapterWith(executor);
    const result =
      method === 'prepare'
        ? await adapter.prepareLaneWorktree(makePrepareRequest())
        : method === 'remove'
          ? await adapter.removeFanOutCandidateWorktree(makeFanOutRequest())
          : await adapter.deleteSiblingBranch(makeSiblingBranchRequest());
    return { result, calls };
  }

  function expectOneConfigCallNoMutation(calls: RunCall[]): void {
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv.join(' ')).toContain(CONFIG_MARKER);
    expect(calls[0]!.options).toEqual(CONFIG_OPTIONS);
    expect(calls.some((call) => isMutation(call.argv))).toBe(false);
  }

  const seventeenNames = [
    'core.fsmonitor',
    'core.hooksPath',
    'core.sshCommand',
    'core.pager',
    'core.editor',
    'core.askpass',
    'core.gitproxy',
    'core.alternateRefsCommand',
    'credential.helper',
    'diff.external',
    'gpg.program',
    'sequence.editor',
    'include.path',
    'filter.lfs.clean',
    'filter.lfs.smudge',
    'filter.lfs.process',
    'http.proxy',
  ];

  it('failing clone config list fails closed before worktree add, worktree remove and branch delete', async () => {
    const failures: Array<Partial<CommandRunResult>> = [
      { exitCode: 1 },
      { exitCode: 2 },
      { exitCode: 128 },
      { exitCode: null, signal: 'SIGTERM', errorCode: 'timeout', error: 'timed out' },
      { exitCode: null, signal: 'SIGKILL' },
      { exitCode: 0, error: '' },
    ];
    for (const failure of failures) {
      const prepared = await runMethod('prepare', failure);
      expect(prepared.result).toEqual({ outcome: 'unknown' });
      expectOneConfigCallNoMutation(prepared.calls);

      const removed = await runMethod('remove', failure);
      expect(removed.result).toEqual(UNKNOWN_UNREADABLE);
      expectOneConfigCallNoMutation(removed.calls);

      const deleted = await runMethod('delete', failure);
      expect(deleted.result).toEqual(UNKNOWN_UNREADABLE);
      expectOneConfigCallNoMutation(deleted.calls);
    }
  });

  it('untrusted clone config keys and an overrun are refused before worktree add, worktree remove and branch delete', async () => {
    const check = async (
      config: Partial<CommandRunResult>,
      expectedPrepare: (result: unknown) => void,
    ): Promise<void> => {
      const prepared = await runMethod('prepare', config);
      expectedPrepare(prepared.result);
      expectOneConfigCallNoMutation(prepared.calls);
      for (const method of ['remove', 'delete'] as const) {
        const other = await runMethod(method, config);
        expect(other.result).toEqual(GIT_REFUSED);
        expectOneConfigCallNoMutation(other.calls);
      }
    };

    await check(
      { exitCode: 0, stdout: ['filter.lfs.clean', 'credential.helper', 'core.fsmonitor', 'core.sshCommand', 'core.hooksPath'].join('\0') },
      (result) =>
        expect(result).toEqual({
          outcome: 'refused',
          reason: 'clone-config-untrusted',
          keys: ['filter.<sub>.clean', 'credential.helper', 'core.fsmonitor', 'core.sshcommand', 'core.hookspath'],
        }),
    );

    await check({ exitCode: 0, stdout: seventeenNames.join('\0') }, (result) => {
      const refusal = result as { outcome: string; reason: string; keys: string[] };
      expect(refusal.outcome).toBe('refused');
      expect(refusal.reason).toBe('clone-config-untrusted');
      expect(refusal.keys).toHaveLength(16);
      expect(refusal.keys).toContain('core.fsmonitor');
      expect(refusal.keys).toContain('filter.<sub>.process');
      expect(refusal.keys).not.toContain('http.proxy');
    });

    await check({ exitCode: 0, stdout: '__proto__\0constructor.prototype\0core.fsmonitor' }, (result) =>
      expect(result).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted', keys: ['core.fsmonitor'] }),
    );

    await check(
      { exitCode: null, errorCode: 'max-buffer', error: 'overrun', stdout: 'user.name' },
      (result) =>
        expect(result).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted', keys: ['unknown'] }),
    );
  });

  it('a non-matching clone config list still reaches the mutation command', async () => {
    const stdouts = ['core.bare\0user.name\0remote.origin.url', '\0\0', '__proto__\0constructor.prototype'];
    for (const stdout of stdouts) {
      const config = { exitCode: 0, stdout };

      const prepared = await runMethod('prepare', config);
      expect(prepared.result).toEqual({ outcome: 'prepared' });
      expect(prepared.calls.some((call) => call.argv.includes('worktree') && call.argv.includes('add'))).toBe(true);

      const removed = await runMethod('remove', config);
      expect(removed.result).toEqual({ outcome: 'removed' });
      expect(removed.calls.some((call) => call.argv.includes('worktree') && call.argv.includes('remove'))).toBe(true);

      const deleted = await runMethod('delete', config);
      expect(deleted.result).toEqual({ outcome: 'deleted' });
      expect(deleted.calls.some((call) => call.argv.includes('branch') && call.argv.includes('-D'))).toBe(true);
    }
  });

  it('a hostile clone config result fails closed without a mutation command', async () => {
    const throwing = (name: 'errorCode' | 'stdout'): CommandRunResult => {
      const base: Record<string, unknown> = { signal: null, stderr: '', exitCode: 0 };
      if (name === 'errorCode') {
        base.stdout = '';
      }
      Object.defineProperty(base, name, {
        enumerable: true,
        get(): never {
          throw new Error('never read');
        },
      });
      return base as unknown as CommandRunResult;
    };
    const plain = (stdout: unknown): CommandRunResult =>
      ({ signal: null, stderr: '', exitCode: 0, stdout }) as unknown as CommandRunResult;

    const hostile: Array<() => Promise<CommandRunResult>> = [
      () => Promise.reject(new Error('executor failed')),
      () => Promise.resolve(throwing('errorCode')),
      () => Promise.resolve(throwing('stdout')),
      () => Promise.resolve(plain(null)),
      () => Promise.resolve(plain(1)),
      () => Promise.resolve(plain(['core.fsmonitor'])),
    ];

    for (const respond of hostile) {
      for (const method of ['prepare', 'remove', 'delete'] as const) {
        const calls: RunCall[] = [];
        const executor: CommandExecutorPort = {
          run: (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
            calls.push({ argv, options });
            return argv.join(' ').includes(CONFIG_MARKER)
              ? respond()
              : Promise.resolve({ signal: null, stdout: '', stderr: '', exitCode: 0 });
          },
        };
        const adapter = adapterWith(executor);
        const result =
          method === 'prepare'
            ? await adapter.prepareLaneWorktree(makePrepareRequest())
            : method === 'remove'
              ? await adapter.removeFanOutCandidateWorktree(makeFanOutRequest())
              : await adapter.deleteSiblingBranch(makeSiblingBranchRequest());
        expect(result).toEqual(method === 'prepare' ? { outcome: 'unknown' } : UNKNOWN_UNREADABLE);
        expect(calls.length).toBeLessThanOrEqual(1);
        expect(calls.some((call) => isMutation(call.argv))).toBe(false);
      }
    }
  });
});
