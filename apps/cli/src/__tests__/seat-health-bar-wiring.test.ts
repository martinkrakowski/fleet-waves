// The CLI composition hands the marks of refused seat keys to the conducted seat bar, for the opencode lane hosts
// only, and they count only when the installation's seat policy asks for it.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';

const NOW = '2026-10-15T10:00:00.000Z';

const host = (roles: readonly string[], kind = 'opencode') => ({
  transport: 'local',
  worktreeRoot: '/lanes',
  roles,
  runner: kind === 'opencode' ? { kind, port: 4096 } : { kind },
});

const installation = (seats?: Readonly<Record<string, unknown>>): FleetInstallation =>
  ({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      'host-a': host(['orchestrator', 'lane-runner']),
      'host-b': host(['lane-runner']),
      'host-agy': host(['lane-runner'], 'agy'),
      'host-verify': host(['verify']),
    },
    seats: [
      { id: 'one', tool: 'opencode', model: 'acme/one', roles: ['implementer'], costClass: 'paid' },
      { id: 'two', tool: 'opencode', model: 'other/two', roles: ['implementer'], costClass: 'paid' },
    ],
    chains: { implementer: [{ seatId: 'one' }, { seatId: 'two' }] },
    policy: seats === undefined ? {} : { seats },
  }) as unknown as FleetInstallation;

describe('seat-health bar wiring', () => {
  let stateDir: string;
  let file: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'seat-health-bar-'));
    file = join(stateDir, 'seat-health.json');
    await markOn(['host-a', 'host-b']);
  });
  afterEach(() => rm(stateDir, { recursive: true, force: true }));

  const markOn = (hosts: readonly string[]) =>
    writeFile(
      file,
      JSON.stringify({
        version: 1,
        revision: 1,
        marks: hosts.map((name) => ({ key: `acme|opencode@${name}`, markedAtIso: NOW, code: 'provider-auth', lastProbeAtIso: null })),
        cleared: [],
      }),
    );
  const barWith = (seats?: Readonly<Record<string, unknown>>) =>
    createFleetCliRuntime({ installation: installation(seats), stateDir }).execution.freeSeatBar('work-order', 'implementer');

  it('bars a seat marked on every opencode lane host when the policy asks for it', async () => {
    expect(await barWith({ skipUnhealthySeatKeys: true })).toEqual(['one']);
    await markOn(['host-a']);
    expect(await barWith({ skipUnhealthySeatKeys: true })).toEqual([]);
  });

  it('bars nothing and leaves the file alone while the switch is off or absent', async () => {
    const before = await readFile(file, 'utf8');
    expect(await barWith()).toEqual([]);
    expect(await barWith({ skipUnhealthySeatKeys: false })).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(before);
  });
});
