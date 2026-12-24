/**
 * One findings store, several projects: a pass lists one project's worktrees,
 * so it settles only that project's `merged-worktree` findings.
 */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryReaperFindingRepositoryAdapter } from '../../../infrastructure/adapters/InMemoryReaperFindingRepositoryAdapter.adapter.js';
import type { ListedWorktree } from '../../ports/out/WorkspacePort.out-port.js';
import { ReapZombiesUseCase, type ReapZombiesDependencies } from '../ReapZombiesUseCase.use-case.js';

const BEFORE = '2026-11-06T11:00:00.000Z';
const NOW = '2026-11-06T12:00:00.000Z';
const LATER = '2026-11-06T12:10:00.000Z';
const LATEST = '2026-11-06T12:20:00.000Z';
const HEAD = 'a'.repeat(40);
const PROJECTS = ['proj-a', 'proj-b'] as const;

const worktreeOf = (projectId: string): string => `/srv/${projectId}/.worktrees/wt`;

/** The worktrees each project's clone lists right now; a test removes one by emptying its entry. */
type Listing = Record<string, ListedWorktree[]>;

function presentWorktrees(): Listing {
  return Object.fromEntries(
    PROJECTS.map((id) => [id, [{ path: worktreeOf(id), head: HEAD, branch: 'fleet/done', locked: false, prunable: false }]]),
  );
}

function fixture(listing: Listing) {
  const store = new InMemoryReaperFindingRepositoryAdapter();
  let ids = 0;
  const deps = {
    attemptRepo: { listAllAttempts: async () => [], findAttemptById: async () => null },
    executionJournal: { listActiveReservations: async () => [], listJournalEntriesForAttempt: async () => [] },
    runJournal: { listForKey: async () => [], listForRun: async () => [] },
    attention: {
      listAttentionItems: async () => ({ items: [] }),
      recordAttentionItem: async () => ({ outcome: 'recorded' }),
      clearAttentionItem: async () => ({ outcome: 'cleared' }),
    },
    reaperFindings: store,
    runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }) },
    newId: () => `01J${String((ids += 1)).padStart(23, '0')}`,
    computeDigest: (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12),
    profiles: {
      listProjectProfiles: async () => ({
        outcome: 'listed',
        profiles: PROJECTS.map((projectId) => ({
          projectId,
          status: 'active',
          defaultBranch: 'main',
          clones: { 'host-1': { path: `/srv/${projectId}`, worktreeRoot: `/srv/${projectId}/.worktrees` } },
        })),
      }),
    },
    workspace: {
      listWorktrees: async (request: unknown) => ({
        outcome: 'listed',
        worktrees: listing[PROJECTS.find((id) => JSON.stringify(request).includes(`/srv/${id}`)) ?? ''] ?? [],
      }),
      inspectWorktreeForRemoval: async (request: unknown) => ({
        outcome: 'inspected',
        facts: {
          path: worktreeOf(PROJECTS.find((id) => JSON.stringify(request).includes(`/srv/${id}`)) ?? ''),
          head: HEAD,
          branch: 'fleet/done',
          detached: false,
          headOnDefault: true,
          status: { tracked: 0, untracked: 0, unmerged: 0 },
          locked: false,
          inProgressOperations: [],
          lastActivity: { iso: '2026-11-04T12:00:00.000Z', unknown: false },
          sizeBytes: 1,
        },
      }),
      readFilesystemSpace: async () => ({ outcome: 'read', freeBytes: 900, totalBytes: 1000 }),
    },
    forgeRead: {
      isConfigured: () => true,
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: { state: 'merged', merged: true, headRefOid: HEAD, headSha: HEAD, mergedAtIso: BEFORE },
      }),
    },
  } as unknown as ReapZombiesDependencies;
  const pass = (projectId: string, nowIso: string = NOW) =>
    new ReapZombiesUseCase(deps).reapZombies({
      projectId,
      nowIso,
      policy: { graceMinutes: 5, repairs: { 'merged-worktree': true } },
    });
  return { store, pass };
}

async function openProjects(store: InMemoryReaperFindingRepositoryAdapter): Promise<(string | undefined)[]> {
  return (await store.listOpenFindings()).map((record) => record.finding.projectId).sort();
}

describe('reaper findings of several projects in one store', () => {
  it('a finding of another project stays open', async () => {
    const listing = presentWorktrees();
    const { store, pass } = fixture(listing);
    await pass('proj-a');
    await pass('proj-b');
    expect(await openProjects(store)).toEqual(['proj-a', 'proj-b']);
    const before = await store.listOpenFindings();

    listing['proj-b'] = [];
    await pass('proj-a');

    const after = await store.listOpenFindings();
    expect(after.find((record) => record.finding.projectId === 'proj-b')).toEqual(
      before.find((record) => record.finding.projectId === 'proj-b'),
    );
  });

  it('a finding of the same project is closed when its worktree is gone', async () => {
    const listing = presentWorktrees();
    const { store, pass } = fixture(listing);
    await pass('proj-a');
    await pass('proj-b');

    listing['proj-a'] = [];
    await pass('proj-a');
    expect(await openProjects(store)).toEqual(['proj-b']);

    listing['proj-b'] = [];
    await pass('proj-b');
    expect(await openProjects(store)).toEqual([]);
  });

  it('a finding without a project restarts its sightings when its path is seen again', async () => {
    const listing = presentWorktrees();
    const { store, pass } = fixture(listing);
    await pass('proj-a');
    const [seen] = await store.listOpenFindings();
    const finding = { ...seen!.finding };
    delete (finding as { projectId?: string }).projectId;
    await store.closeFinding(seen!.findingId, seen!.revision);
    await store.upsertFinding(finding, seen!.findingId);

    const first = await pass('proj-a', LATER);
    expect(first).toMatchObject({ findings: [{ action: 'wait', sightings: 1 }], repairs: [] });
    expect((await store.listOpenFindings())[0]?.finding).toMatchObject({ sightings: 1, firstSightingIso: LATER });

    const second = await pass('proj-a', LATEST);
    expect(second).toMatchObject({ findings: [{ action: 'repair', sightings: 2 }] });
  });

  it('a finding without a project stays open until it is seen again', async () => {
    const listing = presentWorktrees();
    const { store, pass } = fixture(listing);
    await pass('proj-a');
    const [seen] = await store.listOpenFindings();
    // The same finding as a store written without the field holds it.
    const finding = { ...seen!.finding };
    delete (finding as { projectId?: string }).projectId;
    await store.closeFinding(seen!.findingId, seen!.revision);
    await store.upsertFinding(finding, seen!.findingId);

    listing['proj-a'] = [];
    await pass('proj-a');
    expect(await openProjects(store)).toEqual([undefined]);

    listing['proj-a'] = presentWorktrees()['proj-a']!;
    await pass('proj-a');
    expect(await openProjects(store)).toEqual(['proj-a']);

    listing['proj-a'] = [];
    await pass('proj-a');
    expect(await openProjects(store)).toEqual([]);
  });
});
