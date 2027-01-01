/**
 * The life of a merge owner item, over the real park notice, the real owner
 * item rules and the real forge sync; only the forge is a stand-in. The park
 * makes sure that the item exists and the sync alone settles it, so the order
 * in which the two see the pull request never decides where the item ends.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  ListOwnerItemsUseCase,
  OwnerItemRepositoryAdapter,
  OwnerQuestionRepositoryAdapter,
  RecordOwnerItemUseCase,
  ResolveOwnerItemUseCase,
} from '@fleet/operator-coordination';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { ForgeObservationRepositoryAdapter } from '../../../infrastructure/adapters/ForgeObservationRepositoryAdapter.adapter.js';
import { LanePlanRepositoryAdapter } from '../../../infrastructure/adapters/LanePlanRepositoryAdapter.adapter.js';
import { LaneRunParkNoticeAdapter } from '../../../infrastructure/adapters/LaneRunParkNoticeAdapter.adapter.js';
import { MergeRecordRepositoryAdapter } from '../../../infrastructure/adapters/MergeRecordRepositoryAdapter.adapter.js';
import { OwnerItemsReadAdapter } from '../../../infrastructure/adapters/OwnerItemsReadAdapter.adapter.js';
import { OwnerItemsWriteAdapter } from '../../../infrastructure/adapters/OwnerItemsWriteAdapter.adapter.js';
import type { ForgeListedPullRequest } from '../../ports/out/ForgeReadPort.out-port.js';
import { raiseParkNotice } from '../advance-lane-run/step-context.js';
import { RecordForgeObservationUseCase } from '../RecordForgeObservationUseCase.use-case.js';

const PROJECT = 'proj-1';
const REPOSITORY = 'example-org/example-repo';
const NUMBER = 12;
/** What the forge sync can see: the table below holds in each of these installations. */
interface Installation {
  readonly name: string;
  /** The repository address the project profile holds. */
  readonly profileRepository: string;
  /** Whether the forge answers the listing; reads by number always work, under the current name only. */
  readonly listing: boolean;
}
const PLAIN: Installation = { name: 'a listed repository', profileRepository: REPOSITORY, listing: true };
const INSTALLATIONS: readonly Installation[] = [
  PLAIN,
  { name: 'a clone address', profileRepository: `https://github.com/${REPOSITORY}.git`, listing: true },
  { name: 'an ssh address whose listing is unavailable', profileRepository: `git@github.com:${REPOSITORY}.git`, listing: false },
  { name: 'a profile with the former name', profileRepository: 'https://github.com/example-org/former-name.git', listing: false },
  { name: 'a profile without a readable address', profileRepository: 'https://forge.example/example-org/example-repo', listing: false },
];

const START_MS = Date.UTC(2026, 11, 5, 10);
const MINUTE_MS = 60_000;
const DAY_MS = 1_440 * MINUTE_MS;

/**
 * `park` is the first park, a repeat of its notice or a later park of the run; `park-throws` is a park whose
 * item recorder fails. `sync-park-inside` parks between the forge read and the writes of one sync;
 * `sync-close-inside` closes the pull request there. `wait-20-days` lets an ended pull request leave the listing.
 */
type Step =
  | 'park'
  | 'park-throws'
  | 'sync'
  | 'sync-park-inside'
  | 'sync-close-inside'
  | 'close'
  | 'reopen'
  | 'merge'
  | 'wait-20-days';

function world(recorderBound = true, installation = PLAIN) {
  let nowMs = START_MS;
  const nowIso = () => new Date(nowMs).toISOString();
  const pullRequest: { state: 'open' | 'closed' | 'merged'; endedAtIso: string | null } = { state: 'open', endedAtIso: null };
  const view = (): ForgeListedPullRequest => ({
    number: NUMBER,
    state: pullRequest.state,
    headSha: 'a'.repeat(40),
    headRef: 'feature-1',
    baseRef: 'main',
    title: 'change 1',
    mergedAtIso: pullRequest.state === 'merged' ? pullRequest.endedAtIso : null,
    closedAtIso: pullRequest.state === 'closed' ? pullRequest.endedAtIso : null,
    ciState: 'passed',
  });

  const clock = { nowIso };
  const itemRepo = new OwnerItemRepositoryAdapter();
  let items = 0;
  const record = new RecordOwnerItemUseCase({ itemRepo, clock, ids: { newItemId: () => `oi-example-${(items += 1)}` } });
  const resolve = new ResolveOwnerItemUseCase({ itemRepo, ownerQuestionRepo: new OwnerQuestionRepositoryAdapter(), clock });
  const list = new ListOwnerItemsUseCase({ itemRepo });

  let recorderThrows = false;
  const parkNotice = new LaneRunParkNoticeAdapter({
    recordAttentionItem: async () => ({ outcome: 'raised' }),
    askOwnerQuestion: async () => ({ outcome: 'refused', reason: 'unreadable' }),
    ...(recorderBound
      ? {
          recordOwnerItem: async (body: unknown, actor: string) => {
            if (recorderThrows) throw new Error('store down');
            return record.recordOwnerItem(body, actor);
          },
        }
      : {}),
  });
  let parks = 0;
  const park = async () => {
    parks += 1;
    const run = LaneRun.create({
      version: 1,
      runId: 'run-01JB0000000000000000000000',
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: [],
      prNumber: NUMBER,
      parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: parks,
      lease: null,
      revision: parks,
      runPolicyRevision: 'policy-example-1',
      schemaVersion: 1,
    });
    if (!run.success) throw run.error;
    const workOrder = {
      id: 'wo-example-1',
      projectId: PROJECT,
      laneId: 'lane-1',
      repository: `https://github.com/${REPOSITORY}.git`,
      planRef: { projectId: PROJECT, planId: 'plan-1', laneId: 'lane-1' },
    };
    const ctx = { deps: { parkNotice, workOrderRepo: { findWorkOrderById: async () => workOrder } } };
    await raiseParkNotice(ctx as never, run.value.toRecord(), 'owner-merge', null, { nowIso: nowIso() } as never);
  };

  const end = (state: 'closed' | 'merged') => Object.assign(pullRequest, { state, endedAtIso: nowIso() });
  let insideSync: (() => Promise<unknown>) | null = null;
  const sync = new RecordForgeObservationUseCase({
    forgeRead: {
      listPullRequests: async ({ mergedSince }) => {
        const { endedAtIso } = pullRequest;
        const pullRequests = endedAtIso === null || endedAtIso >= mergedSince ? [view()] : [];
        // Whatever happens here happens after the forge answered and before the sync writes.
        nowMs += MINUTE_MS;
        await insideSync?.();
        if (!installation.listing) return { outcome: 'unavailable', reason: 'timed-out' };
        return { outcome: 'listed', pullRequests };
      },
      readPullRequest: async ({ repository }) => {
        if (`${repository?.owner}/${repository?.repo}` !== REPOSITORY) return { outcome: 'not-found' };
        return {
          outcome: 'found',
          pullRequest: { ...view(), mergeState: 'unknown', isCrossRepository: false, headRepositoryOwner: 'example-org', mergeCommitSha: null },
        };
      },
    },
    observations: new ForgeObservationRepositoryAdapter(),
    mergeRecords: new MergeRecordRepositoryAdapter(),
    links: new LanePlanRepositoryAdapter(),
    ownerItems: new OwnerItemsWriteAdapter({ resolveOwnerItem: (request, actor) => resolve.resolveOwnerItem(request, actor) }),
    ownerItemsRead: new OwnerItemsReadAdapter({ listOwnerItems: (request) => list.listOwnerItems(request) }, nowIso, { isProxy: types.isProxy }),
    workOrders: {
      listWorkOrdersByProject: async () => [{ projectId: PROJECT, repository: `https://github.com/${REPOSITORY}.git` } as never],
    },
    profiles: {
      readProjectProfile: async () => null,
      listActiveProfiles: async () => [
        { projectId: PROJECT, status: 'active', repository: installation.profileRepository, clones: {}, gateProcedures: [], revision: 1 },
      ],
    },
    isProxy: types.isProxy,
    nowIso,
  });
  const runSync = async (inside: (() => Promise<unknown>) | null = null) => {
    insideSync = inside;
    // The listing is the only thing that may be missing: any other problem means something was left undone.
    const result = await sync.execute({});
    const problems = result.outcome === 'refused' ? [result.reason] : result.repositories.flatMap((entry) => entry.problems);
    const missing = ['forge-read-unavailable', 'repository-not-readable'];
    expect(problems.filter((problem) => installation.listing || !missing.includes(problem))).toEqual([]);
  };

  const steps: Record<Step, () => Promise<unknown>> = {
    park,
    'park-throws': async () => {
      recorderThrows = true;
      await park();
      recorderThrows = false;
    },
    sync: () => runSync(),
    'sync-park-inside': () => runSync(park),
    'sync-close-inside': () => runSync(async () => end('closed')),
    close: async () => end('closed'),
    reopen: async () => Object.assign(pullRequest, { state: 'open', endedAtIso: null }),
    merge: async () => end('merged'),
    'wait-20-days': async () => {
      nowMs += 20 * DAY_MS;
    },
  };
  return {
    step: async (name: Step) => {
      nowMs += MINUTE_MS;
      await steps[name]();
    },
    /** Every merge item there is, as its state and why it is closed. */
    items: async () =>
      (await itemRepo.list()).map(({ item }) => (item.resolution === null ? item.state : `${item.state}: ${item.resolution.kind}`)),
  };
}

const OPEN = ['open'];
const CLOSED = ['closed: pr-closed'];
const MERGED = ['closed: merged'];

/** Each row: what happened in order, and where the item stands after the next sync. */
const ORDERS: readonly (readonly [readonly Step[], readonly string[]])[] = [
  [['park'], OPEN],
  // The park before the pull request ends.
  [['park', 'close'], CLOSED],
  [['park', 'merge'], MERGED],
  [['park', 'close', 'reopen'], OPEN],
  [['park', 'close', 'sync', 'reopen'], OPEN],
  [['park', 'close', 'sync', 'reopen', 'sync', 'merge'], MERGED],
  // The park after it, with and without a sync that already saw the end.
  [['close', 'park'], CLOSED],
  [['close', 'sync', 'park'], CLOSED],
  [['merge', 'park'], MERGED],
  [['merge', 'sync', 'park'], MERGED],
  [['close', 'sync', 'reopen', 'park'], OPEN],
  [['close', 'sync', 'reopen', 'park', 'merge'], MERGED],
  // The pull request ended so long ago that the forge lists it no more.
  [['park', 'close', 'wait-20-days'], CLOSED],
  [['park', 'merge', 'wait-20-days'], MERGED],
  [['close', 'sync', 'wait-20-days', 'park'], CLOSED],
  [['merge', 'sync', 'wait-20-days', 'park'], MERGED],
  // The park or the end falls between the read and the writes of one sync.
  [['close', 'sync-park-inside'], CLOSED],
  [['merge', 'sync-park-inside'], MERGED],
  [['park', 'sync-close-inside'], CLOSED],
  // The recorder fails once and the notice is raised again.
  [['park-throws'], []],
  [['park-throws', 'park'], OPEN],
  [['park-throws', 'close', 'sync', 'park'], CLOSED],
  // The run parks a second time for the same pull request.
  [['park', 'sync', 'park'], OPEN],
  [['park', 'close', 'sync', 'park'], CLOSED],
  [['park', 'close', 'sync', 'reopen', 'park'], OPEN],
  [['park', 'merge', 'sync', 'park'], MERGED],
];

describe('the merge owner item between the park and the forge sync', () => {
  it.each(
    INSTALLATIONS.flatMap((installation) =>
      // Without a readable address nothing is listed, so nothing can happen inside a listing.
      ORDERS.filter(([steps]) => installation.profileRepository.includes('github') || !steps.some((step) => step.includes('inside')))
        .map(([steps, expected]) => ({ installation, where: installation.name, order: steps.join(', '), steps, expected })),
    ),
  )(
    'with $where, after $order the next sync leaves $expected, and so does the one after it',
    async ({ installation, steps, expected }) => {
      const home = world(true, installation);
      for (const step of steps) await home.step(step);
      await home.step('sync');
      expect(await home.items()).toEqual(expected);
      await home.step('sync');
      expect(await home.items()).toEqual(expected);
    },
  );

  it('leaves the item of an ended pull request open until the next sync, which closes it', async () => {
    const home = world();
    await home.step('close');
    await home.step('sync-park-inside');
    expect(await home.items()).toEqual(OPEN);
    await home.step('sync');
    expect(await home.items()).toEqual(CLOSED);
  });

  it('opens nothing without an item recorder, where the same orders open one item with it', async () => {
    for (const steps of [['park'], ['close', 'park'], ['park', 'sync', 'park']] as const) {
      const unbound = world(false);
      const bound = world();
      for (const step of steps) {
        await unbound.step(step);
        await bound.step(step);
      }
      expect(await unbound.items()).toEqual([]);
      expect(await bound.items()).toHaveLength(1);
    }
  });
});
