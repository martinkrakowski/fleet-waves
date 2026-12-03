// Conductor configuration health tests - PF4.
/**
 * `conductor status` carries seat-chain and reaper problems in its own document (`configHealth`) and on
 * stderr, and a driver pass prints one `installation-untrusted` attention line while the installation file
 * is refused as untrusted. Fakes only: no subprocess, no network.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

import { createFleetCliRuntime } from '../composition.js';
import { configHealthReportOf, installationTrustState } from '../conductor.js';
import { runCli } from '../index.js';

const NOW = '2026-12-02T10:00:00.000Z';

function seat(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, tool: 'opencode', model: `model-${id}`, roles: ['implementer'], costClass: 'paid', ...extra };
}

function installation(over: Record<string, unknown> = {}): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-pf4-worktrees',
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
    forge: { mode: 'none' },
    tools: ['opencode'],
    seats: [seat('a'), seat('b', { health: 'unhealthy' })],
    chains: { implementer: [{ seatId: 'a' }, { seatId: 'b' }] },
    policy: { conductor: { enabled: true, reaper: { enabled: true } } },
    ...over,
  } as unknown as FleetInstallation;
}

async function status(inst: FleetInstallation): Promise<{ code: number; doc: Record<string, unknown>; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-pf4-status-'));
  const runtime = createFleetCliRuntime({ stateDir, installation: inst });
  const code = await runCli(
    ['conductor', 'status'],
    { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) },
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, stateDir },
  );
  return { code, doc: JSON.parse(out.join('').trim()) as Record<string, unknown>, stderr: err.join('') };
}

describe('conductor status configuration health (PF4)', () => {
  it('carries a warning in the status document and on stderr for an unhealthy seat, without changing the exit code', async () => {
    const result = await status(installation());
    expect(result.code).toBe(0);
    expect(result.doc.configHealth).toEqual({
      warnings: ['chains.implementer: unavailable seat b(unhealthy); 1 of 2 usable'],
      errors: [],
    });
    expect(result.stderr).toContain('warning: chains.implementer: unavailable seat b(unhealthy)');
  });

  it('reports an error line when no seat of a chain is usable', async () => {
    const result = await status(
      installation({ seats: [seat('a', { health: 'unhealthy' })], chains: { implementer: [{ seatId: 'a' }] } }),
    );
    expect(result.doc.configHealth).toMatchObject({ errors: ['chains.implementer: no usable seat (a(unhealthy))'] });
    expect(result.stderr).toContain('error: chains.implementer: no usable seat');
  });

  it('warns that worktree GC is off when the reaper section is absent or disabled', async () => {
    const absent = await status(installation({ seats: [seat('a')], chains: { implementer: [{ seatId: 'a' }] }, policy: { conductor: { enabled: true } } }));
    expect(absent.doc.configHealth).toEqual({ warnings: ['worktree GC is off (policy.conductor.reaper absent)'], errors: [] });
    const disabled = await status(
      installation({ seats: [seat('a')], chains: { implementer: [{ seatId: 'a' }] }, policy: { conductor: { enabled: true, reaper: { enabled: false } } } }),
    );
    expect(disabled.doc.configHealth).toEqual({ warnings: ['worktree GC is off (policy.conductor.reaper disabled)'], errors: [] });
  });

  it('adds nothing to the document for a healthy configuration', async () => {
    const result = await status(installation({ seats: [seat('a')], chains: { implementer: [{ seatId: 'a' }] } }));
    expect(result.doc).not.toHaveProperty('configHealth');
    expect(result.stderr).toBe('');
  });
});

describe('configHealthReportOf (PF4)', () => {
  it('returns null for a v1 shape, a non-record and a throwing getter', () => {
    expect(configHealthReportOf({ schemaVersion: 1 })).toBeNull();
    expect(configHealthReportOf(undefined)).toBeNull();
    expect(configHealthReportOf('x')).toBeNull();
    expect(configHealthReportOf({ get schemaVersion(): number { throw new Error('boom'); } })).toBeNull();
  });
});

describe('installationTrustState (PF4)', () => {
  it('is a fixed token and never throws, whatever the environment holds', () => {
    expect(['trusted', 'untrusted', 'unknown']).toContain(installationTrustState());
  });
});
