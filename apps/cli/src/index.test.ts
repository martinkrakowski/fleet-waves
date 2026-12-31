import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import { RegisterWorkOrderUseCase, SpendLedgerFileAdapter, type SubprocessRunner } from '@fleet/work-execution';
import { exitCodeForResult, resolveRunnerSettings, runCli, type CliIo } from './index.js';
import { createFleetCliRuntime } from './composition.js';
import type { SetupChildSpec } from './setup-lifecycle.js';
import type { SetupCliOptions } from './setup.js';

describe('CLI installation wiring', () => {
  let tempDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-cli-test-'));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createMockIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      io: {
        stdout: (text: string) => {
          stdout.push(text);
        },
        stderr: (text: string) => {
          stderr.push(text);
        },
      },
      stdout,
      stderr,
    };
  }

  describe('runCli with installation file', () => {
    it('refuses invalid installation file with exit 2, names file and leaks no sentinel value', async () => {
      const invalidFilePath = join(tempDir, 'invalid-fleet.json');
      const sentinelValue = 'SUPER_SECRET_SENTINEL_TOKEN_12345';
      const sentinelKey = 'UNRECOGNIZED_SENTINEL_FIELD';
      writeFileSync(
        invalidFilePath,
        JSON.stringify({
          schemaVersion: 1,
          [sentinelKey]: sentinelValue,
        }),
      );

      process.env.FLEET_INSTALLATION_FILE = invalidFilePath;

      const { io, stderr } = createMockIo();
      const exitCode = await runCli(['work-order', 'inspect'], io);

      expect(exitCode).toBe(2);
      const combinedStderr = stderr.join('');
      expect(combinedStderr).toContain('installation invalid');
      expect(combinedStderr).toContain(invalidFilePath);
      expect(combinedStderr).not.toContain(sentinelValue);
      expect(combinedStderr).not.toContain(sentinelKey);
    });

    function useUnloadableInstallation(): string {
      const file = join(tempDir, 'invalid-fleet.json');
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, UNKNOWN_KEY: 'foo' }));
      process.env.FLEET_INSTALLATION_FILE = file;
      const stateDir = join(tempDir, 'state');
      mkdirSync(stateDir);
      return stateDir;
    }

    it('prints the help with an installation file that does not load', async () => {
      useUnloadableInstallation();

      for (const token of ['help', '--help', '-h']) {
        const { io, stdout, stderr } = createMockIo();

        expect(await runCli([token], io)).toBe(0);
        expect(stdout.join('')).toContain('Commands:');
        expect(stderr).toEqual([]);
      }
    });

    it('prints group help on standard output and exits 0 for each help token', async () => {
      const stateDir = useUnloadableInstallation();
      const groupSubcommands = {
        'work-order': ['close', 'drop-held', 'held', 'inspect', 'register', 'rerun', 'size', 'stale'],
        coordination: [
          'ack-relay',
          'attention',
          'attention-dismiss',
          'attention-items',
          'capabilities',
          'capabilities-grant',
          'consume-auth',
          'grants-status',
          'outstanding',
          'publish-observation',
          'register-profile',
          'request-decision',
          'resolve-auth',
          'revoke-grant',
          'send-relay',
          'sign-decision',
        ],
        scorecard: ['append', 'compare', 'seats'],
      } as const;

      for (const [group, subcommands] of Object.entries(groupSubcommands)) {
        for (const token of ['help', '--help', '-h']) {
          const { io, stdout, stderr } = createMockIo();

          expect(await runCli([group, token, '--state-dir', stateDir], io)).toBe(0);
          expect(stdout.join('')).toBe(
            `Usage: fleet-v2 ${group} <subcommand> [--json '<payload>'] [--flag value ...]\n` +
              `Subcommands: ${subcommands.join(', ')}\n` +
              'See: fleet-v2 --help\n',
          );
          expect(stderr).toEqual([]);
        }
      }
      expect(readdirSync(stateDir)).toEqual([]);
    });

    it('refuses a subcommand named like an object property before it composes anything', async () => {
      const stateDir = useUnloadableInstallation();

      for (const name of ['constructor', 'toString', '__proto__']) {
        const { io, stdout, stderr } = createMockIo();

        expect(await runCli(['work-order', name, '--state-dir', stateDir], io)).toBe(2);
        expect(stderr.join('')).toContain(`Unknown work-order subcommand: ${name}\nUsage: fleet-v2 work-order`);
        expect(stderr.join('')).not.toContain('installation invalid');
        expect(stdout).toEqual([]);
      }
      expect(readdirSync(stateDir)).toEqual([]);
    });

    it('refuses a group named like an object property', async () => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const { io, stdout, stderr } = createMockIo();

      expect(await runCli(['constructor', 'constructor'], io, runtime)).toBe(2);
      expect(stderr.join('')).toContain('Unknown command: constructor');
      expect(stdout).toEqual([]);
    });

    it('keeps a missing or unknown subcommand a usage error', async () => {
      const stateDir = useUnloadableInstallation();

      for (const argv of [
        ['work-order'],
        ['work-order', '--id', 'x'],
        ['work-order', 'not-a-subcommand'],
      ]) {
        const { io, stdout, stderr } = createMockIo();

        expect(await runCli([...argv, '--state-dir', stateDir], io)).toBe(2);
        expect(stderr.join('')).toContain('Usage: fleet-v2 work-order <subcommand>');
        expect(stderr.join('')).not.toContain('installation invalid');
        expect(stdout).toEqual([]);
      }
      expect(readdirSync(stateDir)).toEqual([]);
    });

    it('keeps a help token with extra arguments a usage error', async () => {
      const stateDir = useUnloadableInstallation();
      const expectedPrefix = {
        help: 'Unknown work-order subcommand: help\n',
        '--help': 'Usage: fleet-v2 work-order <subcommand>',
        '-h': 'Usage: fleet-v2 work-order <subcommand>',
      } as const;

      for (const token of ['help', '--help', '-h'] as const) {
        const { io, stdout, stderr } = createMockIo();

        expect(await runCli(['work-order', token, 'extra', '--state-dir', stateDir], io)).toBe(2);
        expect(stderr.join('')).toContain(expectedPrefix[token]);
        expect(stderr.join('')).not.toContain('installation invalid');
        expect(stdout).toEqual([]);
      }
      expect(readdirSync(stateDir)).toEqual([]);
    });

    it('bypasses installation loading when runtime is explicitly injected', async () => {
      const invalidFilePath = join(tempDir, 'invalid-fleet.json');
      writeFileSync(
        invalidFilePath,
        JSON.stringify({
          schemaVersion: 1,
          UNKNOWN_KEY: 'foo',
        }),
      );

      process.env.FLEET_INSTALLATION_FILE = invalidFilePath;

      const dummyRuntime = createFleetCliRuntime({ stateDir: tempDir });
      const { io, stdout } = createMockIo();
      const exitCode = await runCli(['help'], io, dummyRuntime);

      expect(exitCode).toBe(0);
      expect(stdout.join('')).toContain('Commands:');
    });
  });

  describe('resolveRunnerSettings', () => {
    it('uses worktree.sshHost from installation when env is unset', () => {
      const installation: FleetInstallation = {
        schemaVersion: 1,
        worktree: {
          sshHost: 'ssh.installation.example',
        },
      };

      const resolved = resolveRunnerSettings(undefined, installation, {});
      expect(resolved.worktreeSshHost).toBe('ssh.installation.example');
    });

    it('prefers options over installation and environment', () => {
      const installation: FleetInstallation = {
        schemaVersion: 1,
        worktree: {
          sshHost: 'ssh.installation.example',
        },
        runner: {
          agent: 'installation-agent',
          model: 'installation-model',
          variant: 'installation-variant',
          remotePort: 8080,
          ocmRunBin: '/opt/installation/ocm-run',
          host: 'installation-ocm-host',
        },
      };

      const env: Record<string, string | undefined> = {
        FLEET_WORKTREE_SSH_HOST: 'ssh.env.example',
        FLEET_RUNNER_AGENT: 'env-agent',
        FLEET_RUNNER_MODEL: 'env-model',
        FLEET_RUNNER_VARIANT: 'env-variant',
        OCM_REMOTE_PORT: '9000',
        FLEET_OCM_RUN_BIN: '/opt/env/ocm-run',
        OCM_HOST: 'env-ocm-host',
      };

      const resolved = resolveRunnerSettings(
        {
          worktreeSshHost: 'ssh.options.example',
          runnerAgent: 'opt-agent',
          runnerModel: 'opt-model',
          runnerVariant: 'opt-variant',
          runnerRemotePort: 7000,
          ocmRunBin: '/opt/options/ocm-run',
          runnerRemoteHost: 'opt-ocm-host',
        },
        installation,
        env,
      );

      expect(resolved.worktreeSshHost).toBe('ssh.options.example');
      expect(resolved.runnerAgent).toBe('opt-agent');
      expect(resolved.runnerModel).toBe('opt-model');
      expect(resolved.runnerVariant).toBe('opt-variant');
      expect(resolved.runnerRemotePort).toBe(7000);
      expect(resolved.ocmRunBin).toBe('/opt/options/ocm-run');
      expect(resolved.runnerRemoteHost).toBe('opt-ocm-host');
    });

    it('prefers installation over environment when options are unset', () => {
      const installation: FleetInstallation = {
        schemaVersion: 1,
        worktree: {
          sshHost: 'ssh.installation.example',
        },
        runner: {
          agent: 'installation-agent',
          model: 'installation-model',
          variant: 'installation-variant',
          remotePort: 8080,
          ocmRunBin: '/opt/installation/ocm-run',
          host: 'installation-ocm-host',
        },
      };

      const env: Record<string, string | undefined> = {
        FLEET_WORKTREE_SSH_HOST: 'ssh.env.example',
        FLEET_RUNNER_AGENT: 'env-agent',
        FLEET_RUNNER_MODEL: 'env-model',
        FLEET_RUNNER_VARIANT: 'env-variant',
        OCM_REMOTE_PORT: '9000',
        FLEET_OCM_RUN_BIN: '/opt/env/ocm-run',
        OCM_HOST: 'env-ocm-host',
      };

      const resolved = resolveRunnerSettings({}, installation, env);

      expect(resolved.worktreeSshHost).toBe('ssh.installation.example');
      expect(resolved.runnerAgent).toBe('installation-agent');
      expect(resolved.runnerModel).toBe('installation-model');
      expect(resolved.runnerVariant).toBe('installation-variant');
      expect(resolved.runnerRemotePort).toBe(8080);
      expect(resolved.ocmRunBin).toBe('/opt/installation/ocm-run');
      expect(resolved.runnerRemoteHost).toBe('installation-ocm-host');
    });

    it('falls back to environment when neither options nor installation specify values', () => {
      const installation: FleetInstallation = {
        schemaVersion: 1,
      };

      const env: Record<string, string | undefined> = {
        FLEET_WORKTREE_SSH_HOST: 'ssh.env.example',
        FLEET_RUNNER_AGENT: 'env-agent',
        FLEET_RUNNER_MODEL: 'env-model',
        FLEET_RUNNER_VARIANT: 'env-variant',
        OCM_REMOTE_PORT: '9000',
        FLEET_OCM_RUN_BIN: '/opt/env/ocm-run',
        OCM_HOST: 'env-ocm-host',
      };

      const resolved = resolveRunnerSettings({}, installation, env);

      expect(resolved.worktreeSshHost).toBe('ssh.env.example');
      expect(resolved.runnerAgent).toBe('env-agent');
      expect(resolved.runnerModel).toBe('env-model');
      expect(resolved.runnerVariant).toBe('env-variant');
      expect(resolved.runnerRemotePort).toBe(9000);
      expect(resolved.ocmRunBin).toBe('/opt/env/ocm-run');
      expect(resolved.runnerRemoteHost).toBe('env-ocm-host');
    });

    it('resolves installation when passed on options.installation', () => {
      const installation: FleetInstallation = {
        schemaVersion: 1,
        worktree: {
          sshHost: 'ssh.nested.example',
        },
      };

      const resolved = resolveRunnerSettings({ installation }, undefined, {});
      expect(resolved.worktreeSshHost).toBe('ssh.nested.example');
    });
  });

  describe('attempt dispatch, stop and usage CLI commands', () => {
    it('refuses attempt dispatch --model gpt-5 with usage error naming the field', async () => {
      const dummyRuntime = createFleetCliRuntime({ stateDir: tempDir });
      const { io, stderr } = createMockIo();
      const exitCode = await runCli(
        ['attempt', 'dispatch', '--attemptId', 'att-1', '--model', 'gpt-5'],
        io,
        dummyRuntime,
      );

      expect(exitCode).toBe(2);
      const combinedStderr = stderr.join('');
      expect(combinedStderr).toContain('model');
      expect(combinedStderr).toContain('forbidden');
    });

    it('stops a running attempt with matching recorded port at CLI level', async () => {
      const spawnedCalls: Array<{ args: readonly string[]; env?: Record<string, string> }> = [];
      const mockRunner: SubprocessRunner = async (_cmd, args, env) => {
        spawnedCalls.push({ args, env });
        const settled = '{"data":{"id":"ses-123"}}\n{"data":[]}\n';
        return { exitCode: 0, stdout: args[0] === '--usage' ? settled : 'Session aborted', stderr: '' };
      };

      const runtime = createFleetCliRuntime({
        stateDir: tempDir,
        runnerRemotePort: 4166,
        runSubprocess: mockRunner,
      });

      const attemptId = 'att-running-1';
      await runtime.execution.attemptRepository.saveAttempt({
        id: attemptId,
        workOrderId: 'wo-1',
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        worktreePath: tempDir,
        baseCommit: 'commit-base',
        state: 'running',
        outcome: null,
        briefDigest: 'digest-1',
        briefPackagePath: '.lane/brief.md',
        sessionId: 'ses-123',
        completionReceipt: null,
        artifacts: null,
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'model-a',
          variant: null,
        },
        createdAtIso: '2026-10-15T00:00:00.000Z',
        updatedAtIso: '2026-10-15T00:00:00.000Z',
      });

      const { io, stdout, stderr } = createMockIo();
      const exitCode = await runCli(['attempt', 'stop', '--attemptId', attemptId], io, runtime);

      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      // The abort, then the read that the session has nothing left to do.
      expect(spawnedCalls.map((call) => call.args)).toEqual([['--abort', '--dir', tempDir], ['--usage', 'ses-123']]);
      expect(spawnedCalls[0].env?.OCM_REMOTE_PORT).toBe('4166');

      const saved = await runtime.execution.attemptRepository.findAttemptById(attemptId);
      expect(saved?.state).toBe('cancelled');
      expect(saved?.outcome).toBe('stopped');
      expect(saved?.completionReceipt?.authoritative).toBe(true);

      const parsedStdout = JSON.parse(stdout.join(''));
      expect(parsedStdout.outcome).toBe('terminated');
    });

    it('attempt usage exits 1 when the read is unavailable and 0 when it reads', async () => {
      // The command returns the usage port's result, so the outcome alone
      // decides the exit code: `unavailable` is a refusal-family exit (1),
      // `read` completes (0).
      expect(exitCodeForResult({ outcome: 'unavailable' }, 'attempt', 'usage')).toBe(1);
      expect(exitCodeForResult({ outcome: 'read' }, 'attempt', 'usage')).toBe(0);

      // End to end through the same command path the neighbouring cases
      // use: an attempt with no session id is an unavailable read (the port
      // decides; nothing is run), so the command exits 1 while still
      // printing the result and storing the unavailable usage record.
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const attemptId = 'att-usage-no-session';
      await runtime.execution.attemptRepository.saveAttempt({
        id: attemptId,
        workOrderId: 'wo-1',
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        worktreePath: tempDir,
        baseCommit: 'commit-base',
        state: 'ended',
        outcome: null,
        briefDigest: 'digest-1',
        briefPackagePath: '.lane/brief.md',
        sessionId: null,
        completionReceipt: null,
        artifacts: null,
        runner: null,
        createdAtIso: '2026-10-15T00:00:00.000Z',
        updatedAtIso: '2026-10-15T00:00:00.000Z',
      });

      const { io, stdout } = createMockIo();
      const exitCode = await runCli(['attempt', 'usage', '--attemptId', attemptId], io, runtime);

      expect(exitCode).toBe(1);
      const parsed = JSON.parse(stdout.join(''));
      expect(parsed.outcome).toBe('unavailable');
      expect(parsed.usage.reason).toBe('no session id');
      const saved = await runtime.execution.attemptRepository.findAttemptById(attemptId);
      expect(saved?.usage?.reason).toBe('no session id');
    });

    it('attempt stop reads the usage of the stopped session and writes its usage and spend rows', async () => {
      const nowIso = '2026-10-15T02:00:00.000Z';
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      await runtime.execution.attemptRepository.saveAttempt({
        id: 'att-stop-usage', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
        worktreePath: tempDir, baseCommit: 'commit-base', state: 'running', outcome: null, briefDigest: 'digest-1',
        briefPackagePath: '.lane/brief.md', sessionId: 'session-1', completionReceipt: null, artifacts: null,
        runner: null, createdAtIso: '2026-10-15T00:00:00.000Z', updatedAtIso: '2026-10-15T00:00:00.000Z',
      });
      vi.spyOn(runtime.execution.runner, 'stopSession').mockResolvedValue({
        outcome: 'terminated',
        receipt: { attemptId: 'att-stop-usage', sessionId: 'session-1', endedAtIso: nowIso, authoritative: true, exitStatus: 0, stoppedByRequest: true },
      });
      vi.spyOn(runtime.execution.opencodeUsage, 'readUsage').mockResolvedValue({
        outcome: 'read',
        usage: {
          source: 'opencode-api', readAtIso: nowIso, sessionId: 'session-1', steps: 1, wallSeconds: 1, runnerMinutes: 1,
          tokensInput: 1, tokensOutput: 1, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: 0.5,
          model: 'openai/gpt-6-luna', agent: null, reason: null,
        },
      });
      const stopped = await runtime.execution.stopAttempt.stopAttempt({ attemptId: 'att-stop-usage', nowIso });
      expect(stopped.outcome).toBe('terminated');
      expect((await runtime.execution.attemptRepository.findAttemptById('att-stop-usage'))?.usage?.costUsd).toBe(0.5);
      expect(await runtime.execution.laneUsageLog.read()).toMatchObject({ rows: [{ attemptId: 'att-stop-usage', costUsd: 0.5 }] });
      const month = await new SpendLedgerFileAdapter({ stateDir: tempDir }).readMonth('2026-10');
      expect(month).toMatchObject({ rows: [{ attemptId: 'att-stop-usage', costUsd: 0.5 }] });
    });

    it('attempt usage keeps a stored measurement of the session when the new read is unavailable', async () => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const usage = {
        source: 'opencode-api' as const, readAtIso: '2026-10-15T00:00:00.000Z', sessionId: 'session-1', steps: 1,
        wallSeconds: 1, runnerMinutes: 1, tokensInput: 1, tokensOutput: 1, tokensReasoning: 0, tokensCacheRead: 0,
        tokensCacheWrite: 0, costUsd: 0.5, model: 'openai/gpt-6-luna', agent: null, reason: null,
      };
      await runtime.execution.attemptRepository.saveAttempt({
        id: 'att-usage-kept', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
        worktreePath: tempDir, baseCommit: 'commit-base', state: 'ended', outcome: null, briefDigest: 'digest-1',
        briefPackagePath: '.lane/brief.md', sessionId: 'session-1', completionReceipt: null, artifacts: null,
        runner: null, usage, createdAtIso: '2026-10-15T00:00:00.000Z', updatedAtIso: '2026-10-15T00:00:00.000Z',
      });
      const read = vi.spyOn(runtime.execution.opencodeUsage, 'readUsage').mockResolvedValue({
        outcome: 'unavailable',
        usage: { ...usage, source: 'unavailable', readAtIso: '2026-10-15T01:00:00.000Z', costUsd: null, reason: 'server away' },
      });
      const { io } = createMockIo();
      expect(await runCli(['attempt', 'usage', '--attemptId', 'att-usage-kept'], io, runtime)).toBe(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect((await runtime.execution.attemptRepository.findAttemptById('att-usage-kept'))?.usage).toEqual(usage);
    });
  });

  describe('work-order rerun stored baseBranch (RP1c)', () => {
    const activeProfile = {
      projectId: 'proj-1',
      status: 'active' as const,
      repository: 'git@example.org:acme/app.git',
      clones: {},
      gateProcedures: [],
      revision: 1,
    };

    /** A runtime whose store holds one stopped work order `wo-old` with the given extra fields. */
    async function seedStoppedWorkOrder(extra: Record<string, unknown>) {
      const runtime = createFleetCliRuntime({ stateDir: mkdtempSync(join(tempDir, 'rerun-')) });
      // Registration runs the real use case over the runtime's own work-order store with a fixed active profile.
      Object.assign(runtime.execution, {
        registerWorkOrder: new RegisterWorkOrderUseCase({
          workOrderRepo: runtime.execution.workOrderRepository,
          profileRead: { readProjectProfile: async () => activeProfile },
        }),
      });
      await runtime.execution.workOrderRepository.saveWorkOrder({
        id: 'wo-old',
        projectId: 'proj-1',
        taskId: 'task-1',
        laneId: 'lane-1',
        repository: 'git@example.org:acme/app.git',
        baseCommit: 'abc123',
        ownedPaths: ['packages/app-a/**'],
        policyRevision: 'policy-7',
        prerequisiteWorkOrderIds: [],
        state: 'stopped',
        revision: 1,
        createdAtIso: '2026-11-21T08:00:00.000Z',
        updatedAtIso: '2026-11-21T08:00:00.000Z',
        ...extra,
      } as unknown as Parameters<typeof runtime.execution.workOrderRepository.saveWorkOrder>[0]);
      return runtime;
    }

    it('refuses a stopped work order whose stored baseBranch is staging with unsupported-base-branch, exits 1 and registers nothing', async () => {
      const runtime = await seedStoppedWorkOrder({ baseBranch: 'staging' });
      const { io, stdout } = createMockIo();
      const exitCode = await runCli(
        ['work-order', 'rerun', '--from', 'wo-old', '--workOrderId', 'wo-new', '--yes'],
        io,
        runtime,
      );

      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout.join(''))).toEqual({
        outcome: 'refused',
        reason: 'unsupported-base-branch',
        message: 'work-order rerun refused: stored baseBranch must be main or chain/<lowercase-dashes>',
      });
      expect(await runtime.execution.workOrderRepository.findWorkOrderById('wo-new')).toBeNull();
    });

    it('reruns a stopped work order with an absent stored baseBranch on main and a chain/<name> one on that chain', async () => {
      for (const [extra, expected] of [
        [{}, 'main'],
        [{ baseBranch: 'main' }, 'main'],
        [{ baseBranch: 'chain/example-1' }, 'chain/example-1'],
      ] as const) {
        const runtime = await seedStoppedWorkOrder(extra);
        const { io, stdout } = createMockIo();
        const exitCode = await runCli(
          ['work-order', 'rerun', '--from', 'wo-old', '--workOrderId', 'wo-new', '--yes'],
          io,
          runtime,
        );

        expect(exitCode).toBe(0);
        expect(JSON.parse(stdout.join(''))).toMatchObject({ outcome: 'registered' });
        expect((await runtime.execution.workOrderRepository.findWorkOrderById('wo-new'))?.baseBranch).toBe(expected);
      }
    });

    it('refuses a work order whose getOwnPropertyDescriptor trap throws with unsupported-base-branch and does not surface the trap as a generic error', async () => {
      const runtime = await seedStoppedWorkOrder({});
      let trapped = false;
      const workOrder = new Proxy(
        {
          id: 'wo-old',
          state: 'stopped',
          projectId: 'proj-1',
          taskId: 'task-1',
          laneId: 'lane-1',
          repository: 'git@example.org:acme/app.git',
          baseCommit: 'abc123',
          ownedPaths: ['packages/app-a/**'],
          policyRevision: 'policy-7',
          prerequisiteWorkOrderIds: [] as string[],
          revision: 1,
        },
        {
          getOwnPropertyDescriptor(target, prop) {
            if (prop === 'baseBranch') {
              trapped = true;
              throw new Error('getOwnPropertyDescriptor trap');
            }
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
        },
      );
      Object.assign(runtime.execution, {
        inspectWorkOrder: {
          inspectWorkOrder: async () => ({
            outcome: 'found' as const,
            workOrder,
            attempts: [],
            activeReservations: [],
          }),
        },
      });
      const before = await runtime.execution.workOrderRepository.findWorkOrderById('wo-old');
      expect(before?.state).toBe('stopped');
      const { io, stdout, stderr } = createMockIo();
      const exitCode = await runCli(
        ['work-order', 'rerun', '--from', 'wo-old', '--workOrderId', 'wo-new', '--yes'],
        io,
        runtime,
      );

      expect(trapped).toBe(true);
      expect(exitCode).toBe(1);
      expect(stderr.join('')).toBe('');
      expect(JSON.parse(stdout.join(''))).toEqual({
        outcome: 'refused',
        reason: 'unsupported-base-branch',
        message: 'work-order rerun refused: stored baseBranch must be main or chain/<lowercase-dashes>',
      });
      expect(stdout.join('')).not.toContain('getOwnPropertyDescriptor trap');
      expect(await runtime.execution.workOrderRepository.findWorkOrderById('wo-new')).toBeNull();
      expect(await runtime.execution.workOrderRepository.findWorkOrderById('wo-old')).toEqual(before);
    });

    /** A runtime whose inspect port returns the given work-order object verbatim (so a getter or prototype survives). */
    async function seedInspected(workOrder: object) {
      const runtime = await seedStoppedWorkOrder({});
      Object.assign(runtime.execution, {
        inspectWorkOrder: {
          inspectWorkOrder: async () => ({
            outcome: 'found' as const,
            workOrder,
            attempts: [],
            activeReservations: [],
          }),
        },
      });
      return runtime;
    }

    const rerunBase = {
      id: 'wo-old',
      state: 'stopped',
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'git@example.org:acme/app.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/app-a/**'],
      policyRevision: 'policy-7',
      prerequisiteWorkOrderIds: [] as string[],
      revision: 1,
    };

    it('refuses an own baseBranch getter returning main as unsupported-base-branch without invoking the getter', async () => {
      let invoked = 0;
      const workOrder = Object.defineProperty({ ...rerunBase }, 'baseBranch', {
        enumerable: true,
        get() {
          invoked += 1;
          return 'main';
        },
      });
      const runtime = await seedInspected(workOrder);
      const { io, stdout } = createMockIo();
      const exitCode = await runCli(
        ['work-order', 'rerun', '--from', 'wo-old', '--workOrderId', 'wo-new', '--yes'],
        io,
        runtime,
      );

      expect(invoked).toBe(0);
      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout.join(''))).toMatchObject({ outcome: 'refused', reason: 'unsupported-base-branch' });
      expect(await runtime.execution.workOrderRepository.findWorkOrderById('wo-new')).toBeNull();
    });

    it('treats an inherited baseBranch staging on the prototype as absent and reruns on main', async () => {
      const workOrder = Object.assign(Object.create({ baseBranch: 'staging' }) as object, rerunBase);
      expect('baseBranch' in workOrder).toBe(true);
      expect(Object.hasOwn(workOrder, 'baseBranch')).toBe(false);
      const runtime = await seedInspected(workOrder);
      const { io, stdout } = createMockIo();
      const exitCode = await runCli(
        ['work-order', 'rerun', '--from', 'wo-old', '--workOrderId', 'wo-new', '--yes'],
        io,
        runtime,
      );

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(''))).toMatchObject({ outcome: 'registered' });
      expect((await runtime.execution.workOrderRepository.findWorkOrderById('wo-new'))?.baseBranch).toBe('main');
    });
  });

  describe('coordination resolve-auth head requirement (GR1a2 M5)', () => {
    it('exits 2 for a non-shadow scope without --expected-head-sha and reaches the use case head-free for merge:import-shadow', async () => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });

      // A non-shadow scope keeps the head requirement: a missing flag is a
      // usage error at the CLI boundary, never the use case's
      // not-implemented throw.
      const nonShadow = createMockIo();
      const nonShadowCode = await runCli(
        ['coordination', 'resolve-auth', '--projectId', 'proj-1', '--actionScope', 'forge:merge-pr'],
        nonShadow.io,
        runtime,
      );
      expect(nonShadowCode).toBe(2);
      expect(nonShadow.stderr.join('')).toContain('--expected-head-sha');
      expect(nonShadow.stdout).toEqual([]);

      // The standing shadow import grant is head-free: the same invocation
      // without the flag reaches the use case, which answers with its own
      // typed result (no grant is recorded in this fixture, so the resolve is
      // blocked at `grant-missing`).
      const shadow = createMockIo();
      const shadowCode = await runCli(
        ['coordination', 'resolve-auth', '--projectId', 'proj-1', '--actionScope', 'merge:import-shadow'],
        shadow.io,
        runtime,
      );
      expect(shadowCode).toBe(1);
      const parsed = JSON.parse(shadow.stdout.join('')) as { outcome: string; reason: string };
      expect(parsed).toEqual({ outcome: 'blocked', reason: 'grant-missing' });
    });
  });

  describe('tui environment wiring', () => {
    it('forwards FLEET_API_URL and the injected token and thread id into the tui and documents interactive writes', async () => {
      process.env.FLEET_API_URL = 'http://api.test';
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const requests: Array<{ url: string; authorization: string }> = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        requests.push({ url: String(url), authorization: String((init.headers as Record<string, string>).authorization) });
        return { status: 200, text: async () => JSON.stringify({ code: 'OK', result: { requests: [] } }) } as unknown as Response;
      }) as unknown as typeof fetch;
      let props: { onAction: (action: string) => void } | null = null;
      let finish: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let firstRender: () => void = () => {};
      const rendered = new Promise<void>((resolve) => {
        firstRender = resolve;
      });
      const { io } = createMockIo();
      const run = runCli(['tui'], io, runtime, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        interactive: true,
        fetchImpl,
        token: 'env-token',
        threadId: 'th-env',
        render: (tree) => {
          props = tree.props as { onAction: (action: string) => void };
          firstRender();
          return {
            waitUntilExit: () => done,
            rerender: (next) => {
              props = next.props as { onAction: (action: string) => void };
            },
            unmount: () => finish(),
          };
        },
      });
      await rendered;
      (props as unknown as { onAction: (action: string) => void }).onAction('prev');
      await vi.waitFor(() => expect((props as unknown as { title: string }).title).toBe('Watch'));
      (props as unknown as { onAction: (action: string) => void }).onAction('prev');
      await vi.waitFor(() => expect((props as unknown as { title: string }).title).toBe('To-do'));
      (props as unknown as { onAction: (action: string) => void }).onAction('prev');
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      finish();
      expect(await run).toBe(0);
      expect(requests).toEqual([{ url: 'http://api.test/v1/threads/th-env/permissions?state=pending', authorization: 'Bearer env-token' }]);

      const help = createMockIo();
      await runCli(['help'], help.io, runtime);
      expect(help.stdout.join('')).toContain('tui [--thread-id <id>] [--run-id <id>]');
      expect(help.stdout.join('')).not.toContain('the shell never writes');
    });
  });
  describe('exit codes through runCli', () => {
    it('usage errors still exit 2', async () => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const unknownGroup = createMockIo();
      expect(await runCli(['no-such-group'], unknownGroup.io, runtime)).toBe(2);
      const unknownSub = createMockIo();
      expect(await runCli(['attempt', 'no-such-subcommand'], unknownSub.io, runtime)).toBe(2);
      expect(unknownSub.stderr.join('')).not.toBe('');
    });

    it('exits 1 when attempt dispatch answers runner-unavailable', async () => {
      const base = createFleetCliRuntime({ stateDir: tempDir });
      const runtime = {
        ...base,
        execution: {
          ...base.execution,
          dispatchAttempt: {
            dispatchAttempt: async () => ({ outcome: 'runner-unavailable', reason: 'no runner configured' }),
          },
        },
      } as unknown as typeof base;
      const { io, stdout } = createMockIo();
      const code = await runCli(['attempt', 'dispatch', '--attemptId', 'att-1', '--worktreePath', tempDir], io, runtime);
      expect(code).toBe(1);
      expect(JSON.parse(stdout.join('')).outcome).toBe('runner-unavailable');
    });

    it.each([
      [['questions', 'list']],
      [['merge', 'list']],
      [['coordination', 'attention-items', '--projectId', 'proj-1']],
      [['coordination', 'outstanding', '--projectId', 'proj-1']],
    ])('exits 0 for the outcome-less read command %j', async (argv) => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const { io, stdout, stderr } = createMockIo();
      const code = await runCli(argv, io, runtime);
      expect({ code, stderr: stderr.join('') }).toEqual({ code: 0, stderr: '' });
      expect(typeof JSON.parse(stdout.join(''))).toBe('object');
    });
  });

  describe('setup dispatch', () => {
    it('lists setup in the help', async () => {
      const { io, stdout } = createMockIo();

      expect(await runCli(['help'], io)).toBe(0);
      expect(stdout.join('')).toContain('\n  setup --ui [--web-port <n>]\n');
    });

    it('runs setup without loading the installation', async () => {
      const file = join(tempDir, 'invalid-fleet.json');
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, UNKNOWN_KEY: 'foo' }));
      process.env.FLEET_INSTALLATION_FILE = file;
      const { io, stdout, stderr } = createMockIo();

      expect(await runCli(['setup', '--help'], io)).toBe(0);
      expect(stdout.join('')).toContain('Usage: fleet-v2 setup --ui');
      expect(stderr).toEqual([]);
    });

    it.each([
      ['the --state-dir flag', 'flag'],
      ['FLEET_STATE_DIR', 'environment'],
    ])('passes the state directory from %s to the API child only', async (_name, source) => {
      const stateDir = join(tempDir, 'state');
      if (source === 'environment') {
        process.env.FLEET_STATE_DIR = stateDir;
      } else {
        delete process.env.FLEET_STATE_DIR;
      }
      const argv = ['setup', '--ui', ...(source === 'flag' ? ['--state-dir', stateDir] : [])];
      const specs: SetupChildSpec[] = [];
      const { io, stderr } = createMockIo();
      const setupOptions: SetupCliOptions = {
        // No state directory here: it has to come from the dispatch.
        env: {},
        repositoryRoot: tempDir,
        exists: () => true,
        resolveNext: () => '/fixture/next',
        makeTempDirectory: () => mkdtempSync(join(tempDir, 'run-')),
        signals: new EventEmitter(),
        spawn: (spec) => {
          specs.push(spec);
          return { exited: Promise.resolve({ code: 1, signal: null }), kill: () => {} };
        },
      };
      const unused = undefined;

      const code = await runCli(
        argv, io,
        unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused,
        unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused,
        setupOptions,
      );

      expect(code).toBe(1);
      expect(stderr.join('')).toBe('setup: child process ended\n');
      expect(specs.map((spec) => [spec.name, spec.env.FLEET_STATE_DIR])).toEqual([
        ['api', stateDir],
        ['web', undefined],
      ]);
    });
  });

  describe('orchestrator group', () => {
    it('prints the orchestrator help with exit 0 before loading any installation, and lists the group in the main help', async () => {
      const invalidFilePath = join(tempDir, 'invalid-fleet.json');
      writeFileSync(invalidFilePath, JSON.stringify({ schemaVersion: 1, UNKNOWN_KEY: 'foo' }));
      process.env.FLEET_INSTALLATION_FILE = invalidFilePath;
      const helped = createMockIo();
      expect(await runCli(['orchestrator', '--help'], helped.io)).toBe(0);
      expect(helped.stdout.join('')).toContain('fleet-v2 orchestrator status');
      expect(helped.stderr.join('')).toBe('');

      delete process.env.FLEET_INSTALLATION_FILE;
      const main = createMockIo();
      expect(await runCli(['help'], main.io, createFleetCliRuntime({ stateDir: tempDir }))).toBe(0);
      expect(main.stdout.join('')).toContain('orchestrator attach|status|pending');
    });

    it('routes orchestrator status to the injected runtime and answers an unknown subcommand with exit 2', async () => {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      const status = createMockIo();
      expect(await runCli(['orchestrator', 'status'], status.io, runtime)).toBe(0);
      expect(JSON.parse(status.stdout.join(''))).toEqual({ outcome: 'ok', sessions: [] });

      const pending = createMockIo();
      expect(await runCli(['orchestrator', 'pending', '--format', 'hook'], pending.io, runtime)).toBe(0);
      expect(pending.stdout.join('')).toBe('');

      const unknown = createMockIo();
      expect(await runCli(['orchestrator', 'bogus'], unknown.io, runtime)).toBe(2);
      expect(unknown.stdout.join('')).toBe('');
    });
  });
});

