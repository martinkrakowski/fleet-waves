import { describe, expect, it } from 'vitest';

import { deriveWorkBoard } from '../work-board.js';
import type { WorkBoard, WorkBoardResult } from '../work-board.js';
import { BOARD_SOURCES, DEFAULT_BOARD_POLICY } from '../work-board-facts.js';
import type {
  BoardFacts,
  BoardPlanFact,
  BoardPlannedLaneFact,
  BoardPullRequestLinkFact,
  LaneRef,
  SourceReading,
} from '../work-board-facts.js';
import { MERGE_QUEUE_ENTRY_VERSION, findMergeQueueHead, orderMergeQueue } from '../merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../merge-queue-records.js';
import { mergeQueueRepositoryDigest } from '../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const READ_AT = '2026-10-27T09:50:00.000Z';
const PROJECT_ID = 'example-project';
const PLAN_ID = '2026-10-27_example';
const CANONICAL = 'martinkrakowski/fleet-waves';
const LEGACY = 'martinkrakowski/fleet-v2';
const UNRELATED = 'someone-else/fleet-v2';
const LOOKALIKE = 'martinkrakowski/fleet-v2-extra';
const A2_KEY = `${PROJECT_ID}/${PLAN_ID}/A2`;

const A1: LaneRef = { kind: 'plan', projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' };

function laneFact(laneId: string, overrides: Partial<BoardPlannedLaneFact> = {}): BoardPlannedLaneFact {
  return {
    laneId,
    aliases: [],
    status: 'planned',
    scope: 'scope-' + laneId,
    packages: [],
    sharedFiles: [],
    tier: 2,
    after: [],
    decisions: [],
    brief: null,
    ...overrides,
  };
}

function plan(lanes: BoardPlannedLaneFact[]): BoardPlanFact {
  return {
    projectId: PROJECT_ID,
    planId: PLAN_ID,
    revision: 1,
    lanes,
    decisions: [],
    exclusiveOrder: [],
  };
}

function after(laneId: string): { projectId: string; planId: string; laneId: string } {
  return { projectId: PROJECT_ID, planId: PLAN_ID, laneId };
}

function allReadSources(): SourceReading[] {
  return BOARD_SOURCES.map((source) => ({ source, repository: null, readAtIso: READ_AT, status: 'read' as const }));
}

function facts(overrides: Partial<BoardFacts> = {}): BoardFacts {
  return {
    sources: allReadSources(),
    projects: [],
    plans: [plan([laneFact('A1'), laneFact('A2', { after: [after('A1')] })])],
    workOrders: [],
    attempts: [],
    runs: [],
    declarations: [],
    links: [],
    linkConflicts: [],
    merges: [],
    mergeIntegrity: [],
    forgeObservations: [],
    ownerItems: [],
    questions: [],
    reviewCounts: [],
    reservations: [],
    briefReads: [],
    slotBudget: 4,
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function derive(input: Partial<BoardFacts>): WorkBoardResult {
  return deriveWorkBoard(deepFreeze(facts(input)), NOW, DEFAULT_BOARD_POLICY, { sinceIso: null });
}

function boardOf(input: Partial<BoardFacts>): WorkBoard {
  const result = derive(input);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected a board');
  return result.board;
}

function cardOf(board: WorkBoard, key: string) {
  const lane = board.lanes.find((lane) => lane.key === key);
  expect(lane).toBeDefined();
  if (!lane) throw new Error('expected a card for ' + key);
  return lane;
}

function link(repository: string, number: number, lane: LaneRef): BoardPullRequestLinkFact {
  return { repository, number, lane, linkedAtIso: NOW };
}

/** Board sources where every source is read except the forge observation, which carries `repository`. */
function sourcesWithForge(repository: string | null, status: 'read' | 'not-read'): SourceReading[] {
  const sources = allReadSources().filter((r) => r.source !== 'forge-observation');
  sources.push({ source: 'forge-observation', repository, readAtIso: status === 'read' ? READ_AT : null, status });
  return sources;
}

function afterRowOf(board: WorkBoard, key: string) {
  const row = cardOf(board, key).waitsOn.find((r) => r.reason === 'after-not-done');
  expect(row).toBeDefined();
  if (!row) throw new Error('expected an after-not-done row');
  return row;
}

describe('work-board forge-observation repository alias (through deriveWorkBoard)', () => {
  it('a link stored under the earlier slug matches a forge reading under the canonical slug', () => {
    const board = boardOf({
      links: [link(LEGACY, 7, A1)],
      sources: sourcesWithForge(CANONICAL, 'read'),
    });
    const row = afterRowOf(board, A2_KEY);
    expect(row.state).toBe('blocked');
    expect(row.clearedByText).toBe('A1 is done (merged, or recorded done without a PR)');
    expect(row.sources).toContainEqual({ source: 'forge-observation', repository: CANONICAL, readAtIso: READ_AT, status: 'read' });
  });

  it('a link stored under the canonical slug matches a forge reading under the earlier slug', () => {
    const board = boardOf({
      links: [link(CANONICAL, 7, A1)],
      sources: sourcesWithForge(LEGACY, 'read'),
    });
    const row = afterRowOf(board, A2_KEY);
    expect(row.state).toBe('blocked');
    expect(row.clearedByText).toBe('A1 is done (merged, or recorded done without a PR)');
    expect(row.sources).toContainEqual({ source: 'forge-observation', repository: LEGACY, readAtIso: READ_AT, status: 'read' });
  });

  it('a forge reading for a look-alike repository never matches and stays not-read', () => {
    for (const repository of [LOOKALIKE, UNRELATED]) {
      const board = boardOf({
        links: [link(LEGACY, 7, A1)],
        sources: sourcesWithForge(repository, 'read'),
      });
      const row = afterRowOf(board, A2_KEY);
      expect(row.clearedByText).toBe('A1 is done; forge not read');
      expect(row.sources).not.toContainEqual(expect.objectContaining({ source: 'forge-observation', repository }));
    }
  });

  it('a forge reading with a null repository never matches a linked repository', () => {
    const board = boardOf({
      links: [link(CANONICAL, 7, A1)],
      sources: sourcesWithForge(null, 'read'),
    });
    const row = afterRowOf(board, A2_KEY);
    expect(row.clearedByText).toBe('A1 is done; forge not read');
  });

  it('a not-read forge reading under the other slug is still not-read, never success', () => {
    const board = boardOf({
      links: [link(LEGACY, 7, A1)],
      sources: sourcesWithForge(CANONICAL, 'not-read'),
    });
    const row = afterRowOf(board, A2_KEY);
    expect(row.clearedByText).toBe('A1 is done; forge not read');
    expect(row.sources).toContainEqual({ source: 'forge-observation', repository: CANONICAL, readAtIso: null, status: 'not-read' });
  });

  it('the byRepo not-read fallback does not add a false reading for the other slug', () => {
    const board = boardOf({
      links: [link(LEGACY, 7, A1)],
      sources: sourcesWithForge(CANONICAL, 'not-read'),
    });
    const forge = board.sources.filter((r) => r.source === 'forge-observation');
    expect(forge).toHaveLength(1);
    expect(forge[0]?.repository).toBe(CANONICAL);
  });

  it('links under both slugs of one repository produce one forge reading, not two', () => {
    const board = boardOf({
      links: [link(LEGACY, 7, A1), link(CANONICAL, 8, A1)],
      sources: sourcesWithForge(CANONICAL, 'read'),
    });
    const forge = board.sources.filter((r) => r.source === 'forge-observation');
    expect(forge).toHaveLength(1);
    const row = afterRowOf(board, A2_KEY);
    expect(row.sources.filter((r) => r.source === 'forge-observation')).toHaveLength(1);
    expect(row.clearedByText).toBe('A1 is done (merged, or recorded done without a PR)');
  });

  it('the reading comparison is ASCII-case-insensitive on the canonical key', () => {
    const board = boardOf({
      links: [link('Martinkrakowski/Fleet-V2', 7, A1)],
      sources: sourcesWithForge('MARTINKRAKOWSKI/FLEET-WAVES', 'read'),
    });
    const row = afterRowOf(board, A2_KEY);
    expect(row.clearedByText).toBe('A1 is done (merged, or recorded done without a PR)');
  });
});

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const DIGEST_CANONICAL = '315c55eafd13';
const DIGEST_LEGACY = '6c43d8713061';
const DIGEST_OTHER = '0123456789ad';

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: nextEntryId(),
    repository: { owner: 'martinkrakowski', repo: 'fleet-waves' },
    repoDigest: DIGEST_CANONICAL,
    pullRequest: 1,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

describe('merge-queue digest filters accept both slugs of one repository', () => {
  it('the fixed alias digests are the adapter digests of the canonical and earlier slugs', () => {
    expect(mergeQueueRepositoryDigest({ owner: 'martinkrakowski', repo: 'fleet-waves' })).toBe(DIGEST_CANONICAL);
    expect(mergeQueueRepositoryDigest({ owner: 'martinkrakowski', repo: 'fleet-v2' })).toBe(DIGEST_LEGACY);
  });

  it('findMergeQueueHead does not refuse a queue whose entries mix both slugs and digests', () => {
    const older = makeEntry({ enqueuedAtIso: '2026-11-01T09:00:00.000Z', repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: DIGEST_LEGACY });
    const newer = makeEntry({ enqueuedAtIso: '2026-11-01T10:00:00.000Z' });
    expect(findMergeQueueHead([newer, older])?.entryId).toBe(older.entryId);
  });

  it('findMergeQueueHead still refuses entries of two different repositories', () => {
    const one = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-waves' }, repoDigest: DIGEST_CANONICAL });
    const two = makeEntry({ repository: { owner: 'someone-else', repo: 'other-repo' }, repoDigest: DIGEST_OTHER });
    expect(findMergeQueueHead([one, two])).toBeNull();
  });

  it('orderMergeQueue with the canonical digest keeps the entry stored under the earlier slug and digest', () => {
    const canonical = makeEntry({});
    const legacy = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: DIGEST_LEGACY, pullRequest: 2 });
    const ordered = orderMergeQueue([legacy, canonical], DIGEST_CANONICAL);
    expect(ordered.map((entry) => entry.entryId).sort()).toEqual([canonical.entryId, legacy.entryId].sort());
  });

  it('orderMergeQueue with the earlier digest keeps the entry stored under the canonical slug and digest', () => {
    const canonical = makeEntry({ pullRequest: 2 });
    const legacy = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: DIGEST_LEGACY });
    const ordered = orderMergeQueue([canonical, legacy], DIGEST_LEGACY);
    expect(ordered.map((entry) => entry.entryId).sort()).toEqual([canonical.entryId, legacy.entryId].sort());
  });

  it('orderMergeQueue with either digest excludes an unrelated repository and a look-alike', () => {
    const canonical = makeEntry({});
    const legacy = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: DIGEST_LEGACY, pullRequest: 2 });
    const lookalike = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2-extra' }, repoDigest: DIGEST_OTHER, pullRequest: 3 });
    const unrelated = makeEntry({ repository: { owner: 'someone-else', repo: 'fleet-v2' }, repoDigest: DIGEST_OTHER, pullRequest: 4 });
    for (const digest of [DIGEST_CANONICAL, DIGEST_LEGACY]) {
      const ordered = orderMergeQueue([legacy, canonical, lookalike, unrelated], digest);
      expect(ordered.map((entry) => entry.entryId).sort()).toEqual([canonical.entryId, legacy.entryId].sort());
    }
  });

  it('a digest no entry stores filters an unrelated repository out', () => {
    const other = makeEntry({ repository: { owner: 'someone-else', repo: 'other-repo' } });
    expect(orderMergeQueue([other], DIGEST_OTHER)).toEqual([]);
  });

  it('an unrelated digest does not return the renamed repository entries', () => {
    const canonical = makeEntry({});
    const legacy = makeEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, repoDigest: DIGEST_LEGACY, pullRequest: 2 });
    expect(orderMergeQueue([canonical, legacy], DIGEST_OTHER)).toEqual([]);
    expect(findMergeQueueHead([canonical, legacy], DIGEST_OTHER)).toBeNull();
  });

  it('a digest that is not one of the two slugs digests refuses an aliased record stored under a foreign digest', () => {
    const foreign = makeEntry({ repoDigest: DIGEST_OTHER });
    expect(orderMergeQueue([foreign], DIGEST_CANONICAL)).toEqual([]);
  });
});
