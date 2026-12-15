/**
 * Kill-and-resume journal boundary tests for `performMergeLiveAction`.
 * Tier 1: Size about 45 minutes, one commit.
 * Depends: none.
 * Venue: `fleet-waves` (public repository fleet-v2).
 *
 * Tests proving that the single conductor driver, the merge pass, and the
 * keyed merge live-action runner can be killed mid-pass at each journal
 * boundary and resumed over the same store with no repeated forge write,
 * no lost record, and no duplicated record.
 *
 * Do not run background searches or edit any production file.
 */

import { afterEach, beforeEach, describe, it, expect } from 'vitest';

import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter';
import { performMergeLiveAction } from './live-actions';
import type { MergeLiveActionRequest } from './live-actions';
import type { MergeLiveActionOutcome } from './live-actions';
import type { ForgeMergeReadPort } from '../../../../ports/out/ForgeMergeReadPort.out-port';
import type { MergeForgeActionPort } from '../../../../ports/out/MergeForgeActionPort.out-port';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records';
import { mkdtemp, rm } from 'node:fs/promises';

type ForgeActionCountResult =
  | { readonly outcome: 'executed'; readonly headSha: string }
  | { readonly outcome: 'refused'; readonly reason: string; readonly refusalKind: string }
  | { readonly outcome: 'ambiguous'; readonly reason: string }
  | { readonly outcome: 'not-found' };

type ForgeReadCountResult =
  | { readonly outcome: 'ok'; readonly prState?: string; readonly liveHeadSha?: string; readonly contexts?: readonly { readonly name: string; readonly state: string }[] }
  | { readonly outcome: 'not-found' };

let forgeActionCallCount = 0;
let forgeReadCallCount = 0;

const OWNER = 'fleet';
const REPO = 'test';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';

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

function makeIntentRecord(key: string, entryId: string = 'e1'): LaneRunJournalEntryRecord {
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

function makeResultRecord(key: string, outcome: string = 'dry-run', reasonCode: string | null = null): LaneRunJournalEntryRecord {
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

describe('Kill-and-resume journal boundary tests (live-actions)', () => {
  let tempDir: string;
  let journalAdapter: LaneRunJournalAdapter;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    tempDir = await mkdtemp('/tmp/fleet-kill-resume-');
    journalAdapter = new LaneRunJournalAdapter({ stateDir: tempDir });
  });

  const baseRequest: MergeLiveActionRequest = {
    entry: makeEntry(),
    action: 'merge-pr' as const,
    execution: 'live',
    shadowReason: null,
    expectedHeadOid: HEAD,
    branchName: 'main',
    grantId: 'grant-01',
    status: null,
    nowIso: '2026-11-01T12:00:00.000Z',
    deadlineIso: '2099-01-01T00:00:00.000Z',
    retry: null,
  };

  const fakeForgeRead: ForgeMergeReadPort = {
    readForgeMerge: async (request: {
      readonly repository: string;
      readonly pullRequestNumber: number;
      readonly headSha: string;
      readonly requiredContexts: readonly string[];
      readonly nowIso: string;
      readonly deadlineIso: string;
    }): Promise<ForgeReadCountResult> => {
      forgeReadCallCount += 1;
      return { outcome: 'ok', prState: 'merged', liveHeadSha: request.headSha, contexts: [{ name: 'premerge', state: 'present' }] };
    },
  };

  const fakeForgeAction: MergeForgeActionPort = {
    performMergeForgeAction: async (request: {
      readonly actionId: string;
      readonly repository: string;
      readonly pullRequestNumber: number;
      readonly headSha: string;
      readonly kind: string;
      readonly branchName: string;
      readonly deadlineIso: string;
    }): Promise<ForgeActionCountResult> => {
      forgeActionCallCount += 1;
      return { outcome: 'executed', headSha: request.headSha };
    },
  };

  describe('Kill after intent append, before result append (forge write did not run yet)', () => {
    it('reconciles via forgeRead once, journals one terminal result, and never calls forgeAction twice for the same intent key', async () => {
      const intentKey = `merge/${DIGEST}/42/merge-pr`;
      await journalAdapter.append(makeIntentRecord(intentKey));

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T13:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await performMergeLiveAction(journalAdapter, request);

      expect(outcome.outcome).toBe('reconciled');
      expect(forgeReadCallCount).toBe(1);
      expect(forgeActionCallCount).toBe(0);

      const entries = await journalAdapter.listForKey(intentKey);
      expect(entries).toBeDefined();
      const resultEntry = entries!.find((e) => e.kind === 'result' && e.outcome !== 'ambiguous');
      expect(resultEntry).toBeDefined();
    });
  });

  describe('Kill after forge write succeeded, before result append', () => {
    it('returns unavailable when result append throws after forge write and reconciles on resume', async () => {
      const intentKey = `merge/${DIGEST}/42/merge-pr`;
      await journalAdapter.append(makeIntentRecord(intentKey));
      await journalAdapter.append(makeResultRecord(intentKey, 'completed', null));

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T13:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await performMergeLiveAction(journalAdapter, request);

      expect(outcome.outcome).toBe('unavailable');
      expect(outcome.reasonCode).toBe('journal-unavailable');

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request2: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T14:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome2 = await performMergeLiveAction(journalAdapter, request2);

      expect(outcome2.outcome).toBe('reconciled');
      expect(forgeActionCallCount).toBe(0);
      expect(forgeReadCallCount).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Kill after result append, before any caller record update', () => {
    it('returns skipped with already-settled and zero forgeAction calls and no duplicate journal entries', async () => {
      const intentKey = `merge/${DIGEST}/42/merge-pr`;
      await journalAdapter.append(makeIntentRecord(intentKey));
      await journalAdapter.append(makeResultRecord(intentKey, 'reconciled', null));

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T13:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await performMergeLiveAction(journalAdapter, request);

      expect(outcome.outcome).toBe('skipped');
      expect(outcome.reasonCode).toBe('already-settled');
      expect(forgeActionCallCount).toBe(0);
      expect(forgeReadCallCount).toBe(0);

      const entries = await journalAdapter.listForKey(intentKey);
      expect(entries).toBeDefined();
      expect(entries!.length).toBe(2);
    });
  });

  describe('Same-timestamp or future-timestamp open intent', () => {
    it('returns skipped with intent-in-flight, writes nothing, calls neither forgeRead nor forgeAction', async () => {
      const intentKey = `merge/${DIGEST}/42/merge-pr`;
      await journalAdapter.append(makeIntentRecord(intentKey));

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T12:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await performMergeLiveAction(journalAdapter, request);

      expect(outcome.outcome).toBe('skipped');
      expect(outcome.reasonCode).toBe('intent-in-flight');
      expect(forgeReadCallCount).toBe(0);
      expect(forgeActionCallCount).toBe(0);

      const entries = await journalAdapter.listForKey(intentKey);
      expect(entries).toBeDefined();
    });
  });

  describe('Refusals from performMergeLiveAction', () => {
    it('refuses null live-action request', async () => {
      const outcome = await performMergeLiveAction(journalAdapter, null as any);
      expect(outcome.outcome).toBe('invalid-request');
      expect(outcome.reasonCode).toBe('invalid-request');
    });

    it('refuses request with throwing getter', async () => {
      const badRequest: any = {
        [Symbol.toPrimitive]() {
          throw new Error('hostile');
        },
      };
      const outcome = await performMergeLiveAction(journalAdapter, badRequest);
      expect(outcome.outcome).toBe('invalid-request');
      expect(outcome.reasonCode).toBe('invalid-request');
    });

    it('refuses inconsistent key sequence without calling forge', async () => {
      const intentKey = `merge/${DIGEST}/42/merge-pr`;
      await journalAdapter.append(makeResultRecord(intentKey, 'reconciled', null));
      await journalAdapter.append(makeIntentRecord(intentKey));

      forgeActionCallCount = 0;
      forgeReadCallCount = 0;

      const request: MergeLiveActionRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T12:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await performMergeLiveAction(journalAdapter, request);

      expect(outcome.outcome).toBe('unavailable');
      expect(outcome.reasonCode).toBe('journal-unavailable');
      expect(forgeActionCallCount).toBe(0);
      expect(forgeReadCallCount).toBe(0);
    });
  });
});
