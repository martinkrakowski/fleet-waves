// C4: the zero-slot probe of one (host, runner) pair: endpoint, CLI and reserve capacity.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReserveExecutionCapacityCandidateHost } from '../../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { RunnerSessionRef } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { CapacityReservationRecord } from '../../../domain/execution-records.js';
import { AgyRunnerAdapter, resolveBundledAgyRunPath } from '../AgyRunnerAdapter.adapter.js';
import { RunnerPreflightAdapter } from '../RunnerPreflightAdapter.adapter.js';

const base = { transport: 'ssh' as const, sshAlias: 'sol', port: 4096, worktreeRoot: '/wt', maxLanes: 1 };
const HOSTS: readonly ReserveExecutionCapacityCandidateHost[] = [
  { ...base, name: 'sol-oc', kind: 'opencode' },
  { ...base, name: 'sol-agy', kind: 'agy' },
];

function held(hostName: string, slotIndex: number): CapacityReservationRecord {
  return { id: `r${slotIndex}`, attemptId: `a${slotIndex}`, hostId: hostName, slotIndex, held: true, seatTool: 'opencode', hostName } as CapacityReservationRecord;
}

function adapter(overrides: {
  endpointUp?: (host: string) => boolean;
  exitCode?: number | null;
  reservations?: readonly CapacityReservationRecord[];
  commands?: string[][];
  agyRunBin?: string | undefined;
  agySeatActive?: () => boolean;
} = {}) {
  const executor: CommandExecutorPort = {
    run: async (argv) => {
      overrides.commands?.push([...argv]);
      return { exitCode: overrides.exitCode ?? 0, signal: null, stdout: '', stderr: '' };
    },
  };
  return new RunnerPreflightAdapter({
    hosts: () => HOSTS,
    ...(overrides.agySeatActive === undefined ? {} : { agySeatActive: overrides.agySeatActive }),
    endpointUp: overrides.endpointUp ?? (() => true),
    executionJournal: { listActiveReservations: async () => overrides.reservations ?? [] },
    executorForHost: () => executor,
    agyRunBin: 'agyRunBin' in overrides ? overrides.agyRunBin : 'agy-run',
  });
}

describe('RunnerPreflightAdapter (C4)', () => {
  it('lists one pair per candidate host with its runner kind', () => {
    expect(adapter().pairs()).toEqual([{ host: 'sol-oc', kind: 'opencode' }, { host: 'sol-agy', kind: 'agy' }]);
  });

  it('passes a healthy pair; an opencode pair runs no CLI check, an agy pair runs agy-run --check', async () => {
    const commands: string[][] = [];
    const probe = adapter({ commands });
    expect(await probe.probe({ host: 'sol-oc', kind: 'opencode' })).toEqual({ ok: true });
    expect(commands).toEqual([]);
    expect(await probe.probe({ host: 'sol-agy', kind: 'agy' })).toEqual({ ok: true });
    expect(commands).toEqual([['agy-run', '--check']]);
  });

  it('fails the endpoint check when the host answers nothing', async () => {
    expect(await adapter({ endpointUp: () => false }).probe({ host: 'sol-oc', kind: 'opencode' })).toEqual({ ok: false, check: 'endpoint' });
  });

  it('fails the CLI check of an agy pair when agy-run --check exits non-zero, without touching the opencode pair', async () => {
    const probe = adapter({ exitCode: 1 });
    expect(await probe.probe({ host: 'sol-agy', kind: 'agy' })).toEqual({ ok: false, check: 'cli' });
    expect(await probe.probe({ host: 'sol-oc', kind: 'opencode' })).toEqual({ ok: true });
  });

  it('fails the reserve check when more reservations are held than the host budget', async () => {
    const probe = adapter({ reservations: [held('sol-oc', 0), held('sol-oc', 1)] });
    expect(await probe.probe({ host: 'sol-oc', kind: 'opencode' })).toEqual({ ok: false, check: 'reserve' });
    expect(await probe.probe({ host: 'sol-agy', kind: 'agy' })).toEqual({ ok: true });
  });

  it('fails an unknown pair', async () => {
    expect(await adapter().probe({ host: 'gone', kind: 'opencode' })).toEqual({ ok: false, check: 'endpoint' });
  });
});

describe('RunnerPreflightAdapter skips the agy host login', () => {
  const AGY = { host: 'sol-agy', kind: 'agy' } as const;

  it('while a slot of the agy host is reserved, for the pass and for an admission', async () => {
    const commands: string[][] = [];
    const probe = adapter({ commands, reservations: [held('sol-agy', 0)] });
    expect(await probe.probe(AGY, 'pass')).toEqual({ ok: false, skipped: 'reserved' });
    expect(await probe.probe(AGY, 'admission')).toEqual({ ok: false, skipped: 'reserved' });
    expect(commands).toEqual([]);
  });

  it('on the pass while no agy seat is turned on, but not for an admission', async () => {
    const commands: string[][] = [];
    const probe = adapter({ commands, agySeatActive: () => false });
    expect(await probe.probe(AGY, 'pass')).toEqual({ ok: false, skipped: 'no-active-seat' });
    expect(commands).toEqual([]);
    expect(await probe.probe(AGY, 'admission')).toEqual({ ok: true });
    expect(commands).toHaveLength(1);
  });

  it('not when a seat is on or the seats cannot be read', async () => {
    for (const agySeatActive of [vi.fn(() => true), vi.fn((): boolean => { throw new Error('no'); })]) {
      expect(await adapter({ agySeatActive }).probe(AGY, 'pass')).toEqual({ ok: true });
      expect(agySeatActive).toHaveBeenCalledTimes(1);
    }
  });
});

describe('the script the preflight checks', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['the bundled script by default', undefined, '', resolveBundledAgyRunPath()],
    ['the bundled script when FLEET_AGY_RUN_BIN is blank', undefined, '  ', resolveBundledAgyRunPath()],
    ['FLEET_AGY_RUN_BIN when it is set', undefined, ' /srv/bin/agy-run ', '/srv/bin/agy-run'],
    ['the configured path above FLEET_AGY_RUN_BIN', '/opt/agy-run', '/srv/bin/agy-run', '/opt/agy-run'],
  ])('is %s, and the runner starts the same one', async (_label, configured, env, expected) => {
    vi.stubEnv('FLEET_AGY_RUN_BIN', env);
    const checked: string[][] = [];
    await adapter({ commands: checked, agyRunBin: configured }).probe({ host: 'sol-agy', kind: 'agy' });
    expect(checked).toEqual([[expected, '--check']]);

    const started: string[][] = [];
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        started.push([...argv]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const runner = new AgyRunnerAdapter({ executor, transport: 'ssh', ...(configured === undefined ? {} : { agyRunBin: configured }) });
    await runner.inspectSession({ sessionId: 's1', attemptId: 'a1', worktreePath: '/wt/a', runner: { kind: 'agy' } } as RunnerSessionRef);
    expect(started).toEqual([[expected, '--status', '--dir', '/wt/a']]);
  });
});
