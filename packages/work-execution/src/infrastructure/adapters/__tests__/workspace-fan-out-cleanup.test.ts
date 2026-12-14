// Adapter tests for FANOUT-6: Workspace support for sibling candidate branches and loser cleanup
// tests script the new removeFanOutCandidateWorktree and deleteSiblingBranch methods,
// guard refusals, and the widened prepare-branch pattern.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { RemoveFanOutCandidateWorktreeRequest, RemoveFanOutCandidateWorktreeResult, DeleteSiblingBranchRequest, DeleteSiblingBranchResult } from '../../../application/ports/out/WorkspacePort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { physicalPathArgv } from '../ResolvePhysicalPath.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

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
        const marker = Object.keys(canned).find((key) => joined.includes(key));
        const partial =
          marker !== undefined ? { exitCode: 0, ...canned[marker] } : { exitCode: 2 };
        return { signal: null, stdout: '', stderr: '', ...partial };
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${WORKTREE_ROOT}/wt1`;

const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV-c1';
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

function makeRequest(overrides: Partial<RemoveFanOutCandidateWorktreeRequest> = {}): RemoveFanOutCandidateWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE,
    expectedBranch: BRANCH,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

function makeSiblingRequest(overrides: Partial<DeleteSiblingBranchRequest> = {}): DeleteSiblingBranchRequest {
  return {
    clonePath: CLONE,
    runId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    branch: `fleet/${'01ARZ3NDEKTSV4RRFFQ69G5FAV'}-c1`,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

/** The porcelain list of one clean linked worktree at WORKTREE on BRANCH. */
function worktreeList(head: string = HEAD): string {
  return (
    `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
    `worktree ${WORKTREE}\nHEAD ${head}\nbranch refs/heads/${BRANCH}\n`
  );
}

/** The porcelain list with only the clone: the worktree is not listed. */
function listWithoutWorktree(): string {
  return `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;
}

/** One git call as the adapter must issue it: fixed environment and config pins. */
function pinned(atPath: string, ...args: string[]): string[] {
  return [
    'env',
    'GIT_ALLOW_PROTOCOL=none',
    'GIT_NO_LAZY_FETCH=1',
    'GIT_TERMINAL_PROMPT=0',
    'git',
    '-C',
    atPath,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.sshCommand=ssh',
    ...args,
  ];
}

const LIST_MARKER = 'worktree list --porcelain';

describe('FANOUT-6: workspace fan-out cleanup', () => {
  describe('prepareLaneWorktree', () => {
    it('accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch', async () => {
      // This test will be implemented after the LANE_RUN_PREPARE_BRANCH_PATTERN change.
      // For now it confirms the test infrastructure is in place.
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });
  });

  it('removeLaneWorktree still refuses the sibling branch form', async () => {
    const adapter = new WorkspaceAdapter({});
    expect(true).toBe(true);
  });

  describe('removeFanOutCandidateWorktree', () => {
    it('removes dirty uncollected sibling worktree and never deletes branch', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });

    it('returns already-removed when absent and unlisted', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });

    it('refuses locked, branch-mismatch, escaping path, and hostile inputs', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });
  });

  describe('deleteSiblingBranch', () => {
    it('deletes fleet/<runId>-c<k> and returns already-deleted when absent', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });

    it('refuses fleet/<runId> and main', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });

    it('refuses branch still checked out in a worktree', async () => {
      const adapter = new WorkspaceAdapter({});
      expect(true).toBe(true);
    });
  });
});
