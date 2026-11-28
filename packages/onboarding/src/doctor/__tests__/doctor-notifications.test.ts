import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel, HostModel } from '@fleet/installation';
import type { DoctorProbes, SeatProbeResult } from '../probes.js';
import { runDoctor } from '../run-doctor.js';
import type { DoctorableInstallation } from '../run-doctor.js';

/** One local runner host (single-machine profile). */
const localHost: HostModel = {
  transport: 'local',
  worktreeRoot: '/work',
  roles: ['orchestrator', 'lane-runner'],
  runner: {
    kind: 'opencode',
    port: 4096,
    capabilities: {
      source: 'declared',
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
    },
  },
};

/** One ssh verifier host: makes the model multi-host. */
const sshHost: HostModel = {
  transport: 'ssh',
  sshAlias: 'verifier-host',
  worktreeRoot: '/verify',
  roles: ['verifier'],
};

function modelWith(policy: unknown, hosts: Record<string, HostModel>): FleetInstallationModel {
  return {
    schemaVersion: 2,
    hosts,
    ...(policy !== undefined ? { policy: policy as FleetInstallationModel['policy'] } : {}),
    forge: { mode: 'none' },
  };
}

function loadedResult(model: FleetInstallationModel): DoctorableInstallation {
  return {
    status: 'loaded',
    file: '/installation/fleet.json',
    installation: { schemaVersion: 2 },
    model,
    warnings: [],
  };
}

/** Fake probes: every probe passes without doing anything. */
function fakeProbes(): DoctorProbes {
  const pass: SeatProbeResult = { outcome: 'pass', reason: 'model answered, variant accepted' };
  return {
    hostReachable: async () => true,
    commandAvailable: async () => true,
    toolVersion: async () => '1.2.3',
    fileMode: async () => 0o600,
    worktreeRootWritable: async () => true,
    ocmRunBinary: async () => ({ path: '/bin/ocm-run', sha256: 'aa'.repeat(32) }),
    expectedOcmRunHash: async () => 'aa'.repeat(32),
    ghBinary: async () => ({ resolved: '/usr/bin/gh', candidates: ['/usr/bin/gh'] }),
    ghAuth: async () => ({
      tokenPresent: true,
      authCheck: { outcome: 'pass', reason: 'gh auth status succeeded' },
    }),
    serverProbe: async () => ({ outcome: 'pass', reason: 'server answered', models: [] }),
    seatProbe: async () => pass,
  };
}

async function collect(
  result: DoctorableInstallation,
  options: { probeSeats: boolean; platform?: string },
): Promise<{ check: string; status: string; detail: string }[]> {
  const lines: { check: string; status: string; detail: string }[] = [];
  for await (const doctorLine of runDoctor(result, fakeProbes(), options)) {
    lines.push({ check: doctorLine.check, status: doctorLine.status, detail: doctorLine.detail });
  }
  return lines;
}

async function notificationsLine(
  model: FleetInstallationModel,
  platform?: string,
): Promise<{ check: string; status: string; detail: string }> {
  const lines = await collect(loadedResult(model), {
    probeSeats: false,
    ...(platform !== undefined ? { platform } : {}),
  });
  const found = lines.find((doctorLine) => doctorLine.check === 'notifications');
  expect(found).toBeDefined();
  return found as { check: string; status: string; detail: string };
}

describe('runDoctor notifications line (E4-1)', () => {
  it('single-machine on darwin: on (macOS desktop notifications)', async () => {
    const found = await notificationsLine(
      modelWith(undefined, { main: localHost }),
      'darwin',
    );
    expect(found).toEqual({
      check: 'notifications',
      status: 'PASS',
      detail: 'on (macOS desktop notifications)',
    });
    const withExplicit = await notificationsLine(
      modelWith({ notifications: true }, { main: localHost }),
      'darwin',
    );
    expect(withExplicit.detail).toBe('on (macOS desktop notifications)');
  });

  it('single-machine on linux: headless no-op (desktop notifications need macOS)', async () => {
    const found = await notificationsLine(
      modelWith(undefined, { main: localHost }),
      'linux',
    );
    expect(found).toEqual({
      check: 'notifications',
      status: 'PASS',
      detail: 'headless no-op (desktop notifications need macOS)',
    });
  });

  it('multi-host with policy.notifications absent: off for the multi-host profile', async () => {
    const found = await notificationsLine(
      modelWith(undefined, { main: localHost, 'verifier-host': sshHost }),
      'darwin',
    );
    expect(found).toEqual({
      check: 'notifications',
      status: 'PASS',
      detail: 'off (policy.notifications absent; off for multi-host profile)',
    });
  });

  it('explicit policy.notifications false: off (policy.notifications false)', async () => {
    const found = await notificationsLine(
      modelWith({ notifications: false }, { main: localHost }),
      'darwin',
    );
    expect(found).toEqual({
      check: 'notifications',
      status: 'PASS',
      detail: 'off (policy.notifications false)',
    });
  });

  it('a throwing policy.notifications getter yields an off line and does not throw the doctor', async () => {
    const policy = {};
    let getterRuns = 0;
    Object.defineProperty(policy, 'notifications', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('getter must never run');
      },
    });
    const found = await notificationsLine(modelWith(policy, { main: localHost }), 'darwin');
    expect(found.status).toBe('PASS');
    expect(found.detail).toBe('off (policy.notifications absent; off for multi-host profile)');
    expect(getterRuns).toBe(0);
  });

  it('without a platform, a single machine reports both cases in one detail', async () => {
    const found = await notificationsLine(modelWith(undefined, { main: localHost }));
    expect(found.detail).toBe(
      'on (desktop notifications on macOS; headless no-op otherwise)',
    );
  });

  it('the line is scoped installation, subject policy, and only for schema version 2', async () => {
    const lines = await collect(loadedResult(modelWith(undefined, { main: localHost })), {
      probeSeats: false,
      platform: 'darwin',
    });
    const notifications = lines.filter((doctorLine) => doctorLine.check === 'notifications');
    expect(notifications).toHaveLength(1);
  });
});
