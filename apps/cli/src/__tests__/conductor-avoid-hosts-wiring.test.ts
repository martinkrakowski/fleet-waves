/**
 * The conductor's start wiring: the lane-runner hosts a seat must not start
 * on, read from the seat-health marks of the state directory. The marks are
 * read afresh on every question, a store that cannot be read avoids every
 * host, and without the switch or without a state directory nothing is
 * asked at all.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseInstallation, type FleetInstallation } from '@fleet/installation';
import { SeatHealthStoreAdapter } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { avoidHostsWiringOf } from '../conductor-wiring.js';

const NOW = '2026-12-28T10:00:00.000Z';
const FIRST_HOST = 'lane-first';
const SECOND_HOST = 'lane-second';

const LANE_RUNNER_HOSTS = {
  [FIRST_HOST]: {
    transport: 'local',
    worktreeRoot: '/srv/fleet/worktrees',
    roles: ['orchestrator', 'lane-runner'],
    runner: { kind: 'opencode', port: 46000 },
  },
  [SECOND_HOST]: {
    transport: 'local',
    worktreeRoot: '/srv/fleet/worktrees',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 46001 },
  },
};

// The parser asks for a lane-runner host, so the "declares none" shape is the
// hand-built model with its host demoted to an orchestrator-only role.
const NO_LANE_RUNNER_INSTALLATION = {
  schemaVersion: 2,
  forge: { mode: 'none' },
  hosts: {
    [FIRST_HOST]: {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator'],
    },
  },
  policy: { seats: { skipUnhealthySeatKeys: true } },
} as unknown as FleetInstallation;

function installationOf(
  skipUnhealthySeatKeys: boolean,
  hosts: Readonly<Record<string, unknown>>,
): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts,
    policy: { seats: { skipUnhealthySeatKeys } },
  });
  if (!parsed.ok || parsed.installation === undefined) {
    throw new Error('the fixture installation did not parse');
  }
  return parsed.installation;
}

const markOf = (key: string) => ({ key, markedAtIso: NOW, code: 'provider-auth', lastProbeAtIso: null });

function writeMarks(stateDir: string, keys: readonly string[]): void {
  writeFileSync(
    join(stateDir, 'seat-health.json'),
    JSON.stringify({ version: 1, revision: 1, marks: keys.map(markOf), cleared: [] }),
  );
}

describe('the conductor avoid-hosts wiring', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-avoid-hosts-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('fills avoidHosts from the marks of the chosen seat', async () => {
    const runtime = createFleetCliRuntime({
      installation: installationOf(true, LANE_RUNNER_HOSTS),
      stateDir,
    });
    writeMarks(stateDir, ['acme|opencode@' + SECOND_HOST]);
    const wiring = avoidHostsWiringOf(runtime, stateDir);

    expect(wiring.avoidHostsFor).toBeTypeOf('function');
    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual([SECOND_HOST]);
    await expect(wiring.avoidHostsFor!({ model: 'other/one', tool: 'opencode' })).resolves.toEqual([]);
    // The marks are read on every question: a mark written after the wiring
    // was built is seen by the next question.
    writeMarks(stateDir, ['acme|opencode@' + SECOND_HOST, 'acme|opencode@' + FIRST_HOST]);
    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual([
      FIRST_HOST,
      SECOND_HOST,
    ]);
  });

  it('asks for no hosts to avoid with the switch off or without a state directory', async () => {
    const switchedOn = createFleetCliRuntime({
      installation: installationOf(true, LANE_RUNNER_HOSTS),
      stateDir,
    });
    const switchedOff = createFleetCliRuntime({
      installation: installationOf(false, LANE_RUNNER_HOSTS),
      stateDir,
    });

    expect(avoidHostsWiringOf(switchedOff, stateDir)).toEqual({});
    expect(avoidHostsWiringOf(switchedOn, undefined)).toEqual({});
    expect(avoidHostsWiringOf(switchedOn, '   ')).toEqual({});
  });

  it('asks for no hosts to avoid when the installation declares no lane-runner host', async () => {
    const runtime = createFleetCliRuntime({
      installation: NO_LANE_RUNNER_INSTALLATION,
      stateDir,
    });
    writeMarks(stateDir, ['acme|opencode@' + FIRST_HOST]);
    const wiring = avoidHostsWiringOf(runtime, stateDir);

    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual([]);
  });

  it('avoids every host when the seat-health store is unreadable or of an unknown version', async () => {
    const runtime = createFleetCliRuntime({
      installation: installationOf(true, LANE_RUNNER_HOSTS),
      stateDir,
    });
    const allHosts = [FIRST_HOST, SECOND_HOST];
    const wiring = avoidHostsWiringOf(runtime, stateDir);

    writeFileSync(join(stateDir, 'seat-health.json'), 'not a seat-health record');
    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual(allHosts);

    writeFileSync(
      join(stateDir, 'seat-health.json'),
      JSON.stringify({ version: 2, revision: 1, marks: [], cleared: [] }),
    );
    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual(allHosts);

    vi.spyOn(SeatHealthStoreAdapter.prototype, 'load').mockRejectedValue(new Error('the store is gone'));
    await expect(wiring.avoidHostsFor!({ model: 'acme/one', tool: 'opencode' })).resolves.toEqual(allHosts);
  });
});
