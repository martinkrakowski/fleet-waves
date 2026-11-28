import { describe, expect, it } from 'vitest';

import type { FleetInstallationV2 } from '../types.js';
import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';
import { isFleetInstallationV2, writeInstallationV2 } from '../write.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2: FleetInstallationV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
  waves: {
    baseUrl: 'https://waves.example',
    tokenFile: '/home/operator/.config/fleet/waves-token',
  },
  decisions: { provider: 'none' },
};

function parseV2Fixture(value: unknown): FleetInstallationV2 {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error('the fixture must parse as a v2 file');
  }
  return result.installation;
}

describe('writeInstallationV2', () => {
  it('round-trips a v2 file through the writer', () => {
    const installation = parseV2Fixture(validV2);
    const written = writeInstallationV2(installation);
    expect(written.endsWith('\n')).toBe(true);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('round-trips a runner gateSlot block (KF-30b)', () => {
    const installation = parseV2Fixture({
      ...validV2,
      hosts: {
        ...validV2.hosts,
        'lane-host': {
          ...validV2.hosts['lane-host'],
          runner: {
            ...validV2.hosts['lane-host'].runner,
            gateSlot: { path: '/usr/local/bin/gate-slot', slots: 8 },
          },
        },
      },
    });
    expect(installation.hosts['lane-host']?.runner?.gateSlot).toEqual({
      path: '/usr/local/bin/gate-slot',
      slots: 8,
    });
    const written = writeInstallationV2(installation);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('round-trips a runner optional flag (IH1a)', () => {
    for (const optional of [true, false]) {
      const installation = parseV2Fixture({
        ...validV2,
        hosts: {
          ...validV2.hosts,
          'lane-host': {
            ...validV2.hosts['lane-host'],
            runner: {
              ...validV2.hosts['lane-host'].runner,
              optional,
            },
          },
        },
      });
      expect(
        (installation.hosts['lane-host']?.runner as { optional?: boolean })
          .optional,
      ).toBe(optional);
      const written = writeInstallationV2(installation);
      expect(parseInstallation(JSON.parse(written))).toEqual({
        ok: true,
        installation,
      });
    }
  });

  it('round-trips a jev decisions block', () => {
    const installation = parseV2Fixture({
      ...validV2,
      decisions: {
        provider: 'jev',
        model: 'example-provider/example-model',
        keyFile: '/etc/fleet/jev-key',
        minConfidence: 0.8,
        monthlyBudgetUsd: 50,
        assumedCostPerCallUsd: 0.01,
        acknowledgeProseLeavesHost: true,
        disabledProjects: ['project-a'],
      },
    });
    const written = writeInstallationV2(installation);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('round-trips the per-consumer decisions map (K3)', () => {
    const installation = parseV2Fixture({
      ...validV2,
      decisions: {
        provider: 'jev',
        model: 'example-provider/example-model',
        keyFile: '/etc/fleet/jev-key',
        minConfidence: 0.8,
        monthlyBudgetUsd: 50,
        assumedCostPerCallUsd: 0.01,
        acknowledgeProseLeavesHost: true,
        consumers: {
          'knowledge-ranking': { minConfidence: 0.9, monthlyBudgetUsd: 20 },
          'claim-triage': {
            minConfidence: 0.7,
            monthlyBudgetUsd: 30,
            acknowledgeCandidateClaimsLeaveHost: true,
          },
        },
      },
    });
    const written = writeInstallationV2(installation);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('round-trips consumers on an answer-file block and drops nothing', () => {
    const installation = parseV2Fixture({
      ...validV2,
      decisions: {
        provider: 'answer-file',
        answerFile: '/etc/fleet/answers.json',
        consumers: { 'knowledge-ranking': { minConfidence: 0.6 } },
      },
    });
    const written = writeInstallationV2(installation);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('carries the per-consumer map through the derived model untouched (K3)', () => {
    const decisions = {
      provider: 'answer-file' as const,
      answerFile: '/etc/fleet/answers.json',
      consumers: {
        'knowledge-ranking': { minConfidence: 0.6, monthlyBudgetUsd: 5 },
        'claim-triage': {
          monthlyBudgetUsd: 2,
          acknowledgeCandidateClaimsLeaveHost: true as const,
        },
      },
    };
    const installation = parseV2Fixture({ ...validV2, decisions });
    const outcome = deriveInstallationModel(installation);
    expect(outcome.warnings).toEqual([]);
    expect(outcome.model.decisions).toEqual(decisions);
  });

  it('writes a stable section and key order regardless of input order', () => {
    const installation = parseV2Fixture(validV2);
    const forward = writeInstallationV2(installation);
    const reordered: FleetInstallationV2 = {
      decisions: { provider: 'none' },
      waves: {
        baseUrl: 'https://waves.example',
        tokenFile: '/home/operator/.config/fleet/waves-token',
      },
      verification: installation.verification,
      forge: installation.forge,
      shelf: installation.shelf,
      policy: installation.policy,
      chains: installation.chains,
      seats: installation.seats,
      tools: installation.tools,
      hosts: {
        'lane-host': {
          runner: {
            maxLanes: 2,
            capabilities: {
              filesystemScope: 'scoped-worktree',
              processTreeTermination: true,
              cpuAndMemoryLimited: true,
              networkEgressRestricted: true,
            },
            port: 46000,
            kind: 'opencode',
          },
          roles: ['orchestrator', 'lane-runner'],
          worktreeRoot: '/srv/fleet/worktrees',
          transport: 'local',
        },
      },
      schemaVersion: 2,
    };
    expect(writeInstallationV2(reordered)).toBe(forward);
  });

  it('orders host and procedure names by UTF-16 code unit, not by locale', () => {
    // The parser requires lowercase procedure names, so the mixed-case keys
    // are installed on the parsed fixture after validation. The writer still
    // serializes the maps in code-unit order.
    const parsed = parseV2Fixture(validV2);
    const host = parsed.hosts['lane-host'];
    const installation: FleetInstallationV2 = {
      ...parsed,
      hosts: {
        Zeta: host,
        alpha: host,
        beta: host,
      },
      verification: {
        procedures: {
          Zeta: { command: 'yarn', args: ['test'] },
          alpha: { command: 'yarn', args: ['test'] },
          beta: { command: 'yarn', args: ['test'] },
        },
      },
    };
    const written = JSON.parse(writeInstallationV2(installation)) as {
      hosts: Record<string, unknown>;
      verification: { procedures: Record<string, unknown> };
    };
    expect(Object.keys(written.hosts)).toEqual(['Zeta', 'alpha', 'beta']);
    expect(Object.keys(written.verification.procedures)).toEqual(['Zeta', 'alpha', 'beta']);
  });

  it('never writes a runner capability source', () => {
    const installation = parseV2Fixture(validV2);
    const written = writeInstallationV2(installation);
    expect(written).not.toContain('"source"');
  });

  it('round-trips a policy without useFreeSeats without writing it', () => {
    const installation = parseV2Fixture(validV2);
    const written = writeInstallationV2(installation);
    expect(written).not.toContain('useFreeSeats');
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('writes useFreeSeats when it is defined', () => {
    const installation = parseV2Fixture({
      ...validV2,
      policy: { useFreeSeats: false },
    });
    const written = writeInstallationV2(installation);
    const document = JSON.parse(written) as { policy?: { useFreeSeats?: boolean } };
    expect(document.policy?.useFreeSeats).toBe(false);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('round-trips an explicit useFreeSeats true with the key still true', () => {
    const installation = parseV2Fixture({
      ...validV2,
      policy: { useFreeSeats: true },
    });
    const written = writeInstallationV2(installation);
    const document = JSON.parse(written) as { policy?: { useFreeSeats?: boolean } };
    expect(document.policy?.useFreeSeats).toBe(true);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });
});

describe('writeInstallationV2 daemon', () => {
  const daemon = {
    nodePath: '/srv/fleet/node/bin/node',
    cliPath: '/srv/fleet/cli/fleet-v2.mjs',
    stateDir: '/srv/fleet/state',
    unitDir: '/srv/fleet/units',
    installationFile: '/srv/fleet/fleet.json',
  };

  it('round-trips a daemon section through the writer', () => {
    const installation = parseV2Fixture({ ...validV2, daemon });
    const written = writeInstallationV2(installation);
    expect(written.endsWith('\n')).toBe(true);
    expect(parseInstallation(JSON.parse(written))).toEqual({
      ok: true,
      installation,
    });
  });

  it('emits daemon after decisions and only when present', () => {
    const absent = writeInstallationV2(parseV2Fixture(validV2));
    expect(absent).not.toContain('"daemon"');

    const installation = parseV2Fixture({ ...validV2, daemon });
    const written = writeInstallationV2(installation);
    const document = JSON.parse(written) as Record<string, unknown>;
    expect(Object.keys(document)[Object.keys(document).length - 1]).toBe('daemon');
    expect(document.daemon).toEqual(daemon);
  });

  it('derives daemon onto the model and leaves it unset when absent', () => {
    const outcome = deriveInstallationModel(parseV2Fixture({ ...validV2, daemon }));
    expect(outcome.model.daemon).toEqual(daemon);

    const absentOutcome = deriveInstallationModel(parseV2Fixture(validV2));
    expect(absentOutcome.model.daemon).toBeUndefined();
  });
});
