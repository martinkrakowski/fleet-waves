/**
 * Tests for the forge observation sync, over the real in-memory stores and the
 * real owner-item rules; only the forge and the profiles are stand-ins.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { ListOwnerItemsUseCase, OwnerItemRepositoryAdapter, RecordOwnerItemUseCase, ResolveOwnerItemUseCase } from '@fleet/operator-coordination';

import { ForgeObservationRepositoryAdapter } from '../../../infrastructure/adapters/ForgeObservationRepositoryAdapter.adapter.js';
import type { MergeRecordRecord } from '../../../domain/entities/MergeRecord.js';
import { LanePlanRepositoryAdapter } from '../../../infrastructure/adapters/LanePlanRepositoryAdapter.adapter.js';
import { MergeRecordRepositoryAdapter } from '../../../infrastructure/adapters/MergeRecordRepositoryAdapter.adapter.js';
import { OwnerItemsReadAdapter } from '../../../infrastructure/adapters/OwnerItemsReadAdapter.adapter.js';
import { OwnerItemsWriteAdapter } from '../../../infrastructure/adapters/OwnerItemsWriteAdapter.adapter.js';
import type {
  ForgeListedPullRequest,
  ListMergedPullRequestsSinceRequest,
  ListMergedPullRequestsSinceResult,
  ListPullRequestsResult,
  MergedPullRequestSinceSummary,
  MergedPullRequestUnavailableReason,
  ReadPullRequestResult,
} from '../../ports/out/ForgeReadPort.out-port.js';
import type { MergeRecordSaveOutcome } from '../../ports/out/MergeRecordRepositoryPort.out-port.js';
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

/** True when the merged-since answer is a list of merges rather than an unavailable outcome. */
function isMergedSinceListed(answer: unknown): answer is readonly MergedPullRequestSinceSummary[] {
  return Array.isArray(answer);
}

/** A forge that gives one listing answer per call, in order, and refuses a call beyond them. */
function forgeAnswering(
  answers: readonly (readonly ForgeListedPullRequest[] | MergedPullRequestUnavailableReason)[],
  byNumber: readonly ForgeListedPullRequest[] = [],
  mergedSince:
    | readonly MergedPullRequestSinceSummary[]
    | { readonly outcome: 'unavailable'; readonly reason: 'timed-out' | 'partial-pull-requests' }
    | 'throws'
    | undefined = undefined,
) {
  const starts: string[] = [];
  const mergedSinceRequests: ListMergedPullRequestsSinceRequest[] = [];
  const { port, reads } = forge([], byNumber);
  const listPullRequests = async ({ mergedSince: since }: { readonly mergedSince: string }): Promise<ListPullRequestsResult> => {
    const answer = answers[starts.length];
    starts.push(since);
    if (answer === undefined) throw new Error('more listings than answers');
    return typeof answer === 'string' ? { outcome: 'unavailable', reason: answer } : { outcome: 'listed', pullRequests: answer };
  };
  const portWithMergedSince = {
    ...port,
    listMergedPullRequestsSince: async (request: ListMergedPullRequestsSinceRequest): Promise<ListMergedPullRequestsSinceResult> => {
      mergedSinceRequests.push(request);
      const answer = mergedSince;
      if (answer === 'throws') throw new Error('the merges of the window could not be read');
      if (answer === undefined) throw new Error('no answer for the merged-since read');
      if (isMergedSinceListed(answer)) return { outcome: 'listed', pullRequests: answer };
      return answer;
    },
  };
  return { starts, reads, mergedSinceRequests, port: { ...portWithMergedSince, listPullRequests } };
}

/** One installation: its stores live in memory and outlast the syncs that share them. */
function installation() {
  const observations = new ForgeObservationRepositoryAdapter();
  const mergeRecords = new MergeRecordRepositoryAdapter();
  const links = new LanePlanRepositoryAdapter();
  const itemRepo = new OwnerItemRepositoryAdapter();
  let itemCount = 0;
  // Each item is created a moment after the one before, so their age has an order.
  const clock = { nowIso: () => new Date(Date.parse(CREATED) + itemCount).toISOString() };
  const recordItem = new RecordOwnerItemUseCase({ itemRepo, clock, ids: { newItemId: () => `item-${(itemCount += 1)}` } });
  const resolveItem = new ResolveOwnerItemUseCase({
    itemRepo,
    clock,
    ownerQuestionRepo: { get: async () => null } as never,
  });
  const ownerItems = new OwnerItemsWriteAdapter({ resolveOwnerItem: (request, actor) => resolveItem.resolveOwnerItem(request, actor) });
  const listItems = new ListOwnerItemsUseCase({ itemRepo });
  const ownerItemsRead = new OwnerItemsReadAdapter({ listOwnerItems: (request) => listItems.listOwnerItems(request) }, () => CREATED, { isProxy: types.isProxy });
  const sync = (forgeRead: RecordForgeObservationDependencies['forgeRead'], nowIso: string, more: Partial<RecordForgeObservationDependencies> = {}) =>
    new RecordForgeObservationUseCase({
      forgeRead,
      observations,
      mergeRecords,
      links,
      ownerItems,
      ownerItemsRead,
      workOrders: { listWorkOrdersByProject: async () => [] },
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
    /** Somebody waits for the owner to merge pull request `number`; the item id is returned. */
    waitForMerge: async (number: number, repository = REPO) => {
      const recorded = await recordItem.recordOwnerItem(
        { projectId: PROJECT, kind: 'merge', subject: null, refs: [{ kind: 'pr', repository, number }], blocks: [] },
        'example-actor',
      );
      expect(recorded.outcome).toBe('recorded');
      return `item-${itemCount}`;
    },
    item: async (id = 'item-1') => (await itemRepo.get(id))?.item ?? null,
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
      null, undefined, 5, 'project-a', [], [PROJECT], new Array(3), Object.assign([PROJECT], { length: 2 }), getter, new Proxy({ projectId: PROJECT }, {}),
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
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2, mergeRecords: 1 })],
    });
    expect(source.reads).toEqual([8, 7]);
    expect(await home.sync(source.port, T2).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report()],
    });
    expect(source.reads).toEqual([8, 7, 8]);
  });

  it('reads the pull request of an open merge item outside the listing, also when its merge is already recorded', async () => {
    const home = installation();
    await home.link(7);
    const source = forge([pull(1, 'open')], [pull(7, 'merged'), pull(8, 'closed')]);
    // The merge of 7 is recorded before anybody waits for it, so its link alone reads it no more.
    await home.sync(source.port, T1).execute({});
    expect(source.reads).toEqual([7]);
    const merged = await home.waitForMerge(7);
    const closed = await home.waitForMerge(8);

    expect(await home.sync(source.port, T2).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 3, ownerItems: 2 })],
    });
    expect(await home.item(merged)).toMatchObject({ state: 'closed', resolution: { kind: 'merged' } });
    expect(await home.item(closed)).toMatchObject({ state: 'closed', resolution: { kind: 'pr-closed' } });

    // A merge is final; a pull request closed without one may reopen, so only that one is read again.
    source.reads.length = 0;
    await home.sync(source.port, T3).execute({});
    expect(source.reads).toEqual([8]);
  });

  it('records the listing and reports the problem when the merge items cannot be read', async () => {
    for (const readAwaitedMerges of [
      async () => ({ outcome: 'not-read' as const, reason: 'unavailable' as const }),
      async () => Promise.reject(new Error('/a/path')),
    ]) {
      const home = installation();
      const id = await home.waitForMerge(1);
      const result = await home.sync(forge([pull(1, 'closed')]).port, T1, { ownerItemsRead: { readAwaitedMerges } }).execute({});
      expect(result).toEqual({
        outcome: 'unavailable',
        reason: 'sync-incomplete',
        repositories: [report({ ownerItems: 1, problems: ['owner-items-not-read'] })],
      });
      expect(await home.item(id)).toMatchObject({ state: 'closed' });
    }
  });

  it('settles every other merge item when one pull request cannot be read, and nothing from an unavailable listing', async () => {
    const home = installation();
    const ids = [await home.waitForMerge(4), await home.waitForMerge(5), await home.waitForMerge(6)];
    const source = forge('unavailable', [pull(4, 'closed'), pull(6, 'merged')]).port;
    const readPullRequest: typeof source.readPullRequest = async (request) =>
      (request.ref as { number?: number }).number === 5 ? { outcome: 'unavailable', reason: 'timed-out' } : source.readPullRequest(request);
    expect(await home.sync({ ...source, readPullRequest }, T1).execute({})).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 2, mergeRecords: 1, ownerItems: 2, problems: ['forge-read-unavailable', 'awaited-pull-request-not-read'] }],
    });
    expect(await Promise.all(ids.map(async (id) => (await home.item(id))?.state))).toEqual(['closed', 'open', 'closed']);
    expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ outcome: 'unavailable', pullRequests: [] });
  });

  it('settles the 200 oldest of 201 merge items, reports the rest, and settles it next time', async () => {
    const home = installation();
    const numbers = Array.from({ length: 201 }, (_, index) => index + 1);
    for (const number of numbers) await home.waitForMerge(number);
    const source = forge([], numbers.map((number) => pull(number, 'closed')));
    expect(await home.sync(source.port, T1).execute({})).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 200, ownerItems: 200, problems: ['awaited-pull-requests-left'] }],
    });
    expect(await home.item('item-200')).toMatchObject({ state: 'closed' });
    expect(await home.item('item-201')).toMatchObject({ state: 'open' });
    await home.sync(forge([], [pull(201, 'closed')]).port, T2).execute({});
    expect(await home.item('item-201')).toMatchObject({ state: 'closed' });

    // An item that costs no read comes first, so the 200 reads reach the second page.
    const paged = installation();
    await paged.waitForMerge(1, 'example-org/third');
    for (const number of numbers.slice(1)) await paged.waitForMerge(number);
    await paged.sync(source.port, T1).execute({});
    expect(await paged.item('item-201')).toMatchObject({ state: 'closed' });
  });

  it('reads an item of another repository only when a stored work order of the same project names it', async () => {
    const other = 'example-org/current-name';
    const order = (projectId: string, repository: string) => ({ projectId, repository }) as never;
    const cases: readonly (readonly [() => Promise<readonly never[]>, string | null])[] = [
      [async () => [order(PROJECT, `git@github.com:${other}.git`)], null],
      [async () => [order('project-b', other), order(PROJECT, 'example-org/third')], 'awaited-repository-unknown'],
      [async () => [order(PROJECT, `https://user:word@github.com/${other}`), order(PROJECT, `https://forge.example/${other}`)], 'awaited-repository-unknown'],
      [async () => Promise.reject(new Error('/a/path')), 'work-orders-not-read'],
    ];
    for (const [listWorkOrdersByProject, problem] of cases) {
      const home = installation();
      const id = await home.waitForMerge(7, other);
      const source = forge([], [pull(7, 'closed')]);
      const result = await home.sync(source.port, T1, { workOrders: { listWorkOrdersByProject } }).execute({});
      expect(result).toMatchObject({
        repositories: [{ repository: REPO, problems: [] }, { repository: other, problems: problem === null ? [] : [problem] }],
      });
      expect(source.reads).toEqual(problem === null ? [7] : []);
      expect(await home.item(id)).toMatchObject({ state: problem === null ? 'closed' : 'open' });
    }
  });

  it('lists the repository of a clone or ssh address and refuses any other text without repeating it', async () => {
    const listWith = async (repository: string) => {
      const source = forge([pull(1, 'open')]);
      const profiles = { readProjectProfile: async () => null, listActiveProfiles: async () => [profile(PROJECT, repository)] };
      return { result: await installation().sync(source.port, T1, { profiles }).execute({}), listings: source.listings };
    };
    for (const address of [`https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `git@github.com:${REPO}.git`]) {
      const { result, listings } = await listWith(address);
      expect(result).toEqual({ outcome: 'recorded', repositories: [report()] });
      expect(listings).toMatchObject([{ repository: { owner: 'example-org', repo: 'repository-a' } }]);
    }
    for (const address of [`https://forge.example/${REPO}.git`, `https://user:word@github.com/${REPO}`, `${REPO}/../x`, `${REPO}?a=b`, '/srv/clones/a', `${REPO}\n--flag`, '']) {
      const { result, listings } = await listWith(address);
      expect(result).toEqual({
        outcome: 'unavailable',
        reason: 'sync-incomplete',
        repositories: [report({ repository: 'not-readable', pullRequests: 0, problems: ['repository-not-readable'] })],
      });
      expect(listings).toEqual([]);
    }
  });

  it('keeps explicit --pr not-found as unavailable while bare sync tolerates missing linked PRs', async () => {
    const bare = installation();
    await bare.link(3);
    await bare.link(5);
    const source = forge([pull(1, 'open')]);
    expect(await bare.sync(source.port, T1).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report()],
    });
    expect(source.reads).toEqual([5, 3]);

    const explicit = installation();
    expect(await explicit.sync(source.port, T1).execute({ pr: { repository: REPO, number: 9 } })).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ pullRequests: 0, problems: ['pull-request-not-found'] })],
    });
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

  it('sends merged pull requests to owner items only when saveMergeRecord succeeds', async () => {
    const record = {
      schemaVersion: 1 as const, repository: REPO, number: 2, headSha: 'a'.repeat(40), mergedAtIso: MERGED_AT,
      firstSeenAtIso: T1, source: 'forge-observation' as const, merger: 'unknown' as const,
    };
    const cases: readonly (readonly [string, MergeRecordSaveOutcome | Error, boolean, readonly string[]])[] = [
      ['created', { outcome: 'created', record }, true, []],
      ['unchanged', { outcome: 'unchanged', record }, true, []],
      ['merger-upgraded', { outcome: 'merger-upgraded', record }, true, []],
      ['integrity-conflict', { outcome: 'integrity-conflict', record }, false, ['merge-record-conflict']],
      ['refused', { outcome: 'refused', code: 'invalid' }, false, ['merge-record-not-saved']],
      ['throw', new Error('boom'), false, ['merge-record-not-saved']],
    ];
    for (const [, outcome, updates, problems] of cases) {
      const home = installation();
      await home.waitForMerge(2);
      const sent: ObservePullRequestItemRequest[] = [];
      const ownerItems = {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          sent.push(request);
          return home.ownerItems.observePullRequest(request);
        },
      };
      const mergeRecords = {
        saveMergeRecord: async (): Promise<MergeRecordSaveOutcome> => {
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        listMergeRecords: () => home.mergeRecords.listMergeRecords(),
      };
      const result = await home.sync(forge([pull(2, 'merged')]).port, T1, { ownerItems, mergeRecords }).execute({});
      expect(result).toEqual({
        outcome: problems.length === 0 ? 'recorded' : 'unavailable',
        ...(problems.length === 0 ? {} : { reason: 'sync-incomplete' }),
        repositories: [report({
          mergeRecords: outcome instanceof Error ? 0 : outcome.outcome === 'created' ? 1 : 0,
          ownerItems: updates ? 1 : 0,
          problems: [...problems],
        })],
      });
      expect(sent.map(({ state, source }) => [state, source])).toEqual(updates ? [['merged', 'merge-record']] : []);
      const item = await home.item();
      expect(item?.state).toBe(updates ? 'closed' : 'open');
      expect(item?.resolution?.kind ?? null).toBe(updates ? 'merged' : null);
    }
  });

  it('leaves a final merge item alone for a later and for an older read, against the real installation', async () => {
    const closedFirst = installation();
    await closedFirst.waitForMerge(3);
    expect(await closedFirst.sync(forge([pull(3, 'closed')]).port, T1).execute({})).toMatchObject({
      outcome: 'recorded', repositories: [{ ownerItems: 1 }],
    });
    expect(await closedFirst.sync(forge([pull(3, 'merged')]).port, T2).execute({})).toEqual({
      outcome: 'recorded', repositories: [report({ mergeRecords: 1 })],
    });
    expect(await closedFirst.item()).toMatchObject({ state: 'closed', resolution: { kind: 'pr-closed', observedAtIso: T1 } });

    const mergedFirst = installation();
    await mergedFirst.waitForMerge(3);
    expect(await mergedFirst.sync(forge([pull(3, 'merged')]).port, T1).execute({})).toMatchObject({
      outcome: 'recorded', repositories: [{ mergeRecords: 1, ownerItems: 1 }],
    });
    expect(await mergedFirst.sync(forge([pull(3, 'closed')]).port, T2).execute({})).toEqual({
      outcome: 'recorded', repositories: [report()],
    });
    expect(await mergedFirst.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T1 } });

    const stale = installation();
    await stale.waitForMerge(3);
    const merged = forge([], [pull(3, 'merged')]);
    expect(await stale.sync(merged.port, T2).execute({ pr: { repository: REPO, number: 3 } })).toMatchObject({
      outcome: 'recorded', repositories: [{ mergeRecords: 1, ownerItems: 1 }],
    });
    const older = forge([], [pull(3, 'closed')]);
    expect(await stale.sync(older.port, T1).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded',
      repositories: [report()],
    });
    expect(await stale.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T2 } });
  });

  it('keeps a stored merged pull request when a later named read says open or closed', async () => {
    const home = installation();
    await home.waitForMerge(3);
    expect(await home.sync(forge([pull(3, 'merged')]).port, T1).execute({})).toMatchObject({
      outcome: 'recorded', repositories: [{ mergeRecords: 1, ownerItems: 1 }],
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.pullRequests).toEqual([expect.objectContaining({ number: 3, state: 'merged' })]);

    for (const state of ['open', 'closed'] as const) {
      const source = forge([], [pull(3, state)]);
      const result = await home.sync(source.port, T2).execute({ pr: { repository: REPO, number: 3 } });
      expect(result, state).toEqual({ outcome: 'recorded', repositories: [report()] });
      expect(source.reads).toEqual([3]);
    }
    // The stored merge stays exactly as it is, and the read reached nothing else.
    expect(await home.observations.findObservation(PROJECT, REPO)).toEqual(stored);
    expect(await home.mergeRecords.listMergeRecords()).toEqual([
      expect.objectContaining({ number: 3, mergedAtIso: MERGED_AT, firstSeenAtIso: T1 }),
    ]);
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T1 } });
  });

  it('leaves an unavailable observation in place and still applies the named read', async () => {
    const home = installation();
    await home.waitForMerge(3);
    expect(await home.sync(forge('unavailable').port, T1).execute({})).toMatchObject({
      outcome: 'unavailable', repositories: [{ problems: ['forge-read-unavailable', 'pull-request-not-found'] }],
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored).toMatchObject({ outcome: 'unavailable', readAtIso: T1, pullRequests: [] });

    const source = forge([], [pull(3, 'merged')]);
    expect(await home.sync(source.port, T2).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded', repositories: [report({ mergeRecords: 1, ownerItems: 1 })],
    });
    // The failed listing stays visible; the next full sync replaces it.
    expect(await home.observations.findObservation(PROJECT, REPO)).toEqual(stored);
    expect(await home.mergeRecords.findMergeRecord(REPO, 3)).toMatchObject({ mergedAtIso: MERGED_AT });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T2 } });

    const older = installation();
    await older.waitForMerge(3);
    await older.sync(forge('unavailable').port, T2).execute({});
    const olderStored = await older.observations.findObservation(PROJECT, REPO);
    expect(await older.sync(forge([], [pull(3, 'merged')]).port, T1).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ problems: ['observation-conflict'] })],
    });
    expect(await older.observations.findObservation(PROJECT, REPO)).toEqual(olderStored);
    expect(await older.mergeRecords.listMergeRecords()).toEqual([]);
    expect(await older.item()).toMatchObject({ state: 'open', resolution: null });
  });

  it.each([
    ['open', { mergeRecords: 1, ownerItems: 1 }],
    ['merged', { mergeRecords: 0, ownerItems: 0 }],
  ] as const)('keeps the merge a named read saw when a full sync stores %s before it is applied', async (state, counts) => {
    const home = installation();
    await home.waitForMerge(3);
    await home.sync(forge('unavailable').port, T1).execute({});
    let raced = false;
    const observations = {
      findObservation: async (projectId: string, repository: string) => {
        const found = await home.observations.findObservation(projectId, repository);
        if (!raced) {
          // The named read holds the failed listing; the full sync finishes before the read is applied.
          raced = true;
          await home.sync(forge([pull(3, state)]).port, T3).execute({});
        }
        return found;
      },
      saveObservation: (request: Parameters<typeof home.observations.saveObservation>[0]) =>
        home.observations.saveObservation(request),
    };
    const named = home.sync(forge([], [pull(3, 'merged')]).port, T2, { observations });
    expect(await named.execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded', repositories: [report(counts)],
    });
    expect(raced).toBe(true);
    expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ readAtIso: T3, outcome: 'read' });
    expect(await home.mergeRecords.listMergeRecords()).toEqual([
      expect.objectContaining({ number: 3, mergedAtIso: MERGED_AT }),
    ]);
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged' } });
  });

  it('applies the newer stored state after an older open read over an unavailable listing', async () => {
    const home = installation();
    await home.waitForMerge(3);
    await home.sync(forge('unavailable').port, T1).execute({});
    let raced = false;
    const ownerItems = {
      observePullRequest: async (request: ObservePullRequestItemRequest) => {
        if (!raced) {
          raced = true;
          // The full sync has stored its observation but has not reached the owner items yet.
          const notYet = { observePullRequest: async () => ({ outcome: 'unchanged' as const }) };
          await home.sync(forge([pull(3, 'merged')]).port, T3, { ownerItems: notYet }).execute({});
        }
        return home.ownerItems.observePullRequest(request);
      },
    };
    const named = home.sync(forge([], [pull(3, 'open')]).port, T2, { ownerItems });
    expect(await named.execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded', repositories: [report({ ownerItems: 1 })],
    });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T3 } });
  });

  it('stores the named read as the whole observation when nothing was stored', async () => {
    const home = installation();
    const source = forge([], [pull(3, 'open')]);
    expect(await home.sync(source.port, T1).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded', repositories: [report()],
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored).toMatchObject({ readAtIso: T1, outcome: 'read' });
    // The named read is the whole observation: it carries no title and no CI state.
    expect(stored?.pullRequests).toEqual([
      expect.objectContaining({ number: 3, state: 'open', title: null, ciState: 'unknown' }),
    ]);
    expect(source.listings).toEqual([]);
  });

  it('reads only the named pull request and keeps the other stored pull requests', async () => {
    const home = installation();
    await home.waitForMerge(1);
    expect(await home.sync(forge([pull(1, 'open'), pull(2, 'open')]).port, T1).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2 })],
    });
    const source = forge([], [pull(2, 'merged')]);
    const observed: number[] = [];
    const result = await home.sync(source.port, T2, {
      ownerItems: {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          observed.push(request.number);
          return home.ownerItems.observePullRequest(request);
        },
      },
    }).execute({ pr: { repository: REPO.toUpperCase(), number: 2 } });
    expect(result).toEqual({
      outcome: 'recorded',
      repositories: [report({ mergeRecords: 1 })],
    });
    expect(source.listings).toEqual([]);
    // Only the named pull request reaches the owner items; the stored list is not applied.
    expect(observed).toEqual([2]);
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.readAtIso).toBe(T2);
    // The stored pull request the named read did not see keeps its place and its values.
    expect(stored?.pullRequests).toHaveLength(2);
    expect(stored?.pullRequests[0]).toMatchObject({ number: 1, state: 'open', title: 'change 1', ciState: 'passed' });
    expect(stored?.pullRequests[1]).toMatchObject({ number: 2, state: 'merged', title: 'change 2', ciState: 'passed', mergedAtIso: MERGED_AT });
    expect(await home.item('item-1')).toMatchObject({ state: 'open', resolution: null });
    expect(await home.sync(source.port, T3).execute({ pr: { repository: REPO, number: 9 } })).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ problems: ['pull-request-not-found'] }],
    });
    expect((await home.observations.findObservation(PROJECT, REPO))?.readAtIso).toBe(T2);
  });

  it('appends a named pull request to the stored pull requests in order', async () => {
    const home = installation();
    expect(await home.sync(forge([pull(1, 'open'), pull(2, 'open')]).port, T1).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2 })],
    });
    expect(await home.sync(forge([], [pull(3, 'open')]).port, T2).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded',
      repositories: [report()],
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.readAtIso).toBe(T2);
    expect(stored?.pullRequests.map(({ number, state }) => [number, state])).toEqual([[1, 'open'], [2, 'open'], [3, 'open']]);
    // The appended entry is the named read itself: it carries no title and no CI state.
    expect(stored?.pullRequests[2]).toMatchObject({ title: null, ciState: 'unknown' });
  });

  it('clears the stored CI state when a named read sees a new head', async () => {
    const home = installation();
    await home.waitForMerge(7);
    await home.sync(forge([pull(7, 'open')]).port, T1).execute({});
    const moved = pull(7, 'open', 'b'.repeat(40));
    expect(await home.sync(forge([], [moved]).port, T2).execute({ pr: { repository: REPO, number: 7 } })).toMatchObject({
      outcome: 'recorded',
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.pullRequests).toEqual([
      expect.objectContaining({ number: 7, headSha: 'b'.repeat(40), title: 'change 7', ciState: 'unknown' }),
    ]);
  });

  it('keeps the stored observation and reports the conflict when a same-time named read differs', async () => {
    const home = installation();
    await home.waitForMerge(3);
    expect(await home.sync(forge([], [pull(2, 'open')]).port, T2).execute({
      pr: { repository: REPO, number: 2 },
    })).toEqual({ outcome: 'recorded', repositories: [report()] });
    const source = forge([], [pull(3, 'open')]);
    expect(await home.sync(source.port, T2).execute({ pr: { repository: REPO, number: 3 } })).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 1, mergeRecords: 0, ownerItems: 0, problems: ['observation-conflict'] }],
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.readAtIso).toBe(T2);
    expect(stored?.pullRequests.map(({ number }) => number)).toEqual([2]);
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });
  });

  it('keeps the stored observation and the item when a named read cannot be saved', async () => {
    const home = installation();
    await home.waitForMerge(3);
    await home.sync(forge([pull(3, 'open')]).port, T1).execute({});
    const stored = await home.observations.findObservation(PROJECT, REPO);
    const source = forge([], [pull(3, 'closed')]);
    const refusals: readonly (readonly [string, Partial<RecordForgeObservationDependencies>])[] = [
      [
        'observation-not-saved',
        {
          observations: {
            findObservation: async () => Promise.reject(new Error('unreadable')),
            saveObservation: (request) => home.observations.saveObservation(request),
          },
        },
      ],
      [
        'observation-refused',
        {
          observations: {
            findObservation: (projectId, repository) => home.observations.findObservation(projectId, repository),
            saveObservation: async () => ({ outcome: 'refused', code: 'read-only' }),
          },
        },
      ],
      [
        'observation-conflict',
        {
          observations: {
            findObservation: (projectId, repository) => home.observations.findObservation(projectId, repository),
            saveObservation: async () => ({ outcome: 'conflict', currentReadAtIso: T2 }),
          },
        },
      ],
      [
        'observation-not-saved',
        {
          observations: {
            findObservation: (projectId, repository) => home.observations.findObservation(projectId, repository),
            saveObservation: async () => Promise.reject(new Error('unreadable')),
          },
        },
      ],
    ];
    for (const [problem, more] of refusals) {
      const result = await home.sync(source.port, T2, more).execute({ pr: { repository: REPO, number: 3 } });
      expect(result, problem).toMatchObject({
        outcome: 'unavailable',
        repositories: [{ pullRequests: 1, mergeRecords: 0, ownerItems: 0, problems: [problem] }],
      });
      expect(await home.observations.findObservation(PROJECT, REPO), problem).toEqual(stored);
      expect(await home.item(), problem).toMatchObject({ state: 'open', resolution: null });
    }
    // A read that the observation cannot hold is refused before anything is written.
    const unreadable = await home.sync(forge([], [pull(3, 'closed', 'not a commit')]).port, T2).execute({
      pr: { repository: REPO, number: 3 },
    });
    expect(unreadable).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 1, mergeRecords: 0, ownerItems: 0, problems: ['forge-read-unavailable'] }],
    });
    expect(await home.observations.findObservation(PROJECT, REPO)).toEqual(stored);
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });
  });

  it('rejects a named read that fails ForgeObservation validation before folding or applying it', async () => {
    const invalidReads: readonly ForgeListedPullRequest[] = [
      pull(3, 'merged', 'not-a-sha'),
      { ...pull(3, 'merged'), mergedAtIso: 'not-a-date' },
    ];
    for (const failedListing of [false, true]) {
      for (const invalid of invalidReads) {
        const home = installation();
        await home.waitForMerge(3);
        if (failedListing) {
          expect(await home.sync(forge('unavailable').port, T1).execute({})).toMatchObject({
            outcome: 'unavailable', repositories: [{ problems: ['forge-read-unavailable', 'pull-request-not-found'] }],
          });
        }
        const stored = await home.observations.findObservation(PROJECT, REPO);
        const sent: ObservePullRequestItemRequest[] = [];
        const ownerItems = {
          observePullRequest: async (request: ObservePullRequestItemRequest) => {
            sent.push(request);
            return home.ownerItems.observePullRequest(request);
          },
        };
        const source = forge([], [invalid]);
        const result = await home.sync(source.port, T2, { ownerItems }).execute({ pr: { repository: REPO, number: 3 } });
        expect(result, `${failedListing} ${invalid.headSha} ${invalid.mergedAtIso}`).toEqual({
          outcome: 'unavailable',
          reason: 'sync-incomplete',
          repositories: [report({ problems: ['forge-read-unavailable'] })],
        });
        expect(source.reads).toEqual([3]);
        expect(await home.observations.findObservation(PROJECT, REPO), 'stored observation').toEqual(stored);
        expect(await home.mergeRecords.listMergeRecords(), 'merge records').toEqual([]);
        expect(sent, 'owner item calls').toEqual([]);
        expect(await home.item()).toMatchObject({ state: 'open', resolution: null });
      }
    }
  });

  /**
   * A sync that saw pull request 3 in `state` at `atIso` and stops after its save, before
   * its owner-item update.
   */
  async function overtakenSync(
    home: ReturnType<typeof installation>,
    request: object = {},
    state: State = 'closed',
    atIso: string = T1,
  ) {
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
    const seen = pull(3, state);
    const result = home.sync(forge([seen], [seen]).port, atIso, { ownerItems: { observePullRequest } }).execute(request);
    await paused;
    return { resume, result };
  }

  it('keeps a pull request open when a named sync lands during a full sync', async () => {
    const home = installation();
    await home.waitForMerge(3);
    const stale = await overtakenSync(home);
    const named = forge([], [pull(3, 'open')]);
    expect(await home.sync(named.port, T2).execute({ pr: { repository: REPO, number: 3 } })).toEqual({
      outcome: 'recorded',
      repositories: [report()],
    });
    expect(named.listings).toEqual([]);
    stale.resume();
    expect(await stale.result).toMatchObject({ outcome: 'recorded', repositories: [{ ownerItems: 2 }] });
    const item = await home.item();
    expect(item).toMatchObject({ state: 'open', resolution: null });
    expect(item?.history.map(({ event, atIso }) => [event, atIso])).toEqual([['opened', CREATED], ['closed', T1], ['reopened', T2]]);
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored?.readAtIso).toBe(T2);
    expect(stored?.pullRequests).toEqual([expect.objectContaining({ number: 3, state: 'open' })]);
  });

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

  it('closes the merge item on a newer stored merged state after an explicit open reopened it', async () => {
    const home = installation();
    await home.waitForMerge(3);
    const earlier = '2026-12-20T09:00:00.000Z';
    expect(await home.sync(forge([], [pull(3, 'closed')]).port, earlier).execute({ pr: { repository: REPO, number: 3 } })).toMatchObject({
      outcome: 'recorded', repositories: [{ ownerItems: 1 }],
    });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'pr-closed', observedAtIso: earlier } });

    // The explicit open saves its observation before it updates the owner item, so a newer
    // sync stores the merged state in between; the open then reads that newer state.
    const stale = await overtakenSync(home, { pr: { repository: REPO, number: 3 } }, 'open', T1);
    const failing = { observePullRequest: async () => Promise.reject(new Error('temporary')) };
    expect(await home.sync(forge([pull(3, 'merged')]).port, T2, { ownerItems: failing }).execute({})).toMatchObject({
      outcome: 'unavailable', repositories: [{ mergeRecords: 1, problems: ['owner-item-not-updated'] }],
    });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'pr-closed', observedAtIso: earlier } });

    stale.resume();
    expect(await stale.result).toEqual({ outcome: 'recorded', repositories: [report({ ownerItems: 2 })] });
    expect(await home.item()).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T2 } });
    expect((await home.item())?.history.map(({ event }) => event)).toEqual(['opened', 'closed', 'reopened', 'closed']);
  });

  it('does not close a merge item from a newer stored merged state when its merge record cannot be saved', async () => {
    const home = installation();
    await home.waitForMerge(3);
    const updates: ObservePullRequestItemRequest[] = [];
    const mergeRecords = {
      saveMergeRecord: async (): Promise<MergeRecordSaveOutcome> => ({ outcome: 'refused', code: 'invalid' }),
      listMergeRecords: () => home.mergeRecords.listMergeRecords(),
    };
    const result = await home.sync(forge([pull(3, 'open')]).port, T1, {
      mergeRecords,
      observations: {
        saveObservation: (request) => home.observations.saveObservation(request),
        findObservation: async () => ({
          schemaVersion: 1 as const,
          projectId: PROJECT,
          repository: REPO,
          readAtIso: T2,
          outcome: 'read' as const,
          pullRequests: [pull(3, 'merged')],
        }),
      },
      ownerItems: {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          updates.push(request);
          return home.ownerItems.observePullRequest(request);
        },
      },
    }).execute({});
    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ problems: ['merge-record-not-saved'] })],
    });
    expect(updates.map(({ state, source }) => [state, source])).toEqual([['open', 'forge-observation']]);
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });
    expect(await home.mergeRecords.listMergeRecords()).toEqual([]);
  });

  it('refuses the slow answer of a sync that started before the stored one', async () => {
    const home = installation();
    await home.waitForMerge(3);
    await home.sync(forge([pull(3, 'open')]).port, T2).execute({});
    const result = await home.sync(forge([pull(3, 'closed')]).port, T1).execute({});
    expect(result).toMatchObject({ outcome: 'unavailable', repositories: [{ problems: ['observation-conflict'] }] });
    expect(await home.item()).toMatchObject({ state: 'open' });
  });

  it('applies newer stored observation in the re-read loop and bounds continuous supersession', async () => {
    const home = installation();
    await home.waitForMerge(3);
    const updates: string[] = [];
    const result = await home.sync(forge([pull(3, 'closed')]).port, T1, {
      observations: {
        saveObservation: (request) => home.observations.saveObservation(request),
        findObservation: async () => ({
          schemaVersion: 1, projectId: PROJECT, repository: REPO, readAtIso: T2, outcome: 'read', pullRequests: [pull(3, 'open')],
        }),
      },
      ownerItems: {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          updates.push(`${request.number} ${request.state}`);
          return home.ownerItems.observePullRequest(request);
        },
      },
    }).execute({});
    expect(result).toEqual({ outcome: 'recorded', repositories: [report({ ownerItems: 2 })] });
    expect(updates).toEqual(['3 closed', '3 open']);
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });

    const superseded = installation();
    const seen: string[] = [];
    let looks = 0;
    const bounded = await superseded.sync(forge([pull(3, 'closed')]).port, T1, {
      observations: {
        saveObservation: (request) => superseded.observations.saveObservation(request),
        findObservation: async () => {
          looks += 1;
          const readAtIso = new Date(Date.parse(T1) + looks).toISOString();
          return { schemaVersion: 1, projectId: PROJECT, repository: REPO, readAtIso, outcome: 'read', pullRequests: [pull(3, 'open'), pull(4, 'open')] };
        },
      },
      ownerItems: { observePullRequest: async ({ number, state }) => { seen.push(`${number} ${state}`); return { outcome: 'unchanged' }; } },
    }).execute({});
    expect(bounded).toMatchObject({ outcome: 'unavailable', repositories: [{ problems: ['observation-superseded'] }] });
    expect(seen).toEqual(['3 closed', '3 open', '3 open', '3 open']);
  });

  it('settles a merged clock refusal in the same call using a strictly newer clock or stored instant', async () => {
    for (const newerFrom of ['clock', 'stored'] as const) {
      const home = installation();
      await home.waitForMerge(3);
      let clockIso = T1;
      let findCalls = 0;
      const sent: ObservePullRequestItemRequest[] = [];
      const observations = {
        findObservation: async (projectId: string, repository: string) => {
          findCalls += 1;
          const found = await home.observations.findObservation(projectId, repository);
          // The settle step sees a stored observation newer than the refused one.
          if (newerFrom === 'stored' && findCalls === 1 && found !== null) {
            return { ...found, readAtIso: T2 };
          }
          return found;
        },
        saveObservation: (request: Parameters<typeof home.observations.saveObservation>[0]) =>
          home.observations.saveObservation(request),
      };
      const ownerItems = {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          sent.push(request);
          if (sent.length === 1) {
            if (newerFrom === 'clock') clockIso = T2;
            return { outcome: 'refused' as const, code: 'clock' as const, reason: 'older than item' };
          }
          return home.ownerItems.observePullRequest(request);
        },
      };
      const result = await home.sync(forge([pull(3, 'merged')]).port, T1, {
        nowIso: () => clockIso,
        observations,
        ownerItems,
      }).execute({});
      expect(result, newerFrom).toEqual({
        outcome: 'recorded', repositories: [report({ mergeRecords: 1, ownerItems: 1 })],
      });
      expect(sent, newerFrom).toEqual([
        { projectId: PROJECT, repository: REPO, number: 3, state: 'merged', source: 'merge-record', observedAtIso: T1 },
        { projectId: PROJECT, repository: REPO, number: 3, state: 'merged', source: 'merge-record', observedAtIso: T2 },
      ]);
      expect(await home.item(), newerFrom).toMatchObject({ state: 'closed', resolution: { kind: 'merged', observedAtIso: T2 } });
    }
  });

  it('reports a problem when a merged clock refusal cannot be settled', async () => {
    const home = installation();
    await home.waitForMerge(3);
    let clockReads = 0;
    const sent: ObservePullRequestItemRequest[] = [];
    const ownerItems = {
      observePullRequest: async (request: ObservePullRequestItemRequest) => {
        sent.push(request);
        return { outcome: 'refused' as const, code: 'clock' as const, reason: 'older than item' };
      },
    };
    const result = await home.sync(forge([pull(3, 'merged')]).port, T1, {
      nowIso: () => { clockReads += 1; return T1; },
      ownerItems,
    }).execute({});
    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ mergeRecords: 1, problems: ['owner-item-not-updated'] })],
    });
    expect(clockReads).toBe(2);
    expect(sent).toHaveLength(1);
    expect(await home.item()).toMatchObject({ state: 'open', resolution: null });

    const retryFailure = ['clock', 'refused', 'throw'] as const;
    for (const failure of retryFailure) {
      const retry = installation();
      await retry.waitForMerge(3);
      let clockIso = T1;
      const attempts: ObservePullRequestItemRequest[] = [];
      const refusing = {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          attempts.push(request);
          if (attempts.length === 1) {
            clockIso = T2;
            return { outcome: 'refused' as const, code: 'clock' as const, reason: 'older than item' };
          }
          if (failure === 'throw') throw new Error('unreadable');
          return { outcome: 'refused' as const, code: failure, reason: 'not settled' };
        },
      };
      const retried = await retry.sync(forge([pull(3, 'merged')]).port, T1, {
        nowIso: () => clockIso, ownerItems: refusing,
      }).execute({});
      expect(retried, failure).toEqual({
        outcome: 'unavailable',
        reason: 'sync-incomplete',
        repositories: [report({ mergeRecords: 1, problems: ['owner-item-not-updated'] })],
      });
      expect(attempts.map(({ observedAtIso }) => observedAtIso), failure).toEqual([T1, T2]);
      expect(await retry.item(), failure).toMatchObject({ state: 'open', resolution: null });
    }
  });

  it('keeps a non-merged clock refusal a clean no-op without retrying', async () => {
    for (const state of ['open', 'closed'] as const) {
      const home = installation();
      await home.waitForMerge(3);
      let clockReads = 0;
      const sent: ObservePullRequestItemRequest[] = [];
      const ownerItems = {
        observePullRequest: async (request: ObservePullRequestItemRequest) => {
          sent.push(request);
          return { outcome: 'refused' as const, code: 'clock' as const, reason: 'older than item' };
        },
      };
      const result = await home.sync(forge([pull(3, state)]).port, T1, {
        nowIso: () => { clockReads += 1; return T1; },
        ownerItems,
      }).execute({});
      expect(result, state).toEqual({ outcome: 'recorded', repositories: [report()] });
      expect(sent, state).toEqual([
        { projectId: PROJECT, repository: REPO, number: 3, state, source: 'forge-observation', observedAtIso: T1 },
      ]);
      expect(clockReads, state).toBe(1);
      expect(await home.item(), state).toMatchObject({ state: 'open', resolution: null });
    }
  });

  const WINDOW_BEFORE_T1 = '2026-12-06T10:00:00.000Z';
  const DAY_BEFORE_T1 = '2026-12-19T10:00:00.000Z';
  const TOO_MANY = 'partial-pull-requests';

  it('lists the last day when the window holds too many, and reports the shorter window until the whole window was listed', async () => {
    const home = installation();
    await home.link(7);
    const first = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [pull(7, 'merged')]);
    expect(await home.sync(first.port, T1).execute({})).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ pullRequests: 3, mergeRecords: 2, problems: ['merge-window-shortened'] })],
    });
    expect(first.starts).toEqual([WINDOW_BEFORE_T1, DAY_BEFORE_T1]);
    expect(first.reads).toEqual([7]);
    expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ readAtIso: T1, outcome: 'read' });

    // The observation stored a moment ago held one day only, so it covers nothing before it.
    const second = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]]);
    expect(await home.sync(second.port, T2).execute({})).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 2, problems: ['merge-window-shortened'] }],
    });
    const numbers = async () => (await home.mergeRecords.listMergeRecords()).map(({ number }) => number).sort();
    expect(await numbers()).toEqual([2, 7]);

    const whole = forgeAnswering([[pull(1, 'open'), pull(2, 'merged'), pull(3, 'merged')]]);
    expect(await home.sync(whole.port, T3).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 3, mergeRecords: 1 })],
    });
    expect(await numbers()).toEqual([2, 3, 7]);
  });

  it.each([TOO_MANY, 'timed-out'] as const)('stores an unavailable observation when the listing of the last day answers %s', async (reason) => {
    const home = installation();
    const source = forgeAnswering([TOO_MANY, reason]);
    expect(await home.sync(source.port, T1).execute({})).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ pullRequests: 0, problems: ['forge-read-unavailable'] })],
    });
    expect(source.starts).toEqual([WINDOW_BEFORE_T1, DAY_BEFORE_T1]);
    expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ outcome: 'unavailable', readAtIso: T1 });
  });

  it.each([
    ['another failure', 'timed-out', {}, {}, WINDOW_BEFORE_T1],
    ['a start the caller named', TOO_MANY, { mergedSinceIso: CREATED }, {}, CREATED],
    ['a window of one day', TOO_MANY, {}, { mergeWindowDays: 1 }, DAY_BEFORE_T1],
  ] as const)('lists once for %s, although a second listing would succeed', async (_name, reason, request, overrides, start) => {
    const home = installation();
    const source = forgeAnswering([reason, [pull(1, 'open')]]);
    expect(await home.sync(source.port, T1, overrides).execute(request)).toMatchObject({
      outcome: 'unavailable',
      repositories: [{ pullRequests: 0, problems: ['forge-read-unavailable'] }],
    });
    expect(source.starts).toEqual([start]);
  });

  it('records every merge of the window after a shortened listing and then reports nothing', async () => {
    const home = installation();
    await home.waitForMerge(4);
    const windowMerges = [
      { number: 2, headRef: 'feature-2', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
      { number: 3, headRef: 'feature-3', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
      { number: 4, headRef: 'feature-4', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
    ];
    const first = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [], windowMerges);
    expect(
      await home.sync(first.port, T1, {
        ownerItemsRead: { readAwaitedMerges: async () => ({ outcome: 'read', awaited: [], complete: true }) },
      }).execute({}),
    ).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2, mergeRecords: 3 })],
    });
    expect(first.starts).toEqual([WINDOW_BEFORE_T1, DAY_BEFORE_T1]);
    expect(first.mergedSinceRequests).toEqual([{ sinceIso: WINDOW_BEFORE_T1, limit: 2500, repository: { owner: 'example-org', repo: 'repository-a' } }]);
    expect(await home.mergeRecords.listMergeRecords()).toEqual([
      expect.objectContaining({ repository: REPO, number: 2 }),
      expect.objectContaining({ repository: REPO, number: 3 }),
      expect.objectContaining({ repository: REPO, number: 4 }),
    ]);
    expect(await home.mergeRecords.findMergeRecord(REPO, 3)).toMatchObject({
      number: 3,
      headSha: 'a'.repeat(40),
      mergedAtIso: MERGED_AT,
      firstSeenAtIso: T1,
      source: 'forge-observation',
      merger: 'unknown',
    });
    const stored = await home.observations.findObservation(PROJECT, REPO);
    expect(stored).toMatchObject({ readAtIso: T1, outcome: 'read' });
    expect(stored?.pullRequests.map(({ number, state }) => [number, state])).toEqual([[1, 'open'], [2, 'merged']]);
    expect(await home.item('item-1')).toMatchObject({ state: 'open', resolution: null });

    const saves: number[] = [];
    const second = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [], windowMerges);
    expect(
      await home.sync(second.port, T2, {
        ownerItemsRead: { readAwaitedMerges: async () => ({ outcome: 'read', awaited: [], complete: true }) },
        mergeRecords: {
          saveMergeRecord: async (record) => {
            saves.push(record.number);
            return home.mergeRecords.saveMergeRecord(record);
          },
          listMergeRecords: () => home.mergeRecords.listMergeRecords(),
        },
      }).execute({}),
    ).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2 })],
    });
    expect(saves).toEqual([2]);
    expect((await home.mergeRecords.listMergeRecords()).map(({ number }) => number).sort()).toEqual([2, 3, 4]);
  });

  it.each([
    ['in time', { outcome: 'unavailable', reason: 'timed-out' }],
    ['in full', { outcome: 'unavailable', reason: 'partial-pull-requests' }],
    ['without an error', 'throws'],
  ] as const)('keeps reporting the shorter window when the merges cannot be read %s', async (_name, answer) => {
    const home = installation();
    const source = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [], answer);
    expect(
      await home.sync(source.port, T1, {
        ownerItemsRead: { readAwaitedMerges: async () => ({ outcome: 'read', awaited: [], complete: true }) },
      }).execute({}),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [report({ pullRequests: 2, mergeRecords: 1, problems: ['merge-window-shortened'] })],
    });
    expect(source.mergedSinceRequests).toEqual([{ sinceIso: WINDOW_BEFORE_T1, limit: 2500, repository: { owner: 'example-org', repo: 'repository-a' } }]);
    expect(await home.observations.findObservation(PROJECT, REPO)).toMatchObject({ readAtIso: T1, outcome: 'read' });
    expect(await home.mergeRecords.listMergeRecords()).toEqual([expect.objectContaining({ repository: REPO, number: 2 })]);
  });

  it('keeps reporting the shorter window when the whole window lacks a merge that the listing holds', async () => {
    const merge = (number: number) => ({ number, headRef: `feature-${number}`, headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT });
    const rows = [
      [[pull(1, 'open'), pull(2, 'merged')], [], 1, ['merge-window-shortened']],
      [[pull(1, 'open')], [], 0, ['merge-window-shortened']],
      [[pull(1, 'open'), pull(2, 'merged')], [merge(3)], 2, ['merge-window-shortened']],
      [[pull(1, 'open'), pull(2, 'merged')], [merge(2)], 1, []],
    ] as const;
    for (const [listed, merges, mergeRecords, problems] of rows) {
      const home = installation();
      const source = forgeAnswering([TOO_MANY, [...listed]], [], [...merges]);
      const unavailable = problems.length > 0;
      expect(await home.sync(source.port, T1).execute({})).toEqual({
        outcome: unavailable ? 'unavailable' : 'recorded',
        ...(unavailable ? { reason: 'sync-incomplete' } : {}),
        repositories: [report({ pullRequests: listed.length, mergeRecords, problems: [...problems] })],
      });
    }
  });

  it('counts the whole window as read beside an older merge that the sync read by its number', async () => {
    const home = installation();
    const old = { ...pull(7, 'merged'), mergedAtIso: '2020-01-01T00:00:00.000Z' };
    const merges = [{ number: 2, headRef: 'feature-2', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT }];
    const source = forgeAnswering([TOO_MANY, [old, pull(2, 'merged')]], [], merges);
    expect(await home.sync(source.port, T1).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2, mergeRecords: 2 })],
    });
  });

  it('keeps reporting the shorter window when the reader has no list of merges', async () => {
    const home = installation();
    const { port } = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]]);
    expect(await home.sync({ ...port, listMergedPullRequestsSince: undefined }, T1).execute({})).toMatchObject({
      outcome: 'unavailable', repositories: [{ pullRequests: 2, mergeRecords: 1, problems: ['merge-window-shortened'] }],
    });
  });

  it('saves the rest when one merge record cannot be saved, and finishes in the next sync', async () => {
    const home = installation();
    const saves: number[] = [];
    const windowMerges = [
      { number: 2, headRef: 'feature-2', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
      { number: 3, headRef: 'feature-3', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
      { number: 4, headRef: 'feature-4', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAtIso: MERGED_AT },
    ];
    const failingMergeRecords = {
      saveMergeRecord: async (record: MergeRecordRecord) => {
        saves.push(record.number);
        if (record.number === 3) throw new Error('the merge record could not be saved');
        return home.mergeRecords.saveMergeRecord(record);
      },
      listMergeRecords: () => home.mergeRecords.listMergeRecords(),
    };
    const first = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [], windowMerges);
    expect(
      await home.sync(first.port, T1, {
        ownerItemsRead: { readAwaitedMerges: async () => ({ outcome: 'read', awaited: [], complete: true }) },
        mergeRecords: failingMergeRecords,
      }).execute({}),
    ).toMatchObject({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [{ pullRequests: 2, mergeRecords: 2, problems: ['merge-window-shortened', 'merge-record-not-saved'] }],
    });
    expect(saves).toEqual([2, 2, 3, 4]);
    expect((await home.mergeRecords.listMergeRecords()).map(({ number }) => number).sort()).toEqual([2, 4]);

    const second = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]], [], windowMerges);
    expect(
      await home.sync(second.port, T2, {
        ownerItemsRead: { readAwaitedMerges: async () => ({ outcome: 'read', awaited: [], complete: true }) },
        mergeRecords: {
          saveMergeRecord: async (record) => {
            saves.push(record.number);
            return home.mergeRecords.saveMergeRecord(record);
          },
          listMergeRecords: () => home.mergeRecords.listMergeRecords(),
        },
      }).execute({}),
    ).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2, mergeRecords: 1 })],
    });
    expect(saves).toEqual([2, 2, 3, 4, 2, 3]);
    expect((await home.mergeRecords.listMergeRecords()).map(({ number }) => number).sort()).toEqual([2, 3, 4]);
  });

  it('does not read the merges when the whole window was listed, or when the shorter listing was not stored', async () => {
    const home = installation();
    const whole = forgeAnswering([[pull(1, 'open'), pull(2, 'merged')]]);
    expect(await home.sync(whole.port, T1).execute({})).toEqual({
      outcome: 'recorded',
      repositories: [report({ pullRequests: 2, mergeRecords: 1 })],
    });
    expect(whole.mergedSinceRequests).toEqual([]);

    const notStored = forgeAnswering([TOO_MANY, [pull(1, 'open'), pull(2, 'merged')]]);
    expect(
      await home.sync(notStored.port, T1, {
        observations: {
          saveObservation: async () => Promise.reject(new Error('/a/path')),
          findObservation: async () => null,
        },
      }).execute({}),
    ).toMatchObject({
      outcome: 'unavailable',
      reason: 'sync-incomplete',
      repositories: [{ problems: ['merge-window-shortened', 'observation-not-saved'] }],
    });
    expect(notStored.mergedSinceRequests).toEqual([]);
    expect((await home.mergeRecords.listMergeRecords()).map(({ number }) => number).sort()).toEqual([2]);
  });
});
