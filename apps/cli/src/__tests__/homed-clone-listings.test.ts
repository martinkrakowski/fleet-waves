// A project lists an agy host that keeps its worktrees on another host with the
// same clone paths. Every CLI reader of those clones reads the clone once, on
// the worktree host.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { parseInstallation, type FleetInstallation } from '@fleet/installation';
import type { BundleArchiveRefsRequest, InventoryRelaunchRequest } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { archiveBundleProjects, runArchiveBundle } from '../conductor-archive-bundle.js';
import { runCli } from '../index.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function installation(worktrees: string): FleetInstallation {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      lane: {
        transport: 'local',
        worktreeRoot: worktrees,
        roles: ['orchestrator', 'lane-runner', 'verifier'],
        runner: { kind: 'opencode', port: 46_000 },
      },
      agy: {
        transport: 'ssh',
        sshAlias: 'agy.invalid',
        worktreeRoot: '/srv/agy-copies',
        roles: ['lane-runner'],
        runner: { kind: 'agy', agyMode: 'edit-only', port: 46_001, worktreeHost: 'lane', guard: { sshAlias: 'guard.invalid', command: '/opt/guard --check-hashes', settleSeconds: 20 } },
      },
    },
  });
  if (!parsed.ok || parsed.installation === undefined) throw new Error(JSON.stringify(parsed));
  return parsed.installation;
}

const HOME = { path: '/srv/clone', worktreeRoot: '/srv/worktrees' };
const OTHER = { path: '/srv/clone', worktreeRoot: '/srv/elsewhere' };
const profile = (clones: Record<string, unknown>) => ({
  projectId: 'proj-1',
  displayName: 'Project One',
  status: 'active',
  clones,
});

/** A runtime that answers only the profile listings, over the parsed installation. */
function fakeRuntime(clones: Record<string, unknown>, parts: object = {}): FleetCliRuntime {
  const list = { listProjectProfiles: async () => ({ outcome: 'listed', profiles: [profile(clones)] }) };
  return {
    installation: installation('/srv/worktrees'),
    coordination: { listProjectProfiles: list, listProjectProfilesReadOnly: list },
    ...parts,
  } as unknown as FleetCliRuntime;
}

async function inventory(clones: Record<string, unknown>, ...args: string[]) {
  let captured: InventoryRelaunchRequest | undefined;
  const runtime = fakeRuntime(clones, {
    execution: {
      inventoryRelaunch: {
        inventoryRelaunch: async (request: InventoryRelaunchRequest) => {
          captured = request;
          return { outcome: 'inventoried', hosts: [] };
        },
      },
    },
  });
  const out: string[] = [];
  await runCli(['relaunch', 'inventory', ...args], { stdout: (t) => out.push(t), stderr: () => undefined }, runtime);
  return { hosts: captured?.clones.map((clone) => clone.hostName), printed: JSON.parse(out.join('')) as unknown };
}

describe('relaunch inventory with a homed host', () => {
  it('reads an equal entry once, under the worktree host', async () => {
    expect((await inventory({ lane: HOME, agy: HOME })).hosts).toEqual(['lane']);
  });

  it('refuses when a homed entry matches nothing, unless the inventory is for another host', async () => {
    for (const clones of [{ lane: HOME, agy: OTHER }, { agy: HOME }]) {
      const refused = await inventory(clones);
      expect(refused.hosts).toBeUndefined();
      expect(refused.printed).toEqual({ outcome: 'refused', reason: 'records-unreadable' });
    }
    expect((await inventory({ lane: HOME, agy: OTHER }, '--host', 'lane')).hosts).toEqual(['lane']);
  });
});

describe('archive bundle with a homed host', () => {
  async function run(clones: Record<string, unknown>, excludeProjects: string[] = []) {
    const bundle = vi.fn(async (request: BundleArchiveRefsRequest) => ({
      outcome: 'completed' as const,
      projects: request.projects.map((p) => ({ projectId: p.projectId, status: 'nothing-to-bundle' as const })),
    }));
    const runtime = fakeRuntime(clones, { conductor: { bundleArchiveRefs: { bundleArchiveRefs: bundle } } });
    return runArchiveBundle({
      runtime,
      archive: { destination: '/d', retentionDays: 30, excludeProjects },
      nowIso: '2026-12-10T08:00:00.000Z',
    });
  }

  it('bundles an equal entry once and keeps the one-clone project name', async () => {
    const projects = await archiveBundleProjects(fakeRuntime({ lane: HOME, agy: HOME }));
    expect(projects?.map((p) => [p.projectId, p.recordedHost.hostName])).toEqual([['proj-1', 'lane']]);
  });

  it('reports a homed entry that matches nothing as failed', async () => {
    const failed = { projectId: 'proj-1-agy', status: 'failed', step: 'clone-listing', reason: 'homed-clone-mismatch' };
    expect(await run({ lane: HOME, agy: OTHER })).toEqual({
      outcome: 'completed',
      projects: [{ projectId: 'proj-1', status: 'nothing-to-bundle' }, failed],
    });
    expect(await run({ agy: HOME })).toEqual({ outcome: 'completed', projects: [failed] });
    expect(await run({ agy: HOME }, ['proj-1'])).toEqual({ outcome: 'completed', projects: [] });
  });
});

/** A real runtime over durable state, with one stored profile whose clone is a real repository. */
function realRuntime(): { readonly runtime: FleetCliRuntime; readonly clone: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fleet-v2-homed-')));
  roots.push(root);
  const stateDir = path.join(root, 'state');
  const clone = path.join(root, 'clone');
  const worktrees = path.join(root, 'worktrees');
  for (const dir of [stateDir, clone, worktrees]) mkdirSync(dir);
  execFileSync('git', ['init', '--quiet', '-b', 'main', clone]);
  const entry = { path: clone, worktreeRoot: worktrees };
  writeFileSync(
    path.join(stateDir, 'project-profiles.json'),
    JSON.stringify([
      {
        ...profile({ lane: entry, agy: entry }),
        repository: clone,
        designatedDispatcherHost: 'lane',
        policyRevision: 'pol-1',
        maxConcurrentLanes: 2,
        runnerCapabilities: {},
        revision: 0,
        updatedAtIso: '2026-12-10T08:00:00.000Z',
        defaultBranch: null,
        gateProcedures: [],
        defaultAllowedPathPrefixes: [],
        lastProbe: null,
      },
    ]),
  );
  return { runtime: createFleetCliRuntime({ stateDir, installation: installation(worktrees) }), clone };
}

describe('the CLI composition with a homed host', () => {
  it('a sweep limited to the homed host scans no clone', async () => {
    const { runtime } = realRuntime();
    const result = await runtime.conductor.reapOrphanWorktrees.reapOrphanWorktrees({ dryRun: true, hostNames: ['agy'] });
    expect(result).toMatchObject({ outcome: 'completed', counts: { clones: 0 } });
  });

  it('probes the homed entry on the worktree host', async () => {
    const { runtime, clone } = realRuntime();
    const out: string[] = [];
    await runCli(['projects', 'probe', 'proj-1', '--json'], { stdout: (t) => out.push(t), stderr: () => undefined }, runtime);
    const { report } = JSON.parse(out.join('')) as {
      report: { checks: { name: string; host: string | null; result: string; detail: string }[] };
    };
    expect(report.checks.find((c) => c.name === 'clone-is-work-tree' && c.host === 'agy')).toMatchObject({
      result: 'pass',
      detail: `git work tree at ${clone}`,
    });
  });
});
