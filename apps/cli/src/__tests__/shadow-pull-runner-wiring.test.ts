import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ShadowLedgerFileAdapter, type ExecutionRunnerPort, type StartRunnerSessionRequest } from '@fleet/work-execution';

import { composeShadowPullRunnerForHost, type ShadowPullRunnerWiring } from '../composition/work-execution.js';

const REQUEST = {
  attemptId: 'attempt-1',
  worktreePath: '/work/tree-1',
  briefPackagePath: '/work/tree-1/.lane/brief.md',
  baseCommit: 'a'.repeat(40),
  stepLimit: 1,
  timeLimitSeconds: 60,
  model: 'provider/model-1',
} as unknown as StartRunnerSessionRequest;

describe('shadow pull runner wiring', () => {
  let dir = '';
  let registryPath = '';
  const started = { outcome: 'started', sessionId: 'session-1' } as const;
  const startSession = vi.fn<ExecutionRunnerPort['startSession']>();
  const inner = { startSession, describeCapabilities: vi.fn(), inspectSession: vi.fn(), stopSession: vi.fn() } as unknown as ExecutionRunnerPort;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-wiring-'));
    registryPath = join(dir, 'registry.json');
    startSession.mockReset().mockResolvedValue(started);
    const runner = { runnerId: 'runner-1', host: 'host-1', leaseScope: 'scope-1', credentialFile: '/runner/credential' };
    writeFileSync(registryPath, JSON.stringify({ schemaVersion: 1, runners: [runner] }), { mode: 0o600 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function compose(over: Partial<ShadowPullRunnerWiring> = {}): ExecutionRunnerPort {
    return composeShadowPullRunnerForHost({
      registryPath,
      stateDir: dir,
      hostName: 'host-1',
      inner,
      listRuns: async () => [
        { runId: 'run-0', workOrderId: 'wo-0', attemptIds: ['attempt-0'] },
        { runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-0', 'attempt-1'] },
      ],
      findWorkOrder: async (id) => ({ repository: `repository-of-${id}` }),
      ...over,
    });
  }
  const entries = async (): Promise<unknown> => {
    const read = await new ShadowLedgerFileAdapter({ stateDir: dir }).readEntries();
    return read.ok ? read.entries : read.reason;
  };

  it('flag unset leaves the composed runner identical (reference equality)', () => {
    expect(compose({ registryPath: undefined })).toBe(inner);
    expect(compose({ registryPath: ' ' })).toBe(inner);
  });

  it('without a state directory, a host name, an entry for the host or a readable registry the runner is identical', () => {
    const file = (name: string, content: string): string => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    };
    expect(compose({ stateDir: undefined })).toBe(inner);
    expect(compose({ stateDir: ' ' })).toBe(inner);
    expect(compose({ hostName: undefined })).toBe(inner);
    expect(compose({ hostName: 'host-2' })).toBe(inner);
    const oversized = file('oversized', readFileSync(registryPath, 'utf8').padEnd(262_145));
    for (const path of [join(dir, 'missing'), dir, '/dev/null', file('cut', '{'), file('empty', '{}'), oversized]) {
      expect(compose({ registryPath: path }), path).toBe(inner);
    }
  });

  it('returns the SSH result object unchanged and records the start with its run and repository', async () => {
    await expect(compose().startSession(REQUEST)).resolves.toBe(started);
    expect(startSession).toHaveBeenCalledWith(REQUEST);
    expect(await entries()).toMatchObject([
      {
        kind: 'shadow-pending',
        attemptId: 'attempt-1',
        runId: 'run-1',
        runnerId: 'runner-1',
        repository: 'repository-of-wo-1',
        briefRef: '/work/tree-1/.lane/brief.md',
        sshSessionId: 'session-1',
      },
    ]);
  });

  it('waits long enough for a slow run store, and no longer than its bound', async () => {
    const slow = (ms: number): Partial<ShadowPullRunnerWiring> => ({
      listRuns: async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return [{ runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-1'] }];
      },
    });
    await compose(slow(300)).startSession(REQUEST);
    expect(await entries()).toHaveLength(1);
    const before = performance.now();
    const codes: string[] = [];
    await expect(compose({ ...slow(10_000), onNotRecorded: (code) => void codes.push(code) }).startSession(REQUEST)).resolves.toBe(started);
    expect(performance.now() - before).toBeLessThan(3_000);
    expect(codes).toEqual(['start-record-timeout']);
    expect(await entries()).toHaveLength(1);
  });

  it('reads the run store once per start', async () => {
    const listRuns = vi.fn(async () => [{ runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-1'] }]);
    const runner = compose({ listRuns });
    await runner.startSession({ ...REQUEST });
    await runner.startSession({ ...REQUEST });
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(await entries()).toHaveLength(2);
  });

  it('a failing or unknowing run store changes nothing for the real start', async () => {
    const failing = async (): Promise<never> => {
      throw new Error('store');
    };
    for (const over of [{ listRuns: failing }, { listRuns: async () => [] }, { findWorkOrder: failing }, { findWorkOrder: async () => null }]) {
      await expect(compose(over).startSession(REQUEST)).resolves.toBe(started);
    }
    expect(await entries()).toEqual([]);
    startSession.mockRejectedValue(new Error('ssh failed'));
    await expect(compose().startSession(REQUEST)).rejects.toThrow('ssh failed');
    expect(await entries()).toEqual([]);
  });
});
