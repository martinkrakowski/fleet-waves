import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionRunnerAdapter,
  type ExecutionRunnerAdapterOptions,
} from '../ExecutionRunnerAdapter.adapter.js';

const UNSAFE_HOSTS = ['user@-oProxyCommand=x', 'host;id', 'host$(id)'];
const INVALID_PORTS = [0, 1.5, 65536];

function adapterWithSpy(options: ExecutionRunnerAdapterOptions) {
  const runSubprocess = vi.fn(async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ sessionID: 'ses_1' }),
    stderr: '',
  }));
  const adapter = new ExecutionRunnerAdapter({ ...options, runSubprocess });
  return { adapter, runSubprocess };
}

function startRequest(adapter: ExecutionRunnerAdapter) {
  return {
    attemptId: 'att-1',
    worktreePath: '/worktrees/lane-1',
    briefPackagePath: '.lane/brief.md',
    baseCommit: 'base-sha',
    stepLimit: 100,
    timeLimitSeconds: 3600,
    requiredCapabilities: adapter.describeCapabilities(),
    modelAssignment: { model: 'seat-model' },
  };
}

function recorded(host: string | null) {
  return {
    kind: 'opencode' as const,
    remotePort: 4166,
    host,
    agent: null,
    model: 'seat-model',
    variant: null,
  };
}

function worktreeRef(host: string | null) {
  return {
    attemptId: 'att-1',
    worktreePath: '/worktrees/lane-1',
    runner: recorded(host),
  };
}

beforeEach(() => {
  vi.stubEnv('OCM_HOST', '');
  vi.stubEnv('OCM_REMOTE_PORT', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('ExecutionRunnerAdapter ssh destination', () => {
  it('startSession refuses unsafe legacy OCM_HOST and v2 sshAlias without spawning', async () => {
    for (const host of UNSAFE_HOSTS) {
      vi.stubEnv('OCM_HOST', host);
      const legacy = adapterWithSpy({ remotePort: 4166 });
      const v2 = adapterWithSpy({
        host: { hostName: 'lanes', transport: 'ssh', sshAlias: host, remotePort: 4166 },
      });
      for (const { adapter, runSubprocess } of [legacy, v2]) {
        const result = await adapter.startSession(startRequest(adapter));
        expect(result, host).toEqual({
          outcome: 'refused',
          reason: `Unsafe OCM_HOST configured: ${host}`,
        });
        expect(runSubprocess, host).not.toHaveBeenCalled();
      }
    }
  });

  it('inspectSession, stopSession, inspectWorktreeRun and abortWorktreeRun refuse an unsafe recorded or configured ssh host without spawning', async () => {
    for (const host of UNSAFE_HOSTS) {
      // Configured and recorded agree, so only the host rule can refuse; then
      // the host is recorded only, with nothing configured.
      const cases = [
        { remoteHost: host, reason: `Unsafe OCM_HOST configured: ${host}` },
        { remoteHost: undefined, reason: `Unsafe recorded runner host: ${host}` },
      ];
      for (const { remoteHost, reason } of cases) {
        const { adapter, runSubprocess } = adapterWithSpy({ remotePort: 4166, remoteHost });
        const ref = worktreeRef(host);

        await expect(adapter.inspectSession({ ...ref, sessionId: 'ses_1' })).resolves.toEqual({
          runnerReachable: 'unknown',
          workspacePreparation: 'unprepared',
          workerCommand: 'not-started',
          completionReceipt: null,
          artifactsCollected: false,
        });
        await expect(
          adapter.stopSession({ ...ref, sessionId: 'ses_1', gracePeriodSeconds: 0 }),
        ).resolves.toEqual({ outcome: 'refused', reason });
        await expect(adapter.inspectWorktreeRun(ref)).resolves.toEqual({ state: 'unknown', reason });
        await expect(
          adapter.abortWorktreeRun({ ...ref, gracePeriodSeconds: 0 }),
        ).resolves.toEqual({ outcome: 'refused', reason });
        expect(runSubprocess, reason).not.toHaveBeenCalled();
      }
    }
  });

  it('listSessions refuses unsafe configured or recorded ssh host as unreadable', async () => {
    for (const host of UNSAFE_HOSTS) {
      const cases = [
        { remoteHost: host, reason: `Unsafe OCM_HOST configured: ${host}` },
        { remoteHost: undefined, reason: `Unsafe recorded runner host: ${host}` },
      ];
      for (const { remoteHost, reason } of cases) {
        const { adapter, runSubprocess } = adapterWithSpy({ remotePort: 4166, remoteHost });
        await expect(
          adapter.listSessions({ worktreePath: '/worktrees/lane-1', runner: recorded(host) }),
        ).resolves.toEqual({ ok: false, error: 'unreadable', reason });
        expect(runSubprocess, reason).not.toHaveBeenCalled();
      }
    }
  });
});

describe('ExecutionRunnerAdapter runner port', () => {
  it('configuredRemotePort refuses scientific notation, floats, negative, zero, and out-of-range ports', () => {
    for (const value of ['1e3', '0.5', '-1', '0', '65536', '0x50', '+80', 'abc', '', '   ']) {
      vi.stubEnv('OCM_REMOTE_PORT', value);
      const { adapter } = adapterWithSpy({});
      expect(adapter.configuredRemotePort(), JSON.stringify(value)).toBeUndefined();
      expect(adapter.describeRunner(), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('configuredRemotePort accepts integer ports from 1 to 65535', () => {
    for (const [value, port] of [['1', 1], [' 4166 ', 4166], ['65535', 65535]] as const) {
      vi.stubEnv('OCM_REMOTE_PORT', value);
      expect(adapterWithSpy({}).adapter.configuredRemotePort(), value).toBe(port);
      expect(adapterWithSpy({ remotePort: port }).adapter.configuredRemotePort()).toBe(port);
      const v2 = adapterWithSpy({ host: { hostName: 'lanes', transport: 'local', remotePort: port } });
      expect(v2.adapter.configuredRemotePort()).toBe(port);
    }
  });

  it('configuredRemotePort refuses invalid options.remotePort without falling back to the environment, and an invalid v2 host port refuses startSession', async () => {
    vi.stubEnv('OCM_REMOTE_PORT', '4166');
    for (const port of INVALID_PORTS) {
      const legacy = adapterWithSpy({ remotePort: port });
      expect(legacy.adapter.configuredRemotePort(), String(port)).toBeUndefined();
      expect(legacy.adapter.describeRunner(), String(port)).toBeUndefined();

      const { adapter, runSubprocess } = adapterWithSpy({
        host: { hostName: 'lanes', transport: 'local', remotePort: port },
      });
      expect(adapter.configuredRemotePort(), String(port)).toBeUndefined();
      expect(adapter.describeRunner(), String(port)).toBeUndefined();
      await expect(adapter.startSession(startRequest(adapter))).resolves.toEqual({
        outcome: 'refused',
        reason: "Runner host 'lanes' declares no port; a dispatch cannot be addressed",
      });
      expect(runSubprocess, String(port)).not.toHaveBeenCalled();
    }
  });
});
