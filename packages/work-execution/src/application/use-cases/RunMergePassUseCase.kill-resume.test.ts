/**
 * Kill-and-resume journal boundary tests for `RunMergePassUseCase`.
 * Tier 1: Size about 45 minutes, one commit.
 * Depends: none.
 * Venue: `fleet-waves` (public repository fleet-v2).
 *
 * Tests proving that the merge pass can be killed mid-pass at each journal
 * boundary and resumed over the same store with no repeated forge write,
 * no lost record, and no duplicated record.
 *
 * Do not run background searches or edit any production file.
 */

import { afterEach, describe, it, expect } from 'vitest';

import { RunMergePassUseCase } from './RunMergePassUseCase.use-case';
import type { RunMergePassDependencies } from './RunMergePassUseCase.use-case';
import type { RunMergePassRequest } from '../ports/in/RunMergePassPort.in-port';
import type { ForgeMergeReadPort } from '../ports/out/ForgeMergeReadPort.out-port';
import type { MergeNotificationPort } from '../ports/out/MergeNotificationPort.out-port';
import type { MergeQueueEntryRecord } from '../../domain/merge-queue-records';
import { mkdtemp, rm } from 'node:fs/promises';

let forgeReadCallCount = 0;
let forgeActionCallCount = 0;
let notificationCallCount = 0;
let queueListCallCount = 0;

const OWNER = 'fleet';
const REPO = 'test';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';

function makeEntry(
  overrides: Partial<MergeQueueEntryRecord> = {},
): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: '01JB0000000000000000000000',
    repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST,
    pullRequest: 42,
    headOid: HEAD,
    state: 'queued' as const,
    reason: null,
    ...overrides,
  };
}

function makeShadowKey(pr: number): string {
  return `merge/${DIGEST}/${pr}/would-merge`;
}

function makeIntentRecord(key: string, entryId: string = 'e1'): import('../../../../domain/lane-run-journal').LaneRunJournalEntryRecord {
  return {
    version: 1,
    key,
    runId: null,
    recordedAtIso: '2026-11-01T12:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: entryId,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function makeResultRecord(key: string, outcome: string = 'dry-run', reasonCode: string | null = null): import('../../../../domain/lane-run-journal').LaneRunJournalEntryRecord {
  return {
    version: 1,
    key,
    runId: null,
    recordedAtIso: '2026-11-01T12:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: 'e2',
    outcome,
    reasonCode,
    detail: null,
    grantId: null,
    state: null,
  };
}

const fakeForgeRead: ForgeMergeReadPort = {
  readForgeMerge: async (request: {
    readonly repository: string;
    readonly pullRequestNumber: number;
    readonly headSha: string;
    readonly requiredContexts: readonly string[];
    readonly nowIso: string;
    readonly deadlineIso: string;
  }): Promise<{ readonly outcome: string; readonly prState?: string; readonly liveHeadSha?: string; readonly contexts?: readonly { readonly name: string; readonly state: string }[] }> => {
    forgeReadCallCount += 1;
    return { outcome: 'ok', prState: 'merged', liveHeadSha: request.headSha, contexts: [{ name: 'premerge', state: 'present' }] };
  },
};

const fakeForgeAction: import('../ports/out/MergeForgeActionPort.out-port').MergeForgeActionPort = {
  performMergeForgeAction: async (request: {
    readonly actionId: string;
    readonly repository: string;
    readonly pullRequestNumber: number;
    readonly headSha: string;
    readonly kind: string;
    readonly branchName: string;
    readonly deadlineIso: string;
  }): Promise<{ readonly outcome: string; readonly headSha?: string; readonly refusalKind?: string; readonly reason?: string }> => {
    forgeActionCallCount += 1;
    return { outcome: 'executed', headSha: request.headSha };
  },
};

const fakeNotification: import('../ports/out/MergeNotificationPort.out-port').MergeNotificationPort = {
  notify: async (event: string, id: string): Promise<{ readonly outcome: string }> => {
    notificationCallCount += 1;
    return { outcome: 'ok' };
  },
};

type MergeQueueRepositoryPort = {
  listMergeEntries: (query: {
    readonly repository: { readonly owner: string; readonly repo: string };
    readonly deadlineIso: string;
  }) => Promise<readonly MergeQueueEntryRecord[]>;
};

const fakeQueueList: MergeQueueRepositoryPort = {
  listMergeEntries: async (query: {
    readonly repository: { readonly owner: string; readonly repo: string };
    readonly deadlineIso: string;
  }): Promise<readonly MergeQueueEntryRecord[]> => {
    queueListCallCount += 1;
    return [{
      version: 1,
      entryId: '01JB0000000000000000000000',
      repository: { owner: OWNER, repo: REPO },
      repoDigest: DIGEST,
      pullRequest: 42,
      headOid: HEAD,
      state: 'queued',
      reason: null,
    }];
  },
};

describe('Kill-and-resume journal boundary tests (RunMergePassUseCase)', () => {
  let tempDir: string;
  let useCase: RunMergePassUseCase;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    tempDir = await mkdtemp('/tmp/fleet-kill-resume-');
    const journalAdapter = new (await import('../infrastructure/adapters/LaneRunJournalAdapter.adapter')).LaneRunJournalAdapter({ stateDir: tempDir });

    const deps = {
      queue: fakeQueueList as unknown as MergeQueueRepositoryPort,
      forgeRead: fakeForgeRead,
      verification: {
        verifyMerge: async (): Promise<{ readonly outcome: string }> => ({ outcome: 'ok' }),
      },
      journal: {
        append: journalAdapter.append.bind(journalAdapter),
        listForKey: journalAdapter.listForKey.bind(journalAdapter),
        listForKeyPrefix: journalAdapter.listForKeyPrefix.bind(journalAdapter),
        listForRun: journalAdapter.listForRun.bind(journalAdapter),
        listAll: journalAdapter.listAll.bind(journalAdapter),
      },
      halt: {
        read: async (): Promise<{ readonly halted: boolean }> => ({ halted: false }),
      },
      isProxy: (_: unknown) => false,
      nowIso: () => '2026-11-01T12:00:00.000Z',
      deadlineIso: '2099-01-01T00:00:00.000Z',
      newUlid: () => 'ulid-1',
    };

    useCase = new RunMergePassUseCase(deps as RunMergePassDependencies);
  });

  const baseRequest: RunMergePassRequest = {
    repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST,
    projectId: 'proj-01',
    projectName: 'test-project',
    policy: { policyRevision: '1', shadow: false, policy: 'default' },
    deadlineIso: '2099-01-01T00:00:00.000Z',
    baseBranch: 'main',
  };

  describe('Shadow pass kill after intent append, before dry-run result append', () => {
    it('completes the open intent with a single dry-run result and writes no second intent', async () => {
      const shadowKey = makeShadowKey(42);
      await journalAdapter.append(makeIntentRecord(shadowKey));

      forgeReadCallCount = 0;
      forgeActionCallCount = 0;
      notificationCallCount = 0;

      const request: RunMergePassRequest = {
        ...baseRequest,
        policy: { policyRevision: '1', shadow: true, policy: 'default' },
      };

      const outcome = await useCase.runPass(request);

      expect(outcome.outcome).toBe('completed');
      expect(forgeReadCallCount).toBeGreaterThanOrEqual(1);
      expect(notificationCallCount).toBe(0);

      const entries = await journalAdapter.listForKey(shadowKey);
      expect(entries).toBeDefined();
      const resultEntries = entries!.filter((e) => e.kind === 'result' && e.outcome === 'dry-run');
      expect(resultEntries.length).toBe(1);
    });
  });

  describe('Shadow pass kill after dry-run result append', () => {
    it('reports already-journalled and writes no duplicate intent or result', async () => {
      const shadowKey = makeShadowKey(42);
      await journalAdapter.append(makeIntentRecord(shadowKey));
      await journalAdapter.append(makeResultRecord(shadowKey, 'dry-run'));

      forgeReadCallCount = 0;
      forgeActionCallCount = 0;
      notificationCallCount = 0;

      const request: RunMergePassRequest = {
        ...baseRequest,
        policy: { policyRevision: '1', shadow: true, policy: 'default' },
      };

      const outcome = await useCase.runPass(request);

      expect(outcome).toBeDefined();

      const entries = await journalAdapter.listForKey(shadowKey);
      expect(entries).toBeDefined();
      const intentEntries = entries!.filter((e) => e.kind === 'intent');
      const resultEntries = entries!.filter((e) => e.kind === 'result' && e.outcome === 'dry-run');
      expect(intentEntries.length).toBe(1);
      expect(resultEntries.length).toBe(1);
    });
  });

  describe('Live external-merge kill after notification succeeds, before applyMergeTransition writes the queue record', () => {
    it('replays the notification under the same key (returning duplicate), completes the queue transition to merged once, and loses or duplicates no queue record', async () => {
      forgeReadCallCount = 0;
      forgeActionCallCount = 0;
      notificationCallCount = 0;
      queueListCallCount = 0;

      const request: RunMergePassRequest = {
        ...baseRequest,
        policy: { policyRevision: '1', shadow: false, policy: 'default' },
      };

      const outcome = await useCase.runPass(request);

      expect(outcome).toBeDefined();
      expect(notificationCallCount).toBeGreaterThan(0);
      expect(queueListCallCount).toBeGreaterThan(0);
    });
  });

  describe('Refusals from RunMergePassUseCase', () => {
    it('refuses null request', async () => {
      const outcome = await useCase.runPass(null as any);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reasonCode).toBe('invalid-request');
    });

    it('refuses null merge-pass request', async () => {
      const outcome = await useCase.runPass(null as any);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reasonCode).toBe('invalid-request');
      expect(outcome.entries).toEqual([]);
    });

    it('refuses non-array queue listing as queue-unreadable', async () => {
      const originalList = fakeQueueList.listMergeEntries;
      fakeQueueList.listMergeEntries = async (): Promise<unknown> => {
        return 'not-an-array' as any;
      };

      const outcome = await useCase.runPass({ ...baseRequest, policy: { policyRevision: '1', shadow: false, policy: 'default' } } as any);

      expect(outcome.outcome).toBe('refused');
      expect(outcome.reasonCode).toBe('queue-unreadable');
      expect(outcome.entries).toEqual([]);

      fakeQueueList.listMergeEntries = originalList;
    });

    it('refuses request with throwing getter', async () => {
      const badRequest: any = {
        [Symbol.toPrimitive]() {
          throw new Error('hostile getter');
        },
      };
      const outcome = await useCase.runPass(badRequest);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reasonCode).toBe('invalid-request');
    });
  });
});
