import { describe, expect, it } from 'vitest';
import { mergeQueueRepositoryDigest, type DaemonLeaseRecord, type LaneRunJournalEntryRecord, type MergePolicyAnswer } from '@fleet/work-execution';
import { createPlatformMergeIdle, MERGE_LEASE_SETTLE_MS } from './platform-merge-idle.js';

const REPO_A = { owner: 'fleet', repo: 'v2' } as const;
const REPO_B = { owner: 'fleet', repo: 'other' } as const;
const DIGEST_A = mergeQueueRepositoryDigest(REPO_A);
const DIGEST_B = mergeQueueRepositoryDigest(REPO_B);
const SCOPE_A = `merge/${DIGEST_A}`;
const SCOPE_B = `merge/${DIGEST_B}`;

const END_ISO = '2026-10-27T10:00:00.000Z';
const END_MS = Date.parse(END_ISO);
const MINUTE_MS = 60_000;

function policyOf(...repos: readonly { readonly owner: string; readonly repo: string }[]): MergePolicyAnswer {
  return {
    outcome: 'known',
    policyRevision: 'r1',
    repositories: repos.map((repository) => ({
      owner: repository.owner,
      repo: repository.repo,
      repositoryKey: `${repository.owner}/${repository.repo}`,
      projectId: 'p',
      shadow: false,
      unattended: true,
      requiredContexts: [],
      updateBranch: true,
      macosProcedure: null,
      maxAttempts: 1,
      checksGraceMinutes: 0,
      veto: { mode: 'off', holdConfidence: 0 },
    })),
    daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'off' },
  };
}

function lease(scope: string, leaseUntilIso: string): DaemonLeaseRecord {
  return { version: 1, scope, holderId: 'tick-01ARZ3NDEKTSV4RRFFQ69G5FAV', fence: 1, leaseUntilIso };
}

function intent(key: string, recordedAtMs = 0): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'intent',
    key,
    runId: 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV',
    recordedAtIso: new Date(END_MS + recordedAtMs).toISOString(),
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function result(
  key: string,
  outcome: LaneRunJournalEntryRecord['outcome'],
  reasonCode: string | null = null,
  recordedAtMs = 0,
): LaneRunJournalEntryRecord {
  return { ...intent(key, recordedAtMs), kind: 'result', outcome, reasonCode };
}

/** The answer for one repository, `afterMs` after the end of its lease. `null` is a missing lease file. */
async function statusAfter(
  afterMs: number,
  entries: readonly LaneRunJournalEntryRecord[] | 'throw',
  storedLease: DaemonLeaseRecord | null = lease(SCOPE_A, END_ISO),
): Promise<string> {
  const answer = await createPlatformMergeIdle({
    shellFolderConfigured: true,
    readMergePolicy: async () => policyOf(REPO_A),
    readLease: async () => storedLease,
    listMergeEntries: async () => {
      if (entries === 'throw') {
        throw new Error('unreadable');
      }
      return entries;
    },
    nowIso: () => new Date(END_MS + afterMs).toISOString(),
  });
  return answer.status;
}

function mergeKey(repoDigest: string, action: 'merge-pr' | 'update-branch' | 'post-status'): string {
  return `merge/${repoDigest}/42/001122334455/${action}`;
}

describe('createPlatformMergeIdle', () => {
  it('is idle when no repository has a merge lease', async () => {
    let policyCalls = 0;
    let leaseCalls = 0;
    let journalCalls = 0;
    const prefixes: string[] = [];
    const answer = await createPlatformMergeIdle({
      shellFolderConfigured: true,
      readMergePolicy: async () => {
        policyCalls += 1;
        return policyOf(REPO_A);
      },
      readLease: async () => {
        leaseCalls += 1;
        return null;
      },
      listMergeEntries: async (prefix) => {
        prefixes.push(prefix);
        journalCalls += 1;
        return [];
      },
      nowIso: () => END_ISO,
    });
    expect(answer).toEqual({ status: 'idle' });
    expect(policyCalls).toBe(1);
    expect(leaseCalls).toBe(1);
    expect(journalCalls).toBe(1);
    expect(prefixes).toEqual([`merge/${DIGEST_A}/`]);
  });

  it('is busy until 60 seconds after a merge lease has ended', async () => {
    const leaseA = lease(SCOPE_A, END_ISO);
    const make = (nowIso: string) =>
      createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => policyOf(REPO_A),
        readLease: async () => leaseA,
        listMergeEntries: async () => [],
        nowIso: () => nowIso,
      });

    expect(await make(new Date(END_MS).toISOString())).toEqual({ status: 'busy' });
    expect(await make(new Date(END_MS + 59_999).toISOString())).toEqual({ status: 'busy' });
    expect(await make(new Date(END_MS - 1_000).toISOString())).toEqual({ status: 'busy' });
    expect(await make(new Date(END_MS + 60_000).toISOString())).toEqual({ status: 'idle' });
  });

  it('waits ten minutes for a write with no known result', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const updateBranch = mergeKey(DIGEST_A, 'update-branch');
    const postStatus = mergeKey(DIGEST_A, 'post-status');
    const open: readonly (readonly [string, readonly LaneRunJournalEntryRecord[] | 'throw'])[] = [
      ['a merge without a result', [intent(mergePr)]],
      ['a merge with the result ambiguous', [intent(mergePr), result(mergePr, 'ambiguous')]],
      ['a merge with the result uncertain', [intent(mergePr), result(mergePr, 'uncertain')]],
      ['a branch update without a result', [intent(updateBranch)]],
      ['a status post without a result', [intent(postStatus)]],
      ['an open retry beside a settled base key', [intent(mergePr), result(mergePr, 'completed'), intent(`${mergePr}/r1`)]],
      ['an open base key beside a settled retry', [intent(mergePr), intent(`${mergePr}/r1`), result(`${mergePr}/r1`, 'completed')]],
      ['an open merge of a second pull request', [intent(mergePr), result(mergePr, 'completed'), intent(mergePr.replace('/42/', '/43/'))]],
      ['a write key with a malformed tail', [intent(`${mergePr}/x1`)]],
      ['a write key with a part too many', [intent(`${mergePr}/r1/r2`)]],
      ['an ambiguous result without an intent', [result(mergePr, 'ambiguous')]],
      ['a final result without an intent', [result(mergePr, 'completed')]],
      ['a second intent after a final result', [intent(mergePr), result(mergePr, 'completed'), intent(mergePr)]],
      ['a journal that cannot be read', 'throw'],
    ];
    for (const [name, entries] of open) {
      expect(await statusAfter(60_000, entries), name).toBe('busy');
      expect(await statusAfter(5 * MINUTE_MS, entries), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS - 1, entries), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS, entries), name).toBe('idle');
    }
  });

  it('is idle 60 seconds after a lease when every write has a known result', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const settled: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[] = [
      ['nothing was written', []],
      ['completed', [intent(mergePr), result(mergePr, 'completed')]],
      ['ambiguous, then found merged', [intent(mergePr), result(mergePr, 'ambiguous'), result(mergePr, 'reconciled', 'merged')]],
      ['ambiguous, then the head had moved', [intent(mergePr), result(mergePr, 'ambiguous'), result(mergePr, 'overtaken', 'head-moved')]],
      ['a clear no of the forge', [intent(mergePr), result(mergePr, 'not-started', 'forge-conflict')]],
      ['halted before the call', [intent(mergePr), result(mergePr, 'not-started', 'halted')]],
      ['a trial that sent nothing', [intent(mergePr), result(mergePr, 'dry-run', 'would-merge')]],
      ['an open check, which writes nothing at the forge', [intent(`merge/${DIGEST_A}/42/001122334455/macos-verify/a1`)]],
      ['an open row of a trial', [intent(`merge/${DIGEST_A}/42/001122334455/would-park`)]],
    ];
    for (const [name, entries] of settled) {
      expect(await statusAfter(60_000, entries), name).toBe('idle');
      expect(await statusAfter(5 * MINUTE_MS, entries), name).toBe('idle');
    }
  });

  it('waits until ten minutes after the intent when one read found a sent write undone', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const updateBranch = mergeKey(DIGEST_A, 'update-branch');
    const postStatus = mergeKey(DIGEST_A, 'post-status');
    // The intent is 4 minutes older than the end of the lease: a later pass read the forge.
    const sentAtIso = new Date(END_MS - 4 * MINUTE_MS).toISOString();
    const sent = (key: string): LaneRunJournalEntryRecord => ({ ...intent(key), recordedAtIso: sentAtIso, mintedId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    const unproven: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[] = [
      ['an ambiguous merge', [sent(mergePr), result(mergePr, 'ambiguous'), result(mergePr, 'not-started', 'absent')]],
      ['a merge cut off before its result', [sent(mergePr), result(mergePr, 'not-started', 'absent')]],
      ['a branch update', [sent(updateBranch), result(updateBranch, 'ambiguous'), result(updateBranch, 'not-started', 'absent')]],
      ['a status post', [sent(postStatus), result(postStatus, 'ambiguous'), result(postStatus, 'not-started', 'absent')]],
      ['a status post beside an earlier status', [sent(postStatus), result(postStatus, 'reconciled', 'status-present')]],
      ['a merge closed by a trial', [sent(mergePr), result(mergePr, 'dry-run', 'would-merge')]],
    ];
    for (const [name, entries] of unproven) {
      expect(await statusAfter(60_000, entries), name).toBe('busy');
      expect(await statusAfter(5 * MINUTE_MS, entries), name).toBe('busy');
      expect(await statusAfter(6 * MINUTE_MS - 1, entries), name).toBe('busy');
      expect(await statusAfter(6 * MINUTE_MS, entries), name).toBe('idle');
    }
  });

  it('asks the journal for the merge keys of each repository', async () => {
    const prefixes: string[] = [];
    const openInB = [intent(mergeKey(DIGEST_B, 'merge-pr'))];
    const ask = (...repos: readonly { readonly owner: string; readonly repo: string }[]) => createPlatformMergeIdle({
      shellFolderConfigured: true,
      readMergePolicy: async () => policyOf(...repos),
      readLease: async (scope) => lease(scope, END_ISO),
      listMergeEntries: async (prefix) => {
        prefixes.push(prefix);
        return openInB.filter((entry) => entry.key?.startsWith(prefix));
      },
      nowIso: () => new Date(END_MS + 60_000).toISOString(),
    });
    expect(await ask(REPO_A, REPO_B)).toEqual({ status: 'busy' });
    expect(prefixes).toEqual([`merge/${DIGEST_A}/`, `merge/${DIGEST_B}/`]);
    // the repository with the open write first
    expect(await ask(REPO_B, REPO_A)).toEqual({ status: 'busy' });
  });

  it('is unknown when a lease, the policy or a time cannot be read', async () => {
    const knownPolicy = async () => policyOf(REPO_A);
    const goodLease = async () => lease(SCOPE_A, END_ISO);
    const goodNow = () => END_ISO;
    const goodEntries = async () => [];

    // policy read throws
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => {
          throw new Error('boom');
        },
        readLease: goodLease,
        listMergeEntries: goodEntries,
        nowIso: goodNow,
      }),
    ).toEqual({ status: 'unknown' });

    // policy not known
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => ({ outcome: 'unknown', reason: 'policy-invalid' }),
        readLease: goodLease,
        listMergeEntries: goodEntries,
        nowIso: goodNow,
      }),
    ).toEqual({ status: 'unknown' });

    // lease read throws
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: knownPolicy,
        readLease: async () => {
          throw new Error('unreadable');
        },
        listMergeEntries: goodEntries,
        nowIso: goodNow,
      }),
    ).toEqual({ status: 'unknown' });

    // lease time does not parse
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: knownPolicy,
        readLease: async () => lease(SCOPE_A, 'not-a-date'),
        listMergeEntries: goodEntries,
        nowIso: goodNow,
      }),
    ).toEqual({ status: 'unknown' });

    // clock does not parse
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: knownPolicy,
        readLease: goodLease,
        listMergeEntries: goodEntries,
        nowIso: () => 'not-a-date',
      }),
    ).toEqual({ status: 'unknown' });

    // clock read throws
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: knownPolicy,
        readLease: goodLease,
        listMergeEntries: goodEntries,
        nowIso: () => {
          throw new Error('unreadable');
        },
      }),
    ).toEqual({ status: 'unknown' });

    // readable control: the same stand-ins with a parseable clock past the settle window => idle
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: knownPolicy,
        readLease: goodLease,
        listMergeEntries: goodEntries,
        nowIso: () => new Date(END_MS + 60_000).toISOString(),
      }),
    ).toEqual({ status: 'idle' });
  });

  it('an unreadable lease wins over a busy one', async () => {
    const busyLease = lease(SCOPE_B, END_ISO);
    // unreadable first, busy second
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => policyOf(REPO_A, REPO_B),
        readLease: async (scope: string) => {
          if (scope === SCOPE_A) {
            throw new Error('unreadable');
          }
          return busyLease;
        },
        listMergeEntries: async () => [],
        nowIso: () => END_ISO,
      }),
    ).toEqual({ status: 'unknown' });

    // busy first, unreadable second
    expect(
      await createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => policyOf(REPO_B, REPO_A),
        readLease: async (scope: string) => {
          if (scope === SCOPE_A) {
            throw new Error('unreadable');
          }
          return busyLease;
        },
        listMergeEntries: async () => [],
        nowIso: () => END_ISO,
      }),
    ).toEqual({ status: 'unknown' });

    // two readable leases, one busy => busy, in both orders
    for (const repos of [[REPO_A, REPO_B], [REPO_B, REPO_A]]) {
      expect(
        await createPlatformMergeIdle({
          shellFolderConfigured: true,
          readMergePolicy: async () => policyOf(...repos),
          readLease: async (scope: string) => (scope === SCOPE_A ? null : busyLease),
          listMergeEntries: async () => [],
          nowIso: () => END_ISO,
        }),
      ).toEqual({ status: 'busy' });
    }
  });

  it('is busy while one of two repositories is', async () => {
    const make = (leaseA: DaemonLeaseRecord | null, leaseB: DaemonLeaseRecord | null) =>
      createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => policyOf(REPO_A, REPO_B),
        readLease: async (scope: string) => {
          if (scope === SCOPE_A) {
            return leaseA;
          }
          return leaseB;
        },
        listMergeEntries: async () => [],
        nowIso: () => END_ISO,
      });

    // one free, other busy => busy, in both orders
    expect(await make(lease(SCOPE_A, END_ISO), null)).toEqual({ status: 'busy' });
    expect(await make(null, lease(SCOPE_B, END_ISO))).toEqual({ status: 'busy' });
    // both free => idle (the "asked again" outcome)
    expect(await make(null, null)).toEqual({ status: 'idle' });
  });

  it('is idle at once without a configured shell folder', async () => {
    let policyCalls = 0;
    let leaseCalls = 0;
    let journalCalls = 0;
    const busyLease = lease(SCOPE_A, END_ISO);
    const answer = await createPlatformMergeIdle({
      shellFolderConfigured: false,
      readMergePolicy: async () => {
        policyCalls += 1;
        return policyOf(REPO_A);
      },
      readLease: async () => {
        leaseCalls += 1;
        return busyLease;
      },
      listMergeEntries: async () => {
        journalCalls += 1;
        return [];
      },
      nowIso: () => END_ISO,
    });
    expect(answer).toEqual({ status: 'idle' });
    expect(policyCalls).toBe(0);
    expect(leaseCalls).toBe(0);
    expect(journalCalls).toBe(0);

    // configured counterpart: the same busy lease is consulted and reported
    const configured = await createPlatformMergeIdle({
      shellFolderConfigured: true,
      readMergePolicy: async () => {
        policyCalls += 1;
        return policyOf(REPO_A);
      },
      readLease: async () => {
        leaseCalls += 1;
        return busyLease;
      },
      listMergeEntries: async () => {
        journalCalls += 1;
        return [];
      },
      nowIso: () => END_ISO,
    });
    expect(configured).toEqual({ status: 'busy' });
    expect(policyCalls).toBe(1);
    expect(leaseCalls).toBe(1);
    expect(journalCalls).toBe(0);
  });

  it('without a lease file waits until ten minutes after the intent of an open write', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const updateBranch = mergeKey(DIGEST_A, 'update-branch');
    const postStatus = mergeKey(DIGEST_A, 'post-status');
    const old = -20 * MINUTE_MS;
    const open: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[] = [
      ['a merge without a result', [intent(mergePr)]],
      ['a branch update without a result', [intent(updateBranch)]],
      ['a status post without a result', [intent(postStatus)]],
      ['an ambiguous merge', [intent(mergePr), result(mergePr, 'ambiguous')]],
      ['a young retry beside an old base key', [intent(mergePr, old), result(mergePr, 'not-started', 'absent', old), intent(`${mergePr}/r1`)]],
      ['a result without an intent', [result(mergePr, 'ambiguous')]],
      ['a late ambiguous result nine minutes after the intent', [intent(mergePr), result(mergePr, 'ambiguous', null, 9 * MINUTE_MS)]],
    ];
    for (const [name, entries] of open) {
      expect(await statusAfter(0, entries, null), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS - 1, entries, null), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS, entries, null), name).toBe('idle');
    }
  });

  it('without a lease file is idle when no write is open', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const settled: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[] = [
      ['nothing was written', []],
      ['a completed merge', [intent(mergePr), result(mergePr, 'completed')]],
      ['a clear no of the forge', [intent(mergePr), result(mergePr, 'not-started', 'forge-conflict')]],
      ['an open check, which writes nothing at the forge', [intent(`merge/${DIGEST_A}/42/001122334455/macos-verify/a1`)]],
      ['a damaged key without an intent that is ten minutes old', [result(mergePr, 'ambiguous', null, -10 * MINUTE_MS)]],
      ['a damaged key with an old intent and a young result', [intent(mergePr, -20 * MINUTE_MS), result(mergePr, 'completed', null, 0), result(mergePr, 'completed', null, 0)]],
    ];
    for (const [name, entries] of settled) {
      expect(await statusAfter(0, entries, null), name).toBe('idle');
      expect(await statusAfter(5 * MINUTE_MS, entries, null), name).toBe('idle');
    }
    // the refusal of the same answer is the sibling test: without a lease file waits until ten minutes after the
    // intent of an open write
  });

  it('without a lease file waits for a young intent in a damaged key sequence', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const old = -20 * MINUTE_MS;
    const damaged: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[] = [
      ['a second intent after an old intent', [intent(mergePr, old), intent(mergePr)]],
      ['a second intent after a settled key', [intent(mergePr, old), result(mergePr, 'completed', null, old), intent(mergePr)]],
    ];
    for (const [name, entries] of damaged) {
      expect(await statusAfter(0, entries, null), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS - 1, entries, null), name).toBe('busy');
      expect(await statusAfter(10 * MINUTE_MS, entries, null), name).toBe('idle');
    }
  });

  it('without a lease file is unknown when the journal cannot be read, also beside a busy repository', async () => {
    const busyLease = lease(SCOPE_B, END_ISO);
    for (const repos of [[REPO_A, REPO_B], [REPO_B, REPO_A]]) {
      const make = (throwJournal: boolean) => createPlatformMergeIdle({
        shellFolderConfigured: true,
        readMergePolicy: async () => policyOf(...repos),
        readLease: async (scope: string) => (scope === SCOPE_B ? busyLease : null),
        listMergeEntries: async () => { if (throwJournal) throw new Error('unreadable'); return []; },
        nowIso: () => END_ISO,
      });
      expect(await make(true)).toEqual({ status: 'unknown' });
      expect(await make(false)).toEqual({ status: 'busy' });
    }
  });

  it('beside a lease an old open write waits for the end of the lease, without one it does not', async () => {
    const mergePr = mergeKey(DIGEST_A, 'merge-pr');
    const old = [intent(mergePr, -20 * MINUTE_MS)];
    // Beside a lease the wait is anchored at the end of the lease and not at the age of the intent: the write has no
    // result, so it is open, and the journal is read from the end of the lease until ten minutes after it.
    expect(await statusAfter(MERGE_LEASE_SETTLE_MS, old)).toBe('busy');
    expect(await statusAfter(10 * MINUTE_MS - 1, old)).toBe('busy');
    expect(await statusAfter(10 * MINUTE_MS, old)).toBe('idle');
    // The journal decides in that window: the same old write with a known result is idle beside the lease.
    expect(await statusAfter(MERGE_LEASE_SETTLE_MS, [intent(mergePr, -20 * MINUTE_MS), result(mergePr, 'completed')])).toBe('idle');
    // Without a lease the wait is anchored at the intent, whose own window closed ten minutes after it was written.
    expect(await statusAfter(0, old, null)).toBe('idle');
    expect(await statusAfter(MERGE_LEASE_SETTLE_MS, old, null)).toBe('idle');
  });

  it('without a lease file asks for the merge keys of each repository with its own prefix', async () => {
    const prefixes: string[] = [];
    const entries = [intent(mergeKey(DIGEST_B, 'merge-pr'))];
    const ask = (...repos: readonly { readonly owner: string; readonly repo: string }[]) => createPlatformMergeIdle({
      shellFolderConfigured: true,
      readMergePolicy: async () => policyOf(...repos),
      readLease: async () => null,
      listMergeEntries: async (prefix) => { prefixes.push(prefix); return entries.filter((entry) => entry.key?.startsWith(prefix)); },
      nowIso: () => END_ISO,
    });
    expect(await ask(REPO_A)).toEqual({ status: 'idle' });
    expect(await ask(REPO_A, REPO_B)).toEqual({ status: 'busy' });
    expect(await ask(REPO_B, REPO_A)).toEqual({ status: 'busy' });
    expect(prefixes).toEqual([`merge/${DIGEST_A}/`, `merge/${DIGEST_A}/`, `merge/${DIGEST_B}/`, `merge/${DIGEST_B}/`, `merge/${DIGEST_A}/`]);
  });
});
