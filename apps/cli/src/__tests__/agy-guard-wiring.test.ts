/**
 * The composition root builds the agy guard on the LOCAL executor, never on
 * the agy host's own executor: the guard argv is itself the ssh invocation.
 */

import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel } from '@fleet/installation';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '@fleet/work-execution';

import { buildAgyGuardOptions } from '../composition/work-execution-hosts.js';

type Runner = NonNullable<FleetInstallationModel['hosts'][string]>['runner'];

function recordingExecutor(): CommandExecutorPort & { readonly argvs: (readonly string[])[] } {
  const argvs: (readonly string[])[] = [];
  return {
    argvs,
    run(argv: readonly string[]): Promise<CommandRunResult> {
      argvs.push(argv);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  };
}

const agyRunner = (guard?: {
  sshAlias: string;
  command: string;
  settleSeconds?: number;
}): Runner =>
  ({
    kind: 'agy',
    agyMode: 'edit-only',
    ...(guard !== undefined ? { guard } : {}),
  }) as unknown as Runner;

describe('buildAgyGuardOptions', () => {
  it('runs the guard on the local executor it is given, not on any other executor', async () => {
    const local = recordingExecutor();
    const hostExecutor = recordingExecutor();
    const options = buildAgyGuardOptions(
      agyRunner({
        sshAlias: 'guard-host',
        command: 'scripts/agy-lanes-host.sh --check-hashes',
        settleSeconds: 20,
      }),
      local,
    );
    expect(options?.settleSeconds).toBe(20);
    expect(await options?.guard.check()).toMatchObject({ outcome: 'clean' });
    expect(local.argvs).toEqual([
      ['ssh', '-o', 'BatchMode=yes', 'guard-host', 'scripts/agy-lanes-host.sh --check-hashes'],
    ]);
    expect(hostExecutor.argvs).toEqual([]);
  });

  it('contributes nothing without a guard, on an opencode runner or with no runner', () => {
    const local = recordingExecutor();
    expect(buildAgyGuardOptions(agyRunner(), local)).toBeUndefined();
    expect(buildAgyGuardOptions({ kind: 'opencode' } as unknown as Runner, local)).toBeUndefined();
    expect(buildAgyGuardOptions(undefined, local)).toBeUndefined();
  });
});
