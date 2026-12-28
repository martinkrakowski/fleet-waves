/**
 * Tests for the forge observation sync, over the real in-memory stores and the
 * real owner-item rules; only the forge and the profiles are stand-ins.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { OwnerItemRepositoryAdapter, RecordOwnerItemUseCase, ResolveOwnerItemUseCase } from '@fleet/operator-coordination';

import { ForgeObservationRepositoryAdapter } from '../../../infrastructure/adapters/ForgeObservationRepositoryAdapter.adapter.js';
import { LanePlanRepositoryAdapter } from '../../../infrastructure/adapters/LanePlanRepositoryAdapter.adapter.js';
import { MergeRecordRepositoryAdapter } from '../../../infrastructure/adapters/MergeRecordRepositoryAdapter.adapter.js';
import { OwnerItemsWriteAdapter } from '../../../infrastructure/adapters/OwnerItemsWriteAdapter.adapter.js';
import type { ForgeListedPullRequest, ListPullRequestsResult, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import type { ObservePullRequestItemRequest } from '../../ports/out/OwnerItemsWritePort.out-port.js';
import type { ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import { RecordForgeObservationUseCase, type RecordForgeObservationDependencies } from '../RecordForgeObservationUseCase.use-case.js';

const PROJECT = 'project-a';
const REPO = 'example-org/repository-a';
const CREATED = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-20T10:00:00.000Z';
const T2 = '2026-12-20T10:00:01.000Z';
const T3 = '2026-12-20T10:00:02.000Z';
const MERGED_AT = '2026-12-19T09:00:00.000Z';

type State = 'open' | 'closed' | 'merged';

function pull(number: number, state: State, headSha = 'a'.repeat(40)): ForgeListedPullRequest {
  return {
    number,
    state,
    headSha,
    headRef: `feature-${number}`,
    baseRef: 'main',
    title: `change ${number}`,
    mergedAtIso: state === 'merged' ? MERGED_AT : null,
    closedAtIso: state === 'closed' ? MERGED_AT : null,
    ciState: 'passed',
  };
}

function profile(projectId = PROJECT, repository = REPO, status: 'active' | 'retired' = 'active'): ProjectProfileView {
  return { projectId, status, repository, clones: {}, gateProcedures: [], revision: 1 };
}

/** A forge with one listing and, by number, the pull requests outside it. */
function forge(listed: readonly ForgeListedPullRequest[] | 'unavailable', byNumber: readonly ForgeListedPullRequest[] = []) {
  const listings: unknown[] = [];
  const reads: number[] = [];
  return {
    listings,
    reads,
    port: {
      listPullRequests: async (request: unknown): Promise<ListPullRequestsResult> => {
        listings.push(request);
        return listed === 'unavailable'
          ? { outcome: 'unavailable', reason: 'timed-out' }
          : { outcome: 'listed', pullRequests: listed };
      },
      readPullRequest: async (request: { readonly ref: unknown }): Promise<ReadPullRequestResult> => {
        const { number } = request.ref as { readonly number: number };
        reads.push(number);
        const found = byNumber.find((entry) => entry.number === number);
        if (found === undefined) return { outcome: 'not-found' };
        return {
          outcome: 'found',
          pullRequest: { ...found, mergeState: 'unknown', isCrossRepository: false, headRepositoryOwner: 'example-org', mergeCommitSha: null },
        };
      },
    },
  };
}

/** One installation: its stores live in memory and outlast the syncs that share them. */
function installation() {
  const observations = new ForgeObservationRepositoryAdapter();
  const mergeRecords = new MergeRecordRepositoryAdapter();
  const links = new LanePlanRepositoryAdapter();
  const itemRepo = new OwnerItemRepositoryAdapter();
  const clock = { nowIso: () => CREATED };
  const recordItem = new RecordOwnerItemUseCase({ itemRepo, clock, ids: { newItemId: () => 'item-1' } });
  const resolveItem = new ResolveOwnerItemUseCase({
    itemRepo,
    clock,
    ownerQuestionRepo: { get: async () => null } as never,
  });
  const ownerItems = new OwnerItemsWriteAdapter({ resolveOwnerItem: (request, actor) => resolveItem.resolveOwnerItem(request, actor) });
  const sync = (forgeRead: RecordForgeObservationDependencies['forgeRead'], nowIso: string, more: Partial<RecordForgeObservationDependencies> = {}) =>
    new RecordForgeObservationUseCase({
      forgeRead,
      observations,
      mergeRecords,
      links,
      ownerItems,
      profiles: { readProjectProfile: async (id) => (id === PROJECT ? profile() : null), listActiveProfiles: async () => [profile()] },
      isProxy: types.isProxy,
      nowIso: () => nowIso,
      ...more,
    });
  return {
    observations,
    mergeRecords,
    ownerItems,
    sync,
    /** Somebody waits for the owner to merge pull request `number`. */
    waitForMerge: async (number: number) => {
      const recorded = await recordItem.recordOwnerItem(
        { projectId: PROJECT, kind: 'merge', subject: null, refs: [{ kind: 'pr', repository: REPO, number }], blocks: [] },
        'example-actor',
      );
      expect(recorded.outcome).toBe('recorded');
    },
    item: async () => (await itemRepo.get('item-1'))?.item ?? null,
    link: (number: number) =>
      links.savePullRequestLink({ version: 1, repository: REPO, number, projectId: PROJECT, planId: 'plan-1', laneId: `lane-${number}`, source: 'cli', linkedAtIso: CREATED }),
  };
}

const report = (more: object = {}) => ({
  projectId: PROJECT, repository: REPO, pullRequests: 1, mergeRecords: 0, ownerItems: 0, problems: [], ...more,
});

describe('RecordForgeObservationUseCase', () => {
  it('throws when the use case is not wired', async () => {
    await expect(new RecordForgeObservationUseCase().execute({})).rejects.toThrow('Not implemented: RecordForgeObservationUseCase');
  });

  it('refuses an invalid request without reading or writing, and accepts a valid one', async () => {
    const home = installation();
    const source = forge([pull(1, 'open')]);
    const useCase = home.sync(source.port, T1);
    let getterRuns = 0;
    const getter = Object.defineProperty({}, 'projectId', {
      enumerable: true,
      get: () => {
        getterRuns += 1;
        throw new Error('the getter must not run');
      },
    });
    const invalid: readonly unknown[] = [
      null, undefined, 5, 'project-a', [], [PROJECT], new Array(3), getter, new Proxy({ projectId: PROJECT }, {}),
      { projectId: 5 }, { projectId: 'not a project' }, { projectId: null }, { projectId: [PROJECT] }, { extra: 1 },
      JSON.parse('{"__proto__":{}}'), JSON.parse('{"constructor":1}'), JSON.parse('{"prototype":1}'),
      { mergedSinceIso: 'yesterday' }, { mergedSinceIso: 5 },
      { pr: null }, { pr: { repository: REPO } }, { pr: { repository: REPO, number: '1' } }, { pr: { repository: REPO, number: 0 } },
      { pr: { repository: 'repository-a', number: 1 } }, { pr: { repository: REPO, number: 1, extra: 1 } },
      { pr: { 0: 'a', length: 2 ** 32 } }, { pr: new Proxy({ repository: REPO, number: 1 }, {}) },
      { projectId: 'x'.repeat(100_000) },
    ];
    for (const request of invalid) {
      expect(await useCase.execute(request)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(getterRuns).toBe(0);
    expect(source.listings).toEqual([]);
    expect(await home.observations.listObservations()).toEqual([]);

    expect(await useCase.execute({ projectId: PROJECT, mergedSinceIso: CREATED })).toEqual({ outcome: 'recorded', repositories: [report()] });
    expect(source.listings).toEqual([{ repository: { owner: 'example-org', repo: 'repository-a' }, mergedSince: CREATED }]);
  });

  it('refuses a throwing or invalid clock, unreadable profiles or links, and an unknown or retired project before reading the forge', async () => {
    const source = forge([]);
    const broken = async () => Promise.reject(new Error('unreadable'));
    const cases: readonly (readonly [string, Partial<RecordForgeObservationDependencies>, object])[] = [
      ['invalid-clock', { nowIso: () => { throw new Error('no clock'); } }, {}],
      ['invalid-clock', { nowIso: () => 'now' }, {}],
      ['profiles-unreadable', { profiles: { readProjectProfile: async () => null } }, {}],
      ['profiles-unreadable', { profiles: { readProjectProfile: broken, listActiveProfiles: broken } }, {}],
      ['profiles-unreadable', { profiles: { readProjectProfile: broken } }, { projectId: PROJECT }],
      ['project-not-active', {}, { projectId: 'project-z' }],
      ['project-not-active', { profiles: { readProjectProfile: async () => profile(PROJECT, REPO, 'retired') } }, { projectId: PROJECT }],
      ['links-unreadable', { links: { listPullRequestLinks: broken } }, {}],
      ['repository-not-registered', {}, { pr: { repository: 'example-org/other', number: 1 } }],
      [
        'repository-ambiguous',
        { profiles: { readProjectProfile: async () => null, listActiveProfiles: async () => [profile(), profile('project-b')] } },
        { pr: { repository: REPO, number: 1 } },
      ],
    ];
    for (const [reason, more, request] of cases) {
      const home = installation();
      expect(await home.sync(source.port, T1, more).execute(request)).toEqual({ outcome: 'refused', reason });
      expect(await home.observations.listObservations()).toEqual([]);
    }
    expect(source.listings).toEqual([]);
    expect(source.reads).toEqual([]);
  });

  it('saves one observation, records each merge once and lists from the start of the merge window', async () => {
    const home = installation();
    const source = forge([pull(1, 'open'), pull(2, 'merged'), pull(3, 'closed')]);
    expect(await home.sync(source.port, T1).execute({})).toEqual({ outcome: 'recorded', repositories: [report({ pullRequests: 3, mergeRecords: 1 })] });
    expect(source.listings).toEqual([expect.objectContaining({ mergedSince: '2026-12-06T10:00:00.000Z' })]);
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored).toMatchObject({ readAtIso: T1, outcome: 'read' });
    expect(stored?.pullRequests.map(({ number, state }) => [number, state])).toEqual([[1, 'open'], [2, 'merged'], [3, 'closed']]);
    expect(await home.mergeRecords.listMergeRecords()).toEqual([
      expect.objectContaining({ repository: REPO, number: 2, mergedAtIso: MERGED_AT, firstSeenAtIso: T1, source: 'forge-observation', merger: 'unknown' }),
    ]);
    // A closed pull request nobody waits for creates no owner item.
    expect(await home.item()).toBeNull();

    expect(await home.sync(source.port, T2).execute({})).toEqual({ outcome: 'recorded', repositories: [report({ pullRequests: 3 })] });
    expect(await home.mergeRecords.findMergeRecord(REPO, 2)).toMatchObject({ firstSeenAtIso: T1 });
  });

  it('reads a linked pull request outside the listing by number until its merge is recorded', async () => {
    const home = installation();
    await home.link(1);
    await home.link(7);
    await home.link(8);
    const source = forge([pull(1, 'open')], [pull(7, 'merged')]);
    expect(await home.sync(source.port, T1).execute({})).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ pullRequests: 2, mergeRecords: 1, problems: ['pull-request-not-found'] })],
    });
    expect(source.reads).toEqual([8, 7]);
    await home.sync(source.port, T2).execute({});
    expect(source.reads).toEqual([8, 7, 8]);
  });

  it('stores an unreadable forge as unavailable and records no merge from a partial read', async () => {
    const failingRead = { ...forge([pull(2, 'merged')]).port, readPullRequest: async () => ({ outcome: 'unavailable' as const, reason: 'forge-failed' }) };
    const throwing = { ...failingRead, listPullRequests: async () => Promise.reject(new Error('/a/path')) };
    const withoutListing = { readPullRequest: failingRead.readPullRequest };
    for (const port of [forge('unavailable').port, failingRead, throwing, withoutListing, forge([pull(2, 'merged', 'not a commit')], [pull(7, 'merged')]).port]) {
      const home = installation();
      await home.link(7);
      const result = await home.sync(port, T1).execute({});
      expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ mergeRecords: 0, problems: ['forge-read-unavailable'] }] });
      expect(JSON.stringify(result)).not.toContain('/a/path');
      expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ outcome: 'unavailable', pullRequests: [] });
      expect(await home.mergeRecords.listMergeRecords()).toEqual([]);
    }
  });

  it('writes no merge and no owner item when the observation is not saved', async () => {
    const source = forge([pull(2, 'merged'), pull(3, 'closed')]);
    const outcomes = [
      ['observation-refused', async () => ({ outcome: 'refused' as const, code: 'read-only' as const })],
      ['observation-conflict', async () => ({ outcome: 'conflict' as const, currentReadAtIso: T2 })],
      ['observation-not-saved', async () => Promise.reject(new Error('/a/path'))],
    ] as const;
    for (const [problem, saveObservation] of outcomes) {
      const home = installation();
      await home.waitForMerge(3);
      const result = await home.sync(source.port, T1, { observations: { saveObservation, findObservation: async () => null } }).execute({});
      expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ mergeRecords: 0, ownerItems: 0, problems: [problem] }] });
      expect(await home.mergeRecords.listMergeRecords()).toEqual([]);
      expect(await home.item()).toMatchObject({ state: 'open' });
    }
  });

  it('keeps the first merge record and reports a later sighting that differs', async () => {
    const home = installation();
    await home.sync(forge([pull(2, 'merged')]).port, T1).execute({});
    const result = await home.sync(forge([pull(2, 'merged', 'b'.repeat(40))]).port, T2).execute({});
    expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ mergeRecords: 0, problems: ['merge-record-conflict'] }] });
    expect(await home.mergeRecords.findMergeRecord(REPO, 2)).toMatchObject({ headSha: 'a'.repeat(40) });
  });

  it('closes the merge item of a closed pull request and reopens it when the pull request is open again', async () => {
    const home = installation();
    await home.waitForMerge(3);
    expect(await home.sync(forge([pull(3, 'closed')]).port, T1).execute({})).toEqual({ outcome: 'recorded', repositories: [report({ ownerItems: 1 })] });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'pr-closed', observedAtIso: T1 } });
    await home.sync(forge([pull(3, 'open')]).port, T2).execute({});
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });
  });

  it('reports an owner item that could not be updated and keeps the observation', async () => {
    const refusing = async () => ({ outcome: 'refused' as const, code: 'unreadable' as const, reason: 'x' });
    for (const ownerItems of [{ observePullRequest: refusing }, { observePullRequest: async () => Promise.reject(new Error('x')) }, {}]) {
      const home = installation();
      const result = await home.sync(forge([pull(3, 'closed')]).port, T1, { ownerItems }).execute({});
      expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ problems: ['owner-item-not-updated'] }] });
      expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ outcome: 'read' });
    }
  });

  it('reads only the named pull request and leaves the repository observation as it was', async () => {
    const home = installation();
    await home.sync(forge([pull(1, 'open'), pull(2, 'open')]).port, T1).execute({});
    const source = forge([], [pull(2, 'merged')]);
    expect(await home.sync(source.port, T2).execute({ pr: { repository: REPO.toUpperCase(), number: 2 } })).toEqual({
      outcome: 'recorded',
      repositories: [report({ mergeRecords: 1 })],
    });
    expect(source.listings).toEqual([]);
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.readAtIso).toBe(T1);
    expect(stored?.pullRequests).toHaveLength(2);
    expect(await home.sync(source.port, T3).execute({ pr: { repository: REPO, number: 9 } })).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ problems: ['pull-request-not-found'] }],
    });
  });

  /** A sync that saw pull request 3 closed at T1 and stops after its save, before its owner-item update. */
  async function overtakenSync(home: ReturnType<typeof installation>, request: object = {}) {
    let resume = (): void => undefined;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    let reached = (): void => undefined;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    let first = true;
    const observePullRequest = async (update: ObservePullRequestItemRequest) => {
      if (first) {
        first = false;
        reached();
        await resumed;
      }
      return home.ownerItems.observePullRequest(update);
    };
    const closed = pull(3, 'closed');
    const result = home.sync(forge([closed], [closed]).port, T1, { ownerItems: { observePullRequest } }).execute(request);
    await paused;
    return { resume, result };
  }

  it('ends on the newest observation when a newer sync ran between the save and the owner-item update', async () => {
    for (const request of [{}, { pr: { repository: REPO, number: 3 } }]) {
      const home = installation();
      await home.waitForMerge(3);
      const stale = await overtakenSync(home, request);
      expect(await home.sync(forge([pull(3, 'open')]).port, T2).execute({})).toMatchObject({ outcome: 'recorded' });
      stale.resume();
      expect(await stale.result).toMatchObject({ outcome: 'recorded', repositories: [{ ownerItems: 2 }] });
      const item = await home.item();
      expect(item).toMatchObject({ state: 'open', resolution: null });
      expect(item?.history.map(({ event, atIso }) => [event, atIso])).toEqual([['opened', CREATED], ['closed', T1], ['reopened', T2]]);
    }
  });

  it('leaves no open owner item behind when the newer sync recorded the merge', async () => {
    for (const waiting of [true, false]) {
      const home = installation();
      if (waiting) await home.waitForMerge(3);
      const stale = await overtakenSync(home);
      expect(await home.sync(forge([pull(3, 'merged')]).port, T2).execute({})).toMatchObject({ outcome: 'recorded', repositories: [{ mergeRecords: 1 }] });
      stale.resume();
      expect(await stale.result).toMatchObject({ outcome: 'recorded' });
      expect((await home.item())?.state ?? 'none').toBe(waiting ? 'closed' : 'none');
      expect(await home.mergeRecords.findMergeRecord(REPO, 3)).toMatchObject({ mergedAtIso: MERGED_AT });
    }
  });

  it('refuses the slow answer of a sync that started before the stored one', async () => {
    const home = installation();
    await home.waitForMerge(3);
    await home.sync(forge([pull(3, 'open')]).port, T2).execute({});
    const result = await home.sync(forge([pull(3, 'closed')]).port, T1).execute({});
    expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ problems: ['observation-conflict'] }] });
    expect(await home.item()).toMatchObject({ state: 'open' });
  });

  it('says so after a bounded number of tries when every look finds a newer observation', async () => {
    const home = installation();
    const updates: string[] = [];
    let looks = 0;
    const result = await home.sync(forge([pull(3, 'closed')]).port, T1, {
      observations: {
        saveObservation: (request) => home.observations.saveObservation(request),
        findObservation: async () => {
          looks += 1;
          const readAtIso = new Date(Date.parse(T1) + looks).toISOString();
          return { schemaVersion: 1, projectId: PROJECT, repository: REPO, readAtIso, outcome: 'read', pullRequests: [pull(3, 'open'), pull(4, 'open')] };
        },
      },
      ownerItems: { observePullRequest: async ({ number, state }) => { updates.push(`${number} ${state}`); return { outcome: 'unchanged' }; } },
    }).execute({});
    expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ problems: ['observation-superseded'] }] });
    expect(updates).toEqual(['3 closed', '3 open', '3 open', '3 open']);
  });
});
