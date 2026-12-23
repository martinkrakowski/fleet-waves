// Adapter tests for the sibling candidate branch form that `prepareLaneWorktree` still accepts.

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
} from '../WorkspaceAdapter.adapter.js';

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

const CONFIG_MARKER = 'config -z --local --includes --name-only --list';
const CAT_FILE_MARKER = 'cat-file -e';
// The argv of the one-path existence probe carries the script text, which
// contains `test -e`.
const PROBE_MARKER = 'test -e';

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

function adapterWith(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
}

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
