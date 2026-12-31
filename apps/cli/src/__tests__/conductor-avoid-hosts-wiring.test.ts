/**
 * The conductor's start wiring: the lane-runner hosts a seat should start on
 * last, read from the seat-health marks of the state directory. The marks are
 * read afresh on every question, a store that cannot be read asks for no
 * host to avoid, and without the switch or without a state directory nothing
 * is asked at all. The live driver hands the same answer to the start use
 * case, and its pass tells the operator about a store it cannot read.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseInstallation, type FleetInstallation } from '@fleet/installation';
import {
  SeatHealthStoreAdapter,
  type ProbeSeatHealthDependencies,
  type RefreshSeatHealthResult,
  type StartLaneRunDependencies,
} from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const startDeps = vi.hoisted(() => [] as unknown[]);
const probeDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class Recorded extends actual.StartLaneRunUseCase {
    constructor(...args: ConstructorParameters<typeof actual.StartLaneRunUseCase>) {
      super(...args);
      startDeps.push(args[0]);
    }
  }
  class RecordedProbe extends actual.ProbeSeatHealthUseCase {
    constructor(...args: ConstructorParameters<typeof actual.ProbeSeatHealthUseCase>) {
      super(...args);
      probeDeps.push(args[0]);
    }
  }
  return { ...actual, StartLaneRunUseCase: Recorded, ProbeSeatHealthUseCase: RecordedProbe };
});

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { createSeatHealthStep, seatHealthStepOf } from '../conductor-seat-health.js';
import { avoidHostsWiringOf, buildLiveConductorDriver } from '../conductor-wiring.js';
import { runCli } from '../index.js';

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

/** The bytes of a store no reader accepts: damaged, and a version this build does not know. */
const UNUSABLE_STORES = [
  ['damaged', 'not a seat-health record'],
  ['of an unknown version', JSON.stringify({ version: 2, revision: 1, marks: [], cleared: [] })],
] as const;

const SEAT = { model: 'acme/one', tool: 'opencode' } as const;

/** What the live driver hands the start use case. */
function liveStartDeps(runtime: FleetCliRuntime, stateDir?: string): StartLaneRunDependencies {
  startDeps.length = 0;
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1, ...(stateDir === undefined ? {} : { stateDir }) });
  expect(startDeps).toHaveLength(1);
  return startDeps[0] as StartLaneRunDependencies;
}

interface PassInternals {
  readonly deps: { readonly preflightRunnerPairs?: (nowIso: string) => Promise<unknown> };
}

/** The open notices about the store, as the operator's own command prints them. */
async function storeNotices(runtime: FleetCliRuntime): Promise<readonly unknown[]> {
  const out: string[] = [];
  const io = { stdout: (text: string) => void out.push(text), stderr: () => undefined };
  const argv = ['coordination', 'attention-items', '--kind', 'seat-health-unreadable', '--state', 'open'];
  expect(await runCli(argv, io, runtime)).toBe(0);
  return (JSON.parse(out.join('')) as { items: readonly unknown[] }).items;
}

async function saveProject(runtime: FleetCliRuntime, projectId = 'project-example-1'): Promise<void> {
  await runtime.coordination.projectProfileRepository.saveProfile({
    projectId,
    displayName: 'Example',
    repository: `https://github.com/example/${projectId}`,
    designatedDispatcherHost: FIRST_HOST,
    policyRevision: 'policy-example-1',
    maxConcurrentLanes: 1,
    runnerCapabilities: {},
    revision: 0,
    updatedAtIso: NOW,
    status: 'active',
    defaultBranch: null,
    clones: {},
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
  });
}

describe('the conductor avoid-hosts wiring', () => {
  let stateDir: string;

  const runtimeWith = (skipUnhealthySeatKeys: boolean) =>
    createFleetCliRuntime({
      installation: installationOf(skipUnhealthySeatKeys, LANE_RUNNER_HOSTS),
      stateDir,
      env: {},
      runSubprocess: () => {
        throw new Error('no subprocess in this test');
      },
    });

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

  it('returns no hosts to avoid when the seat-health store is unreadable', async () => {
    const wiring = avoidHostsWiringOf(runtimeWith(true), stateDir);

    for (const [label, text] of UNUSABLE_STORES) {
      writeFileSync(join(stateDir, 'seat-health.json'), text);
      await expect(wiring.avoidHostsFor!(SEAT), label).resolves.toEqual([]);
    }
    vi.spyOn(SeatHealthStoreAdapter.prototype, 'load').mockRejectedValue(new Error('the store is gone'));
    await expect(wiring.avoidHostsFor!(SEAT)).resolves.toEqual([]);
  });

  it('hands the hosts to avoid to the start use case of the live driver', async () => {
    writeMarks(stateDir, ['acme|opencode@' + SECOND_HOST]);
    const { avoidHostsFor } = liveStartDeps(runtimeWith(true), stateDir);

    expect(avoidHostsFor).toBeTypeOf('function');
    await expect(avoidHostsFor!(SEAT)).resolves.toEqual([SECOND_HOST]);
  });

  it('leaves the live start and pass as they were with the switch off', async () => {
    const load = vi.spyOn(SeatHealthStoreAdapter.prototype, 'load');
    const runtime = runtimeWith(false);
    await saveProject(runtime);
    writeFileSync(join(stateDir, 'seat-health.json'), UNUSABLE_STORES[0][1]);

    expect(liveStartDeps(runtime, stateDir)).not.toHaveProperty('avoidHostsFor');
    expect(liveStartDeps(runtimeWith(true))).not.toHaveProperty('avoidHostsFor');
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
    await (driver.pass as unknown as PassInternals).deps.preflightRunnerPairs!(NOW);

    // The store is not even read, so its state can change nothing.
    expect(load).not.toHaveBeenCalled();
    expect(await storeNotices(runtime)).toEqual([]);
  });

  it.each(UNUSABLE_STORES)('shows the operator one notice for a store that is %s', async (_label, text) => {
    const runtime = runtimeWith(true);
    await saveProject(runtime);
    writeFileSync(join(stateDir, 'seat-health.json'), text);
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
    const { preflightRunnerPairs } = (driver.pass as unknown as PassInternals).deps;

    expect(await storeNotices(runtime)).toEqual([]);
    await preflightRunnerPairs!(NOW);
    await preflightRunnerPairs!(NOW);

    // Later passes refresh the same notice, so the list holds one.
    const notices = await storeNotices(runtime);
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).toContain('The seat-health store could not be read');
  });

  it('resolves the unreadable seat-health notice only when the refresh read the store', async () => {
    const calls: string[] = [];
    let answer: () => Promise<RefreshSeatHealthResult> = async () => ({ outcome: 'unchanged', added: [] });
    const step = createSeatHealthStep({
      refresh: () => answer(),
      probe: async () => ({ outcome: 'none', notices: 'settled' }),
      raise: async () => void calls.push('raise'),
      resolveUnreadable: async () => {
        calls.push('resolve');
        // A failing resolve never fails the step.
        throw new Error('example resolve failure');
      },
      attentionProjectId: async () => 'project-a',
    });
    const callsFor = async (next: () => Promise<RefreshSeatHealthResult>): Promise<readonly string[]> => {
      calls.length = 0;
      answer = next;
      await step(NOW);
      return [...calls];
    };

    expect(await callsFor(async () => ({ outcome: 'refused', reason: 'store-unreadable' }))).toEqual(['raise']);
    for (const reason of ['journal-unreadable', 'stale', 'write-failed'] as const) {
      expect(await callsFor(async () => ({ outcome: 'refused', reason })), reason).toEqual(['resolve']);
    }
    for (const outcome of ['unchanged', 'marked'] as const) {
      expect(await callsFor(async () => ({ outcome, added: [] })), outcome).toEqual(['resolve']);
    }
    expect(await callsFor(() => Promise.reject(new Error('example refresh failure')))).toEqual([]);
  });

  it("clears the attention project's unreadable seat-health notice after a later readable store and leaves the other project's notice open", async () => {
    const runtime = runtimeWith(true);
    await saveProject(runtime, 'project-b');
    await saveProject(runtime, 'project-a');
    await runtime.conductor.recordAttentionItem(
      {
        projectId: 'project-b',
        kind: 'seat-health-unreadable',
        subject: { kind: 'project', ref: 'project-b' },
        workOrderId: null,
        summary: 'A notice of another project.',
      },
      'fleet-v2-conductor',
    );
    const openProjects = async () =>
      (await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open', kind: 'seat-health-unreadable' })).items
        .map(({ item }) => item.projectId)
        .sort();
    const store = join(stateDir, 'seat-health.json');
    writeFileSync(store, UNUSABLE_STORES[0][1]);
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
    const { preflightRunnerPairs } = (driver.pass as unknown as PassInternals).deps;
    await preflightRunnerPairs!(NOW);
    expect(await openProjects()).toEqual(['project-a', 'project-b']);

    writeFileSync(store, JSON.stringify({ version: 1, revision: 0, marks: [], cleared: [] }));
    // Without a known project nothing is closed, although the store can be read.
    const unknownProject = [
      ['no-project', async () => null],
      ['resolve-unreadable', () => Promise.reject(new Error('example project lookup failure'))],
    ] as const;
    for (const [reason, attentionProjectId] of unknownProject) {
      probeDeps.length = 0;
      await seatHealthStepOf(runtime, { stateDir, recordAttentionItem: vi.fn(), attentionProjectId })!(NOW);
      const { resolve } = probeDeps[0] as ProbeSeatHealthDependencies;
      expect(await resolve('seat-health-unreadable')).toEqual({ outcome: 'refused', reason });
      expect(await openProjects()).toEqual(['project-a', 'project-b']);
    }

    await preflightRunnerPairs!(NOW);
    expect(await openProjects()).toEqual(['project-b']);
  });
});
