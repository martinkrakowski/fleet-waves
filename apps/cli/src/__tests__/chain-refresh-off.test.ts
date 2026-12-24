/**
 * Through the real daemon composition, `policy.daemon.chainRefresh: "off"`
 * registers no chain-refresh job: a tick runs the merge pass and raises no
 * attention item. Without the key the job is registered.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import { sha256HexDigest } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OWNER = 'fleet-org';
const REPO_A = 'alpha';
const NOW = new Date().toISOString();
const DEADLINE = new Date(Date.parse(NOW) + 45_000).toISOString();

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function installationWithDaemon(daemon: Record<string, unknown>): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      'lane-host': {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    tools: ['opencode'],
    seats: [
      {
        id: 'implementer',
        tool: 'opencode',
        model: 'example-provider/example-model',
        roles: ['implementer'],
        costClass: 'plan-quota',
      },
    ],
    chains: { implementer: [{ seatId: 'implementer' }] },
    policy: {
      merge: {
        repos: {
          [`${OWNER}/${REPO_A}`]: {
            projectId: 'proj-alpha',
            shadow: true,
            unattended: true,
            requiredContexts: ['gate'],
          },
        },
      },
      daemon,
    },
    shelf: { provider: 'local' },
    forge: { mode: 'github', owner: OWNER, repo: REPO_A },
    verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
  } as unknown as FleetInstallation;
}

function greenPullRequest(): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: 'OPEN',
          headRefOid: HEAD,
          mergeStateStatus: 'CLEAN',
          baseRefName: 'main',
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
            },
          },
          reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    },
  });
}

function ghStub(calls: string[][]) {
  return async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    calls.push([...args]);
    if (args[0] === 'api' && args[1] === 'rate_limit') {
      return { exitCode: 0, stdout: '{"resources":{}}', stderr: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      return { exitCode: 0, stdout: greenPullRequest(), stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: 'unexpected gh call' };
  };
}

async function enqueue(
  runtime: ReturnType<typeof createFleetCliRuntime>,
  repo: string,
  pullRequest = 1,
): Promise<void> {
  const decision = await runtime.execution.enqueueMerge.enqueue({
    repository: { owner: OWNER, repo },
    pullRequest,
    headOid: HEAD,
    tier: 0,
    enqueuedBy: 'conductor',
    runId: null,
    entryId: runtime.conductor.newUlid(),
    successorEntryId: runtime.conductor.newUlid(),
    enqueuedAtIso: new Date().toISOString(),
    deadlineIso: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(decision.outcome).toBe('created');
}

async function runOneTick(daemon: Record<string, unknown>) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-chain-off-'));
  dirs.push(stateDir);
  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installationWithDaemon(daemon),
    env: { FLEET_GH_CONFIG_MERGE: '/tmp/fleet-chain-off-merge-config' },
    daemonNow: () => NOW,
    forgeGhRunner: ghStub([]),
  });

  await enqueue(runtime, REPO_A);

  const digest = sha256HexDigest(`${OWNER}/${REPO_A}`).slice(0, 12);
  const result = await runtime.daemon.runDaemonTick.runTick({
    tickId: 'tick-01M6RFDJ9JJAHKXN1AEVN2Z3FW',
    repositories: [
      {
        owner: OWNER,
        repo: REPO_A,
        repoDigest: digest,
        projectId: 'proj-alpha',
        policy: {
          policyRevision: 'aaaaaaaaaaaa',
          shadow: true,
          unattended: true,
          requiredContexts: ['gate', 'premerge'],
          updateBranch: false,
          macosProcedure: null,
          maxAttempts: 9,
          checksGraceMinutes: { gate: 30, premerge: 30 },
          veto: { mode: 'off', holdConfidence: 0.8 },
        },
      },
    ],
    budgetSeconds: 45,
    deadlineIso: DEADLINE,
    intervalSeconds: 60,
    settleSeconds: 20,
    forgeReachable: true,
  });
  const jobIds = (result.status?.jobs ?? []).map((job) => job.jobId);
  const items = await runtime.coordination.listAttentionItems.listAttentionItems({});
  return { result, digest, jobIds, items: items.items };
}

describe('chain refresh daemon job, off mode', () => {
  it('a tick with chainRefresh off registers no chain-refresh job and raises no attention item', async () => {
    const { result, digest, jobIds, items } = await runOneTick({ chainRefresh: 'off' });

    expect(result.outcome).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(jobIds).toContain(`merge-pass:${digest}`);
    expect(jobIds.filter((jobId) => jobId.startsWith('chain-refresh:'))).toEqual([]);
    expect(items).toEqual([]);
  });

  it('a tick without the key still registers the chain-refresh job', async () => {
    const { result, digest, jobIds } = await runOneTick({});

    expect(result.outcome).toBe('completed');
    expect(jobIds).toContain(`merge-pass:${digest}`);
    expect(jobIds).toContain(`chain-refresh:${digest}`);
  });
});
