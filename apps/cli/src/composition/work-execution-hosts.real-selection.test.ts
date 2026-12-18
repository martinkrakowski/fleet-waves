// Real ExecutorForHost selection for the agy relay head read. The sibling
// work-execution-hosts.test.ts mocks ExecutorForHost file-wide; this file does
// not: the recorded relay host is resolved from a real installation host map
// and read with a real local git process against a throwaway repository.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExecutorForHost,
  LocalExecutor,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type ForgeActionRequest,
} from '@fleet/work-execution';

import { headRouteForExecutor } from '../composition.js';
import { createVerifyCurrentHeadSha, relayTargetFromHandoff } from './work-execution-hosts.js';

const BRANCH = 'fleet/run-7';
const ZERO = '0'.repeat(40);

const AGY_RUNNER: AttemptRunnerRecord = {
  kind: 'agy', remotePort: null, host: 'agy-ssh', hostName: 'agy-lanes', agent: null, model: 'gemini', variant: null,
};

let dir: string;
let head: string;

function laneHost(hostName: string): AttemptRunnerRecord {
  return { kind: 'opencode', remotePort: null, host: null, hostName, agent: 'build', model: 'm', variant: null };
}

function attemptWithRelay(relayHostName: string): AttemptRecord {
  return {
    id: 'att-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
    state: 'collected', outcome: 'done', baseCommit: ZERO, worktreePath: '/container/clone/wt',
    briefDigest: 'digest-1', briefPackagePath: null, sessionId: null, completionReceipt: null,
    artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
    runner: AGY_RUNNER,
    handoff: {
      laneHost: laneHost(relayHostName), laneWorktreePath: '/srv/lanes/wt', bareClonePath: dir,
      expectedParentHead: ZERO, preGuardVerifiedAtIso: null, postGuardVerifiedAtIso: null, fetchedHeadCommit: null,
    },
    createdAtIso: '2026-12-01T10:00:00Z', updatedAtIso: '2026-12-01T10:30:00Z',
  } as AttemptRecord;
}

function verifierFor(relayHostName: string) {
  const attempt = attemptWithRelay(relayHostName);
  const forbidden = async (): Promise<never> => { throw new Error('must not be called'); };
  return createVerifyCurrentHeadSha({
    attemptRepository: { findAttemptById: async () => attempt, listAllAttempts: async () => [] },
    executorForHost: new ExecutorForHost({
      hosts: { 'relay-local': { transport: 'local', roles: ['lane-runner'] } },
      legacyExecutor: new LocalExecutor(),
    }),
    headRouteForExecutor,
    worktreeSshHost: undefined,
    readGitHead: forbidden,
    readGitHeadOverSsh: forbidden,
    readGitHeadLocally: forbidden,
    runGitCommand: forbidden,
    resolveRelayTarget: relayTargetFromHandoff,
  });
}

function request(): ForgeActionRequest {
  return { actionId: 'act-1', attemptId: 'att-1', workOrderId: 'wo-1', kind: 'post-status', expectedHeadSha: head, branchName: BRANCH };
}

describe('agy relay head read through the real ExecutorForHost', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-relay-real-'));
    const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x');
    git('branch', '-f', BRANCH);
    head = git('rev-parse', `refs/heads/${BRANCH}`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('resolves the recorded local relay host and reads the branch head with real git', async () => {
    await expect(verifierFor('relay-local')(BRANCH, request())).resolves.toBe(head);
  });

  it('refuses a recorded relay host that the installation no longer lists', async () => {
    await expect(verifierFor('relay-gone')(BRANCH, request())).rejects.toThrow('relay-gone');
  });
});
