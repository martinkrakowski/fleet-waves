/**
 * The `forge sync` command: one forge observation, recorded through the use
 * case, with the hostile-input refusals of the command line record.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ForgeObservationRepositoryAdapter,
  LanePlanRepositoryAdapter,
  MergeRecordRepositoryAdapter,
  PULL_REQUEST_LINK_RECORD_VERSION,
  type ForgeListedPullRequest,
  type ForgeReadPort,
  type ListOpenPullRequestsByBaseRequest,
  type ListOpenPullRequestsByBaseResult,
  type OpenDecisionItemRequest,
  type OwnerItemsWritePort,
  type ProjectProfileReadPort,
  type ProjectProfileView,
  type PullRequestSnapshot,
  type ReadPullRequestRequest,
  type ReadPullRequestResult,
} from '@fleet/work-execution';

import { forgeCommands } from './forge.js';
import { CliUsageError, type Payload } from './payload.js';
import { RecordForgeObservationUseCase } from '../composition/work-execution.js';
import type { FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const PROJECT = 'p1';
const REPOSITORY = 'owner/repo';
const OPEN_HEAD = 'a'.repeat(40);
const MERGED_HEAD = 'b'.repeat(40);
const AT = '2026-12-28T10:00:00.000Z';
const MERGED_AT = '2026-12-01T09:00:00.000Z';

const PROFILE: ProjectProfileView = {
  projectId: PROJECT,
  status: 'active',
  repository: REPOSITORY,
  clones: {},
  gateProcedures: [],
  revision: 1,
};

interface ListedPullRequest {
  readonly number: number;
  readonly state: 'open' | 'merged' | 'closed';
  readonly headSha: string;
  readonly mergedAtIso: string | null;
  readonly closedAtIso: string | null;
}

/** One pull request of the fake forge's listing. */
function listed(entry: ListedPullRequest): ForgeListedPullRequest {
  return {
    number: entry.number,
    state: entry.state,
    headSha: entry.headSha,
    headRef: `lane/${entry.number}`,
    baseRef: 'main',
    title: `pull request ${entry.number}`,
    mergedAtIso: entry.mergedAtIso,
    closedAtIso: entry.closedAtIso,
    ciState: 'passed',
  };
}

/** One pull request of the fake forge's single read. */
function snapshot(entry: ListedPullRequest): PullRequestSnapshot {
  return {
    number: entry.number,
    state: entry.state,
    mergeState: 'clean',
    headSha: entry.headSha,
    headRef: `lane/${entry.number}`,
    baseRef: 'main',
    isCrossRepository: false,
    headRepositoryOwner: 'owner',
    mergedAtIso: entry.mergedAtIso,
    closedAtIso: entry.closedAtIso,
    mergeCommitSha: null,
  };
}

/** The fake forge: it answers the listing and the single read, and counts both. */
function fakeForge(entries: readonly ListedPullRequest[]) {
  const listings: number[] = [];
  const reads: number[] = [];
  const port: ForgeReadPort = {
    isConfigured: () => true,
    listPullRequests: async () => {
      listings.push(entries.length);
      return { outcome: 'listed', pullRequests: entries.map(listed) };
    },
    readPullRequest: async (request: ReadPullRequestRequest): Promise<ReadPullRequestResult> => {
      const number = request.ref.kind === 'number' ? request.ref.number : 0;
      reads.push(number);
      const entry = entries.find((candidate) => candidate.number === number);
      if (entry === undefined) {
        return { outcome: 'not-found' };
      }
      return { outcome: 'found', pullRequest: snapshot(entry) };
    },
    listOpenPullRequestsByBase: async (
      _request: ListOpenPullRequestsByBaseRequest,
    ): Promise<ListOpenPullRequestsByBaseResult> => ({ outcome: 'listed', pullRequests: [] }),
  };
  return { port, listings, reads };
}

/** The profiles the recorder reads: one active project over one repository. */
function fakeProfiles(views: readonly ProjectProfileView[] = [PROFILE]): ProjectProfileReadPort {
  return {
    readProjectProfile: async (projectId: string) =>
      views.find((view) => view.projectId === projectId) ?? null,
    listActiveProfiles: async () => views.filter((view) => view.status === 'active'),
  };
}

/** The owner-item writer: it records every decision the recorder opens. */
function fakeOwnerItems() {
  const opened: OpenDecisionItemRequest[] = [];
  const port: OwnerItemsWritePort = {
    openDecisionItem: async (request: OpenDecisionItemRequest) => {
      opened.push(request);
      return { outcome: 'opened' };
    },
    resolvePlanDecision: async () => ({ outcome: 'resolved' }),
  };
  return { port, opened };
}

describe('forge sync', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-forge-sync-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function run(argv: readonly string[], runtime: FleetCliRuntime) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) };
    const code = await runCli(argv, io, runtime);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  /** The recorder over the real stores of a temporary state directory. */
  function recorder(
    forge: ForgeReadPort,
    options: { readonly nowIso?: () => string; readonly ownerItems?: OwnerItemsWritePort } = {},
  ) {
    const observations = new ForgeObservationRepositoryAdapter({ stateDir });
    const mergeRecords = new MergeRecordRepositoryAdapter({ stateDir });
    const lanePlans = new LanePlanRepositoryAdapter({ stateDir });
    const useCase = new RecordForgeObservationUseCase({
      forgeRead: forge,
      observations,
      mergeRecords,
      lanePlans,
      ownerItems: options.ownerItems ?? fakeOwnerItems().port,
      profiles: fakeProfiles(),
      isProxy: (_value: unknown) => false,
      nowIso: options.nowIso ?? (() => AT),
    });
    return { useCase, observations, mergeRecords, lanePlans };
  }

  it('forge sync writes an observation through a fake forge', async () => {
    const forge = fakeForge([
      { number: 7, state: 'open', headSha: OPEN_HEAD, mergedAtIso: null, closedAtIso: null },
      { number: 8, state: 'merged', headSha: MERGED_HEAD, mergedAtIso: MERGED_AT, closedAtIso: null },
    ]);
    const { useCase, observations, mergeRecords } = recorder(forge.port);
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], runtime);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      outcome: 'recorded',
      observations: [
        { projectId: PROJECT, repository: REPOSITORY, pullRequests: 2, mergeRecords: 1, decisionItems: 0 },
      ],
    });
    // The observation is stored, and it holds both pull requests the fake forge listed.
    const stored = await observations.findObservation(PROJECT, REPOSITORY);
    expect(stored).toMatchObject({
      projectId: PROJECT,
      repository: REPOSITORY,
      outcome: 'read',
      pullRequests: [
        { number: 7, state: 'open', headSha: OPEN_HEAD, mergedAtIso: null },
        { number: 8, state: 'merged', headSha: MERGED_HEAD, mergedAtIso: MERGED_AT },
      ],
    });
    // The merged pull request is recorded once; the open one is not a merge.
    expect(await mergeRecords.findMergeRecord(REPOSITORY, 8)).toMatchObject({
      repository: REPOSITORY,
      number: 8,
      headSha: MERGED_HEAD,
      mergedAtIso: MERGED_AT,
      source: 'forge-observation',
    });
    expect(await mergeRecords.findMergeRecord(REPOSITORY, 7)).toBeNull();
  });

  it('a stale slow sync cannot overwrite a later merge observation or open a closed-decision item', async () => {
    const staleAt = '2026-12-28T10:00:00.000Z';
    const laterAt = '2026-12-28T10:00:01.000Z';
    const afterReleaseAt = '2026-12-28T10:00:02.000Z';
    let released = false;
    const ownerItems = fakeOwnerItems();
    await new LanePlanRepositoryAdapter({ stateDir }).savePullRequestLink({
      version: PULL_REQUEST_LINK_RECORD_VERSION,
      repository: REPOSITORY,
      number: 9,
      projectId: PROJECT,
      planId: 'plan-1',
      laneId: 'lane-1',
      source: 'cli',
      linkedAtIso: staleAt,
    });

    const staleForge = fakeForge([
      { number: 9, state: 'closed', headSha: OPEN_HEAD, mergedAtIso: null, closedAtIso: staleAt },
    ]);
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowForge: ForgeReadPort = {
      ...staleForge.port,
      listPullRequests: async (request) => {
        markStarted();
        await gate;
        const listed = staleForge.port.listPullRequests;
        if (listed === undefined) throw new Error('fake forge has no listing');
        return listed.call(staleForge.port, request);
      },
    };
    const slow = recorder(slowForge, {
      nowIso: () => (released ? afterReleaseAt : staleAt),
      ownerItems: ownerItems.port,
    });
    const slowRuntime = {
      execution: { recordForgeObservation: slow.useCase },
    } as unknown as FleetCliRuntime;

    const slowRun = run(['forge', 'sync', '--project', PROJECT], slowRuntime);
    await started;

    const laterForge = fakeForge([
      { number: 9, state: 'merged', headSha: MERGED_HEAD, mergedAtIso: MERGED_AT, closedAtIso: null },
    ]);
    const later = recorder(laterForge.port, { nowIso: () => laterAt, ownerItems: ownerItems.port });
    const laterRuntime = {
      execution: { recordForgeObservation: later.useCase },
    } as unknown as FleetCliRuntime;
    const laterResult = await run(['forge', 'sync', '--project', PROJECT], laterRuntime);
    expect(laterResult.code).toBe(0);

    released = true;
    release();
    const staleResult = await slowRun;

    expect(staleResult.code).toBe(1);
    expect(JSON.parse(staleResult.stdout)).toEqual({ outcome: 'refused', reason: 'observation-conflict' });
    expect(ownerItems.opened).toEqual([]);
    const stored = await slow.observations.findObservation(PROJECT, REPOSITORY);
    expect(stored?.readAtIso).toBe(laterAt);
    expect(stored?.pullRequests).toEqual([
      expect.objectContaining({ number: 9, state: 'merged', headSha: MERGED_HEAD }),
    ]);
  });

  it('forge sync reads only the pull request named by --pr', async () => {
    const forge = fakeForge([
      { number: 7, state: 'open', headSha: OPEN_HEAD, mergedAtIso: null, closedAtIso: null },
      { number: 8, state: 'merged', headSha: MERGED_HEAD, mergedAtIso: MERGED_AT, closedAtIso: null },
    ]);
    const { useCase, observations } = recorder(forge.port);
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(
      ['forge', 'sync', '--project', PROJECT, '--pr', `${REPOSITORY}#8`],
      runtime,
    );

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      outcome: 'recorded',
      observations: [
        { projectId: PROJECT, repository: REPOSITORY, pullRequests: 1, mergeRecords: 1, decisionItems: 0 },
      ],
    });
    expect(forge.listings).toEqual([]);
    expect(forge.reads).toEqual([8]);
    const stored = await observations.findObservation(PROJECT, REPOSITORY);
    expect(stored?.pullRequests.map((entry) => entry.number)).toEqual([8]);
  });

  it('forge sync opens one owner decision for a pull request closed without a merge', async () => {
    const forge = fakeForge([
      { number: 9, state: 'closed', headSha: OPEN_HEAD, mergedAtIso: null, closedAtIso: AT },
    ]);
    const ownerItems = fakeOwnerItems();
    const { useCase, lanePlans } = recorder(forge.port, { ownerItems: ownerItems.port });
    await lanePlans.savePullRequestLink({
      version: PULL_REQUEST_LINK_RECORD_VERSION,
      repository: REPOSITORY,
      number: 9,
      projectId: PROJECT,
      planId: 'plan-1',
      laneId: 'lane-1',
      source: 'cli',
      linkedAtIso: AT,
    });
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], runtime);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      outcome: 'recorded',
      observations: [
        { projectId: PROJECT, repository: REPOSITORY, pullRequests: 1, mergeRecords: 0, decisionItems: 1 },
      ],
    });
    expect(ownerItems.opened).toEqual([
      {
        projectId: PROJECT,
        planId: 'plan-1',
        decisionId: 'pr-closed-9',
        subject: 'pull request 9 was closed without a merge',
        blocks: [{ kind: 'lane', ref: 'plan-1/lane-1' }],
      },
    ]);
  });

  it('forge sync refuses a merge record whose head changed', async () => {
    const first = fakeForge([
      { number: 8, state: 'merged', headSha: MERGED_HEAD, mergedAtIso: MERGED_AT, closedAtIso: null },
    ]);
    const { useCase, mergeRecords } = recorder(first.port);
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;
    const firstRun = await run(['forge', 'sync', '--project', PROJECT], runtime);
    expect(firstRun.code).toBe(0);

    const second = fakeForge([
      { number: 8, state: 'merged', headSha: 'c'.repeat(40), mergedAtIso: MERGED_AT, closedAtIso: null },
    ]);
    const later = recorder(second.port, { nowIso: () => '2026-12-28T11:00:00.000Z' });
    const laterRuntime = {
      execution: { recordForgeObservation: later.useCase },
    } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], laterRuntime);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'merge-record-integrity-conflict' });
    // The first sighting is kept: the store never replaces a recorded merge.
    expect(await mergeRecords.findMergeRecord(REPOSITORY, 8)).toMatchObject({ headSha: MERGED_HEAD });
  });

  it('forge sync refuses a project it does not know', async () => {
    const forge = fakeForge([]);
    const { useCase } = recorder(forge.port);
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(['forge', 'sync', '--project', 'no-such-project'], runtime);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ outcome: 'refused', reason: 'project-not-found' });
    expect(forge.listings).toEqual([]);
  });

  it('exits 2 for an unknown, bare or malformed flag and reads nothing', async () => {
    const calls: unknown[] = [];
    const runtime = {
      execution: {
        recordForgeObservation: {
          recordForgeObservation: async (request: unknown) => {
            calls.push(request);
            return { outcome: 'recorded', observations: [] };
          },
        },
      },
    } as unknown as FleetCliRuntime;

    const cases: readonly { readonly argv: readonly string[]; readonly message: string }[] = [
      { argv: ['forge', 'sync'], message: "needs '--project' or '--pr'" },
      { argv: ['forge', 'sync', 'extra'], message: 'Unexpected argument: extra' },
      { argv: ['forge', 'sync', '--unknown', 'x'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--project'], message: "'--project' must be a text value" },
      { argv: ['forge', 'sync', '--project', ''], message: "'--project' must be a plain project id" },
      // The bound is checked before the value is matched, so the refusal names
      // the bound and not the project id.
      { argv: ['forge', 'sync', '--project', 'a'.repeat(257)], message: "'--project' is longer than 256 bytes" },
      { argv: ['forge', 'sync', '--project', 'not a project id'], message: "'--project' must be a plain project id" },
      { argv: ['forge', 'sync', '--pr'], message: "'--pr' must be a text value" },
      { argv: ['forge', 'sync', '--pr', 'owner/repo'], message: "'--pr' must be owner/repo#<number>" },
      { argv: ['forge', 'sync', '--pr', 'owner/repo#'], message: "'--pr' must be owner/repo#<number>" },
      { argv: ['forge', 'sync', '--pr', 'owner/repo#0'], message: "'--pr' must be owner/repo#<number>" },
      { argv: ['forge', 'sync', '--pr', 'owner/repo#x'], message: "'--pr' must be owner/repo#<number>" },
      {
        argv: ['forge', 'sync', '--pr', `owner/repo#${'9'.repeat(257)}`],
        message: "'--pr' is longer than 256 bytes",
      },
      { argv: ['forge', 'sync', '--json', '{"project":null}'], message: "'--project' must be a text value" },
      { argv: ['forge', 'sync', '--json', '{"project":[]}'], message: "'--project' must be a text value" },
      {
        argv: ['forge', 'sync', '--json', '{"project":{"0":"a","length":1}}'],
        message: "'--project' must be a text value",
      },
      { argv: ['forge', 'sync', '--json', '{"project":7}'], message: "'--project' must be a text value" },
      { argv: ['forge', 'sync', '--json', '{"project":true}'], message: "'--project' must be a text value" },
      { argv: ['forge', 'sync', '--json', '{"unknown":"x"}'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--json', '{"__proto__":"x"}'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--json', '{"constructor":"x"}'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--json', '{"prototype":"x"}'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--json', '{"project":"p1","extra":"x"}'], message: 'does not accept' },
      { argv: ['forge', 'sync', '--json', '[]'], message: 'must be a JSON object' },
      { argv: ['forge', 'sync', '--json', '"p1"'], message: 'must be a JSON object' },
    ];
    for (const { argv, message } of cases) {
      const { code, stdout, stderr } = await run(argv, runtime);
      expect(code, argv.join(' ')).toBe(2);
      expect(stdout, argv.join(' ')).toBe('');
      expect(stderr, argv.join(' ')).toContain(message);
    }
    // Nothing was read: the recorder was never called.
    expect(calls).toEqual([]);
  });

  it('exits 2 for a --json payload that does not parse and reads nothing', async () => {
    const calls: unknown[] = [];
    const runtime = {
      execution: {
        recordForgeObservation: {
          recordForgeObservation: async (request: unknown) => {
            calls.push(request);
            return { outcome: 'recorded', observations: [] };
          },
        },
      },
    } as unknown as FleetCliRuntime;

    // The overlay is parsed text: a text that does not parse is refused at the
    // boundary, before the closed record is read, so the recorder is never
    // called and nothing is printed on stdout.
    const payloads = ['{"project":', '{"project":"p1"', '{"project":"p1",}', 'not json', ''];
    for (const payload of payloads) {
      const { code, stdout, stderr } = await run(['forge', 'sync', '--json', payload], runtime);
      expect(code, payload).toBe(2);
      expect(stdout, payload).toBe('');
      expect(stderr, payload).toContain('--json payload is not valid JSON');
    }
    expect(calls).toEqual([]);
  });

  it('exits 1 for an unavailable or refused result', async () => {
    const results = [
      { outcome: 'unavailable', reason: 'forge-read-unavailable' },
      { outcome: 'refused', reason: 'observation-store-refused' },
    ] as const;
    for (const result of results) {
      const runtime = {
        execution: {
          recordForgeObservation: { recordForgeObservation: async () => result },
        },
      } as unknown as FleetCliRuntime;

      const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], runtime);

      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toEqual(result);
    }
  });

  it('exits 1 with a fixed reason and no path for an unreadable store', async () => {
    const forge = fakeForge([
      { number: 7, state: 'open', headSha: OPEN_HEAD, mergedAtIso: null, closedAtIso: null },
    ]);
    const useCase = new RecordForgeObservationUseCase({
      forgeRead: forge.port,
      observations: {
        saveObservation: async () => {
          throw new Error(`the store at ${stateDir}/forge-observations.json cannot be read`);
        },
        findObservation: async () => null,
        listObservations: async () => [],
      },
      mergeRecords: new MergeRecordRepositoryAdapter({ stateDir }),
      lanePlans: new LanePlanRepositoryAdapter({ stateDir }),
      ownerItems: fakeOwnerItems().port,
      profiles: fakeProfiles(),
      isProxy: (_value: unknown) => false,
      nowIso: () => AT,
    });
    const runtime = { execution: { recordForgeObservation: useCase } } as unknown as FleetCliRuntime;

    const { code, stdout, stderr } = await run(['forge', 'sync', '--project', PROJECT], runtime);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ outcome: 'unavailable', reason: 'observation-store-unreadable' });
    // The fixed reason names no path and no store content.
    expect(stdout).not.toContain(stateDir);
    expect(stderr).not.toContain(stateDir);
  });

  it('answers forge-sync-not-configured when the runtime has no use case', async () => {
    const runtime = { execution: {} } as unknown as FleetCliRuntime;

    const { code, stdout } = await run(['forge', 'sync', '--project', PROJECT], runtime);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ outcome: 'unavailable', reason: 'forge-sync-not-configured' });
  });

  it('the handler refuses a reserved key and a value that is not text', async () => {
    const calls: unknown[] = [];
    const runtime = {
      execution: {
        recordForgeObservation: {
          recordForgeObservation: async (request: unknown) => {
            calls.push(request);
            return { outcome: 'recorded', observations: [] };
          },
        },
      },
    } as unknown as FleetCliRuntime;
    const handler = forgeCommands['sync'];

    const payloads: readonly unknown[] = [
      // The reserved names are own keys of the parsed record, so the handler sees them.
      JSON.parse('{"__proto__":"x"}'),
      JSON.parse('{"constructor":"x"}'),
      JSON.parse('{"prototype":"x"}'),
      { project: [] },
      { project: { 0: 'a', length: 1 } },
      { project: null },
      { project: 7 },
      { project: true },
      { unknown: 'x' },
    ];
    for (const payload of payloads) {
      await expect(handler(payload as Payload, runtime)).rejects.toThrow(CliUsageError);
    }
    expect(calls).toEqual([]);
  });

  it('the help lists the forge sync command', async () => {
    const stdout: string[] = [];
    const code = await runCli(['--help'], { stdout: (text) => stdout.push(text), stderr: () => {} });

    expect(code).toBe(0);
    expect(stdout.join('')).toContain('forge sync [--project <id>] [--pr <owner/repo>#<n>]');
  });
});
