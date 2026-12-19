import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  ExecutionRunnerPort,
  ShadowLedgerPort,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
} from '@fleet/work-execution';

import { composeShadowPullRunnerForHost } from '../composition/work-execution.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-wiring-'));
  dirs.push(dir);
  return dir;
}

function registry(path: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      runners: [
        {
          runnerId: 'runner-1',
          host: 'host-1',
          leaseScope: 'scope-1',
          credentialFile: '/runner/credential',
        },
      ],
    }),
    { mode: 0o600, encoding: 'utf8' },
  );
}

function inner(result: StartRunnerSessionResult): ExecutionRunnerPort {
  return {
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    startSession: async (_request: StartRunnerSessionRequest) => result,
    inspectSession: async () => ({
      runnerReachable: 'reachable',
      workspacePreparation: 'prepared',
      workerCommand: 'ended',
      completionReceipt: null,
      artifactsCollected: false,
    }),
    stopSession: async () => ({ outcome: 'refused', reason: 'not-used' }),
  };
}

const ledger: ShadowLedgerPort = {
  appendPending: async () => ({ ok: false, reason: 'invalid-request' }),
  appendSkipped: async () => ({ ok: false, reason: 'invalid-request' }),
  appendSubmitted: async () => ({ ok: false, reason: 'invalid-request' }),
  appendResult: async () => ({ ok: false, reason: 'invalid-request' }),
  readEntries: async () => ({ ok: true, entries: [] }),
};

describe('shadow pull runner wiring', () => {
  it('flag unset leaves the composed runner identical (reference equality)', () => {
    const runner = inner({ outcome: 'started', sessionId: 'session-1' });

    const composed = composeShadowPullRunnerForHost({
      mode: 'shadow',
      env: {},
      inner: runner,
      hostName: 'host-1',
      ledger,
      runId: 'run-1',
      repository: 'owner/repository',
    });

    expect(composed).toBe(runner);
  });

  it('returns the SSH result object unchanged through the shadow wrapper', async () => {
    const dir = tempDir();
    const registryPath = join(dir, 'registry.json');
    registry(registryPath);
    const result: StartRunnerSessionResult = { outcome: 'started', sessionId: 'session-1' };
    const runner = inner(result);

    const composed = composeShadowPullRunnerForHost({
      mode: 'shadow',
      env: { FLEET_SHADOW_PULL_RUNNERS: registryPath },
      inner: runner,
      hostName: 'host-1',
      ledger,
      runId: 'run-1',
      repository: 'owner/repository',
    });

    expect(composed).not.toBe(runner);
    await expect(
      composed.startSession({
        attemptId: 'attempt-1',
        worktreePath: '/tmp/worktree',
        briefPackagePath: '/tmp/worktree/brief.md',
        baseCommit: 'a'.repeat(40),
        stepLimit: 1,
        timeLimitSeconds: 60,
        requiredCapabilities: runner.describeCapabilities(),
      }),
    ).resolves.toBe(result);
  });
});
