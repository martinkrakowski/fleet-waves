/**
 * The per-pass time budget of `ReapZombiesUseCase`. Each call builds its own
 * `PassBudget`, so concurrent passes cannot move one another's deadline.
 */

import { describe, expect, it } from 'vitest';

import { PassBudget } from '../reap-zombies/pass-budget.js';
import {
  ReapZombiesUseCase,
  type ReapZombiesDependencies,
  type ReaperAttentionPort,
  type ReaperProjectProfilesPort,
} from '../ReapZombiesUseCase.use-case.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import { InMemoryReaperFindingRepositoryAdapter } from '../../../infrastructure/adapters/InMemoryReaperFindingRepositoryAdapter.adapter.js';

const NOW = '2026-11-06T12:00:00.000Z';
const PROJECT = 'proj-1';
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let idCounter = 0;
function newId(): string {
  idCounter += 1;
  let value = 1_000_000 + idCounter;
  let id = '0';
  for (let i = 0; i < 25; i += 1) {
    id += ULID_ALPHABET[value % 32];
    value = Math.floor(value / 32) + i * 7 + idCounter;
  }
  return id;
}

interface PassHarness {
  readonly clockMs: () => number;
  readonly profiles: ReaperProjectProfilesPort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly storeCallTimeoutMs?: number;
  /** Runs after the pass has built its budget, before its first bounded call. */
  readonly onFactsRead?: () => void;
}

function makeUseCase(options: PassHarness): ReapZombiesUseCase {
  const deps: ReapZombiesDependencies = {
    attemptRepo: {
      listAllAttempts: async () => {
        options.onFactsRead?.();
        return [];
      },
      findAttemptById: async () => null,
    } as unknown as ReapZombiesDependencies['attemptRepo'],
    executionJournal: {
      listActiveReservations: async () => [],
      listJournalEntriesForAttempt: async () => [],
    } as unknown as ReapZombiesDependencies['executionJournal'],
    runJournal: {
      append: async () => ({ outcome: 'appended' }),
      listForKey: async () => [],
    } as unknown as ReapZombiesDependencies['runJournal'],
    reconcile: {
      reconcileAttempt: async () => ({ outcome: 'ended' }),
    } as unknown as ReapZombiesDependencies['reconcile'],
    runner: {} as unknown as ReapZombiesDependencies['runner'],
    runnerForAttempt: { runnerForAttempt: () => ({ ok: false, reason: 'not-configured' }) },
    attention: {
      listAttentionItems: async () => ({ items: [] }),
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      clearAttentionItem: async () => ({}),
    } as unknown as ReaperAttentionPort,
    reaperFindings: new InMemoryReaperFindingRepositoryAdapter(),
    newId,
    workspace: {
      listWorktrees: async () => ({ outcome: 'listed', worktrees: [] }),
      inspectWorktreeForRemoval: async () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }),
      readFilesystemSpace: async () => ({ outcome: 'read', freeBytes: 100, totalBytes: 100 }),
    } as unknown as ReapZombiesDependencies['workspace'],
    profiles: options.profiles,
    computeDigest: () => '0123456789ab',
    runRepo: options.runRepo,
    clockMs: options.clockMs,
    ...(options.storeCallTimeoutMs === undefined ? {} : { storeCallTimeoutMs: options.storeCallTimeoutMs }),
  };
  return new ReapZombiesUseCase(deps);
}

function request(passBudgetSeconds: number): { readonly projectId: string; readonly nowIso: string; readonly policy: { readonly passBudgetSeconds: number } } {
  return { projectId: PROJECT, nowIso: NOW, policy: { passBudgetSeconds } };
}

describe('reaper pass budget', () => {
  it('makes no call once the budget of the pass is spent', async () => {
    let clockMs = 0;
    const budget = new PassBudget({ clockMs: () => clockMs, budgetMs: 1000, storeCallTimeoutMs: 15_000 });
    clockMs = 1000;
    let called = false;
    const answer = await budget.boundedCall(async () => {
      called = true;
      return 'value';
    });
    expect(answer).toEqual({ ok: false, budget: true });
    expect(called).toBe(false);
    expect(budget.remainingMs()).toBe(0);

    // Through the use case too: a spent clock starts no outbound call and
    // therefore reports no findings or repairs.
    let profilesCalled = 0;
    let runsCalled = 0;
    clockMs = 0;
    const useCase = makeUseCase({
      clockMs: () => clockMs,
      onFactsRead: () => {
        clockMs = 5000; // past the 1000 ms deadline built at the start of the pass
      },
      profiles: {
        listProjectProfiles: async () => {
          profilesCalled += 1;
          return { outcome: 'listed', profiles: [] };
        },
      },
      runRepo: {
        list: async () => {
          runsCalled += 1;
          return [];
        },
      },
    });
    const result = await useCase.reapZombies(request(1));
    expect(runsCalled).toBe(0);
    expect(profilesCalled).toBe(0);
    expect(result.outcome).toBe('completed');
    expect(result.findings).toEqual([]);
    expect(result.repairs).toEqual([]);
    expect(result.unknown.some((entry) => entry.reason === 'pass-budget')).toBe(true);
  });

  it('tells a slow call from a spent budget', async () => {
    const clockMs = 0;
    const budget = new PassBudget({ clockMs: () => clockMs, budgetMs: 120_000, storeCallTimeoutMs: 10 });
    const answer = await budget.boundedCall(() => new Promise<string>(() => undefined));
    expect(answer).toEqual({ ok: false, budget: false });
    expect(budget.remainingMs()).toBeGreaterThan(0);

    // A call that throws is also a failed call, not a spent pass budget.
    const thrown = await budget.boundedCall(async () => {
      throw new Error('store failure');
    });
    expect(thrown).toEqual({ ok: false, budget: false });
  });

  it('reports a call past the remaining pass budget as spent', async () => {
    let clockMs = 0;
    const budget = new PassBudget({ clockMs: () => clockMs, budgetMs: 1000, storeCallTimeoutMs: 15_000 });
    clockMs = 990;
    const answer = await budget.boundedCall(() => new Promise<string>(() => undefined));
    expect(answer).toEqual({ ok: false, budget: true });
  });

  it('two passes at the same time keep their own deadlines', async () => {
    let clockMs = 0;
    let releaseFirstRuns: ((value: readonly LaneRunRecord[]) => void) | undefined;
    let firstRunsSeen: (() => void) | undefined;
    const seenFirstRuns = new Promise<void>((resolve) => {
      firstRunsSeen = resolve;
    });
    let runsCalls = 0;
    let profileCalls = 0;

    const useCase = makeUseCase({
      clockMs: () => clockMs,
      storeCallTimeoutMs: 2_000,
      profiles: {
        listProjectProfiles: async () => {
          profileCalls += 1;
          return { outcome: 'listed', profiles: [] };
        },
      },
      runRepo: {
        list: () => {
          runsCalls += 1;
          if (runsCalls === 1) {
            firstRunsSeen?.();
            return new Promise<readonly LaneRunRecord[]>((resolve) => {
              releaseFirstRuns = resolve;
            });
          }
          return Promise.resolve([]);
        },
      },
    });

    // Pass A starts at clock 0: its deadline is 120_000 ms and it pauses on
    // the first run-store read.
    const passA = useCase.reapZombies(request(120));
    await seenFirstRuns;
    // Clock jumps past A's deadline before pass B starts at 200_000: B's own
    // deadline is 320_000 ms.
    clockMs = 200_000;
    const passB = useCase.reapZombies(request(120));
    const resultB = await passB;
    releaseFirstRuns?.([]);
    const resultA = await passA;

    expect(profileCalls).toBe(1);
    expect(resultB.outcome).toBe('completed');
    expect(resultB.unknown.some((entry) => entry.reason === 'pass-budget')).toBe(false);
    expect(resultA.outcome).toBe('completed');
    expect(resultA.unknown.some((entry) => entry.reason === 'pass-budget')).toBe(true);
  });
});
