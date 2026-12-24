import { describe, expect, it } from 'vitest';

import {
  AGY_SECURITY_TEXT_VERSION,
  deriveInstallationModel,
} from '@fleet/installation';
import type {
  FleetInstallation,
  FleetInstallationModel,
  LoadResult,
} from '@fleet/installation';

import {
  buildSettingsSummary,
  SETTINGS_UNKNOWN_STATUS_ERROR,
  withoutSettingsLocations,
} from '../../index.js';

/** The fixture salt: 64 lowercase hex characters, never echoed. */
const SALT = '0'.repeat(64);
/** A marker where an owner public key would sit; a private seed has the same form. */
const OWNER_MARKER = 'owner-public-key-marker';
/** A field the summary does not know. */
const UNKNOWN_FIELD_MARKER = 'unknown-field-marker';

/**
 * A loaded result with two agy hosts (one stale acknowledgement, one current),
 * an opencode host, seats, tools, credential paths, a telemetry salt and an
 * unknown field.
 */
function loadedFixture(): Extract<LoadResult, { status: 'loaded' }> {
  const installation = {
    schemaVersion: 2,
    hosts: {
      'lane-host': {
        transport: 'ssh',
        sshAlias: 'lane.example',
        worktreeRoot: '/srv/worktrees',
        roles: ['lane-runner'],
        runner: {
          kind: 'agy',
          port: 4166,
          authFile: '/etc/fleet/agy-auth.json',
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: false,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          agyMode: 'full',
          agyAcknowledgement: {
            textVersion: '2020-01-01.1',
            acceptedAt: '2026-01-02T03:04:05Z',
          },
        },
      },
      'fresh-host': {
        transport: 'local',
        worktreeRoot: '/srv/fresh',
        roles: ['verifier'],
        runner: {
          kind: 'agy',
          port: 4168,
          authFile: '/etc/fleet/fresh-auth.json',
          capabilities: {
            networkEgressRestricted: false,
            cpuAndMemoryLimited: true,
            processTreeTermination: false,
            filesystemScope: 'inherited-directory',
          },
          agyMode: 'edit-only',
          agyAcknowledgement: {
            textVersion: AGY_SECURITY_TEXT_VERSION,
            acceptedAt: '2026-01-02T03:04:05Z',
          },
        },
      },
      'orch-host': {
        transport: 'local',
        worktreeRoot: '/srv/wt',
        roles: ['orchestrator'],
        runner: {
          kind: 'opencode',
          port: 4167,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
        },
      },
    },
    tools: ['opencode', 'grok'],
    seats: [
      {
        id: 'impl-free',
        tool: 'opencode',
        model: 'acme/alpha-1',
        roles: ['implementer'],
        costClass: 'free',
        health: 'healthy',
      },
      {
        id: 'rev-paid',
        tool: 'grok',
        model: 'acme/beta-1',
        roles: ['reviewer'],
        costClass: 'paid',
        state: 'inactive',
        reason: 'quota',
        until: '2026-02-01T00:00:00Z',
      },
    ],
    policy: {
      useFreeSeats: false,
      telemetry: { enabled: true, salt: SALT },
    },
    waves: {
      baseUrl: 'https://waves.example',
      tokenFile: '/etc/fleet/waves.token',
      caFile: '/etc/fleet/ca.pem',
    },
    shelf: { baseUrl: 'https://shelf.example', keyFile: '/etc/fleet/shelf.key' },
    decisions: {
      provider: 'jev',
      model: 'acme/judge',
      keyFile: '/etc/fleet/decisions.key',
      minConfidence: 0.5,
      monthlyBudgetUsd: 10,
      assumedCostPerCallUsd: 0.01,
      acknowledgeProseLeavesHost: true,
    },
    owner: { publicKey: OWNER_MARKER },
    forge: { mode: 'none' },
    mystery: UNKNOWN_FIELD_MARKER,
  } as unknown as FleetInstallation;
  const { model } = deriveInstallationModel(installation);
  return {
    status: 'loaded',
    file: '/srv/fleet.json',
    installation,
    model,
    warnings: ['one loader warning'],
  };
}

/** An absent result whose environment-derived model is not empty. */
function absentFixture(): Extract<LoadResult, { status: 'absent' }> {
  const installation: FleetInstallation = { schemaVersion: 1 };
  const model: FleetInstallationModel = {
    schemaVersion: 2,
    hosts: {
      'env-host': {
        transport: 'local',
        worktreeRoot: '/tmp/wt',
        roles: ['orchestrator'],
        runner: {
          kind: 'opencode',
          capabilities: {
            source: 'legacy-asserted',
            filesystemScope: 'scoped-worktree',
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
          },
        },
      },
    },
    seats: [
      { id: 'env-seat', tool: 'opencode', model: 'acme/env', roles: ['implementer'] },
    ],
    tools: ['env-tool'],
  };
  return { status: 'absent', installation, model, warnings: ['no file found'] };
}

describe('settings summary (U7)', () => {
  it('summarises a loaded installation with its hosts, seats and credentials', () => {
    const summary = buildSettingsSummary(loadedFixture());

    expect(summary.status).toBe('loaded');
    expect(summary.file).toBe('/srv/fleet.json');
    expect(summary.warnings).toEqual(['one loader warning']);
    expect(summary.errors).toEqual([]);

    const lane = summary.hosts.find((host) => host.name === 'lane-host');
    expect(lane?.transport).toBe('ssh');
    expect(lane?.sshAlias).toBe('lane.example');
    expect(lane?.worktreeRoot).toBe('/srv/worktrees');
    expect(lane?.roles).toEqual(['lane-runner']);
    expect(lane?.runner?.kind).toBe('agy');
    expect(lane?.runner?.capabilitySource).toBe('declared');
    expect(lane?.runner?.agy).toEqual({
      mode: 'full',
      full: true,
      acknowledgementStale: true,
    });

    const fresh = summary.hosts.find((host) => host.name === 'fresh-host');
    expect(fresh?.runner?.agy?.acknowledgementStale).toBe(false);

    const orch = summary.hosts.find((host) => host.name === 'orch-host');
    expect(orch?.runner?.kind).toBe('opencode');
    expect(orch?.runner?.agy).toBeUndefined();

    expect(summary.seats.map((seat) => seat.id)).toEqual(['impl-free', 'rev-paid']);
    expect(summary.seats[0]?.costClass).toBe('free');
    expect(summary.seats[1]?.state).toBe('inactive');
    expect(summary.tools).toEqual(['opencode', 'grok']);

    expect(summary.freeTier?.freeSeatIds).toEqual(['impl-free']);
    expect(summary.autoMerge?.explicit).toBe(false);
    expect(summary.telemetrySaltSet).toBe(true);

    expect(summary.security.version).toBe(AGY_SECURITY_TEXT_VERSION);
    expect(summary.security.text).toContain('agy runner security text');

    expect(summary.credentials).toEqual(
      expect.arrayContaining([
        { section: 'waves.tokenFile', path: '/etc/fleet/waves.token' },
        { section: 'waves.caFile', path: '/etc/fleet/ca.pem' },
        { section: 'shelf.keyFile', path: '/etc/fleet/shelf.key' },
        { section: 'decisions.keyFile', path: '/etc/fleet/decisions.key' },
        {
          section: 'hosts.lane-host.runner.authFile',
          path: '/etc/fleet/agy-auth.json',
        },
        {
          section: 'hosts.fresh-host.runner.authFile',
          path: '/etc/fleet/fresh-auth.json',
        },
      ]),
    );
  });

  it('flags a full agy host and a stale acknowledgement', () => {
    const summary = buildSettingsSummary(loadedFixture());
    const lane = summary.hosts.find((host) => host.name === 'lane-host');

    expect(lane?.runner?.agy?.full).toBe(true);
    expect(lane?.runner?.agy?.acknowledgementStale).toBe(true);
  });

  it('copies only listed fields', () => {
    const text = JSON.stringify(buildSettingsSummary(loadedFixture()));

    expect(text).not.toContain(SALT);
    expect(text).not.toContain(OWNER_MARKER);
    expect(text).not.toContain(UNKNOWN_FIELD_MARKER);
    expect(text).toContain('/etc/fleet/waves.token');
  });

  it('summarises an absent installation', () => {
    const summary = buildSettingsSummary(absentFixture());

    expect(summary.status).toBe('absent');
    expect(summary.warnings).toEqual(['no file found']);
    expect(summary.hosts).toEqual([]);
    expect(summary.seats).toEqual([]);
    expect(summary.tools).toEqual([]);
    expect(summary.credentials).toEqual([]);
    expect(summary.freeTier).toBeUndefined();
    expect(summary.autoMerge).toBeUndefined();

    const text = JSON.stringify(summary);
    expect(text).not.toContain('env-host');
    expect(text).not.toContain('env-seat');
    expect(text).not.toContain('env-tool');
  });

  it('summarises an invalid installation without its contents', () => {
    const summary = buildSettingsSummary({
      status: 'invalid',
      file: '/srv/fleet.json',
      errors: ['installation: the file is not valid'],
    });

    expect(summary.status).toBe('invalid');
    expect(summary.file).toBe('/srv/fleet.json');
    expect(summary.errors).toEqual(['installation: the file is not valid']);
    expect(summary.hosts).toEqual([]);
    expect(summary.seats).toEqual([]);
    expect(summary.tools).toEqual([]);
    expect(summary.credentials).toEqual([]);
    expect(summary.freeTier).toBeUndefined();
    expect(summary.autoMerge).toBeUndefined();
  });

  it('treats an unknown load status as invalid', () => {
    const summary = buildSettingsSummary({
      status: 'mystery',
    } as unknown as LoadResult);

    expect(summary.status).toBe('invalid');
    expect(summary.errors).toEqual([SETTINGS_UNKNOWN_STATUS_ERROR]);
    expect(summary.hosts).toEqual([]);
  });
});

describe('withoutSettingsLocations', () => {
  it('drops the loader errors and the file of an invalid result', () => {
    const summary = withoutSettingsLocations(
      buildSettingsSummary({
        status: 'invalid',
        file: '/etc/fleet/fleet.json',
        errors: ['/etc/fleet/fleet.json: invalid JSON'],
      }),
    );
    expect(summary.status).toBe('invalid');
    expect(JSON.stringify(summary)).not.toContain('/etc/fleet');
  });
});
